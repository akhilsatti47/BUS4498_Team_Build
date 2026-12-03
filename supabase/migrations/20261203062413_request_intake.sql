create table public.requests (
  id uuid primary key,
  requester_id uuid not null references auth.users(id) on delete restrict,
  contact_destination text not null,
  team_a text not null,
  team_b text not null,
  game_date date,
  research_question text not null,
  analysis_category text not null,
  status text not null check (status in ('validated', 'correction_required', 'validation_failed', 'held', 'researching', 'pending_review', 'approved', 'rejected', 'closed')),
  current_revision integer not null check (current_revision > 0),
  correction_feedback jsonb not null default '[]'::jsonb,
  validation_result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint requests_validated_fields check (
    status <> 'validated' or
    (game_date is not null
      and analysis_category in ('game_winner', 'spread', 'game_total')
      and team_a <> team_b
      and length(trim(contact_destination)) > 0
      and length(trim(research_question)) > 0)
  )
);

create table public.request_versions (
  request_id uuid not null references public.requests(id) on delete restrict,
  revision_no integer not null check (revision_no > 0),
  requester_id uuid not null references auth.users(id) on delete restrict,
  submitted_fields jsonb not null,
  validation_result jsonb not null,
  submitted_at timestamptz not null default now(),
  primary key (request_id, revision_no)
);

create table public.validation_exceptions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null,
  requester_id uuid not null references auth.users(id) on delete restrict,
  error_code text not null,
  details text not null,
  attempt_count integer not null default 1 check (attempt_count > 0),
  request_fields jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  resolved_at timestamptz, constraint validation_exceptions_one_per_request unique (request_id)
);

create table public.agent_settings (
  setting_key text primary key check (setting_key in ('paused', 'max_research_seconds', 'max_tool_calls')),
  setting_value jsonb not null,
  change_reason text not null default 'Initial plan value',
  changed_by uuid references auth.users(id) on delete restrict,
  updated_at timestamptz not null default now()
);

insert into public.agent_settings (setting_key, setting_value, change_reason)
values
  ('paused', 'false'::jsonb, 'Initial state; signed-in reviewer pause controls are added in the review group.'),
  ('max_research_seconds', '180'::jsonb, 'Plan limit from permissions-plan.md.'),
  ('max_tool_calls', '8'::jsonb, 'Plan limit from permissions-plan.md.');

alter table public.requests enable row level security;
alter table public.request_versions enable row level security;
alter table public.validation_exceptions enable row level security;
alter table public.agent_settings enable row level security;

revoke all on table public.requests from anon, authenticated;
revoke all on table public.request_versions from anon, authenticated;
revoke all on table public.validation_exceptions from anon, authenticated;
revoke all on table public.agent_settings from anon, authenticated;

grant select on table public.requests to authenticated;
grant select on table public.request_versions to authenticated;

create policy requests_read_own
on public.requests for select to authenticated
using (requester_id = (select auth.uid()));

create policy request_versions_read_own
on public.request_versions for select to authenticated
using (
  requester_id = (select auth.uid())
  and exists (
    select 1 from public.requests r
    where r.id = request_versions.request_id
      and r.requester_id = (select auth.uid())
  )
);

create or replace function public.submit_research_request(
  p_request_id uuid,
  p_revision integer,
  p_requester_id uuid,
  p_fields jsonb,
  p_validation jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_request public.requests%rowtype;
  v_existing jsonb;
  v_result jsonb;
  v_game_date date;
begin
  if p_request_id is null or p_requester_id is null or p_revision is null or p_revision < 1 then
    raise exception 'invalid_request_identity' using errcode = '22023';
  end if;

  if coalesce((p_validation->'checked'->>'valid_calendar_date')::boolean, false) then
    v_game_date := (p_fields->>'game_date')::date;
  else
    v_game_date := null;
  end if;

  v_result := p_validation || jsonb_build_object('request_id', p_request_id, 'revision_no', p_revision);

  select * into v_request
  from public.requests
  where id = p_request_id
  for update;

  if found then
    if v_request.requester_id <> p_requester_id then
      raise exception 'request_not_found' using errcode = 'P0002';
    end if;

    if p_revision = v_request.current_revision then
      select validation_result into v_existing
      from public.request_versions
      where request_id = p_request_id and revision_no = p_revision;
      if found then return v_existing; end if;
      raise exception 'request_revision_incomplete' using errcode = 'P0001';
    end if;

    if p_revision <> v_request.current_revision + 1 or v_request.status <> 'correction_required' then
      raise exception 'correction_not_available' using errcode = 'P0001';
    end if;

    update public.requests
    set contact_destination = coalesce(p_fields->>'contact_destination', ''),
        team_a = coalesce(p_fields->>'team_a', ''),
        team_b = coalesce(p_fields->>'team_b', ''),
        game_date = v_game_date,
        research_question = coalesce(p_fields->>'research_question', ''),
        analysis_category = coalesce(p_fields->>'analysis_category', ''),
        status = p_validation->>'status',
        current_revision = p_revision,
        correction_feedback = coalesce(p_validation->'reasons', '[]'::jsonb),
        validation_result = v_result,
        updated_at = now()
    where id = p_request_id;
  else
    if p_revision <> 1 then
      raise exception 'first_revision_must_be_one' using errcode = '22023';
    end if;

    insert into public.requests (
      id, requester_id, contact_destination, team_a, team_b, game_date,
      research_question, analysis_category, status, current_revision,
      correction_feedback, validation_result
    ) values (
      p_request_id, p_requester_id, coalesce(p_fields->>'contact_destination', ''),
      coalesce(p_fields->>'team_a', ''), coalesce(p_fields->>'team_b', ''),
      v_game_date, coalesce(p_fields->>'research_question', ''),
      coalesce(p_fields->>'analysis_category', ''), p_validation->>'status', p_revision,
      coalesce(p_validation->'reasons', '[]'::jsonb), v_result
    );
  end if;

  insert into public.request_versions (
    request_id, revision_no, requester_id, submitted_fields, validation_result
  ) values (
    p_request_id, p_revision, p_requester_id, p_fields, v_result
  );

  return v_result;
end;
$$;

revoke all on function public.submit_research_request(uuid, integer, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.submit_research_request(uuid, integer, uuid, jsonb, jsonb) to service_role;