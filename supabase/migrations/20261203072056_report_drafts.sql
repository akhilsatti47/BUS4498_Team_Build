create table public.report_drafts (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete cascade,
  requester_id uuid not null references auth.users(id) on delete cascade,
  research_pass integer not null default 1 check (research_pass > 0),
  draft_version integer not null default 1 check (draft_version > 0),
  status text not null check (status in ('pending_review', 'draft_failed', 'approved', 'rejected')),
  content_markdown text,
  exception_details jsonb not null default '{}'::jsonb,
  model text,
  input_tokens integer,
  output_tokens integer,
  created_at timestamptz not null default now(),
  unique (request_id, research_pass, draft_version),
  check ((status = 'draft_failed' and content_markdown is null) or (status <> 'draft_failed' and content_markdown is not null))
);

alter table public.report_drafts enable row level security;
revoke all on public.report_drafts from anon, authenticated;
grant all on public.report_drafts to service_role;

create index report_drafts_request_idx on public.report_drafts(request_id, research_pass, draft_version desc);

drop policy requests_read_own on public.requests;
create policy requests_read_owner_or_team
on public.requests for select to authenticated
using (
  requester_id = (select auth.uid())
  or coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') in ('coordinator', 'reviewer')
);

drop policy request_versions_read_own on public.request_versions;
create policy request_versions_read_owner_or_team
on public.request_versions for select to authenticated
using (
  requester_id = (select auth.uid())
  or coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') in ('coordinator', 'reviewer')
);

drop policy research_runs_read_own on public.research_runs;
create policy research_runs_read_team
on public.research_runs for select to authenticated
using (coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') in ('coordinator', 'reviewer'));

drop policy research_evidence_read_own on public.research_evidence;
create policy research_evidence_read_team
on public.research_evidence for select to authenticated
using (coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') in ('coordinator', 'reviewer'));
