-- Map the review action name to the value accepted by lessons.outcome.
-- Without this mapping, the lessons check constraint rolls back approvals.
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
    v_outcome := case when p_action = 'approve' then 'approved' else p_action end;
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
