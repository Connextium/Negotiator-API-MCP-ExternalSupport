begin;

alter table public.requisitions
    add column closed_from_status text check (closed_from_status in (
        'SUBMITTED', 'AWAITING_SUPPLIER_QUOTE', 'QUEUED_FOR_NEGOTIATION', 'NEGOTIATING'
    ));

drop index public.requisitions_pending;
create index requisitions_pending on public.requisitions (created_at, requisition_id)
    where status = 'QUEUED_FOR_NEGOTIATION' and closed_from_status is null;

create or replace view public.negotiator_requisition_status with (security_invoker = true) as
select r.requisition_id,
    case when r.closed_from_status is not null then 'CLOSED' else r.status end as status,
    r.buyer_org_id, r.supplier_org_id, r.updated_at,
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
    end as run_state,
    r.closed_from_status, successor.requisition_id as successor_requisition_id
from public.requisitions r
left join public.negotiation_flow_runs run using (requisition_id, claim_token)
left join public.negotiation_failures failure
    on failure.requisition_id = r.requisition_id and failure.claim_token = r.claim_token
left join public.requisitions successor
    on r.closed_from_status is not null and successor.renegotiated_from_id = r.requisition_id;

create function public.negotiator_close_requisition(p_requisition_id text, p_org_id text, p_scope text)
returns jsonb language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id and (
        (p_scope = 'buyer' and buyer_org_id = p_org_id) or
        (p_scope = 'supplier' and supplier_org_id = p_org_id)
    ) for update;
    if not found then
        raise exception using errcode = 'PT404', detail = 'not_found', message = 'Requisition not found.';
    end if;

    if target.closed_from_status is null then
        if target.status not in ('SUBMITTED', 'AWAITING_SUPPLIER_QUOTE', 'QUEUED_FOR_NEGOTIATION', 'NEGOTIATING') then
            raise exception using errcode = 'PT409', detail = 'invalid_state',
                message = 'Only negotiations awaiting a quote, queued, or negotiating can be closed.';
        end if;
        -- The runner continues to use the original status and claim.
        update public.requisitions set closed_from_status = target.status
        where requisition_id = p_requisition_id;
    end if;

    return public.negotiator_get_requisition(p_requisition_id, p_org_id, p_scope);
end;
$$;

-- Both forms of a follow-up inherit the saved inputs. A review decision can also
-- replace the deciding party's mandate.
create function public.negotiator_create_successor(p_source public.requisitions, p_scope text, p_updated_mandate text)
returns text language sql set search_path = '' as $$
    insert into public.requisitions (
        buyer_org_id, supplier_org_id, buyer_mandate, buyer_opening_ask, buyer_name, supplier_name,
        max_rounds, part_number, item_specification, buyer_signatory, agreement_start_date,
        unit_weight_lb, callback_url, supplier_mandate, supplier_opening_quote, supplier_signatory,
        renegotiated_from_id, status
    ) values (
        p_source.buyer_org_id, p_source.supplier_org_id,
        coalesce(case when p_scope = 'buyer' then p_updated_mandate end, p_source.buyer_mandate),
        p_source.buyer_opening_ask, p_source.buyer_name, p_source.supplier_name,
        p_source.max_rounds, p_source.part_number, p_source.item_specification,
        p_source.buyer_signatory, p_source.agreement_start_date, p_source.unit_weight_lb, p_source.callback_url,
        coalesce(case when p_scope = 'supplier' then p_updated_mandate end, p_source.supplier_mandate),
        p_source.supplier_opening_quote, p_source.supplier_signatory, p_source.requisition_id,
        case when p_source.supplier_mandate is not null and p_source.supplier_opening_quote is not null
            then 'QUEUED_FOR_NEGOTIATION' else 'AWAITING_SUPPLIER_QUOTE' end
    ) returning requisition_id;
$$;

create function public.negotiator_restart_requisition(p_requisition_id text, p_org_id text, p_scope text)
returns jsonb language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
    child_id text;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id and (
        (p_scope = 'buyer' and buyer_org_id = p_org_id) or
        (p_scope = 'supplier' and supplier_org_id = p_org_id)
    ) for update;
    if not found then
        raise exception using errcode = 'PT404', detail = 'not_found', message = 'Requisition not found.';
    end if;
    if target.closed_from_status is null then
        raise exception using errcode = 'PT409', detail = 'invalid_state',
            message = 'Close this negotiation before starting a new attempt.';
    end if;

    select requisition_id into child_id from public.requisitions
    where renegotiated_from_id = p_requisition_id;
    if not found then
        child_id := public.negotiator_create_successor(target, p_scope, null);
    end if;
    return jsonb_build_object('requisition_id', p_requisition_id, 'status', 'CLOSED', 'new_requisition_id', child_id);
end;
$$;

create or replace function public.negotiator_claim_negotiations(p_limit integer)
returns jsonb language plpgsql set search_path = '' as $$
declare
    claims jsonb;
begin
    if p_limit is null or p_limit not between 1 and 50 then
        raise exception using errcode = 'PT400', detail = 'invalid_request',
            message = 'limit must be an integer from 1 to 50';
    end if;

    with pending as (
        select requisition_id from public.requisitions
        where status = 'QUEUED_FOR_NEGOTIATION' and closed_from_status is null
        order by created_at, requisition_id
        limit p_limit for update skip locked
    ), claimed as (
        update public.requisitions as r
        set status = 'NEGOTIATING', claim_token = gen_random_uuid(), claimed_at = now()
        from pending where r.requisition_id = pending.requisition_id
        returning r.requisition_id, r.claim_token, r.created_at, r.buyer_mandate,
            r.supplier_mandate, r.supplier_opening_quote, r.buyer_name, r.supplier_name,
            r.max_rounds, r.part_number, r.item_specification, r.buyer_signatory,
            r.supplier_signatory, r.agreement_start_date::text as agreement_start_date,
            r.unit_weight_lb
    )
    select coalesce(jsonb_agg(claimed order by created_at, requisition_id), '[]'::jsonb)
    into claims from claimed;
    return claims;
end;
$$;

create or replace function public.negotiator_submit_quote(
    p_requisition_id text, p_org_id text, p_mandate text, p_opening_quote text, p_signatory text
)
returns jsonb language plpgsql set search_path = '' as $$
begin
    update public.requisitions
    set supplier_mandate = p_mandate, supplier_opening_quote = p_opening_quote,
        supplier_signatory = p_signatory, status = 'QUEUED_FOR_NEGOTIATION'
    where requisition_id = p_requisition_id and supplier_org_id = p_org_id
      and status in ('SUBMITTED', 'AWAITING_SUPPLIER_QUOTE') and closed_from_status is null;

    if not found then
        if not exists (
            select 1 from public.requisitions
            where requisition_id = p_requisition_id and supplier_org_id = p_org_id
        ) then
            raise exception using errcode = 'PT404', detail = 'not_found',
                message = 'Requisition or document not found.';
        end if;
        raise exception using errcode = 'PT409', detail = 'conflict',
            message = 'Requisition is not awaiting a supplier quote.';
    end if;

    return public.negotiator_get_requisition(p_requisition_id, p_org_id, 'supplier');
end;
$$;

create or replace function public.negotiator_submit_decision(
    p_requisition_id text, p_org_id text, p_scope text, p_key uuid, p_fingerprint text,
    p_decision text, p_comment text, p_updated_mandate text
)
returns jsonb language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
    previous public.idempotency_keys%rowtype;
    new_status text;
    child_id text;
    response_body jsonb;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id and (
        (p_scope = 'buyer' and buyer_org_id = p_org_id) or
        (p_scope = 'supplier' and supplier_org_id = p_org_id)
    ) for update;
    if not found then
        raise exception using errcode = 'PT404', detail = 'not_found',
            message = 'Requisition or document not found.';
    end if;

    select * into previous from public.idempotency_keys
    where org_id = p_org_id and requisition_id = p_requisition_id and idempotency_key = p_key;
    if found then
        if previous.request_fingerprint is distinct from p_fingerprint then
            raise exception using errcode = 'PT409', detail = 'conflict',
                message = 'The idempotency key has already been used with a different decision.';
        end if;
        return previous.response;
    end if;
    if target.closed_from_status is not null or target.status <> 'AWAITING_HUMAN_REVIEW' then
        raise exception using errcode = 'PT409', detail = 'conflict',
            message = 'Only negotiations awaiting human review can accept a decision.';
    end if;

    if p_decision = 'renegotiate' then
        child_id := public.negotiator_create_successor(target, p_scope, p_updated_mandate);
        new_status := 'RENEGOTIATING';
    else
        new_status := case when target.outcome = 'PRELIMINARY_AGREEMENT' then 'AGREED' else 'WALKED_AWAY' end;
    end if;

    response_body := jsonb_build_object('requisition_id', p_requisition_id, 'status', new_status);
    if child_id is not null then
        response_body := response_body || jsonb_build_object('new_requisition_id', child_id);
    end if;
    update public.requisitions
    set status = new_status, decision_comment = p_comment, decision_org_id = p_org_id, decided_at = now()
    where requisition_id = p_requisition_id;

    insert into public.idempotency_keys (org_id, requisition_id, idempotency_key, request_fingerprint, response)
    values (p_org_id, p_requisition_id, p_key, p_fingerprint, response_body);
    return response_body;
end;
$$;

revoke execute on function public.negotiator_close_requisition(text, text, text),
    public.negotiator_create_successor(public.requisitions, text, text),
    public.negotiator_restart_requisition(text, text, text) from public, anon, authenticated;
grant execute on function public.negotiator_close_requisition(text, text, text),
    public.negotiator_create_successor(public.requisitions, text, text),
    public.negotiator_restart_requisition(text, text, text) to service_role;

notify pgrst, 'reload schema';

commit;
