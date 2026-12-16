begin;

create index negotiation_flow_runs_by_id on public.negotiation_flow_runs (flow_run_id);

create or replace function public.negotiator_bind_flow_run(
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
        return binding;
    end if;

    -- Serialize the first binding of a run ID across claims.
    perform pg_advisory_xact_lock(hashtextextended(p_flow_run_id collate "C", 0));
    if exists (
        select 1 from public.negotiation_flow_runs where flow_run_id = p_flow_run_id collate "C"
    ) then
        raise exception using errcode = 'PT409', detail = 'RUN_ID_CONFLICT',
            message = 'This Quick flow run ID is already registered for another claim.';
    end if;

    if p_record then
        insert into public.negotiation_flow_runs (requisition_id, claim_token, flow_run_id, flow_run_started_at)
        values (p_requisition_id, p_claim_token, p_flow_run_id, p_started_at)
        returning * into binding;
    end if;
    return binding;
end;
$$;

commit;
