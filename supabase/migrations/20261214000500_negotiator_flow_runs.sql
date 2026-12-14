begin;

create table public.negotiation_flow_runs (
    requisition_id text not null references public.requisitions (requisition_id) on delete cascade,
    claim_token uuid not null,
    flow_run_id text collate "C" not null check (char_length(flow_run_id) between 1 and 256),
    flow_run_registered_at timestamptz not null default now(),
    flow_run_started_at timestamptz,
    primary key (requisition_id, claim_token)
);

alter table public.negotiation_flow_runs enable row level security;
revoke all on table public.negotiation_flow_runs from public, anon, authenticated, service_role;
grant select, insert on table public.negotiation_flow_runs to service_role;

create view public.negotiator_requisition_status with (security_invoker = true) as
select r.requisition_id, r.status, r.buyer_org_id, r.supplier_org_id, r.updated_at,
    r.buyer_opening_ask, r.outcome, r.final_terms, r.escalation_reason, r.rounds_used,
    r.buyer_brief_path, r.supplier_brief_path, r.draft_agreement_path, r.renegotiated_from_id,
    run.flow_run_id, run.flow_run_registered_at,
    case
        when r.status in ('AWAITING_HUMAN_REVIEW', 'AGREED', 'WALKED_AWAY', 'RENEGOTIATING') then 'SUCCEEDED'
        when r.status = 'NEGOTIATING' then case
            when failure.requisition_id is not null then 'FAILED'
            when run.flow_run_id is not null then 'RUNNING'
            else 'CLAIMED'
        end
    end as run_state
from public.requisitions r
left join public.negotiation_flow_runs run using (requisition_id, claim_token)
left join public.negotiation_failures failure
    on failure.requisition_id = r.requisition_id and failure.claim_token = r.claim_token;

revoke all on table public.negotiator_requisition_status from public, anon, authenticated, service_role;
grant select on table public.negotiator_requisition_status to service_role;

create or replace function public.negotiator_get_requisition(p_requisition_id text, p_org_id text, p_scope text)
returns jsonb language sql stable set search_path = '' as $$
    select to_jsonb(result)
    from public.negotiator_requisition_status as result
    where requisition_id = p_requisition_id and (
        (p_scope = 'buyer' and buyer_org_id = p_org_id) or
        (p_scope = 'supplier' and supplier_org_id = p_org_id)
    );
$$;

create or replace function public.negotiator_list_requisitions(p_org_id text, p_scope text, p_status text)
returns jsonb language sql stable set search_path = '' as $$
    select coalesce(jsonb_agg(summary order by summary.updated_at desc, summary.requisition_id), '[]'::jsonb)
    from (
        select requisition_id, status, buyer_org_id, supplier_org_id, updated_at,
            flow_run_id, flow_run_registered_at, run_state
        from public.negotiator_requisition_status
        where ((p_scope = 'buyer' and buyer_org_id = p_org_id) or
               (p_scope = 'supplier' and supplier_org_id = p_org_id))
          and (p_status is null or status = p_status)
    ) as summary;
$$;

-- Call only after locking the requisition and verifying the claim. A completion
-- preflight checks the binding without writing until the result can be committed.
create function public.negotiator_bind_flow_run(
    p_requisition_id text, p_claim_token uuid, p_flow_run_id text,
    p_started_at timestamptz, p_record boolean
)
returns public.negotiation_flow_runs language plpgsql set search_path = '' as $$
declare
    binding public.negotiation_flow_runs%rowtype;
begin
    if p_flow_run_id is null or char_length(p_flow_run_id) not between 1 and 256 then
        raise exception using errcode = 'PT400', detail = 'VALIDATION_ERROR',
            message = 'flow_run_id must contain 1 to 256 characters.';
    end if;
    select * into binding from public.negotiation_flow_runs
    where requisition_id = p_requisition_id and claim_token = p_claim_token;
    if found then
        if binding.flow_run_id collate "C" <> p_flow_run_id then
            raise exception using errcode = 'PT409', detail = 'RUN_ID_CONFLICT',
                message = 'A different Quick flow run ID is already registered for this claim.';
        end if;
    elsif p_record then
        insert into public.negotiation_flow_runs (requisition_id, claim_token, flow_run_id, flow_run_started_at)
        values (p_requisition_id, p_claim_token, p_flow_run_id, p_started_at)
        returning * into binding;
    end if;
    return binding;
end;
$$;

create function public.negotiator_register_flow_run(
    p_requisition_id text, p_claim_token uuid, p_flow_run_id text, p_started_at timestamptz default null
)
returns jsonb language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
    binding public.negotiation_flow_runs%rowtype;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id for update;
    if not found or p_claim_token is null or target.claim_token is distinct from p_claim_token then
        raise exception using errcode = 'PT409', detail = 'INVALID_CLAIM',
            message = 'The claim does not match an active requisition.';
    end if;
    if target.status in ('AWAITING_HUMAN_REVIEW', 'AGREED', 'WALKED_AWAY', 'RENEGOTIATING') or exists (
        select 1 from public.negotiation_failures
        where requisition_id = p_requisition_id and claim_token = p_claim_token
    ) then
        raise exception using errcode = 'PT409', detail = 'CLAIM_ALREADY_COMPLETED',
            message = 'A result has already been submitted for this claim.';
    end if;
    if target.status <> 'NEGOTIATING' then
        raise exception using errcode = 'PT409', detail = 'INVALID_CLAIM',
            message = 'The claim does not match an active requisition.';
    end if;

    binding := public.negotiator_bind_flow_run(p_requisition_id, p_claim_token, p_flow_run_id, p_started_at, true);
    return jsonb_build_object('requisition_id', p_requisition_id, 'flow_run_id', binding.flow_run_id,
        'run_state', 'RUNNING', 'flow_run_registered_at', binding.flow_run_registered_at);
end;
$$;

-- Replace the RPC signatures so the optional argument also works for callers
-- that still send the original argument list, without ambiguous overloads.
drop function public.negotiator_complete_requisition(text, uuid, text, text, text, text, integer, text[]);
create function public.negotiator_complete_requisition(
    p_requisition_id text, p_claim_token uuid, p_fingerprint text, p_outcome text,
    p_final_terms text, p_escalation_reason text, p_rounds_used integer, p_document_paths text[],
    p_flow_run_id text default null
)
returns text language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id for update;
    if not found then
        raise exception using errcode = 'PT404', message = 'Requisition not found',
            detail = case when p_flow_run_id is null then 'not_found' else 'INVALID_CLAIM' end;
    end if;
    if p_claim_token is null or target.claim_token is distinct from p_claim_token then
        raise exception using errcode = 'PT409', message = 'The claim does not match this requisition',
            detail = case when p_flow_run_id is null then 'invalid_claim' else 'INVALID_CLAIM' end;
    end if;
    if p_flow_run_id is not null then
        perform public.negotiator_bind_flow_run(p_requisition_id, p_claim_token, p_flow_run_id, null,
            p_document_paths is not null or target.completion_fingerprint = p_fingerprint);
    end if;
    if target.completion_fingerprint = p_fingerprint then
        return target.status;
    end if;
    if target.status <> 'NEGOTIATING' then
        raise exception using errcode = 'PT409', detail = 'invalid_state',
            message = 'This requisition has already been completed';
    end if;
    if p_rounds_used > target.max_rounds then
        raise exception using errcode = 'PT400', detail = 'invalid_request',
            message = 'rounds_used exceeds the requisition''s max_rounds';
    end if;
    if p_document_paths is null then
        return null;
    end if;

    update public.requisitions
    set status = 'AWAITING_HUMAN_REVIEW', outcome = p_outcome, final_terms = p_final_terms,
        escalation_reason = p_escalation_reason, rounds_used = p_rounds_used,
        buyer_brief_path = p_document_paths[1], supplier_brief_path = p_document_paths[2],
        draft_agreement_path = p_document_paths[3], completion_fingerprint = p_fingerprint
    where requisition_id = p_requisition_id;

    if nullif(target.callback_url, '') is not null then
        insert into public.webhook_outbox (requisition_id, callback_url, event, data)
        values (
            p_requisition_id, target.callback_url,
            case when target.renegotiated_from_id is null then 'negotiation.quote_received'
                 else 'negotiation.renegotiation_started' end,
            case when target.renegotiated_from_id is null then jsonb_build_object('supplier_org_id', target.supplier_org_id)
                 else jsonb_build_object('renegotiated_from_id', target.renegotiated_from_id) end
        ), (
            p_requisition_id, target.callback_url, 'negotiation.completed',
            jsonb_build_object('outcome', p_outcome, 'final_terms', p_final_terms,
                'escalation_reason', p_escalation_reason, 'rounds_used', p_rounds_used)
        );
    end if;
    return 'AWAITING_HUMAN_REVIEW';
end;
$$;

drop function public.negotiator_record_failure(text, uuid, text);
create function public.negotiator_record_failure(
    p_requisition_id text, p_claim_token uuid, p_error text, p_flow_run_id text default null
)
returns text language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
    previous_error text;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id for update;
    if not found then
        raise exception using errcode = 'PT404', message = 'Requisition not found',
            detail = case when p_flow_run_id is null then 'not_found' else 'INVALID_CLAIM' end;
    end if;
    if p_flow_run_id is not null then
        if p_claim_token is null or target.claim_token is distinct from p_claim_token then
            raise exception using errcode = 'PT409', detail = 'INVALID_CLAIM',
                message = 'The claim does not match this requisition';
        end if;
        perform public.negotiator_bind_flow_run(p_requisition_id, p_claim_token, p_flow_run_id, null, true);
    end if;

    select error into previous_error from public.negotiation_failures
    where requisition_id = p_requisition_id and claim_token = p_claim_token;
    if found then
        if previous_error is distinct from p_error then
            raise exception using errcode = 'PT409', detail = 'conflicting_failure',
                message = 'A different failure was recorded for this claim';
        end if;
        return target.status;
    end if;

    if target.claim_token is distinct from p_claim_token then
        raise exception using errcode = 'PT409', detail = 'invalid_claim',
            message = 'The claim does not match this requisition';
    end if;
    if target.status <> 'NEGOTIATING' then
        raise exception using errcode = 'PT409', detail = 'invalid_state',
            message = 'This requisition is no longer negotiating';
    end if;
    insert into public.negotiation_failures (requisition_id, claim_token, error)
    values (p_requisition_id, p_claim_token, p_error);
    return target.status;
end;
$$;

revoke execute on function
    public.negotiator_bind_flow_run(text, uuid, text, timestamptz, boolean),
    public.negotiator_register_flow_run(text, uuid, text, timestamptz),
    public.negotiator_complete_requisition(text, uuid, text, text, text, text, integer, text[], text),
    public.negotiator_record_failure(text, uuid, text, text)
from public, anon, authenticated;

grant execute on function
    public.negotiator_bind_flow_run(text, uuid, text, timestamptz, boolean),
    public.negotiator_register_flow_run(text, uuid, text, timestamptz),
    public.negotiator_complete_requisition(text, uuid, text, text, text, text, integer, text[], text),
    public.negotiator_record_failure(text, uuid, text, text)
to service_role;

notify pgrst, 'reload schema';

commit;
