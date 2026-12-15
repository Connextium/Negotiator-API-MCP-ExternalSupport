begin;

-- Earlier registrations did not record an environment. Their original receipt
-- can bind them to a named environment when the gateway retries that request.
alter table public.negotiator_organization_clients
  drop constraint negotiator_organization_clients_org_id_fkey;

alter table public.negotiator_organizations
  add column environment text not null default 'legacy'
    check (environment in ('legacy', 'production', 'staging')),
  drop constraint negotiator_organizations_pkey,
  drop constraint negotiator_organizations_org_code_key,
  add primary key (org_id, environment),
  add unique (environment, org_code);

alter table public.negotiator_organization_clients
  add column environment text not null default 'legacy',
  drop constraint negotiator_organization_clients_pkey,
  add primary key (org_id, environment, scope),
  add foreign key (org_id, environment) references public.negotiator_organizations (org_id, environment);

grant update (environment) on public.negotiator_organization_clients to service_role;

drop function public.negotiator_register_organization(uuid, text, text, uuid, text, text, text);

create function public.negotiator_register_organization(
  p_org_id uuid, p_org_code text, p_name text, p_request_id uuid, p_scope text,
  p_client_id text, p_secret_hash text, p_environment text default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
  registration_environment text := coalesce(p_environment, 'legacy');
  organization public.negotiator_organizations;
  receipt public.negotiator_organization_clients;
  credential jsonb;
begin
  if p_scope is null or p_scope not in ('buyer', 'supplier') then
    raise sqlstate 'PT400' using message = 'Select Buyer or Supplier scope.', detail = 'invalid_request';
  end if;
  if p_environment is not null and p_environment not in ('production', 'staging') then
    raise sqlstate 'PT400' using message = 'Select the production or staging environment.', detail = 'invalid_request';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_org_id::text, 0));
  select * into receipt from public.negotiator_organization_clients where request_id = p_request_id;
  if found then
    if receipt.org_id <> p_org_id or receipt.scope <> p_scope or
      (p_environment is not null and receipt.environment not in ('legacy', p_environment)) then
      raise sqlstate 'PT409' using message = 'The registration receipt belongs to a different organization, role, or environment.', detail = 'conflict';
    end if;
    if not exists (
      select 1 from public.negotiator_organizations
      where org_id = p_org_id and environment = receipt.environment and org_code = p_org_code
    ) then
      raise sqlstate 'PT409' using message = 'Organization ID and code do not match the existing registration.', detail = 'conflict';
    end if;
    credential := public.negotiator_oauth_client(receipt.client_id, true);
    if credential is null or credential->>'org_id' <> p_org_id::text or credential->>'scope' <> p_scope then
      raise sqlstate 'PT409' using message = 'Organization role credential is revoked or inconsistent.', detail = 'conflict';
    end if;
    if p_environment is null or receipt.environment = registration_environment then
      return credential;
    end if;
  end if;

  select * into organization from public.negotiator_organizations
  where org_id = p_org_id and environment = registration_environment;
  if not found then
    insert into public.negotiator_organizations (org_id, environment, org_code, name)
    values (p_org_id, registration_environment, p_org_code, p_name);
  elsif organization.org_code <> p_org_code then
    raise sqlstate 'PT409' using message = 'Organization ID and code do not match the existing registration.', detail = 'conflict';
  end if;
  if exists (
    select 1 from public.negotiator_organization_clients
    where org_id = p_org_id and scope = p_scope
      and (p_environment is null or environment = registration_environment)
  ) then
    raise sqlstate 'PT409' using message = 'This role already has a registration in this environment. Recover its existing receipt.', detail = 'conflict';
  end if;

  if receipt.request_id is not null then
    update public.negotiator_organization_clients set environment = registration_environment
    where request_id = p_request_id;
    return credential;
  end if;

  insert into public.oauth_clients (client_id, org_id, scope, secret_hash)
  values (p_client_id, p_org_id::text, p_scope, p_secret_hash);
  insert into public.negotiator_organization_clients (org_id, environment, scope, request_id, client_id)
  values (p_org_id, registration_environment, p_scope, p_request_id, p_client_id);
  return public.negotiator_oauth_client(p_client_id, true);
exception when unique_violation then
  raise sqlstate 'PT409' using message = 'Organization code or registration receipt is already in use.', detail = 'conflict';
end;
$$;

revoke execute on function public.negotiator_register_organization(uuid, text, text, uuid, text, text, text, text)
from public, anon, authenticated;
grant execute on function public.negotiator_register_organization(uuid, text, text, uuid, text, text, text, text)
to service_role;

notify pgrst, 'reload schema';
commit;
