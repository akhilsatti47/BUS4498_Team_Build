alter table public.requests
  add column assigned_coordinator_id uuid references auth.users(id) on delete restrict,
  add column assigned_reviewer_id uuid references auth.users(id) on delete restrict,
  add column additional_pass_used boolean not null default false,
  add column closure_reason text;

alter table public.requests drop constraint requests_status_check;
alter table public.requests add constraint requests_status_check
check (status = any (array[
  'validated', 'correction_required', 'validation_failed', 'held', 'researching',
  'evidence_ready', 'pending_review', 'revision_requested', 'approved', 'rejected', 'closed'
]));

drop policy requests_read_owner_or_team on public.requests;
create policy requests_read_owner_or_team
on public.requests for select to authenticated
using (
  requester_id = (select auth.uid())
  or (
    coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'coordinator'
    and (assigned_coordinator_id is null or assigned_coordinator_id = (select auth.uid()))
  )
  or (
    coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
    and (assigned_reviewer_id is null or assigned_reviewer_id = (select auth.uid()))
  )
);

drop policy request_versions_read_owner_or_team on public.request_versions;
create policy request_versions_read_owner_or_team
on public.request_versions for select to authenticated
using (
  requester_id = (select auth.uid())
  or exists (
    select 1 from public.requests r
    where r.id = request_versions.request_id
      and (
        (r.assigned_coordinator_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'coordinator')
        or (r.assigned_reviewer_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer')
      )
  )
);

drop policy research_runs_read_team on public.research_runs;
create policy research_runs_read_team
on public.research_runs for select to authenticated
using (
  exists (
    select 1 from public.requests r
    where r.id = research_runs.request_id
      and (
        (r.assigned_coordinator_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'coordinator')
        or (r.assigned_reviewer_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer')
      )
  )
);

drop policy research_evidence_read_team on public.research_evidence;
create policy research_evidence_read_team
on public.research_evidence for select to authenticated
using (
  exists (
    select 1 from public.requests r
    where r.id = research_evidence.request_id
      and (
        (r.assigned_coordinator_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'coordinator')
        or (r.assigned_reviewer_id = (select auth.uid())
          and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer')
      )
  )
);

alter table public.report_drafts add constraint report_drafts_id_request_unique unique (id, request_id);

create table public.report_reviews (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete restrict,
  report_draft_id uuid,
  reviewer_id uuid not null references auth.users(id) on delete restrict,
  decision text not null check (decision in ('approved', 'request_research', 'closed')),
  reason text not null check (length(trim(reason)) >= 3),
  created_at timestamptz not null default now(),
  unique (report_draft_id),
  unique (id, decision),
  foreign key (report_draft_id, request_id) references public.report_drafts(id, request_id) on delete restrict
);

create table public.report_releases (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete restrict,
  report_draft_id uuid not null,
  requester_id uuid not null references auth.users(id) on delete restrict,
  reviewer_id uuid not null references auth.users(id) on delete restrict,
  review_id uuid not null,
  review_decision text not null default 'approved' check (review_decision = 'approved'),
  status text not null default 'approved_pending_delivery'
    check (status in ('approved_pending_delivery', 'delivered', 'delivery_failed')),
  content_markdown text not null,
  delivered_to text not null,
  delivery_failure_reason text,
  approved_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (report_draft_id),
  foreign key (report_draft_id, request_id) references public.report_drafts(id, request_id) on delete restrict,
  foreign key (review_id, review_decision) references public.report_reviews(id, decision) on delete restrict,
  check ((status = 'delivered' and delivered_at is not null) or status <> 'delivered'),
  check ((status = 'delivery_failed' and length(trim(coalesce(delivery_failure_reason, ''))) >= 3) or status <> 'delivery_failed')
);

create index report_reviews_request_idx on public.report_reviews(request_id, created_at desc);
create index report_releases_request_idx on public.report_releases(request_id, status);

alter table public.report_reviews enable row level security;
alter table public.report_releases enable row level security;
revoke all on public.report_reviews from anon, authenticated;
revoke all on public.report_releases from anon, authenticated;
grant all on public.report_reviews to service_role;
grant all on public.report_releases to service_role;
grant select on public.report_releases to authenticated;

create policy report_releases_read_delivered_or_assigned
on public.report_releases for select to authenticated
using (
  (requester_id = (select auth.uid()) and status = 'delivered')
  or exists (
    select 1 from public.requests r
    where r.id = report_releases.request_id
      and r.assigned_reviewer_id = (select auth.uid())
      and coalesce((select auth.jwt()->'app_metadata'->>'betbrief_role'), '') = 'reviewer'
  )
);

create or replace function public.betbrief_review_action(
  p_action text,
  p_request_id uuid,
  p_draft_id uuid,
  p_reviewer_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_request public.requests%rowtype;
  v_draft public.report_drafts%rowtype;
  v_review_id uuid;
  v_release public.report_releases%rowtype;
begin
  select * into v_request from public.requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;

  if p_action = 'claim' then
    if v_request.status not in ('pending_review', 'held', 'evidence_ready') then
      raise exception 'request_not_ready_for_review';
    end if;
    if v_request.assigned_reviewer_id is null then
      update public.requests set assigned_reviewer_id = p_reviewer_id where id = p_request_id;
      return jsonb_build_object('ok', true, 'status', 'assigned');
    elsif v_request.assigned_reviewer_id = p_reviewer_id then
      return jsonb_build_object('ok', true, 'status', 'assigned');
    else
      raise exception 'already_assigned';
    end if;
  end if;

  if v_request.assigned_reviewer_id is distinct from p_reviewer_id then
    raise exception 'reviewer_not_assigned';
  end if;

  if p_action in ('approve', 'request_research', 'close') then
    if p_action = 'approve' or (p_action in ('request_research', 'close') and p_draft_id is not null) then
      select * into v_draft from public.report_drafts
        where id = p_draft_id and request_id = p_request_id for update;
      if not found then raise exception 'draft_not_found'; end if;
    end if;
    if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'reason_required'; end if;

    if p_action = 'approve' then
      if v_draft.status <> 'pending_review' then raise exception 'draft_not_pending_review'; end if;
      insert into public.report_reviews (request_id, report_draft_id, reviewer_id, decision, reason)
        values (p_request_id, p_draft_id, p_reviewer_id, 'approved', trim(p_reason))
        returning id into v_review_id;
      update public.report_drafts set status = 'approved' where id = p_draft_id;
      insert into public.report_releases
        (request_id, report_draft_id, requester_id, reviewer_id, review_id, review_decision, content_markdown, delivered_to)
        values (p_request_id, p_draft_id, v_request.requester_id, p_reviewer_id, v_review_id, 'approved', v_draft.content_markdown, v_request.contact_destination)
        returning * into v_release;
      update public.requests set status = 'approved' where id = p_request_id;
      return jsonb_build_object('ok', true, 'status', 'approved_pending_delivery', 'release_id', v_release.id);

    elsif p_action = 'request_research' then
      if v_request.status not in ('pending_review', 'held') or v_request.additional_pass_used
        or (p_draft_id is not null and v_draft.status <> 'pending_review') then
        raise exception 'additional_pass_not_available';
      end if;
      insert into public.report_reviews (request_id, report_draft_id, reviewer_id, decision, reason)
        values (p_request_id, p_draft_id, p_reviewer_id, 'request_research', trim(p_reason));
      update public.report_drafts set status = 'rejected' where id = p_draft_id and status = 'pending_review';
      update public.requests set status = 'revision_requested', additional_pass_used = true where id = p_request_id;
      return jsonb_build_object('ok', true, 'status', 'revision_requested');

    else
      if v_request.status not in ('pending_review', 'held', 'evidence_ready', 'revision_requested') then raise exception 'request_cannot_be_closed'; end if;
      insert into public.report_reviews (request_id, report_draft_id, reviewer_id, decision, reason)
        values (p_request_id, p_draft_id, p_reviewer_id, 'closed', trim(p_reason));
      update public.report_drafts set status = 'rejected' where id = p_draft_id and status = 'pending_review';
      update public.requests set status = 'closed', closure_reason = trim(p_reason) where id = p_request_id;
      return jsonb_build_object('ok', true, 'status', 'closed');
    end if;
  end if;

  if p_action in ('mark_delivered', 'delivery_failed') then
    select * into v_release from public.report_releases
      where request_id = p_request_id and report_draft_id = p_draft_id for update;
    if not found then raise exception 'approved_release_not_found'; end if;
    if v_release.reviewer_id <> p_reviewer_id then raise exception 'reviewer_not_assigned'; end if;
    if p_action = 'mark_delivered' then
      update public.report_releases
        set status = 'delivered', delivered_at = now(), delivery_failure_reason = null
        where id = v_release.id and status in ('approved_pending_delivery', 'delivery_failed');
      return jsonb_build_object('ok', true, 'status', 'delivered', 'release_id', v_release.id);
    end if;
    if length(trim(coalesce(p_reason, ''))) < 3 then raise exception 'reason_required'; end if;
    update public.report_releases set status = 'delivery_failed', delivery_failure_reason = trim(p_reason)
      where id = v_release.id and status in ('approved_pending_delivery', 'delivery_failed');
    return jsonb_build_object('ok', true, 'status', 'delivery_failed', 'release_id', v_release.id);
  end if;

  raise exception 'unsupported_review_action';
end;
$$;

revoke all on function public.betbrief_review_action(text, uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.betbrief_review_action(text, uuid, uuid, uuid, text) to service_role;
