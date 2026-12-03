const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, x-betbrief-user-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store"
};

function reply(code, body, started) {
  return new Response(JSON.stringify({ ...body, ms: Date.now() - started }), {
    status: code,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}

export async function handleReview(request, body, admin, started) {
  const dryRun = body.dry_run === true;
  const requestId = typeof body.request_id === "string" && /^[0-9a-f-]{36}$/i.test(body.request_id) ? body.request_id : "";
  const draftId = typeof body.draft_id === "string" && /^[0-9a-f-]{36}$/i.test(body.draft_id) ? body.draft_id : null;
  const intent = String(body.intent || "");
  const supported = ["claim", "view", "approve", "request_research", "close", "mark_delivered", "delivery_failed"];
  if (!requestId || !supported.includes(intent)) {
    return reply(400, { ok: false, status: "held", reasons: ["A valid request ID and review action are required."], dry_run: dryRun }, started);
  }
  if (!["claim", "view", "close", "request_research"].includes(intent) && !draftId) {
    return reply(400, { ok: false, status: "held", reasons: ["A report draft ID is required for this action."], dry_run: dryRun }, started);
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (["approve", "request_research", "close", "delivery_failed"].includes(intent) && reason.length < 3) {
    return reply(400, { ok: false, status: "held", reasons: ["Add a short reason before recording this decision."], dry_run: dryRun }, started);
  }

  const token = request.headers.get("x-betbrief-user-token");
  if (!token) return reply(401, { ok: false, status: "held", reasons: ["Sign in with the assigned reviewer account."], dry_run: dryRun }, started);
  const identity = await admin.auth.getUser(token);
  const user = identity.data?.user;
  if (identity.error || !user) return reply(401, { ok: false, status: "held", reasons: ["Your sign-in could not be verified."], dry_run: dryRun }, started);
  if (String(user.app_metadata?.betbrief_role || "") !== "reviewer") {
    return reply(403, { ok: false, status: "held", reasons: ["Only a reviewer can claim or decide this report."], dry_run: dryRun }, started);
  }

  const requestRow = await admin.from("requests").select("id,status,assigned_reviewer_id,additional_pass_used")
    .eq("id", requestId).maybeSingle();
  if (requestRow.error || !requestRow.data) return reply(404, { ok: false, status: "held", reasons: ["That request was not found."], dry_run: dryRun }, started);
  const row = requestRow.data;
  if (intent === "view") {
    if (row.assigned_reviewer_id !== user.id) {
      return reply(403, { ok: false, status: "held", reasons: ["Only the assigned reviewer can open this review."], dry_run: dryRun }, started);
    }
    const release = await admin.from("report_releases")
      .select("id,request_id,report_draft_id,reviewer_id,status,content_markdown,delivered_to,approved_at,delivered_at,delivery_failure_reason,delivery_on_hold,delivery_hold_reason")
      .eq("request_id", requestId).maybeSingle();
    if (!release.error && release.data) {
      return reply(200, { ok: true, request_id: requestId, status: release.data.status, release: release.data, dry_run: dryRun }, started);
    }
    const draft = await admin.from("report_drafts")
      .select("id,request_id,research_pass,draft_version,status,content_markdown,lessons_checked,model,input_tokens,output_tokens,created_at")
      .eq("request_id", requestId).order("research_pass", { ascending: false }).order("draft_version", { ascending: false }).limit(1).maybeSingle();
    if (!draft.error && draft.data) {
      return reply(200, { ok: true, request_id: requestId, status: draft.data.status, draft: draft.data, dry_run: dryRun }, started);
    }
    return reply(200, { ok: true, request_id: requestId, status: row.status, draft: null, dry_run: dryRun }, started);
  }
  if (intent === "claim") {
    if (row.assigned_reviewer_id && row.assigned_reviewer_id !== user.id) {
      return reply(409, { ok: false, status: "held", reasons: ["Another reviewer already owns this review."], dry_run: dryRun }, started);
    }
    if (dryRun) return reply(200, { ok: true, status: "assigned", reasons: ["A reviewer can claim this item."], dry_run: true,
      usage: { model: "none", input_tokens: 0, output_tokens: 0 } }, started);
  } else if (row.assigned_reviewer_id !== user.id) {
    return reply(403, { ok: false, status: "held", reasons: ["Claim this review before deciding or recording delivery."], dry_run: dryRun }, started);
  }
  if (intent === "request_research" && (!["pending_review", "held"].includes(row.status) || row.additional_pass_used)) {
    return reply(409, { ok: false, status: "held", reasons: ["The one additional research pass is unavailable or has already been used."], dry_run: dryRun }, started);
  }
  if (dryRun) {
    return reply(200, { ok: true, status: intent === "approve" ? "approved" : intent === "request_research" ? "revision_requested" : intent === "close" ? "closed" : intent === "mark_delivered" ? "delivered" : intent,
      reasons: ["The action is valid; test mode made no changes."], dry_run: true,
      usage: { model: "none", input_tokens: 0, output_tokens: 0 } }, started);
  }

  const result = await admin.rpc("betbrief_review_action", {
    p_action: intent, p_request_id: requestId, p_draft_id: draftId,
    p_reviewer_id: user.id, p_reason: reason || null
  });
  if (result.error || !result.data?.ok) {
    const message = intent === "claim" ? "The review could not be claimed; another reviewer may have taken it." :
      "The decision could not be recorded. Check the request and try again.";
    return reply(409, { ok: false, status: "held", reasons: [message], dry_run: false }, started);
  }

  let release = null;
  if (intent === "approve" || intent === "mark_delivered" || intent === "delivery_failed") {
    const saved = await admin.from("report_releases")
      .select("id,request_id,report_draft_id,reviewer_id,status,content_markdown,delivered_to,approved_at,delivered_at,delivery_failure_reason")
      .eq("request_id", requestId).eq("report_draft_id", draftId).maybeSingle();
    if (!saved.error) release = saved.data;
  }
  return reply(200, { ok: true, status: result.data.status, request_id: requestId, release, dry_run: false,
    usage: { model: "none", input_tokens: 0, output_tokens: 0 } }, started);
}
