begin;
-- One organization identity, with an independent registration receipt/client per role.
-- oauth_clients.scope remains the sole authority; clients cannot acquire both roles.
create table public.negotiator_organizations (
  org_id uuid primary key,
  org_code text not null unique check(org_code ~ '^[A-Z0-9-]{2,24}$'),
  name text not null,
  created_at timestamptz not null default now()
);
create table public.negotiator_organization_clients (
  org_id uuid not null references public.negotiator_organizations(org_id),
  scope text not null check(scope in ('buyer','supplier')),
  request_id uuid not null unique,
  client_id text not null unique references public.oauth_clients(client_id),
  created_at timestamptz not null default now(),
  primary key(org_id,scope)
);
alter table public.negotiator_organizations enable row level security;
alter table public.negotiator_organization_clients enable row level security;
grant select,insert on public.negotiator_organizations,public.negotiator_organization_clients to service_role;
create function public.negotiator_register_organization(
  p_org_id uuid,p_org_code text,p_name text,p_request_id uuid,p_scope text,p_client_id text,p_secret_hash text
) returns jsonb language plpgsql set search_path = '' as $$
declare organization public.negotiator_organizations; receipt public.negotiator_organization_clients; result jsonb;
begin
  if p_scope is null or p_scope not in ('buyer','supplier') then
    raise sqlstate 'PT400' using message='Select Buyer or Supplier scope.',detail='invalid_request';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_org_id::text,0));
  select * into organization from public.negotiator_organizations where org_id=p_org_id;
  if organization.org_id is null then
    insert into public.negotiator_organizations(org_id,org_code,name) values(p_org_id,p_org_code,p_name);
  elsif organization.org_code<>p_org_code then
    raise sqlstate 'PT409' using message='Organization ID and code do not match the existing registration.',detail='conflict';
  end if;
  select * into receipt from public.negotiator_organization_clients where org_id=p_org_id and scope=p_scope;
  if receipt.org_id is not null then
    if receipt.request_id<>p_request_id then
      raise sqlstate 'PT409' using message='This role already has a registration. Recover its existing receipt.',detail='conflict';
    end if;
    select public.negotiator_oauth_client(receipt.client_id,true) into result;
    if result is null or result->>'org_id'<>p_org_id::text or result->>'scope'<>p_scope then
      raise sqlstate 'PT409' using message='Organization role credential is revoked or inconsistent.',detail='conflict';
    end if;
    return result;
  end if;
  insert into public.oauth_clients(client_id,org_id,scope,secret_hash)
    values(p_client_id,p_org_id::text,p_scope,p_secret_hash);
  insert into public.negotiator_organization_clients(org_id,scope,request_id,client_id)
    values(p_org_id,p_scope,p_request_id,p_client_id);
  return public.negotiator_oauth_client(p_client_id,true);
exception when unique_violation then
  raise sqlstate 'PT409' using message='Organization code or registration receipt is already in use.',detail='conflict';
end; $$;
revoke all on public.negotiator_organizations,public.negotiator_organization_clients from public,anon,authenticated;
revoke execute on function public.negotiator_register_organization(uuid,text,text,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.negotiator_register_organization(uuid,text,text,uuid,text,text,text) to service_role;
commit;
