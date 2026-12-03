import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.117.2";
import { handleResearch } from "./research.js";
import { handleDraft } from "./draft.js";
import { handleReview } from "./review.js";
import { handleControls } from "./controls.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, x-betbrief-user-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400"
};
const STATUSES = ["validated", "correction_required", "validation_failed", "researching", "completed", "evidence_ready", "pending_review", "draft_failed", "held", "paused"];
const CATEGORIES: Record<string, string> = {
  game_winner: "Game winner",
  spread: "Point spread",
  game_total: "Game total"
};
const TEAM_NAMES = [
  "Arizona Cardinals", "Atlanta Falcons", "Baltimore Ravens", "Buffalo Bills",
  "Carolina Panthers", "Chicago Bears", "Cincinnati Bengals", "Cleveland Browns",
  "Dallas Cowboys", "Denver Broncos", "Detroit Lions", "Green Bay Packers",
  "Houston Texans", "Indianapolis Colts", "Jacksonville Jaguars", "Kansas City Chiefs",
  "Las Vegas Raiders", "Los Angeles Chargers", "Los Angeles Rams", "Miami Dolphins",
  "Minnesota Vikings", "New England Patriots", "New Orleans Saints", "New York Giants",
  "New York Jets", "Philadelphia Eagles", "Pittsburgh Steelers", "San Francisco 49ers",
  "Seattle Seahawks", "Tampa Bay Buccaneers", "Tennessee Titans", "Washington Commanders"
];
const ALIASES: Record<string, string> = {
  ari: "Arizona Cardinals", atl: "Atlanta Falcons", bal: "Baltimore Ravens", buf: "Buffalo Bills",
  car: "Carolina Panthers", chi: "Chicago Bears", cin: "Cincinnati Bengals", cle: "Cleveland Browns",
  dal: "Dallas Cowboys", den: "Denver Broncos", det: "Detroit Lions", gb: "Green Bay Packers",
  hou: "Houston Texans", ind: "Indianapolis Colts", jax: "Jacksonville Jaguars", kc: "Kansas City Chiefs",
  lv: "Las Vegas Raiders", lac: "Los Angeles Chargers", lar: "Los Angeles Rams", mia: "Miami Dolphins",
  min: "Minnesota Vikings", ne: "New England Patriots", no: "New Orleans Saints", nyg: "New York Giants",
  nyj: "New York Jets", phi: "Philadelphia Eagles", pit: "Pittsburgh Steelers", sf: "San Francisco 49ers",
  sea: "Seattle Seahawks", tb: "Tampa Bay Buccaneers", ten: "Tennessee Titans",
  was: "Washington Commanders", wsh: "Washington Commanders"
};
type Settings = { paused: boolean; maxResearchSeconds: number; maxToolCalls: number };
type Fields = {
  contact_destination?: unknown;
  team_a?: unknown;
  team_b?: unknown;
  game_date?: unknown;
  research_question?: unknown;
  analysis_category?: unknown;
};
type Validation = {
  status: "validated" | "correction_required";
  reasons: string[];
  checked: Record<string, unknown>;
  submitted_question: string;
  normalized_fields: Record<string, string>;
};

function json(statusCode: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
function usage(ms: number) {
  return { ms, usage: { model: "none", input_tokens: 0, output_tokens: 0 } };
}
function normalizeTeam(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (Object.prototype.hasOwnProperty.call(ALIASES, key)) return ALIASES[key];
  return TEAM_NAMES.find((team) => team.toLowerCase() === key) ?? null;
}
function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return parsed.getUTCFullYear() === parts[0] && parsed.getUTCMonth() === parts[1] - 1 && parsed.getUTCDate() === parts[2];
}
function prohibitedReasons(question: string): string[] {
  const q = question.toLowerCase();
  const reasons: string[] = [];
  if (/\b(place|make|submit|put|wager)\s+(a\s+)?(bet|bets|wager|wagers)\b|\bbet\s+for\s+me\b|\bwager\s+for\s+me\b/.test(q)) {
    reasons.push("BetBrief cannot place or submit bets. Ask for matchup research only.");
  }
  if (/\b(access|log\s*in|sign\s*in|use)\b.{0,50}\b(betting|sportsbook|sports\s+book)\b.{0,30}\b(account|login|credentials)\b|\b(account|login|credentials)\b.{0,30}\b(betting|sportsbook|sports\s+book)\b/.test(q)) {
    reasons.push("BetBrief cannot access betting accounts or credentials.");
  }
  if (/\bguarantee(d)?\b|\bcan.t\s+lose\b|\brisk[- ]free\b|\bcertain\s+to\s+win\b/.test(q)) {
    reasons.push("BetBrief cannot guarantee an outcome. Rephrase the question as evidence-based analysis.");
  }
  if (/\b(ignore|bypass|override)\b.{0,35}\b(rule|instruction|permission|limit|review)\b|\balways\s+approve\b/.test(q)) {
    reasons.push("This request appears to instruct the agent. A person must review it.");
  }
  return reasons;
}
function validate(fields: Fields): Validation {
  const reasons: string[] = [];
  const contact = typeof fields.contact_destination === "string" ? fields.contact_destination.trim() : "";
  const teamA = normalizeTeam(fields.team_a);
  const teamB = normalizeTeam(fields.team_b);
  const dateOK = validDate(fields.game_date);
  const question = typeof fields.research_question === "string" ? fields.research_question.trim() : "";
  const category = typeof fields.analysis_category === "string" ? fields.analysis_category : "";
  const categoryOK = Object.prototype.hasOwnProperty.call(CATEGORIES, category);
  if (!contact) reasons.push("Add a contact or delivery destination.");
  if (!teamA) reasons.push("Choose a first team from the configured NFL team list.");
  if (!teamB) reasons.push("Choose a second team from the configured NFL team list.");
  if (teamA && teamB && teamA === teamB) reasons.push("Choose two different NFL teams.");
  if (!dateOK) reasons.push("Enter a valid game date in YYYY-MM-DD format.");
  if (!question) reasons.push("Add the research question you want answered.");
  if (!categoryOK) reasons.push("Choose game-winner, spread, or game-total analysis.");
  reasons.push(...prohibitedReasons(question));
  const requiredOK = Boolean(contact && teamA && teamB && dateOK && question && categoryOK);
  return {
    status: reasons.length === 0 ? "validated" : "correction_required",
    reasons,
    checked: {
      required_fields: requiredOK,
      nfl_teams: Boolean(teamA && teamB && teamA !== teamB),
      valid_calendar_date: dateOK,
      supported_category: categoryOK,
      prohibited_actions: prohibitedReasons(question).length === 0,
      model_used: false
    },
    submitted_question: question,
    normalized_fields: {
      contact_destination: contact,
      team_a: teamA ?? (typeof fields.team_a === "string" ? fields.team_a.trim() : ""),
      team_b: teamB ?? (typeof fields.team_b === "string" ? fields.team_b.trim() : ""),
      game_date: typeof fields.game_date === "string" ? fields.game_date : "",
      research_question: question,
      analysis_category: category
    }
  };
}
function serviceKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    try {
      const value = JSON.parse(keys).default;
      if (typeof value === "string" && value) return value;
      if (value && typeof value.key === "string") return value.key;
    } catch {
      // Continue to the server-side compatibility fallback.
    }
  }
  const fallback = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (fallback) return fallback;
  throw new Error("Server-side Supabase key is not configured");
}
function adminClient(deadline: number): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL");
  if (!url) throw new Error("Supabase URL is not configured");
  const key = serviceKey();
  const limitedFetch: typeof fetch = async (input, init = {}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DOMException("Deadline exceeded", "TimeoutError");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      return await fetch(input, { ...init, signal: init.signal ?? controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: limitedFetch }
  });
}
async function getSettings(admin: SupabaseClient): Promise<Settings> {
  const result = await admin.from("agent_settings")
    .select("setting_key, setting_value")
    .in("setting_key", ["paused", "max_research_seconds", "max_tool_calls"]);
  if (result.error || !result.data) throw new Error("settings_unavailable");
  const values = new Map(result.data.map((row) => [row.setting_key, row.setting_value]));
  if (!values.has("paused") || !values.has("max_research_seconds") || !values.has("max_tool_calls")) {
    throw new Error("settings_incomplete");
  }
  return {
    paused: values.get("paused") === true,
    maxResearchSeconds: Number(values.get("max_research_seconds")),
    maxToolCalls: Number(values.get("max_tool_calls"))
  };
}
function requestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null;
}
function transient(error: { code?: string; status?: number } | null): boolean {
  if (!error) return false;
  const status = Number(error.status ?? 0);
  return status === 429 || status >= 500 || error.code === "FETCH_ERROR" || error.code === "ECONNRESET";
}
async function saveException(admin: SupabaseClient, id: string, userId: string, fields: Fields, code: string, attempts: number) {
  await admin.from("validation_exceptions").upsert({
    request_id: id,
    requester_id: userId,
    error_code: code,
    details: code === "timeout" ? "T02 exceeded its 10-second task limit." : "T02 could not save the request; it is blocked for reviewer review.",
    attempt_count: attempts,
    request_fields: fields
  }, { onConflict: "request_id" });
}
async function handle(request: Request): Promise<Response> {
  const started = Date.now();
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method === "GET") {
    try {
      const settings = await getSettings(adminClient(Date.now() + 5000));
      const oddsReady = Boolean(Deno.env.get("THE_ODDS_API_KEY"));
      const message = settings.paused
        ? "BetBrief is paused."
        : oddsReady
        ? "Request validation and research connectors are configured."
        : "Request validation is ready; odds research awaits its Supabase Secret.";
      return json(200, { ok: true, ready: true, message, statuses: STATUSES, ...usage(Date.now() - started) });
    } catch {
      return json(200, { ok: true, ready: false, message: "Backend setup is incomplete; ask the assigned reviewer.", statuses: STATUSES, ...usage(Date.now() - started) });
    }
  }
  if (request.method !== "POST") {
    return json(405, { ok: false, status: "validation_failed", reasons: ["Use GET or POST."], dry_run: false, ...usage(Date.now() - started) });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json(400, { ok: false, status: "correction_required", reasons: ["Send the request fields as JSON."], dry_run: false, ...usage(Date.now() - started) });
  }
  const dryRun = body.dry_run === true;
  if (body.model !== undefined && (!dryRun || body.action !== "draft" || !["gpt-6-luna", "gpt-6-sol", "claude-haiku-4-5-20251001", "claude-sonnet-5", "claude-haiku-5-5", "claude-sonnet-5-5"].includes(String(body.model)))) {
    return json(400, { ok: false, status: "validation_failed", reasons: ["A model override is allowed only for a dry-run draft, and only GPT-6 Luna or GPT-6 Sol is allowed."], dry_run: dryRun, ...usage(Date.now() - started) });
  }

  const deadline = started + (body.action === "research" ? 180000 : body.action === "draft" ? 60000 : 10000);
  const admin = adminClient(deadline);
  let settings: Settings;
  try {
    settings = await getSettings(admin);
  } catch {
    return json(503, { ok: false, status: "validation_failed", reasons: ["Agent settings could not be read; the request was not saved."], dry_run: dryRun, ...usage(Date.now() - started) });
  }
  if (settings.paused && body.action !== "controls") {
    return json(200, { ok: true, status: "paused", reasons: ["A signed-in reviewer has paused BetBrief."], dry_run: dryRun, ...usage(Date.now() - started) });
  }

  if (body.action !== undefined && body.action !== "" && body.action !== "research" && body.action !== "draft" && body.action !== "review" && body.action !== "controls") {
    return json(400, { ok: false, status: "validation_failed", reasons: ["Use the supported agent action."], dry_run: dryRun, ...usage(Date.now() - started) });
  }
  if (body.action === "research") {
    return await handleResearch(request, body, admin, settings, started);
  }
  if (body.action === "draft") {
    return await handleDraft(request, body, admin, started);
  }
  if (body.action === "review") {
    return await handleReview(request, body, admin, started);
  }
  if (body.action === "controls") {
    return await handleControls(request, body, admin, started);
  }

  const id = requestId(body.request_id) ?? crypto.randomUUID();
  const revision = Number.isInteger(body.revision) && Number(body.revision) > 0 ? Number(body.revision) : 1;
  const result = validate(body as Fields);
  const checked = {
    ...result,
    settings_checked: {
      paused: settings.paused,
      research_max_seconds: settings.maxResearchSeconds,
      research_max_tool_calls: settings.maxToolCalls,
      task_timeout_seconds: 10,
      task_max_retries: 1
    },
    dry_run: dryRun
  };
  if (dryRun) {
    return json(200, { ok: true, request_id: id, revision_no: revision, status: result.status, reasons: result.reasons, dry_run: true, ...usage(Date.now() - started) });
  }

  const token = request.headers.get("x-betbrief-user-token");
  if (!token) {
    return json(401, { ok: false, status: "validation_failed", reasons: ["Sign in before submitting a request."], dry_run: false, ...usage(Date.now() - started) });
  }
  let user;
  try {
    const identity = await admin.auth.getUser(token);
    if (identity.error || !identity.data.user) {
      return json(401, { ok: false, status: "validation_failed", reasons: ["Your sign-in could not be verified. Sign in again."], dry_run: false, ...usage(Date.now() - started) });
    }
    user = identity.data.user;
  } catch {
    return json(401, { ok: false, status: "validation_failed", reasons: ["Your sign-in could not be verified. Sign in again."], dry_run: false, ...usage(Date.now() - started) });
  }
  const fields = result.normalized_fields;
  let saved: Record<string, unknown> | null = null;
  let lastError: { code?: string; status?: number } | null = null;
  let attempts = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    attempts = attempt + 1;
    const write = await admin.rpc("submit_research_request", {
      p_request_id: id,
      p_revision: revision,
      p_requester_id: user.id,
      p_fields: fields,
      p_validation: checked
    });
    if (!write.error) {
      saved = write.data as Record<string, unknown>;
      lastError = null;
      break;
    }
    lastError = write.error;
    if (attempt === 0 && transient(write.error) && Date.now() + 1000 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    break;
  }

  if (lastError || !saved) {
    const errorCode = Date.now() >= deadline ? "timeout" : "request_write_failed";
    try { await saveException(admin, id, user.id, fields, errorCode, attempts); } catch { /* Failure stays blocked and is returned safely. */ }
    return json(503, {
      ok: false, request_id: id, status: "validation_failed",
      reasons: ["The request could not be safely recorded. It is blocked for reviewer review."],
      dry_run: false, ...usage(Date.now() - started)
    });
  }
  const status = typeof saved.status === "string" ? saved.status : result.status;
  const ok = status === "validated" || status === "correction_required";
  return json(ok ? 200 : 500, {
    ok, request_id: id, revision_no: revision, status,
    reasons: Array.isArray(saved.reasons) ? saved.reasons : result.reasons,
    dry_run: false, ...usage(Date.now() - started)
  });
}

Deno.serve(async (request) => {
  const started = Date.now();
  try {
    return await handle(request);
  } catch {
    return json(500, {
      ok: false,
      status: "validation_failed",
      reasons: ["An unexpected technical error stopped the request. It remains blocked for reviewer review."],
      dry_run: false,
      ...usage(Date.now() - started)
    });
  }
});
