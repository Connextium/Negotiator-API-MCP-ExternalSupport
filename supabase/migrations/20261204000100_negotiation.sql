create table public.requisitions (
    requisition_id text primary key default ('req_' || gen_random_uuid()::text),
    buyer_org_id text not null,
    supplier_org_id text not null,
    buyer_mandate text not null,
    buyer_opening_ask text,
    buyer_name text not null default 'Buyer',
    supplier_name text not null default 'Supplier',
    max_rounds integer not null default 6 check (max_rounds between 1 and 10),
    part_number text,
    item_specification text,
    buyer_signatory text,
    supplier_signatory text,
    agreement_start_date date,
    unit_weight_lb double precision,
    callback_url text,
    supplier_mandate text,
    supplier_opening_quote text,
    status text not null default 'SUBMITTED' check (status in (
        'SUBMITTED', 'AWAITING_SUPPLIER_QUOTE', 'QUEUED_FOR_NEGOTIATION',
        'NEGOTIATING', 'AWAITING_HUMAN_REVIEW', 'AGREED', 'WALKED_AWAY',
        'RENEGOTIATING'
    )),
    claim_token uuid,
    claimed_at timestamptz,
    outcome text check (outcome in ('PRELIMINARY_AGREEMENT', 'ESCALATION_REQUIRED')),
    final_terms text,
    escalation_reason text,
    rounds_used integer check (rounds_used between 0 and max_rounds),
    buyer_brief_path text,
    supplier_brief_path text,
    draft_agreement_path text,
    completion_fingerprint text,
    renegotiated_from_id text unique references public.requisitions (requisition_id),
    decision_comment text,
    decision_org_id text,
    decided_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint requisitions_quote_required check (
        status in ('SUBMITTED', 'AWAITING_SUPPLIER_QUOTE')
        or (supplier_mandate is not null and supplier_opening_quote is not null)
    ),
    constraint requisitions_claim_required check (
        status <> 'NEGOTIATING' or (claim_token is not null and claimed_at is not null)
    ),
    constraint requisitions_result_required check (
        status not in ('AWAITING_HUMAN_REVIEW', 'AGREED', 'WALKED_AWAY', 'RENEGOTIATING')
        or (outcome is not null and rounds_used is not null
            and buyer_brief_path is not null and supplier_brief_path is not null
            and draft_agreement_path is not null)
    ),
    constraint requisitions_decision_matches_outcome check (
        (status <> 'AGREED' or outcome = 'PRELIMINARY_AGREEMENT')
        and (status <> 'WALKED_AWAY' or outcome = 'ESCALATION_REQUIRED')
    )
);

create index requisitions_buyer_visible
    on public.requisitions (buyer_org_id, updated_at desc, requisition_id);
create index requisitions_supplier_visible
    on public.requisitions (supplier_org_id, updated_at desc, requisition_id);
create index requisitions_pending
    on public.requisitions (created_at, requisition_id)
    where status = 'QUEUED_FOR_NEGOTIATION';

create function public.set_requisition_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
    new.updated_at = statement_timestamp();
    return new;
end;
$$;

create trigger set_requisition_updated_at before update on public.requisitions
    for each row execute function public.set_requisition_updated_at();

create table public.idempotency_keys (
    org_id text not null,
    requisition_id text not null references public.requisitions (requisition_id),
    idempotency_key uuid not null,
    request_fingerprint text not null,
    response jsonb not null,
    created_at timestamptz not null default now(),
    primary key (org_id, requisition_id, idempotency_key)
);

create table public.oauth_clients (
    client_id text primary key,
    org_id text not null,
    scope text not null check (scope in ('buyer', 'supplier')),
    secret_hash text not null,
    disabled_at timestamptz,
    created_at timestamptz not null default now()
);

create table public.webhook_outbox (
    id bigint generated always as identity primary key,
    requisition_id text not null references public.requisitions (requisition_id),
    callback_url text not null,
    event text not null check (event in (
        'negotiation.quote_received', 'negotiation.completed',
        'negotiation.renegotiation_started'
    )),
    data jsonb not null,
    attempts integer not null default 0 check (attempts >= 0),
    next_attempt_at timestamptz not null default now(),
    lease_token uuid,
    lease_expires_at timestamptz,
    delivered_at timestamptz,
    failed_at timestamptz,
    created_at timestamptz not null default now(),
    unique (requisition_id, event)
);

create index webhook_outbox_pending on public.webhook_outbox (next_attempt_at, id)
    where delivered_at is null and failed_at is null;
create index webhook_outbox_requisition_pending on public.webhook_outbox (requisition_id, id)
    where delivered_at is null and failed_at is null;

alter table public.requisitions enable row level security;
alter table public.idempotency_keys enable row level security;
alter table public.oauth_clients enable row level security;
alter table public.webhook_outbox enable row level security;

revoke all on table public.requisitions, public.idempotency_keys,
    public.oauth_clients, public.webhook_outbox from public, anon, authenticated;
revoke all on sequence public.webhook_outbox_id_seq from public, anon, authenticated;
revoke execute on function public.set_requisition_updated_at() from public, anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
    'negotiations', 'negotiations', false, 6291456,
    array['application/vnd.openxmlformats-officedocument.wordprocessingml.document']
);
