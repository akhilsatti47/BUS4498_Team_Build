drop policy if exists lessons_reviewer_read on public.lessons;
create policy lessons_reviewer_read on public.lessons for select to authenticated
  using ((select auth.jwt()->'app_metadata'->>'betbrief_role') = 'reviewer');
drop policy if exists lessons_reviewer_toggle on public.lessons;
create policy lessons_reviewer_toggle on public.lessons for update to authenticated
  using ((select auth.jwt()->'app_metadata'->>'betbrief_role') = 'reviewer')
  with check ((select auth.jwt()->'app_metadata'->>'betbrief_role') = 'reviewer');
drop policy if exists mistake_reports_reviewer_read on public.mistake_reports;
create policy mistake_reports_reviewer_read on public.mistake_reports for select to authenticated
  using ((select auth.jwt()->'app_metadata'->>'betbrief_role') = 'reviewer');
create index if not exists agent_setting_changes_changed_by_idx on public.agent_setting_changes(changed_by);
create index if not exists lessons_updated_by_idx on public.lessons(updated_by) where updated_by is not null;
create index if not exists mistake_reports_request_draft_idx on public.mistake_reports(request_id,report_draft_id);
create index if not exists mistake_reports_resolved_by_idx on public.mistake_reports(resolved_by) where resolved_by is not null;
