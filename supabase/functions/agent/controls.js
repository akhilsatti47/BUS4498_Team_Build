const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, x-betbrief-user-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store"
};

function reply(code, body, started) {
  return new Response(JSON.stringify({ usage: { model: "none", input_tokens: 0, output_tokens: 0 }, ...body, ms: Date.now() - started }), {
    status: code, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}

export async function handleControls(request, body, admin, started) {
  const token = request.headers.get("x-betbrief-user-token");
  if (!token) return reply(401, { ok: false, status: "held", reasons: ["Sign in to open team controls."], dry_run: false }, started);
  const identity = await admin.auth.getUser(token);
  const user = identity.data?.user;
  if (identity.error || !user) return reply(401, { ok: false, status: "held", reasons: ["Your sign-in could not be verified."], dry_run: false }, started);
  const role = String(user.app_metadata?.betbrief_role || "");
  if (!['coordinator', 'reviewer'].includes(role) && String(body.intent || "get") !== "report_problem") return reply(403, { ok: false, status: "held", reasons: ["Team controls are limited to authorized team accounts."], dry_run: false }, started);
  const isReviewer = role === 'reviewer';
  const intent = String(body.intent || "get");

  if (intent === "get") {
    const settings = await admin.from("agent_settings").select("setting_key,setting_value,change_reason,updated_at,changed_by").order("setting_key");
    if (settings.error) return reply(503, { ok: false, status: "held", reasons: ["Settings could not be loaded safely."], dry_run: false }, started);
    const result = { ok: true, status: "ready", settings: settings.data, lessons: [], problems: [], dry_run: false };
    if (isReviewer) {
      const [lessons, problems] = await Promise.all([
        admin.from("lessons").select("id,topic,lesson,outcome,created_at,active,expires_at").order("created_at", { ascending: false }).limit(100),
        admin.from("mistake_reports").select("id,request_id,report_draft_id,reporter_id,note,status,resolution,created_at,resolved_at").neq("status", "resolved").order("created_at", { ascending: false }).limit(100)
      ]);
      if (lessons.error || problems.error) return reply(503, { ok: false, status: "held", reasons: ["Reviewer records could not be loaded safely."], dry_run: false }, started);
      result.lessons = lessons.data || [];
      result.problems = problems.data || [];
    }
    const usage = await admin.from("ai_draft_daily_usage").select("reserved_runs").eq("usage_date", new Date().toISOString().slice(0, 10)).maybeSingle();
    result.daily_draft_runs = usage.error ? null : Number(usage.data?.reserved_runs || 0);
    result.daily_draft_limit = 10;
    result.dry_run = false;
    return reply(200, result, started);
  }

  if (intent === "update_setting") {
    const key = String(body.key || "");
    if (key !== "paused" && !isReviewer) return reply(403, { ok: false, status: "held", reasons: ["Only reviewers may change research limits."], dry_run: false }, started);
    if (key === "paused" && typeof body.value !== "boolean") return reply(400, { ok: false, status: "held", reasons: ["Choose whether BetBrief is paused."], dry_run: false }, started);
    if (key === "max_research_seconds" && (!Number.isInteger(body.value) || body.value < 1 || body.value > 180)) return reply(400, { ok: false, status: "held", reasons: ["Research time must be between 1 and 180 seconds."], dry_run: false }, started);
    if (key === "max_tool_calls" && (!Number.isInteger(body.value) || body.value < 1 || body.value > 8)) return reply(400, { ok: false, status: "held", reasons: ["Research calls must be between 1 and 8."], dry_run: false }, started);
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason.length < 3 || reason.length > 500) return reply(400, { ok: false, status: "held", reasons: ["Enter a reason between 3 and 500 characters."], dry_run: false }, started);
    const saved = await admin.rpc("betbrief_update_setting", { p_key: key, p_value: body.value, p_reason: reason, p_actor: user.id });
    if (saved.error) return reply(400, { ok: false, status: "held", reasons: ["The setting was rejected by its database limits; no change was made."], dry_run: false }, started);
    return reply(200, { ok: true, status: "updated", setting: saved.data, dry_run: false }, started);
  }

  if (intent === "toggle_lesson") {
    if (!isReviewer) return reply(403, { ok: false, status: "held", reasons: ["Only reviewers can switch lessons on or off."], dry_run: false }, started);
    const id = String(body.lesson_id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id) || typeof body.active !== "boolean") return reply(400, { ok: false, status: "held", reasons: ["Choose a lesson and its active setting."], dry_run: false }, started);
    const changed = await admin.from("lessons").update({ active: body.active }).eq("id", id).select("id,active").maybeSingle();
    if (changed.error || !changed.data) return reply(404, { ok: false, status: "held", reasons: ["That lesson could not be updated."], dry_run: false }, started);
    return reply(200, { ok: true, status: "updated", lesson: changed.data, dry_run: false }, started);
  }

  if (intent === "report_problem") {
    const requestId = String(body.request_id || "");
    const draftId = String(body.report_draft_id || "");
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || !/^[0-9a-f-]{36}$/i.test(draftId) || note.length < 3 || note.length > 2000) return reply(400, { ok: false, status: "held", reasons: ["Choose a report version and describe the problem in 3 to 2,000 characters."], dry_run: false }, started);
    const [requestRow, draftRow, releaseRow] = await Promise.all([
      admin.from("requests").select("id,requester_id,assigned_coordinator_id,assigned_reviewer_id").eq("id", requestId).maybeSingle(),
      admin.from("report_drafts").select("id,request_id,requester_id,status").eq("id", draftId).maybeSingle(),
      admin.from("report_releases").select("id,status,delivery_on_hold").eq("request_id", requestId).eq("report_draft_id", draftId).maybeSingle()
    ]);
    if (requestRow.error || !requestRow.data || draftRow.error || !draftRow.data || draftRow.data.request_id !== requestId) return reply(404, { ok: false, status: "held", reasons: ["That report version was not found."], dry_run: false }, started);
    const assignedTeam = (role === "coordinator" && requestRow.data.assigned_coordinator_id === user.id) || (isReviewer && requestRow.data.assigned_reviewer_id === user.id);
    const deliveredToRequester = requestRow.data.requester_id === user.id && releaseRow.data?.status === "delivered";
    if (!assignedTeam && !deliveredToRequester) return reply(403, { ok: false, status: "held", reasons: ["You can report only on your delivered report or a report assigned to you."], dry_run: false }, started);
    const inserted = await admin.from("mistake_reports").insert({ request_id: requestId, report_draft_id: draftId, reporter_id: user.id, note }).select("id").single();
    if (inserted.error) {
      if (inserted.error.code !== "23505") return reply(503, { ok: false, status: "held", reasons: ["The problem report could not be saved."], dry_run: false }, started);
    }
    if (releaseRow.data && releaseRow.data.status !== "delivered") {
      const hold = await admin.from("report_releases").update({ delivery_on_hold: true, delivery_hold_reason: "A problem report is awaiting reviewer review." }).eq("id", releaseRow.data.id);
      if (hold.error) return reply(503, { ok: false, status: "held", reasons: ["The report was noted, but its delivery hold could not be confirmed. Ask the reviewer to check it before sending."], dry_run: false }, started);
    }
    return reply(200, { ok: true, status: "reported", delivery_on_hold: Boolean(releaseRow.data && releaseRow.data.status !== "delivered"), dry_run: false }, started);
  }

  if (intent === "resolve_problem") {
    if (!isReviewer) return reply(403, { ok: false, status: "held", reasons: ["Only a reviewer can resolve a problem report."], dry_run: false }, started);
    const id = String(body.problem_id || ""), resolution = typeof body.resolution === "string" ? body.resolution.trim() : "";
    if (!/^[0-9a-f-]{36}$/i.test(id) || resolution.length < 3 || resolution.length > 1000) return reply(400, { ok: false, status: "held", reasons: ["Enter a resolution between 3 and 1,000 characters."], dry_run: false }, started);
    const current = await admin.from("mistake_reports").select("id,request_id,report_draft_id,status").eq("id", id).maybeSingle();
    if (current.error || !current.data || current.data.status === "resolved") return reply(404, { ok: false, status: "held", reasons: ["That open problem report was not found."], dry_run: false }, started);
    const requestRow = await admin.from("requests").select("assigned_reviewer_id").eq("id", current.data.request_id).maybeSingle();
    if (requestRow.error || requestRow.data?.assigned_reviewer_id !== user.id) return reply(403, { ok: false, status: "held", reasons: ["Only the assigned reviewer can resolve this problem."], dry_run: false }, started);
    const saved = await admin.from("mistake_reports").update({ status: "resolved", resolution, resolved_by: user.id, resolved_at: new Date().toISOString() }).eq("id", id).neq("status", "resolved").select("id").maybeSingle();
    if (saved.error || !saved.data) return reply(409, { ok: false, status: "held", reasons: ["The problem report could not be resolved safely."], dry_run: false }, started);
    const remaining = await admin.from("mistake_reports").select("id", { count: "exact", head: true }).eq("request_id", current.data.request_id).eq("report_draft_id", current.data.report_draft_id).neq("status", "resolved");
    if (remaining.error) return reply(503, { ok: false, status: "held", reasons: ["The issue was resolved, but the delivery hold remains until the reviewer refreshes and checks it."], dry_run: false }, started);
    if (!remaining.count) await admin.from("report_releases").update({ delivery_on_hold: false, delivery_hold_reason: null }).eq("request_id", current.data.request_id).eq("report_draft_id", current.data.report_draft_id).neq("status", "delivered");
    return reply(200, { ok: true, status: "resolved", delivery_on_hold: Boolean(remaining.count), dry_run: false }, started);
  }

  if (intent === "close_overdue") {
    if (role !== "coordinator") return reply(403, { ok: false, status: "held", reasons: ["Only the team coordinator can close an overdue request."], dry_run: false }, started);
    const requestId = String(body.request_id || "");
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || reason.length < 3 || reason.length > 1000) return reply(400, { ok: false, status: "held", reasons: ["Choose a request and enter a closure explanation of 3 to 1,000 characters."], dry_run: false }, started);
    const requestRow = await admin.from("requests").select("id,assigned_coordinator_id,response_due_at").eq("id", requestId).maybeSingle();
    if (requestRow.error || !requestRow.data) return reply(404, { ok: false, status: "held", reasons: ["That request was not found."], dry_run: false }, started);
    if (requestRow.data.assigned_coordinator_id && requestRow.data.assigned_coordinator_id !== user.id) return reply(403, { ok: false, status: "held", reasons: ["Only the assigned coordinator can close this request."], dry_run: false }, started);
    const closed = await admin.rpc("betbrief_close_overdue_request", { p_request_id: requestId, p_actor: user.id, p_reason: reason });
    if (closed.error || !closed.data?.ok) return reply(409, { ok: false, status: "held", reasons: ["The request is not overdue or its current status cannot be closed."], dry_run: false }, started);
    return reply(200, { ok: true, status: "closed", closure_kind: closed.data.closure_kind, dry_run: false }, started);
  }

  return reply(400, { ok: false, status: "held", reasons: ["That team control is not supported."], dry_run: false }, started);
}
