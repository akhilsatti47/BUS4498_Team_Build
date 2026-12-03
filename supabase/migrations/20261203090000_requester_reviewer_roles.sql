-- BetBrief has two site roles: requesters and assigned reviewers.
-- Keep the legacy assigned_coordinator_id column for existing database compatibility,
-- but remove every coordinator-based access path.

drop policy if exists requests_read_owner_or_team on public.requests;
create policy requests_read_owner_or_team
on public.requests for select to authenticated
using (
  requester_id = (select auth.uid())
  or (
    coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
    and (assigned_reviewer_id is null or assigned_reviewer_id = (select auth.uid()))
  )
);

drop policy if exists request_versions_read_owner_or_team on public.request_versions;
create policy request_versions_read_owner_or_team
on public.request_versions for select to authenticated
using (
  requester_id = (select auth.uid())
  or exists (
    select 1 from public.requests r
    where r.id = request_versions.request_id
      and r.assigned_reviewer_id = (select auth.uid())
      and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
  )
);

drop policy if exists research_runs_read_team on public.research_runs;
create policy research_runs_read_team
on public.research_runs for select to authenticated
using (
  exists (
    select 1 from public.requests r
    where r.id = research_runs.request_id
      and r.assigned_reviewer_id = (select auth.uid())
      and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
  )
);

drop policy if exists research_evidence_read_team on public.research_evidence;
create policy research_evidence_read_team
on public.research_evidence for select to authenticated
using (
  exists (
    select 1 from public.requests r
    where r.id = research_evidence.request_id
      and r.assigned_reviewer_id = (select auth.uid())
      and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
  )
);
