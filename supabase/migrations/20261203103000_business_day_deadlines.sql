alter table public.requests
  add column if not exists response_due_at timestamptz,
  add column if not exists deadline_kind text check (deadline_kind in ('requester_correction','coordinator_exception','reviewer_review')),
  add column if not exists closed_at timestamptz,
  add column if not exists closure_kind text check (closure_kind in ('requester_response_deadline_expired','technical_error_deadline_expired','review_deadline_expired','reviewer_closed')),
  add column if not exists closed_by uuid references auth.users(id) on delete restrict;

create or replace function public.betbrief_next_business_deadline(p_start timestamptz)
returns timestamptz language plpgsql stable set search_path = pg_catalog as $$
declare
  v_local timestamp without time zone := p_start at time zone 'America/Los_Angeles';
  v_due timestamp without time zone;
begin
  v_due := v_local + interval '1 day';
  while extract(isodow from v_due) > 5 loop v_due := v_due + interval '1 day'; end loop;
  return v_due at time zone 'America/Los_Angeles';
end; $$;
revoke all on function public.betbrief_next_business_deadline(timestamptz) from public, anon, authenticated;
grant execute on function public.betbrief_next_business_deadline(timestamptz) to service_role;

create or replace function public.betbrief_set_request_deadline()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_changed boolean;
begin
  if tg_op = 'INSERT' then
    v_changed := true;
  else
    v_changed := new.status is distinct from old.status or new.current_revision is distinct from old.current_revision or new.assigned_reviewer_id is distinct from old.assigned_reviewer_id;
  end if;
  if not v_changed then return new; end if;
  if new.status = 'correction_required' then
    new.deadline_kind := 'requester_correction';
    new.response_due_at := public.betbrief_next_business_deadline(now());
  elsif new.status = 'validation_failed' then
    new.deadline_kind := 'coordinator_exception';
    new.response_due_at := public.betbrief_next_business_deadline(now());
  elsif new.status in ('held','evidence_ready','pending_review') and new.assigned_reviewer_id is not null then
    new.deadline_kind := 'reviewer_review';
    new.response_due_at := public.betbrief_next_business_deadline(now());
  elsif new.status in ('held','evidence_ready','pending_review') then
    new.deadline_kind := null;
    new.response_due_at := null;
  else
    new.deadline_kind := null;
    new.response_due_at := null;
  end if;
  return new;
end; $$;
drop trigger if exists requests_set_business_deadline on public.requests;
create trigger requests_set_business_deadline before insert or update of status,current_revision,assigned_reviewer_id on public.requests
for each row execute function public.betbrief_set_request_deadline();

update public.requests set response_due_at = public.betbrief_next_business_deadline(updated_at),deadline_kind='requester_correction'
where status='correction_required' and response_due_at is null;
update public.requests set response_due_at = public.betbrief_next_business_deadline(updated_at),deadline_kind='coordinator_exception'
where status='validation_failed' and response_due_at is null;
update public.requests set response_due_at = public.betbrief_next_business_deadline(updated_at),deadline_kind='reviewer_review'
where status in ('held','evidence_ready','pending_review') and assigned_reviewer_id is not null and response_due_at is null;

create index if not exists requests_due_idx on public.requests(response_due_at) where response_due_at is not null;

create or replace function public.betbrief_close_overdue_request(p_request_id uuid,p_actor uuid,p_reason text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_request public.requests%rowtype; v_kind text;
begin
  if length(trim(coalesce(p_reason,''))) < 3 or length(trim(p_reason)) > 1000 then raise exception 'closure_reason_required'; end if;
  select * into v_request from public.requests where id=p_request_id for update;
  if not found then raise exception 'request_not_found'; end if;
  if v_request.response_due_at is null or v_request.response_due_at > now() then raise exception 'request_not_overdue'; end if;
  case v_request.deadline_kind
    when 'requester_correction' then v_kind := 'requester_response_deadline_expired';
    when 'coordinator_exception' then v_kind := 'technical_error_deadline_expired';
    when 'reviewer_review' then v_kind := 'review_deadline_expired';
    else raise exception 'request_has_no_closable_deadline';
  end case;
  if v_request.status not in ('correction_required','validation_failed','held','evidence_ready','pending_review') then raise exception 'request_status_not_closable'; end if;
  update public.requests set status='closed',closure_reason=trim(p_reason),closure_kind=v_kind,closed_at=now(),closed_by=p_actor,
    response_due_at=null,deadline_kind=null where id=p_request_id;
  return jsonb_build_object('ok',true,'status','closed','closure_kind',v_kind);
end; $$;
revoke all on function public.betbrief_close_overdue_request(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.betbrief_close_overdue_request(uuid,uuid,text) to service_role;
