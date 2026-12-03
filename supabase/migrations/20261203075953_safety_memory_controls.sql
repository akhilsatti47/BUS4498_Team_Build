alter table public.report_drafts
  add column if not exists lessons_checked jsonb not null default '[]'::jsonb;

alter table public.report_releases
  add column if not exists delivery_on_hold boolean not null default false,
  add column if not exists delivery_hold_reason text;

create table if not exists public.agent_setting_changes (
  id uuid primary key default gen_random_uuid(),
  setting_key text not null check (setting_key in ('paused','max_research_seconds','max_tool_calls')),
  old_value jsonb not null,
  new_value jsonb not null,
  change_reason text not null check (length(trim(change_reason)) between 3 and 500),
  changed_by uuid not null references auth.users(id) on delete restrict,
  changed_at timestamptz not null default now()
);
alter table public.agent_setting_changes enable row level security;
revoke all on public.agent_setting_changes from public, anon, authenticated;
grant all on public.agent_setting_changes to service_role;

create or replace function public.betbrief_update_setting(
  p_key text, p_value jsonb, p_reason text, p_actor uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old jsonb; v_new jsonb;
begin
  if p_key not in ('paused','max_research_seconds','max_tool_calls') then raise exception 'setting_not_allowed'; end if;
  if length(trim(coalesce(p_reason,''))) < 3 or length(trim(p_reason)) > 500 then raise exception 'reason_required'; end if;
  if p_key = 'paused' and jsonb_typeof(p_value) <> 'boolean' then raise exception 'paused_must_be_boolean'; end if;
  if p_key = 'max_research_seconds' then
    if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}') !~ '^\d+$' then raise exception 'research_seconds_must_be_integer'; end if;
    if (p_value #>> '{}')::integer not between 1 and 180 then raise exception 'research_seconds_out_of_range'; end if;
  end if;
  if p_key = 'max_tool_calls' then
    if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}') !~ '^\d+$' then raise exception 'tool_calls_must_be_integer'; end if;
    if (p_value #>> '{}')::integer not between 1 and 8 then raise exception 'tool_calls_out_of_range'; end if;
  end if;
  select setting_value into v_old from public.agent_settings where setting_key = p_key for update;
  if not found then raise exception 'setting_not_found'; end if;
  v_new := p_value;
  update public.agent_settings set setting_value = v_new, change_reason = trim(p_reason), changed_by = p_actor, updated_at = now()
    where setting_key = p_key;
  insert into public.agent_setting_changes(setting_key,old_value,new_value,change_reason,changed_by)
    values(p_key,v_old,v_new,trim(p_reason),p_actor);
  return jsonb_build_object('ok',true,'key',p_key,'value',v_new);
end; $$;
revoke all on function public.betbrief_update_setting(text,jsonb,text,uuid) from public, anon, authenticated;
grant execute on function public.betbrief_update_setting(text,jsonb,text,uuid) to service_role;

create table if not exists public.lessons (
  id uuid primary key default gen_random_uuid(),
  topic text not null check (topic in ('game_winner','spread','game_total')),
  lesson text not null check (length(trim(lesson)) between 3 and 600),
  learned_from uuid not null references public.report_reviews(id) on delete restrict,
  outcome text not null check (outcome in ('approved','request_research','closed')),
  created_at timestamptz not null default now(),
  active boolean not null default true,
  expires_at timestamptz not null default (now() + interval '90 days'),
  updated_by uuid references auth.users(id) on delete restrict,
  unique(learned_from,outcome)
);
create index if not exists lessons_active_topic_idx on public.lessons(topic,created_at desc) where active;
alter table public.lessons enable row level security;
revoke all on public.lessons from public, anon, authenticated;
grant select on public.lessons to authenticated;
grant update(active) on public.lessons to authenticated;
grant all on public.lessons to service_role;
create policy lessons_reviewer_read on public.lessons for select to authenticated
  using (coalesce(auth.jwt()->'app_metadata'->>'betbrief_role','') = 'reviewer');
create policy lessons_reviewer_toggle on public.lessons for update to authenticated
  using (coalesce(auth.jwt()->'app_metadata'->>'betbrief_role','') = 'reviewer')
  with check (coalesce(auth.jwt()->'app_metadata'->>'betbrief_role','') = 'reviewer');

create table if not exists public.mistake_reports (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete restrict,
  report_draft_id uuid not null references public.report_drafts(id) on delete restrict,
  reporter_id uuid not null references auth.users(id) on delete restrict,
  note text not null check (length(trim(note)) between 3 and 2000),
  status text not null default 'open' check (status in ('open','reviewing','resolved')),
  resolution text,
  resolved_by uuid references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique(reporter_id,report_draft_id,note)
);
create index if not exists mistake_reports_open_idx on public.mistake_reports(created_at desc) where status <> 'resolved';
alter table public.mistake_reports enable row level security;
revoke all on public.mistake_reports from public, anon, authenticated;
grant select on public.mistake_reports to authenticated;
grant all on public.mistake_reports to service_role;
create policy mistake_reports_reviewer_read on public.mistake_reports for select to authenticated
  using (coalesce(auth.jwt()->'app_metadata'->>'betbrief_role','') = 'reviewer');

create table if not exists public.ai_draft_daily_usage (
  usage_date date primary key,
  reserved_runs integer not null default 0 check (reserved_runs between 0 and 10),
  updated_at timestamptz not null default now()
);
alter table public.ai_draft_daily_usage enable row level security;
revoke all on public.ai_draft_daily_usage from public, anon, authenticated;
grant all on public.ai_draft_daily_usage to service_role;
create or replace function public.betbrief_reserve_ai_draft_run(p_usage_date date default (now() at time zone 'utc')::date)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare v_count integer;
begin
  insert into public.ai_draft_daily_usage(usage_date,reserved_runs) values(p_usage_date,1)
    on conflict (usage_date) do update set reserved_runs = public.ai_draft_daily_usage.reserved_runs + 1, updated_at = now()
    where public.ai_draft_daily_usage.reserved_runs < 10
    returning reserved_runs into v_count;
  return v_count is not null;
end; $$;
revoke all on function public.betbrief_reserve_ai_draft_run(date) from public, anon, authenticated;
grant execute on function public.betbrief_reserve_ai_draft_run(date) to service_role;

create or replace function public.betbrief_review_action(
  p_action text, p_request_id uuid, p_draft_id uuid, p_reviewer_id uuid, p_reason text default null
) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_request public.requests%rowtype;
  v_draft public.report_drafts%rowtype;
  v_review_id uuid;
  v_release public.report_releases%rowtype;
  v_setting jsonb;
  v_topic text;
  v_outcome text;
begin
  select * into v_request from public.requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;
  if p_action = 'claim' then
    if v_request.status not in ('pending_review','held','evidence_ready') then raise exception 'request_not_ready_for_review'; end if;
    if v_request.assigned_reviewer_id is null then
      update public.requests set assigned_reviewer_id = p_reviewer_id where id = p_request_id;
      return jsonb_build_object('ok',true,'status','assigned');
    elsif v_request.assigned_reviewer_id = p_reviewer_id then return jsonb_build_object('ok',true,'status','assigned');
    else raise exception 'already_assigned'; end if;
  end if;
  if v_request.assigned_reviewer_id is distinct from p_reviewer_id then raise exception 'reviewer_not_assigned'; end if;
  if p_action in ('approve','request_research','close') then
    if p_action = 'approve' or (p_action in ('request_research','close') and p_draft_id is not null) then
      select * into v_draft from public.report_drafts where id = p_draft_id and request_id = p_request_id for update;
      if not found then raise exception 'draft_not_found'; end if;
    end if;
    if length(trim(coalesce(p_reason,''))) < 3 then raise exception 'reason_required'; end if;
    v_topic := v_request.analysis_category;
    v_outcome := p_action;
    if p_action = 'approve' then
      if v_draft.status <> 'pending_review' then raise exception 'draft_not_pending_review'; end if;
      insert into public.report_reviews(request_id,report_draft_id,reviewer_id,decision,reason)
        values(p_request_id,p_draft_id,p_reviewer_id,'approved',trim(p_reason)) returning id into v_review_id;
      update public.report_drafts set status = 'approved' where id = p_draft_id;
      insert into public.report_releases(request_id,report_draft_id,requester_id,reviewer_id,review_id,review_decision,content_markdown,delivered_to)
        values(p_request_id,p_draft_id,v_request.requester_id,p_reviewer_id,v_review_id,'approved',v_draft.content_markdown,v_request.contact_destination)
        returning * into v_release;
      update public.requests set status = 'approved' where id = p_request_id;
    elsif p_action = 'request_research' then
      if v_request.status not in ('pending_review','held') or v_request.additional_pass_used or (p_draft_id is not null and v_draft.status <> 'pending_review') then raise exception 'additional_pass_not_available'; end if;
      insert into public.report_reviews(request_id,report_draft_id,reviewer_id,decision,reason)
        values(p_request_id,p_draft_id,p_reviewer_id,'request_research',trim(p_reason)) returning id into v_review_id;
      update public.report_drafts set status = 'rejected' where id = p_draft_id and status = 'pending_review';
      update public.requests set status = 'revision_requested',additional_pass_used = true where id = p_request_id;
    else
      if v_request.status not in ('pending_review','held','evidence_ready','revision_requested') then raise exception 'request_cannot_be_closed'; end if;
      insert into public.report_reviews(request_id,report_draft_id,reviewer_id,decision,reason)
        values(p_request_id,p_draft_id,p_reviewer_id,'closed',trim(p_reason)) returning id into v_review_id;
      update public.report_drafts set status = 'rejected' where id = p_draft_id and status = 'pending_review';
      update public.requests set status = 'closed',closure_reason = trim(p_reason) where id = p_request_id;
    end if;
    insert into public.lessons(topic,lesson,learned_from,outcome,updated_by)
      values(v_topic,'Reviewer '||v_outcome||' note: '||left(trim(p_reason),540),v_review_id,v_outcome,p_reviewer_id)
      on conflict(learned_from,outcome) do nothing;
    update public.lessons set active = false where topic = v_topic and active and learned_from <> v_review_id;
    if p_action = 'approve' then return jsonb_build_object('ok',true,'status','approved_pending_delivery','release_id',v_release.id); end if;
    if p_action = 'request_research' then return jsonb_build_object('ok',true,'status','revision_requested'); end if;
    return jsonb_build_object('ok',true,'status','closed');
  end if;
  if p_action in ('mark_delivered','delivery_failed') then
    select * into v_release from public.report_releases where request_id = p_request_id and report_draft_id = p_draft_id for update;
    if not found then raise exception 'approved_release_not_found'; end if;
    if v_release.reviewer_id <> p_reviewer_id then raise exception 'reviewer_not_assigned'; end if;
    if p_action = 'mark_delivered' then
      select setting_value into v_setting from public.agent_settings where setting_key = 'paused';
      if v_setting = 'true'::jsonb then raise exception 'agent_paused_delivery_blocked'; end if;
      if v_release.delivery_on_hold then raise exception 'delivery_on_hold_for_reported_problem'; end if;
      update public.report_releases set status = 'delivered',delivered_at = now(),delivery_failure_reason = null
        where id = v_release.id and status in ('approved_pending_delivery','delivery_failed');
      return jsonb_build_object('ok',true,'status','delivered','release_id',v_release.id);
    end if;
    if length(trim(coalesce(p_reason,''))) < 3 then raise exception 'reason_required'; end if;
    update public.report_releases set status = 'delivery_failed',delivery_failure_reason = trim(p_reason)
      where id = v_release.id and status in ('approved_pending_delivery','delivery_failed');
    return jsonb_build_object('ok',true,'status','delivery_failed','release_id',v_release.id);
  end if;
  raise exception 'unsupported_review_action';
end; $$;
revoke all on function public.betbrief_review_action(text,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.betbrief_review_action(text,uuid,uuid,uuid,text) to service_role;
