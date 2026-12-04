const SUPABASE_URL = "https://uamorxhlthpqcynrdxrd.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_y81poRczid3Zq3MLdqMS-g_LlCQAh92";
const AGENT_URL = SUPABASE_URL + "/functions/v1/agent";
const TEAMS = [
  "Arizona Cardinals","Atlanta Falcons","Baltimore Ravens","Buffalo Bills","Carolina Panthers","Chicago Bears","Cincinnati Bengals","Cleveland Browns",
  "Dallas Cowboys","Denver Broncos","Detroit Lions","Green Bay Packers","Houston Texans","Indianapolis Colts","Jacksonville Jaguars","Kansas City Chiefs",
  "Las Vegas Raiders","Los Angeles Chargers","Los Angeles Rams","Miami Dolphins","Minnesota Vikings","New England Patriots","New Orleans Saints",
  "New York Giants","New York Jets","Philadelphia Eagles","Pittsburgh Steelers","San Francisco 49ers","Seattle Seahawks","Tampa Bay Buccaneers",
  "Tennessee Titans","Washington Commanders"
];
const CATEGORIES = { game_winner: "Game winner", spread: "Point spread", game_total: "Game total" };
const byId = function(id) { return document.getElementById(id); };
const ui = {
  sessionLabel: byId("session-label"), signInPanel: byId("sign-in-panel"), appPanel: byId("app-panel"),
  signInForm: byId("sign-in-form"), signInStatus: byId("sign-in-status"), signOut: byId("sign-out"),
  setupBanner: byId("setup-banner"), setupMessage: byId("setup-message"), requestForm: byId("request-form"),
  formHeading: byId("form-heading"), submitButton: byId("submit-request"), cancelEdit: byId("cancel-edit"),
  teamA: byId("team-a"), teamB: byId("team-b"), gameDate: byId("game-date"), category: byId("analysis-category"),
  question: byId("research-question"), contact: byId("contact-destination"), requestStatus: byId("request-status"),
  requestList: byId("request-list"), refresh: byId("refresh-requests"), teamControls: byId("team-controls"),
  controlsContent: byId("controls-content"), controlsStatus: byId("controls-status"), refreshControls: byId("refresh-controls"),
  themeToggle: byId("theme-toggle")
};
let client = null;
let session = null;
let correction = null;

function canReview() {
  return Boolean(session && session.user && session.user.app_metadata && session.user.app_metadata.betbrief_role === "reviewer");
}
function canResearchRequest(row) {
  return Boolean(session && session.user && session.user.app_metadata &&
    session.user.app_metadata.betbrief_role === "reviewer" &&
    row.assigned_reviewer_id === session.user.id);
}
function canRequestReport(row) {
  return Boolean(session && session.user && row.requester_id === session.user.id &&
    ["validated", "evidence_ready"].includes(row.status));
}
function canDraftRequest(row) {
  if (!session || !session.user || !session.user.app_metadata) return false;
  return session.user.app_metadata.betbrief_role === "reviewer" &&
    row.assigned_reviewer_id === session.user.id && row.status === "pending_review";
}

function message(element, text, tone) {
  element.textContent = text || "";
  if (tone) element.dataset.tone = tone;
  else delete element.dataset.tone;
}
function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  ui.themeToggle.textContent = dark ? "Light mode" : "Dark mode";
  ui.themeToggle.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
  ui.themeToggle.setAttribute("aria-pressed", String(dark));
}
function signedIn(value) {
  ui.signInPanel.classList.toggle("hidden", value);
  ui.appPanel.classList.toggle("hidden", !value);
  ui.signOut.classList.toggle("hidden", !value);
  ui.teamControls.classList.toggle("hidden", !value || !canReview());
  ui.sessionLabel.textContent = value ? "Signed-in research desk" : "Private research desk";
}
function fillTeams() {
  [ui.teamA, ui.teamB].forEach(function(select) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a team";
    select.appendChild(placeholder);
    TEAMS.forEach(function(team) {
      const option = document.createElement("option");
      option.value = team;
      option.textContent = team;
      select.appendChild(option);
    });
  });
}
function displayDate(value) {
  if (!value) return "Date needs correction";
  const parts = value.slice(0, 10).split("-");
  return parts.length === 3 ? parts[1] + "/" + parts[2] + "/" + parts[0] : value;
}
function statusLabel(value) {
  const labels = { validated: "Validated", correction_required: "Needs correction", validation_failed: "Reviewer review", researching: "Research in progress", evidence_ready: "Evidence collected", held: "Held for review", pending_review: "Pending human review", revision_requested: "One more research pass approved", approved: "Approved · awaiting manual delivery", closed: "Closed", paused: "Paused" };
  return labels[value] || value || "Unknown";
}
function addText(parent, tag, content, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = String(content == null ? "" : content);
  parent.appendChild(node);
  return node;
}
function sourceName(value) {
  const names = { nflverse: "nflverse", sleeper: "Sleeper", the_odds_api: "The Odds API", weather_gov: "weather.gov" };
  return names[value] || "Approved source";
}
function evidenceTitle(row) {
  const titles = {
    nflverse_schedule: "Game schedule",
    nflverse_team_stats: "Team statistics",
    sleeper_injuries: "Player injury information",
    weather_gov: "Game-day weather"
  };
  if (row.evidence_key === "the_odds_api" || String(row.evidence_key || "").startsWith("odds_")) return "Sportsbook odds";
  return titles[row.evidence_key] || "Matchup evidence";
}
function requestedOddsMarket(category) {
  return category === "spread" ? "spreads" : category === "game_total" ? "totals" : "h2h";
}
function marketName(value) {
  const names = { h2h: "game-winner", spreads: "point-spread", totals: "game-total" };
  return names[value] || "unknown";
}
function oddsMarketMatches(row, category) {
  return row.source_name !== "the_odds_api" || Boolean(row.content && row.content.market) && row.content.market === requestedOddsMarket(category);
}
function evidenceStatus(row, category) {
  if (row.source_name === "the_odds_api" && !row.content?.market) return "Market unknown";
  if (row.source_name === "the_odds_api" && !oddsMarketMatches(row, category)) return "Wrong market";
  if (row.result_status === "available") return "Available";
  if (row.result_status === "not_applicable") return "Not needed";
  if (row.result_status === "unavailable" && /skipped/i.test(String(row.limitation || ""))) return "Skipped";
  if (row.result_status === "unavailable") return "Unavailable";
  if (row.result_status === "unverified") return "Unverified";
  return "Status unknown";
}
function shortDate(value) {
  if (!value) return "time unavailable";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "time unavailable" : date.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}
function teamDisplay(value) {
  const names = { BUF: "Buffalo Bills", NE: "New England Patriots" };
  return names[value] || value || "Team";
}
function addEvidenceDetails(parent, label, values) {
  if (!values || !values.length) return;
  const details = document.createElement("details");
  details.className = "evidence-details";
  addText(details, "summary", label, "evidence-details-toggle");
  const list = document.createElement("ul");
  list.className = "evidence-details-list";
  values.forEach(function(value) { addText(list, "li", value); });
  details.appendChild(list);
  parent.appendChild(details);
}
function renderEvidence(parent, rows, category) {
  if (!rows || !rows.length) return;
  const section = document.createElement("section");
  section.className = "evidence-section";
  addText(section, "h4", "Sources checked", "evidence-heading");
  rows.forEach(function(row) {
    const card = document.createElement("article");
    card.className = "evidence-item";
    const header = document.createElement("div");
    header.className = "evidence-top";
    const heading = document.createElement("div");
    heading.className = "evidence-heading-group";
    addText(heading, "strong", evidenceTitle(row), "evidence-title");
    addText(heading, "span", "Source: " + sourceName(row.source_name), "evidence-source");
    header.appendChild(heading);
    const badge = addText(header, "span", evidenceStatus(row, category), "evidence-badge");
    badge.dataset.status = row.source_name === "the_odds_api" && !oddsMarketMatches(row, category) ? "unverified" : row.result_status || "unknown";
    card.appendChild(header);
    const dates = [];
    if (row.fetched_at) dates.push("Retrieved " + shortDate(row.fetched_at));
    if (row.provider_updated_at) dates.push("Source updated " + shortDate(row.provider_updated_at));
    if (dates.length) addText(card, "p", dates.join(" · "), "evidence-meta");
    const content = row.content || {};
    if (row.evidence_key === "nflverse_schedule" && row.result_status === "available") {
      const schedule = [content.schedule_date, content.game_time, content.stadium, content.location].filter(Boolean).join(" · ");
      addText(card, "p", schedule || "The schedule matched this matchup.", "evidence-summary");
    } else if (row.evidence_key === "nflverse_team_stats" && Array.isArray(content.rows)) {
      const weeksByTeam = {};
      content.rows.forEach(function(item) {
        const team = String(item.team || "");
        weeksByTeam[team] = weeksByTeam[team] || [];
        if (item.week != null) weeksByTeam[team].push(Number(item.week));
      });
      const teamSummary = Object.keys(weeksByTeam).map(function(team) {
        return teamDisplay(team) + ": weeks " + Array.from(new Set(weeksByTeam[team])).sort(function(a, b) { return a - b; }).join(", ");
      });
      const range = content.week_range ? "Weeks " + content.week_range : "weekly records";
      addText(card, "p", "Season " + content.season + " · " + (content.sample_size || content.rows.length) + " weekly team records · " + range, "evidence-summary");
      if (teamSummary.length) addText(card, "p", teamSummary.join(". ") + ".", "evidence-summary");
      const stats = content.rows.map(function(item) {
        const metrics = [item.epa != null ? "EPA " + item.epa : "", item.success_rate != null ? "success " + item.success_rate : ""].filter(Boolean).join(" · ");
        return [teamDisplay(item.team), "week " + item.week, metrics].filter(Boolean).join(" — ");
      });
      addEvidenceDetails(card, "View weekly statistics", stats);
    } else if (row.evidence_key === "sleeper_injuries" && Array.isArray(content.players)) {
      const players = content.players.slice(0, 12).map(function(player) {
        return [player.name, player.team, player.position, player.injury_status, player.practice_participation, player.news_updated].filter(Boolean).join(" · ");
      });
      addText(card, "p", players.length ? players.length + " player record(s) returned." : String(content.notice || "No injury details returned."), "evidence-summary");
      addEvidenceDetails(card, "View player records", players);
      if (content.notice) addText(card, "p", content.notice, "evidence-meta");
    } else if (row.source_name === "the_odds_api" && Array.isArray(content.bookmakers)) {
      const books = content.bookmakers.slice(0, 8).map(function(book) {
        const outcomes = Array.isArray(book.outcomes) ? book.outcomes.map(function(outcome) { return outcome.name + " " + outcome.price + (outcome.point != null ? " (" + outcome.point + ")" : ""); }).join(", ") : "";
        return [book.bookmaker, book.last_update, outcomes].filter(Boolean).join(" · ");
      });
      const bookNames = content.bookmakers.slice(0, 8).map(function(book) { return book.bookmaker; }).filter(Boolean);
      addText(card, "p", bookNames.length ? "Quotes returned by " + bookNames.length + " sportsbook(s): " + bookNames.join(", ") + "." : "No matching, attributed quote was returned.", "evidence-summary");
      addEvidenceDetails(card, "View prices and update times", books);
      if (content.credits_remaining != null) addText(card, "p", "Provider reports " + content.credits_remaining + " credits remaining.", "evidence-meta");
    } else if (row.source_name === "weather_gov" && Array.isArray(content.periods)) {
      const periods = content.periods.map(function(period) { return [period.startTime, period.shortForecast, period.temperature + "°" + period.temperatureUnit, period.windSpeed + " " + period.windDirection].filter(Boolean).join(" · "); });
      if (periods.length) addText(card, "p", periods.length + " forecast period(s) returned.", "evidence-summary");
      addEvidenceDetails(card, "View forecast periods", periods);
    }
    if (row.source_name === "the_odds_api" && !oddsMarketMatches(row, category)) {
      const mismatch = content.market
        ? "These are " + marketName(content.market) + " odds, but this request asks for " + marketName(requestedOddsMarket(category)) + " analysis."
        : "The returned odds do not identify their market, so they cannot be checked against this request.";
      addText(card, "p", mismatch + " They are not used in the takeaway.", "evidence-limitation");
    } else if (row.limitation) addText(card, "p", row.limitation, "evidence-limitation");
    const allowed = ["https://api.weather.gov/", "https://api.the-odds-api.com/v4/sports/americanfootball_nfl/", "https://api.sleeper.app/v1/players/nfl", "https://github.com/nflverse/nflverse-data/releases/", "https://release-assets.githubusercontent.com/"];
    if (typeof row.source_url === "string" && allowed.some(function(prefix) { return row.source_url.startsWith(prefix); })) {
      const link = document.createElement("a");
      link.href = row.source_url; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = "Open source";
      link.className = "evidence-link"; card.appendChild(link);
    }
    section.appendChild(card);
  });
  parent.appendChild(section);
}
function renderRequests(rows, evidenceRows, releases) {
  ui.requestList.replaceChildren();
  if (!rows || rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "No requests yet. Your new requests will appear here.";
    ui.requestList.appendChild(empty);
    return;
  }
  const evidenceByRequest = {};
  (evidenceRows || []).forEach(function(row) {
    evidenceByRequest[row.request_id] = evidenceByRequest[row.request_id] || [];
    evidenceByRequest[row.request_id].push(row);
  });
  const releasesByRequest = {};
  (releases || []).forEach(function(row) { releasesByRequest[row.request_id] = row; });
  rows.forEach(function(row) {
    const item = document.createElement("article");
    item.className = "request-item";
    const top = document.createElement("div");
    top.className = "request-item-top";
    const text = document.createElement("div");
    const title = document.createElement("h3");
    title.className = "request-title";
    title.textContent = row.team_a + " vs. " + row.team_b;
    if (canReview()) title.title = "Request ID: " + row.id;
    const date = document.createElement("p");
    date.className = "request-date";
    date.textContent = displayDate(row.game_date) + " · " + (CATEGORIES[row.analysis_category] || "Research");
    text.append(title, date);
    if (canReview()) addText(text, "p", "Request ID: " + row.id, "request-date");
    const badge = document.createElement("span");
    badge.className = "request-status";
    badge.dataset.status = row.status;
    badge.textContent = row.closure_kind === "requester_response_deadline_expired" ? "Closed · requester deadline" : row.closure_kind === "technical_error_deadline_expired" ? "Closed · technical issue" : row.closure_kind === "review_deadline_expired" ? "Closed · review deadline" : statusLabel(row.status);
    top.append(text, badge);
    item.appendChild(top);

    if (row.response_due_at) {
      const due = new Date(row.response_due_at);
      const overdue = due.getTime() <= Date.now();
      const dueText = row.deadline_kind === "requester_correction" ? "Requester correction due" : row.deadline_kind === "coordinator_exception" ? "Reviewer response due" : "Human review due";
      addText(item, "p", dueText + ": " + due.toLocaleString() + (overdue ? " · OVERDUE" : ""), overdue ? "request-reasons" : "muted small");
      if (overdue && row.deadline_kind && canReview() && row.assigned_reviewer_id === session.user.id) {
        const closeDue = document.createElement("button"); closeDue.className = "edit-request"; closeDue.type = "button"; closeDue.textContent = "Close overdue request with explanation";
        closeDue.addEventListener("click", async function() {
          const reason = window.prompt("Explain why this request is being closed after its one-business-day deadline:");
          if (reason === null || reason.trim().length < 3) return;
          const result = await controlCall("close_overdue", { request_id: row.id, reason: reason.trim() });
          message(ui.requestStatus, result.ok ? "Request closed. The requester can see the explanation in their account." : (result.reasons || ["Could not close the overdue request."]).join(" "), result.ok ? "success" : "warning");
          await refreshRequests();
        });
        item.appendChild(closeDue);
      }
    }

    const reasons = Array.isArray(row.correction_feedback) ? row.correction_feedback : [];
    if (reasons.length) {
      const block = document.createElement("div");
      block.className = "request-reasons";
      const label = document.createElement("strong");
      label.textContent = "Please correct:";
      const list = document.createElement("ul");
      reasons.forEach(function(reason) {
        const li = document.createElement("li");
        li.textContent = String(reason);
        list.appendChild(li);
      });
      block.append(label, list);
      item.appendChild(block);
    }
    if (row.closure_reason) addText(item, "p", "Closed with this explanation: " + row.closure_reason, "request-reasons");
    if (row.status === "correction_required") {
      const edit = document.createElement("button");
      edit.className = "edit-request";
      edit.type = "button";
      edit.textContent = "Correct this request";
      edit.addEventListener("click", function() { startCorrection(row); });
      item.appendChild(edit);
    }
    if (canRequestReport(row)) {
      const report = document.createElement("button");
      report.className = "edit-request research-request";
      report.type = "button";
      report.textContent = row.status === "evidence_ready" ? "Finish my report" : "Get my report";
      report.addEventListener("click", function() { runOnDemandReport(row, report); });
      item.appendChild(report);
    }
    if ((row.status === "validated" || row.status === "revision_requested") && canResearchRequest(row)) {
      const research = document.createElement("button");
      research.className = "edit-request research-request";
      research.type = "button";
      const passNo = row.status === "revision_requested" ? 2 : 1;
      research.textContent = passNo === 2 ? "Run authorized second pass" : "Gather matchup evidence";
      research.addEventListener("click", function() { startResearch(row, research, passNo); });
      item.appendChild(research);
    }
    if (canDraftRequest(row) && (row.status === "evidence_ready" || row.status === "pending_review" || row.status === "held")) {
      const draftButton = document.createElement("button");
      draftButton.className = "edit-request research-request";
      draftButton.type = "button";
      draftButton.textContent = row.status === "pending_review" ? "Open saved draft" : row.status === "held" ? "Retry or check draft" : "Draft report";
      draftButton.addEventListener("click", function() { startDraft(row, draftButton, item); });
      item.appendChild(draftButton);
    }
    renderEvidence(item, evidenceByRequest[row.id], row.analysis_category);
    const release = releasesByRequest[row.id];
    if (release && (release.status === "delivered" || (canReview() && release.reviewer_id === session.user.id))) {
      renderRelease(item, row, release);
    }
    if (canReview() && ["pending_review", "held", "evidence_ready"].includes(row.status)) {
      renderReviewControls(item, row);
    }
    ui.requestList.appendChild(item);
  });
}
async function refreshRequests() {
  if (!client || !session) return;
  const loading = document.createElement("p");
  loading.className = "empty-state";
  loading.textContent = "Loading your requests…";
  ui.requestList.replaceChildren(loading);
  const result = await client.from("requests")
    .select("id, requester_id, contact_destination, team_a, team_b, game_date, analysis_category, status, current_revision, correction_feedback, validation_result, created_at, assigned_reviewer_id, additional_pass_used, closure_reason,response_due_at,deadline_kind,closed_at,closure_kind")
    .order("created_at", { ascending: false }).limit(25);
  if (result.error) {
    const error = document.createElement("p");
    error.className = "empty-state";
    error.textContent = "Your requests could not be loaded. Refresh or ask the assigned reviewer.";
    ui.requestList.replaceChildren(error);
    return;
  }
  const ids = result.data.map(function(row) { return row.id; });
  let evidenceRows = [];
  let releaseRows = [];
  if (ids.length && canReview()) {
    const evidence = await client.from("research_evidence").select("request_id,evidence_key,source_name,source_url,fetched_at,provider_updated_at,result_status,content,limitation").in("request_id", ids).order("fetched_at", { ascending: true });
    if (!evidence.error) evidenceRows = evidence.data || [];
  }
  if (ids.length) {
    const releases = await client.from("report_releases").select("id,request_id,report_draft_id,reviewer_id,status,content_markdown,delivered_to,approved_at,delivered_at,delivery_failure_reason,delivery_on_hold,delivery_hold_reason").in("request_id", ids).order("approved_at", { ascending: false });
    if (!releases.error) releaseRows = releases.data || [];
  }
  renderRequests(result.data, evidenceRows, releaseRows);
  await loadTeamControls();
}

async function controlCall(intent, fields) {
  if (!client || !session) return { ok: false, reasons: ["Sign in to use team controls."] };
  const current = await client.auth.getSession();
  const token = current.data?.session?.access_token || "";
  if (!token) return { ok: false, reasons: ["Your sign-in expired. Please sign in again."] };
  const response = await fetch(AGENT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token },
    body: JSON.stringify(Object.assign({ action: "controls", intent: intent }, fields || {}))
  });
  return await response.json();
}

function renderTeamControls(data) {
  ui.controlsContent.replaceChildren();
  const rows = data.settings || [];
  const setting = function(key) { return rows.find(function(row) { return row.setting_key === key; }); };
  const paused = setting("paused");
  const seconds = setting("max_research_seconds");
  const calls = setting("max_tool_calls");
  const pauseBox = document.createElement("section");
  pauseBox.className = "control-block";
  addText(pauseBox, "h3", "Agent switch");
  addText(pauseBox, "p", paused?.setting_value === true ? "BetBrief is paused. Research, drafting, and delivery are stopped." : "BetBrief is running.", "muted small");
  const pauseReason = document.createElement("input");
  pauseReason.type = "text"; pauseReason.placeholder = "Reason for changing the switch"; pauseReason.maxLength = 500;
  const pauseButton = document.createElement("button"); pauseButton.className = "edit-request"; pauseButton.type = "button";
  pauseButton.textContent = paused?.setting_value === true ? "Resume BetBrief" : "Pause BetBrief";
  pauseButton.addEventListener("click", async function() {
    if (pauseReason.value.trim().length < 3) { message(ui.controlsStatus, "Add a reason of at least 3 characters.", "warning"); return; }
    const result = await controlCall("update_setting", { key: "paused", value: paused?.setting_value !== true, reason: pauseReason.value.trim() });
    message(ui.controlsStatus, result.ok ? "Pause switch updated and recorded." : (result.reasons || ["Could not update the switch."]).join(" "), result.ok ? "success" : "error");
    if (result.ok) await loadTeamControls();
  });
  pauseBox.append(pauseReason, pauseButton);
  if (paused?.change_reason) addText(pauseBox, "p", "Last reason: " + paused.change_reason, "muted small");
  ui.controlsContent.appendChild(pauseBox);

  if (canReview()) {
    const limitsBox = document.createElement("section"); limitsBox.className = "control-block";
    addText(limitsBox, "h3", "Research limits");
    const limitsForm = document.createElement("div"); limitsForm.className = "field-pair";
    const secondsLabel = document.createElement("label"); secondsLabel.textContent = "Maximum seconds (1–180)";
    const secondsInput = document.createElement("input"); secondsInput.type = "number"; secondsInput.min = "1"; secondsInput.max = "180"; secondsInput.step = "1"; secondsInput.value = String(Number(seconds?.setting_value ?? 180)); secondsLabel.appendChild(secondsInput);
    const callsLabel = document.createElement("label"); callsLabel.textContent = "Maximum source calls (1–8)";
    const callsInput = document.createElement("input"); callsInput.type = "number"; callsInput.min = "1"; callsInput.max = "8"; callsInput.step = "1"; callsInput.value = String(Number(calls?.setting_value ?? 8)); callsLabel.appendChild(callsInput);
    limitsForm.append(secondsLabel, callsLabel);
    const limitReason = document.createElement("input"); limitReason.type = "text"; limitReason.placeholder = "Reason for changing research limits"; limitReason.maxLength = 500;
    const saveLimits = document.createElement("button"); saveLimits.className = "edit-request"; saveLimits.type = "button"; saveLimits.textContent = "Save limits";
    saveLimits.addEventListener("click", async function() {
      const reason = limitReason.value.trim();
      if (reason.length < 3) { message(ui.controlsStatus, "Add a reason of at least 3 characters.", "warning"); return; }
      const a = await controlCall("update_setting", { key: "max_research_seconds", value: Number(secondsInput.value), reason: reason });
      if (!a.ok) { message(ui.controlsStatus, (a.reasons || ["Could not update research time."]).join(" "), "error"); return; }
      const b = await controlCall("update_setting", { key: "max_tool_calls", value: Number(callsInput.value), reason: reason });
      message(ui.controlsStatus, b.ok ? "Research limits updated and each change recorded." : (b.reasons || ["The second limit could not be updated."]).join(" "), b.ok ? "success" : "error");
      if (b.ok) await loadTeamControls();
    });
    limitsBox.append(limitsForm, limitReason, saveLimits);
    if (seconds?.change_reason || calls?.change_reason) addText(limitsBox, "p", "Last limit-change reason: " + (calls?.change_reason || seconds?.change_reason), "muted small");
    ui.controlsContent.appendChild(limitsBox);

    const lessonsBox = document.createElement("section"); lessonsBox.className = "control-block"; addText(lessonsBox, "h3", "Reviewer lessons");
    addText(lessonsBox, "p", "Lessons come only from recorded review decisions. They can add a check, never approve a report or relax a rule.", "muted small");
    (data.lessons || []).forEach(function(lesson) {
      const row = document.createElement("div"); row.className = "control-row";
      const copy = addText(row, "p", lesson.topic + " · " + lesson.outcome + " · " + lesson.lesson, "muted small");
      const toggle = document.createElement("button"); toggle.className = "edit-request"; toggle.type = "button"; toggle.textContent = lesson.active ? "Switch off" : "Switch on";
      toggle.addEventListener("click", async function() { const result = await controlCall("toggle_lesson", { lesson_id: lesson.id, active: !lesson.active }); message(ui.controlsStatus, result.ok ? "Lesson updated." : (result.reasons || ["Could not update lesson."]).join(" "), result.ok ? "success" : "error"); if (result.ok) await loadTeamControls(); });
      row.append(toggle); lessonsBox.appendChild(row);
    });
    if (!(data.lessons || []).length) addText(lessonsBox, "p", "No reviewer lessons yet. They are created after a reasoned review decision.", "muted small");
    ui.controlsContent.appendChild(lessonsBox);

    const problemsBox = document.createElement("section"); problemsBox.className = "control-block"; addText(problemsBox, "h3", "Reported problems");
    (data.problems || []).forEach(function(problem) {
      const row = document.createElement("div"); row.className = "control-row";
      addText(row, "p", problem.note, "muted small");
      const resolution = document.createElement("input"); resolution.type = "text"; resolution.placeholder = "Correction and outcome"; resolution.maxLength = 1000;
      const resolve = document.createElement("button"); resolve.className = "edit-request"; resolve.type = "button"; resolve.textContent = "Resolve problem";
      resolve.addEventListener("click", async function() { const result = await controlCall("resolve_problem", { problem_id: problem.id, resolution: resolution.value.trim() }); message(ui.controlsStatus, result.ok ? "Problem resolved; delivery hold updated." : (result.reasons || ["Could not resolve problem."]).join(" "), result.ok ? "success" : "error"); if (result.ok) await loadTeamControls(); });
      row.append(resolution, resolve); problemsBox.appendChild(row);
    });
    if (!(data.problems || []).length) addText(problemsBox, "p", "No open problem reports.", "muted small");
    ui.controlsContent.appendChild(problemsBox);
  }
  addText(ui.controlsContent, "p", "Today’s AI draft runs: " + (data.daily_draft_runs ?? "unavailable") + " / " + (data.daily_draft_limit || 10), "muted small");
}

async function loadTeamControls() {
  if (!client || !session || !canReview()) return;
  const result = await controlCall("get", {});
  if (!result.ok) { message(ui.controlsStatus, (result.reasons || ["Team settings could not be loaded."]).join(" "), "warning"); return; }
  message(ui.controlsStatus, "Settings are read on every agent run. Changes include a reason and audit entry.");
  renderTeamControls(result);
}
async function startResearch(row, button, passNo) {
  if (!client || !session || !canResearchRequest(row)) return;
  const current = await client.auth.getSession();
  const token = current.data && current.data.session ? current.data.session.access_token : "";
  if (!token) { message(ui.requestStatus, "Your sign-in expired. Please sign in again.", "warning"); return; }
  button.disabled = true;
  button.textContent = "Gathering approved sources…";
  try {
    const response = await fetch(AGENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token },
      body: JSON.stringify({ action: "research", request_id: row.id, pass_no: passNo || 1 })
    });
    const result = await response.json();
    if (result.status === "completed") message(ui.requestStatus, "Evidence collected and saved with its source links and times. You can now draft a report for human review.", "success");
    else if (result.status === "held") message(ui.requestStatus, (Array.isArray(result.reasons) ? result.reasons.join(" ") + " " : "") + "The evidence is held for human review.", "warning");
    else message(ui.requestStatus, Array.isArray(result.reasons) ? result.reasons.join(" ") : "Research could not start.", "error");
    await refreshRequests();
  } catch {
    message(ui.requestStatus, "Connection problem. Refresh Research activity before trying again; the research run may already be recorded.", "error");
    await refreshRequests();
  }
}
async function startDraft(row, button, parent) {
  if (!client || !session || !canDraftRequest(row)) return;
  const current = await client.auth.getSession();
  const token = current.data && current.data.session ? current.data.session.access_token : "";
  if (!token) { message(ui.requestStatus, "Your sign-in expired. Please sign in again.", "warning"); return; }
  button.disabled = true;
  button.textContent = "Drafting from saved evidence…";
  try {
    const response = await fetch(AGENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token },
      body: JSON.stringify({ action: "draft", request_id: row.id })
    });
    const result = await response.json();
    if (result.draft && result.draft.content_markdown) {
      const preview = document.createElement("section");
      preview.className = "report-preview";
      const heading = document.createElement("h4");
      heading.textContent = "Draft — Pending Human Review";
      const notice = document.createElement("p");
      notice.textContent = "This report is not approved or sent. A reviewer must check it.";
      const content = document.createElement("pre");
      content.className = "report-content";
      content.textContent = result.draft.content_markdown;
      preview.append(heading, notice, content);
      parent.appendChild(preview);
      message(ui.requestStatus, "Draft saved for human review. It has not been approved or sent.", "success");
    } else {
      const reasons = Array.isArray(result.reasons) ? result.reasons.join(" ") : "The report could not be drafted.";
      message(ui.requestStatus, reasons, result.status === "draft_failed" || result.status === "held" ? "warning" : "error");
    }
    await refreshRequests();
  } catch {
    message(ui.requestStatus, "Connection problem. Open the request again before retrying; the draft may already be saved.", "error");
  } finally {
    button.disabled = false;
    button.textContent = row.status === "pending_review" ? "Open saved draft" : row.status === "held" ? "Retry or check draft" : "Draft report";
  }
}
async function runOnDemandReport(row, button) {
  if (!client || !session || !row || row.requester_id !== session.user.id) return;
  const current = await client.auth.getSession();
  const token = current.data && current.data.session ? current.data.session.access_token : "";
  if (!token) { message(ui.requestStatus, "Your sign-in expired. Please sign in again.", "warning"); return; }
  if (button) {
    button.disabled = true;
    button.textContent = row.status === "evidence_ready" ? "Preparing report…" : "Gathering evidence…";
  }
  const headers = { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token };
  try {
    if (row.status === "validated") {
      message(ui.requestStatus, "BetBrief is gathering approved sources for your request…", "success");
      const researchResponse = await fetch(AGENT_URL, {
        method: "POST", headers,
        body: JSON.stringify({ action: "research", request_id: row.id, pass_no: 1 })
      });
      const research = await researchResponse.json();
      if (research.status !== "completed") {
        const reasons = Array.isArray(research.reasons) ? research.reasons.join(" ") : "Research could not be completed.";
        message(ui.requestStatus, research.status === "paused" ? "BetBrief is paused. A reviewer must resume it." : reasons, research.status === "held" || research.status === "paused" ? "warning" : "error");
        await refreshRequests();
        return;
      }
    }
    message(ui.requestStatus, "Evidence is ready. BetBrief is preparing a sourced draft for human review…", "success");
    const draftResponse = await fetch(AGENT_URL, {
      method: "POST", headers,
      body: JSON.stringify({ action: "draft", request_id: row.id })
    });
    const draft = await draftResponse.json();
    if (draft.status === "pending_review") {
      message(ui.requestStatus, "Your draft is ready and waiting for a human reviewer. It will appear here after approval.", "success");
    } else {
      const reasons = Array.isArray(draft.reasons) ? draft.reasons.join(" ") : "The report could not be prepared.";
      message(ui.requestStatus, reasons, draft.status === "held" || draft.status === "draft_failed" ? "warning" : "error");
    }
    await refreshRequests();
  } catch {
    message(ui.requestStatus, "Connection problem. Refresh Research activity before retrying; the run may already be recorded.", "warning");
    await refreshRequests();
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = row.status === "evidence_ready" ? "Finish my report" : "Get my report";
    }
  }
}
async function reviewCall(row, intent, draftId, button, reasonValue = "") {
  if (!client || !session || !canReview()) return null;
  const reason = String(reasonValue).trim();
  if (["approve", "request_research", "close", "delivery_failed"].includes(intent)) {
    if (reason.length < 3) {
      message(ui.requestStatus, "Enter a short reason before recording this decision.", "warning");
      return null;
    }
  }
  const current = await client.auth.getSession();
  const token = current.data && current.data.session ? current.data.session.access_token : "";
  if (!token) { message(ui.requestStatus, "Your sign-in expired. Please sign in again.", "warning"); return null; }
  if (button) { button.disabled = true; button.textContent = "Saving review…"; }
  try {
    const response = await fetch(AGENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token },
      body: JSON.stringify({ action: "review", intent: intent, request_id: row.id, draft_id: draftId || null, reason: reason })
    });
    const result = await response.json();
    if (result.ok) message(ui.requestStatus, "Review action recorded: " + result.status + ".", "success");
    else message(ui.requestStatus, Array.isArray(result.reasons) ? result.reasons.join(" ") : "The review action could not be recorded.", "warning");
    await refreshRequests();
    return result;
  } catch {
    message(ui.requestStatus, "Connection problem. Refresh the request before trying again; the review action may already be recorded.", "error");
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}
function addReviewReasonForm(parent, row, intent, draftId, trigger) {
  const labels = {
    approve: "Reason for approving this report",
    request_research: "What should the next research pass check?",
    close: "Why are you closing this review?",
    delivery_failed: "What went wrong with delivery?"
  };
  const form = document.createElement("div");
  form.className = "review-reason-form";
  const label = document.createElement("label");
  label.textContent = labels[intent] || "Reason for this decision";
  const reason = document.createElement("textarea");
  reason.rows = 3;
  reason.maxLength = 500;
  reason.placeholder = "Type at least a few words";
  reason.setAttribute("aria-label", label.textContent);
  label.appendChild(reason);
  const actions = document.createElement("div");
  actions.className = "review-reason-actions";
  const confirm = document.createElement("button");
  confirm.className = intent === "approve" ? "primary-button" : "edit-request";
  confirm.type = "button";
  confirm.textContent = intent === "approve" ? "Confirm approval" : intent === "request_research" ? "Submit research request" : "Submit decision";
  confirm.addEventListener("click", async function() {
    if (reason.value.trim().length < 3) {
      message(ui.requestStatus, "Enter a short reason before recording this decision.", "warning");
      reason.focus();
      return;
    }
    const result = await reviewCall(row, intent, draftId, confirm, reason.value);
    if (result?.ok) form.remove();
  });
  const cancel = document.createElement("button");
  cancel.className = "edit-request";
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", function() { form.remove(); trigger.disabled = false; });
  actions.append(confirm, cancel);
  form.append(label, actions);
  parent.appendChild(form);
  reason.focus();
}
function renderReviewControls(parent, row) {
  const section = document.createElement("section");
  section.className = "review-controls";
  if (!row.assigned_reviewer_id) {
    const claim = document.createElement("button");
    claim.className = "edit-request";
    claim.type = "button";
    claim.textContent = "Take review";
    claim.addEventListener("click", async function() { await reviewCall(row, "claim", null, claim); });
    section.appendChild(claim);
  } else if (row.assigned_reviewer_id === session.user.id) {
    const open = document.createElement("button");
    open.className = "edit-request";
    open.type = "button";
    open.textContent = "Open assigned review";
    open.addEventListener("click", async function() {
      const current = await client.auth.getSession();
      const token = current.data && current.data.session ? current.data.session.access_token : "";
      const response = await fetch(AGENT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "apikey": SUPABASE_PUBLISHABLE_KEY, "x-betbrief-user-token": token },
        body: JSON.stringify({ action: "review", intent: "view", request_id: row.id })
      });
      const result = await response.json();
      if (result.draft && result.draft.content_markdown) {
        const report = document.createElement("pre");
        report.className = "report-content";
        report.textContent = result.draft.content_markdown;
        section.appendChild(report);
        if (Array.isArray(result.draft.lessons_checked) && result.draft.lessons_checked.length) {
          const learned = document.createElement("div"); learned.className = "request-reasons";
          addText(learned, "strong", "Reviewer lessons checked");
          const list = document.createElement("ul");
          result.draft.lessons_checked.forEach(function(lesson) { addText(list, "li", lesson.topic + " · " + lesson.outcome + " · " + lesson.lesson); });
          learned.appendChild(list); section.appendChild(learned);
        } else addText(section, "p", "No active reviewer lessons matched this analysis type.", "muted small");
        const approve = document.createElement("button");
        approve.className = "primary-button";
        approve.type = "button";
        approve.textContent = "Approve report";
        approve.addEventListener("click", function() { approve.disabled = true; addReviewReasonForm(section, row, "approve", result.draft.id, approve); });
        section.appendChild(approve);
        if (!row.additional_pass_used) {
          const revise = document.createElement("button");
          revise.className = "edit-request";
          revise.type = "button";
          revise.textContent = "Request one more research pass";
          revise.addEventListener("click", function() { revise.disabled = true; addReviewReasonForm(section, row, "request_research", result.draft.id, revise); });
          section.appendChild(revise);
        }
      } else if (result.release && result.release.content_markdown) {
        renderRelease(section, row, result.release);
      } else {
        addText(section, "p", "No report draft is available. Review the evidence and either request the one additional pass or close with a reason.", "muted");
        if (!row.additional_pass_used) {
          const revise = document.createElement("button");
          revise.className = "edit-request";
          revise.type = "button";
          revise.textContent = "Request one more research pass";
          revise.addEventListener("click", function() { revise.disabled = true; addReviewReasonForm(section, row, "request_research", null, revise); });
          section.appendChild(revise);
        }
      }
      const close = document.createElement("button");
      close.className = "edit-request";
      close.type = "button";
      close.textContent = "Close with explanation";
      close.addEventListener("click", function() { close.disabled = true; addReviewReasonForm(section, row, "close", result.draft ? result.draft.id : null, close); });
      section.appendChild(close);
    });
    section.appendChild(open);
  } else {
    addText(section, "p", "This request is assigned to its reviewer.", "muted");
  }
  parent.appendChild(section);
}
function renderRelease(parent, row, release) {
  const section = document.createElement("section");
  section.className = "report-preview";
  const heading = document.createElement("h4");
  heading.textContent = release.delivery_on_hold ? "Approved report · delivery paused for a reported problem" : release.status === "delivered" ? "Approved report · delivered" : "Approved report · awaiting manual delivery";
  const content = document.createElement("pre");
  content.className = "report-content";
  content.textContent = release.content_markdown;
  section.append(heading, content);
  if (!release.delivery_on_hold) {
    const download = document.createElement("button");
    download.className = "edit-request";
    download.type = "button";
    download.textContent = "Download approved report";
    download.addEventListener("click", function() {
      const url = URL.createObjectURL(new Blob([release.content_markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "BetBrief-" + row.id + ".md";
      link.click();
      URL.revokeObjectURL(url);
    });
    section.appendChild(download);
  } else {
    addText(section, "p", release.delivery_hold_reason || "A reviewer must resolve the reported problem before delivery.", "request-reasons");
  }
  const reportProblem = document.createElement("button");
  reportProblem.className = "edit-request"; reportProblem.type = "button"; reportProblem.textContent = "Report a problem with this report";
  reportProblem.addEventListener("click", async function() {
    const note = window.prompt("Describe the issue with this report version. The report will be held from manual delivery while a reviewer checks it.");
    if (note === null || note.trim().length < 3) return;
    const result = await controlCall("report_problem", { request_id: row.id, report_draft_id: release.report_draft_id, note: note.trim() });
    message(ui.requestStatus, result.ok ? (result.delivery_on_hold ? "Problem saved. Manual delivery is now paused for reviewer review." : "Problem saved. The report was already delivered, so the past delivery cannot be recalled here.") : (result.reasons || ["Problem report could not be saved."]).join(" "), result.ok ? "success" : "warning");
    await refreshRequests();
  });
  section.appendChild(reportProblem);
  if (release.status !== "delivered" && !release.delivery_on_hold && canReview() && release.reviewer_id === session.user.id) {
    const delivered = document.createElement("button");
    delivered.className = "primary-button";
    delivered.type = "button";
    delivered.textContent = "Mark manually delivered";
    delivered.addEventListener("click", function() {
      if (window.confirm("Only confirm after you have sent this approved report through the recorded delivery channel.")) {
        reviewCall(row, "mark_delivered", release.report_draft_id, delivered);
      }
    });
    const failed = document.createElement("button");
    failed.className = "edit-request";
    failed.type = "button";
    failed.textContent = "Record delivery problem";
    failed.addEventListener("click", function() { failed.disabled = true; addReviewReasonForm(section, row, "delivery_failed", release.report_draft_id, failed); });
    section.append(delivered, failed);
  }
  if (release.delivery_failure_reason) addText(section, "p", "Delivery issue: " + release.delivery_failure_reason, "request-reasons");
  parent.appendChild(section);
}
function resetCorrection() {
  correction = null;
  ui.formHeading.textContent = "Start a matchup request";
  ui.submitButton.textContent = "Validate request";
  ui.cancelEdit.classList.add("hidden");
  ui.requestForm.reset();
  message(ui.requestStatus, "");
}
function startCorrection(row) {
  correction = row;
  ui.formHeading.textContent = "Correct your request";
  ui.submitButton.textContent = "Resubmit request";
  ui.cancelEdit.classList.remove("hidden");
  ui.teamA.value = row.team_a || "";
  ui.teamB.value = row.team_b || "";
  ui.gameDate.value = row.game_date || "";
  ui.category.value = row.analysis_category || "";
  ui.question.value = row.validation_result && row.validation_result.submitted_question ? row.validation_result.submitted_question : "";
  ui.contact.value = row.contact_destination || "";
  ui.requestForm.scrollIntoView({ behavior: "smooth", block: "start" });
}
function requestFields() {
  return {
    contact_destination: ui.contact.value.trim(),
    team_a: ui.teamA.value,
    team_b: ui.teamB.value,
    game_date: ui.gameDate.value,
    research_question: ui.question.value.trim(),
    analysis_category: ui.category.value
  };
}
async function submitRequest(event) {
  event.preventDefault();
  if (!client || !session) {
    message(ui.requestStatus, "Sign in before submitting a request.", "warning");
    return;
  }
  const sessionResult = await client.auth.getSession();
  const token = sessionResult.data && sessionResult.data.session ? sessionResult.data.session.access_token : "";
  if (!token) {
    message(ui.requestStatus, "Your sign-in expired. Please sign in again.", "warning");
    return;
  }

  const requestId = correction ? correction.id : crypto.randomUUID();
  const revision = correction ? correction.current_revision + 1 : 1;
  const payload = Object.assign(requestFields(), { request_id: requestId, revision: revision });
  ui.submitButton.disabled = true;
  ui.submitButton.textContent = "Checking request…";
  message(ui.requestStatus, "Applying the fixed request checks…");

  try {
    const response = await fetch(AGENT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SUPABASE_PUBLISHABLE_KEY,
        "x-betbrief-user-token": token
      },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (result.status === "validated") {
      message(ui.requestStatus, "Request validated. BetBrief will gather evidence and prepare a draft for human review.", "success");
      resetCorrection();
      await runOnDemandReport({ id: result.request_id || requestId, requester_id: session.user.id, status: "validated" }, null);
    } else if (result.status === "correction_required") {
      message(ui.requestStatus, "This request needs a correction. See the reason in Research activity.", "warning");
      resetCorrection();
      await refreshRequests();
    } else if (result.status === "paused") {
      message(ui.requestStatus, "BetBrief is paused. A signed-in reviewer must resume it.", "warning");
    } else {
      const reasons = Array.isArray(result.reasons) ? result.reasons.join(" ") : "Ask the assigned reviewer to review this request.";
      message(ui.requestStatus, reasons || "The request could not be saved.", "error");
    }
  } catch {
    message(ui.requestStatus, "Connection problem. Refresh the request list before trying again; the save result may be uncertain.", "error");
  } finally {
    ui.submitButton.disabled = false;
    ui.submitButton.textContent = correction ? "Resubmit request" : "Validate request";
  }
}
async function signIn(event) {
  event.preventDefault();
  if (!client) return;
  message(ui.signInStatus, "Signing in…");
  const result = await client.auth.signInWithPassword({
    email: byId("login-email").value.trim(),
    password: byId("login-password").value
  });
  if (result.error) {
    message(ui.signInStatus, "Sign-in didn’t work. Check the account details or ask the assigned reviewer.", "error");
    return;
  }
  session = result.data.session;
  signedIn(true);
  message(ui.signInStatus, "");
  await refreshRequests();
}
async function signOut() {
  if (!client) return;
  await client.auth.signOut();
  session = null;
  signedIn(false);
  resetCorrection();
  renderRequests([]);
}
async function initialize() {
  let savedTheme = "light";
  try { savedTheme = localStorage.getItem("betbrief-theme") === "dark" ? "dark" : "light"; } catch {}
  applyTheme(savedTheme);
  ui.themeToggle.addEventListener("click", function() {
    const nextTheme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(nextTheme);
    try { localStorage.setItem("betbrief-theme", nextTheme); } catch {}
  });
  fillTeams();
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    ui.setupBanner.classList.remove("hidden");
    ui.setupMessage.textContent = "The Supabase client library did not load. Refresh or check your connection.";
    return;
  }
  client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
  const result = await client.auth.getSession();
  session = result.data && result.data.session ? result.data.session : null;
  signedIn(Boolean(session));
  if (session) await refreshRequests();

  client.auth.onAuthStateChange(function(event, nextSession) {
    session = nextSession;
    signedIn(Boolean(session));
    if (session) refreshRequests();
    else renderRequests([], []);
  });
  ui.signInForm.addEventListener("submit", signIn);
  ui.signOut.addEventListener("click", signOut);
  ui.requestForm.addEventListener("submit", submitRequest);
  ui.cancelEdit.addEventListener("click", resetCorrection);
  ui.refresh.addEventListener("click", refreshRequests);
  ui.refreshControls.addEventListener("click", loadTeamControls);
}
initialize();
