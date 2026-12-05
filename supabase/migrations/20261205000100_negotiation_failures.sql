create table public.negotiation_failures (
    requisition_id text not null references public.requisitions (requisition_id) on delete cascade,
    claim_token uuid not null,
    error text,
    created_at timestamptz not null default now(),
    primary key (requisition_id, claim_token)
);

alter table public.negotiation_failures enable row level security;

revoke all on table public.negotiation_failures from public, anon, authenticated, service_role;
grant select, insert on table public.negotiation_failures to service_role;
