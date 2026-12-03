create table public.research_runs (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete restrict,
  requester_id uuid not null references auth.users(id) on delete restrict,
  pass_no integer not null check (pass_no in (1, 2)),
  status text not null check (status in ('researching', 'completed', 'held', 'failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  elapsed_ms integer,
  tool_calls integer not null default 0 check (tool_calls between 0 and 8),
  settings_checked jsonb not null default '{}'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  constraint research_runs_one_pass unique (request_id, pass_no)
);

alter table public.requests drop constraint requests_status_check;
alter table public.requests add constraint requests_status_check
check (status in ('validated', 'correction_required', 'validation_failed', 'held', 'researching', 'evidence_ready', 'pending_review', 'approved', 'rejected', 'closed'));

create table public.research_evidence (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.research_runs(id) on delete restrict,
  request_id uuid not null references public.requests(id) on delete restrict,
  requester_id uuid not null references auth.users(id) on delete restrict,
  evidence_key text not null,
  source_name text not null check (source_name in ('nflverse', 'sleeper', 'the_odds_api', 'weather_gov')),
  source_url text not null,
  fetched_at timestamptz not null,
  provider_updated_at timestamptz,
  result_status text not null check (result_status in ('available', 'unavailable', 'not_applicable', 'unverified')),
  content jsonb not null default '{}'::jsonb,
  limitation text,
  created_at timestamptz not null default now(),
  constraint research_evidence_once_per_source unique (run_id, evidence_key)
);

create table public.research_source_cache (
  cache_key text primary key,
  source_name text not null check (source_name in ('nflverse', 'sleeper')),
  source_url text not null,
  storage_path text not null unique,
  etag text,
  provider_updated_at timestamptz,
  fetched_at timestamptz not null,
  content_type text not null,
  byte_length bigint not null check (byte_length >= 0),
  sha256 text not null
);

create table public.odds_monthly_usage (
  month_start date primary key,
  reserved_calls integer not null default 0 check (reserved_calls between 0 and 500),
  last_provider_remaining integer check (last_provider_remaining >= 0),
  updated_at timestamptz not null default now()
);

create or replace function public.reserve_betbrief_odds_call()
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_month date := date_trunc('month', now())::date;
  v_count integer;
begin
  insert into public.odds_monthly_usage (month_start, reserved_calls)
  values (v_month, 1)
  on conflict (month_start) do update
    set reserved_calls = public.odds_monthly_usage.reserved_calls + 1,
        updated_at = now()
    where public.odds_monthly_usage.reserved_calls < 500
  returning reserved_calls into v_count;
  return v_count is not null;
end;
$$;

revoke all on function public.reserve_betbrief_odds_call() from public, anon, authenticated;
grant execute on function public.reserve_betbrief_odds_call() to service_role;

alter table public.research_runs enable row level security;
alter table public.research_evidence enable row level security;
alter table public.research_source_cache enable row level security;
alter table public.odds_monthly_usage enable row level security;

revoke all on table public.research_runs from anon, authenticated;
revoke all on table public.research_evidence from anon, authenticated;
revoke all on table public.research_source_cache from anon, authenticated;
revoke all on table public.odds_monthly_usage from anon, authenticated;

grant select on table public.research_runs to authenticated;
grant select on table public.research_evidence to authenticated;

create policy research_runs_read_own
on public.research_runs for select to authenticated
using (requester_id = (select auth.uid()));

create policy research_evidence_read_own
on public.research_evidence for select to authenticated
using (
  requester_id = (select auth.uid())
  and exists (
    select 1 from public.requests r
    where r.id = research_evidence.request_id
      and r.requester_id = (select auth.uid())
  )
);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('betbrief-research-cache', 'betbrief-research-cache', false, 20971520, array['application/json', 'text/csv'])
on conflict (id) do update
set public = false, file_size_limit = 20971520, allowed_mime_types = excluded.allowed_mime_types;

