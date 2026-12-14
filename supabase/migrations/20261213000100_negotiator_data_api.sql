begin;

grant select, insert on public.oauth_clients, public.idempotency_keys to service_role;
grant select, insert, update on public.requisitions, public.webhook_outbox to service_role;
grant usage on sequence public.webhook_outbox_id_seq to service_role;

create function public.negotiator_oauth_client(p_client_id text, p_include_secret boolean default false)
returns jsonb language sql stable set search_path = '' as $$
    select jsonb_build_object(
        'client_id', client_id, 'org_id', org_id, 'scope', scope,
        'secret_hash', case when p_include_secret then secret_hash end
    )
    from public.oauth_clients
    where client_id = p_client_id and disabled_at is null;
$$;

create function public.negotiator_create_oauth_client(
    p_client_id text, p_org_id text, p_scope text, p_secret_hash text
)
returns void language sql set search_path = '' as $$
    insert into public.oauth_clients (client_id, org_id, scope, secret_hash)
    values (p_client_id, p_org_id, p_scope, p_secret_hash);
$$;

create function public.negotiator_create_requisition(p_input jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
    submitted record;
begin
    insert into public.requisitions (
        buyer_org_id, supplier_org_id, buyer_mandate, buyer_opening_ask, buyer_name, supplier_name,
        max_rounds, part_number, item_specification, buyer_signatory, agreement_start_date,
        unit_weight_lb, callback_url
    )
    select buyer_org_id, supplier_org_id, buyer_mandate, buyer_opening_ask, buyer_name, supplier_name,
        max_rounds, part_number, item_specification, buyer_signatory, agreement_start_date,
        unit_weight_lb, callback_url
    from jsonb_to_record(p_input) as input (
        buyer_org_id text, supplier_org_id text, buyer_mandate text, buyer_opening_ask text,
        buyer_name text, supplier_name text, max_rounds integer, part_number text,
        item_specification text, buyer_signatory text, agreement_start_date date,
        unit_weight_lb double precision, callback_url text
    )
    returning requisition_id, status, created_at into submitted;

    update public.requisitions set status = 'AWAITING_SUPPLIER_QUOTE'
    where requisition_id = submitted.requisition_id;
    return to_jsonb(submitted);
end;
$$;

create function public.negotiator_get_requisition(p_requisition_id text, p_org_id text, p_scope text)
returns jsonb language sql stable set search_path = '' as $$
    select to_jsonb(result) from (
        select requisition_id, status, buyer_org_id, supplier_org_id, updated_at,
            buyer_opening_ask, outcome, final_terms, escalation_reason, rounds_used,
            buyer_brief_path, supplier_brief_path, draft_agreement_path, renegotiated_from_id
        from public.requisitions
        where requisition_id = p_requisition_id and (
            (p_scope = 'buyer' and buyer_org_id = p_org_id) or
            (p_scope = 'supplier' and supplier_org_id = p_org_id)
        )
    ) as result;
$$;

create function public.negotiator_list_requisitions(p_org_id text, p_scope text, p_status text)
returns jsonb language sql stable set search_path = '' as $$
    select coalesce(jsonb_agg(summary order by summary.updated_at desc, summary.requisition_id), '[]'::jsonb)
    from (
        select requisition_id, status, buyer_org_id, supplier_org_id, updated_at
        from public.requisitions
        where ((p_scope = 'buyer' and buyer_org_id = p_org_id) or
               (p_scope = 'supplier' and supplier_org_id = p_org_id))
          and (p_status is null or status = p_status)
    ) as summary;
$$;

create function public.negotiator_submit_quote(
    p_requisition_id text, p_org_id text, p_mandate text, p_opening_quote text, p_signatory text
)
returns jsonb language plpgsql set search_path = '' as $$
begin
    update public.requisitions
    set supplier_mandate = p_mandate, supplier_opening_quote = p_opening_quote,
        supplier_signatory = p_signatory, status = 'QUEUED_FOR_NEGOTIATION'
    where requisition_id = p_requisition_id and supplier_org_id = p_org_id
      and status in ('SUBMITTED', 'AWAITING_SUPPLIER_QUOTE');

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

create function public.negotiator_submit_decision(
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
    if target.status <> 'AWAITING_HUMAN_REVIEW' then
        raise exception using errcode = 'PT409', detail = 'conflict',
            message = 'Requisition is not awaiting human review.';
    end if;

    if p_decision = 'renegotiate' then
        insert into public.requisitions (
            buyer_org_id, supplier_org_id, buyer_mandate, buyer_opening_ask, buyer_name, supplier_name,
            max_rounds, part_number, item_specification, buyer_signatory, agreement_start_date,
            unit_weight_lb, callback_url, supplier_mandate, supplier_opening_quote, supplier_signatory,
            renegotiated_from_id, status
        ) values (
            target.buyer_org_id, target.supplier_org_id,
            case when p_scope = 'buyer' then p_updated_mandate else target.buyer_mandate end,
            target.buyer_opening_ask, target.buyer_name, target.supplier_name,
            target.max_rounds, target.part_number, target.item_specification, target.buyer_signatory,
            target.agreement_start_date, target.unit_weight_lb, target.callback_url,
            case when p_scope = 'supplier' then p_updated_mandate else target.supplier_mandate end,
            target.supplier_opening_quote, target.supplier_signatory, p_requisition_id, 'QUEUED_FOR_NEGOTIATION'
        ) returning requisition_id into child_id;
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

create function public.negotiator_claim_negotiations(p_limit integer)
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
        where status = 'QUEUED_FOR_NEGOTIATION'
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

create function public.negotiator_complete_requisition(
    p_requisition_id text, p_claim_token uuid, p_fingerprint text, p_outcome text,
    p_final_terms text, p_escalation_reason text, p_rounds_used integer, p_document_paths text[]
)
returns text language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id for update;
    if not found then
        raise exception using errcode = 'PT404', detail = 'not_found', message = 'Requisition not found';
    end if;
    if target.claim_token is distinct from p_claim_token then
        raise exception using errcode = 'PT409', detail = 'invalid_claim',
            message = 'The claim does not match this requisition';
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
    -- A null path array validates the claim before Storage uploads start.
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

create function public.negotiator_record_failure(p_requisition_id text, p_claim_token uuid, p_error text)
returns text language plpgsql set search_path = '' as $$
declare
    target public.requisitions%rowtype;
    previous_error text;
begin
    select * into target from public.requisitions
    where requisition_id = p_requisition_id for update;
    if not found then
        raise exception using errcode = 'PT404', detail = 'not_found', message = 'Requisition not found';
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

create function public.negotiator_claim_webhook()
returns jsonb language sql set search_path = '' as $$
    with candidate as (
        select e.id from public.webhook_outbox as e
        where e.delivered_at is null and e.failed_at is null
          and e.next_attempt_at <= now()
          and (e.lease_expires_at is null or e.lease_expires_at <= now())
          and not exists (
              select 1 from public.webhook_outbox as earlier
              where earlier.requisition_id = e.requisition_id and earlier.id < e.id
                and earlier.delivered_at is null and earlier.failed_at is null
          )
        order by e.next_attempt_at, e.id
        limit 1 for update of e skip locked
    ), leased as (
        update public.webhook_outbox as e
        set lease_token = gen_random_uuid(), lease_expires_at = now() + interval '30 seconds'
        from candidate where e.id = candidate.id
        returning e.id, e.lease_token, e.requisition_id, e.callback_url, e.event, e.data, e.attempts
    )
    select to_jsonb(delivery) from (
        select leased.id::text as id, leased.lease_token, leased.requisition_id, leased.callback_url,
            leased.event, leased.data, leased.attempts, r.buyer_org_id
        from leased join public.requisitions as r using (requisition_id)
    ) as delivery;
$$;

create function public.negotiator_record_webhook(
    p_id bigint, p_lease_token uuid, p_attempts integer, p_delivered boolean,
    p_failed boolean, p_backoff_seconds integer
)
returns void language sql set search_path = '' as $$
    update public.webhook_outbox
    set attempts = p_attempts, lease_token = null, lease_expires_at = null,
        delivered_at = case when p_delivered then now() end,
        failed_at = case when p_failed then now() end,
        next_attempt_at = now() + p_backoff_seconds * interval '1 second'
    where id = p_id and lease_token = p_lease_token;
$$;

revoke execute on function
    public.negotiator_oauth_client(text, boolean),
    public.negotiator_create_oauth_client(text, text, text, text),
    public.negotiator_create_requisition(jsonb),
    public.negotiator_get_requisition(text, text, text),
    public.negotiator_list_requisitions(text, text, text),
    public.negotiator_submit_quote(text, text, text, text, text),
    public.negotiator_submit_decision(text, text, text, uuid, text, text, text, text),
    public.negotiator_claim_negotiations(integer),
    public.negotiator_complete_requisition(text, uuid, text, text, text, text, integer, text[]),
    public.negotiator_record_failure(text, uuid, text),
    public.negotiator_claim_webhook(),
    public.negotiator_record_webhook(bigint, uuid, integer, boolean, boolean, integer)
from public, anon, authenticated;

grant execute on function
    public.negotiator_oauth_client(text, boolean),
    public.negotiator_create_oauth_client(text, text, text, text),
    public.negotiator_create_requisition(jsonb),
    public.negotiator_get_requisition(text, text, text),
    public.negotiator_list_requisitions(text, text, text),
    public.negotiator_submit_quote(text, text, text, text, text),
    public.negotiator_submit_decision(text, text, text, uuid, text, text, text, text),
    public.negotiator_claim_negotiations(integer),
    public.negotiator_complete_requisition(text, uuid, text, text, text, text, integer, text[]),
    public.negotiator_record_failure(text, uuid, text),
    public.negotiator_claim_webhook(),
    public.negotiator_record_webhook(bigint, uuid, integer, boolean, boolean, integer)
to service_role;

notify pgrst, 'reload schema';

commit;
