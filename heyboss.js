/* heyboss.js — Phase 3A: proactive "hey boss" digests + reply-on-demand.
 *
 * ghwatch already WhatsApps one raw line per event. When the boss flips
 * `heyboss on`, those events instead flow HERE: they queue, and a
 * background OpenCode free-model session composes ONE short
 * "Hey boss — ..." digest for the self-chat. Replyable items (issues/PRs)
 * get a stable number, so the boss can answer later — from WhatsApp OR
 * voice — with "reply <n> <text>": gh CLI posts the comment and the
 * digest confirms.
 *
 * Rule 1: OFF by default (heyboss-state.json; absent or `enabled` false
 * == off). With it off, ghwatch announces raw lines exactly as before
 * and nothing else in the app changes. Events are never lost: if the
 * composer fails, times out, or every model in the chain is down, the
 * raw lines go out instead. All I/O (api/spawn/schedule/send) is
 * injectable, so the tests run with no network and no processes.
 *
 * Composer lifecycle (same session API the assistant uses):
 *   POST /api/session {title:"Notch HeyBoss"}   -> id
 *   POST /api/session/{id}/model {model}        -> pin a free model
 *   POST /api/session/{id}/prompt {text}        -> start the turn
 *   GET  /api/session/{id}/message?...          -> poll until idle + text
 *   DELETE /api/session/{id}                    -> always cleaned up
 * The title is "Notch ..." on purpose: bridge's session-finished ping
 * skips /^Notch / titles, so a background digest never WhatsApp-spams.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { writeAtomic } = require("./fsutil");
const { DEFAULT_MODEL, FALLBACK_MODELS } = require("./desk-opencode");

const STATE_FILE = path.join(__dirname, "heyboss-state.json");
const SERVICE_FILE = path.join(os.homedir(), ".local", "state", "opencode", "service.json");
const SESSION_TITLE = "Notch HeyBoss";
const MODELS = [
  { providerID: "opencode", id: DEFAULT_MODEL },
  ...FALLBACK_MODELS.map((id) => ({ providerID: "opencode", id })),
];
const FLUSH_URGENT_MS = 8000; // CI failures flush fast (coalesces a burst)
const FLUSH_CALM_MS = 120000; // quiet events batch for 2 min
const COMPOSE_MS = 60000;     // hard cap on one composer turn
const POLL_MS = 800;
const MAX_REPLYABLES = 30;
const MAX_CHARS = 450;        // what the prompt demands of the model
const CHUNK = 1500;           // WhatsApp-friendly send chunks

/* ---------- deps (injectable; defaults = production) ---------- */
let sendFn = null;
let logFn = () => {};
let apiFn = null;        // (method, path, body) => Promise<any>  (OpenCode REST)
let ghCommentFn = null;  // (item, body) => Promise<void>         (gh CLI)
let spawnImpl = null;    // child_process.spawn for the gh CLI (tests inject)
let scheduleImpl = null; // (fn, ms) => cancel                   (tests capture)
let stateFile = STATE_FILE;
let state = null;
let composing = false;
let cancelFlush = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- state ---------- */
function load(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file || stateFile, "utf8"));
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}
function save() {
  try { writeAtomic(stateFile, JSON.stringify(state, null, 2)); }
  catch (e) { logFn("heyboss save err " + e.message); }
}
function st() {
  if (!state) state = load() || {};
  if (typeof state.enabled !== "boolean") state.enabled = false;
  if (!Array.isArray(state.pending)) state.pending = [];
  if (!Array.isArray(state.replyables)) state.replyables = [];
  if (!(state.nextN >= 1)) state.nextN = 1;
  return state;
}
function enabled() { return st().enabled === true; }
function out(text) { return sendFn ? sendFn(text) : text; }

/* ---------- OpenCode REST (own session; assistant's api() is not shared) ---------- */
function readService() {
  try {
    const s = JSON.parse(fs.readFileSync(SERVICE_FILE, "utf8"));
    return s && typeof s.url === "string" && s.url ? s : null;
  } catch { return null; }
}
async function defaultApi(method, p, body) {
  const svc = readService();
  if (!svc) throw new Error("opencode service unavailable");
  const res = await fetch(svc.url + p, {
    method,
    headers: {
      Authorization: "Basic " + Buffer.from("opencode:" + (svc.password || "")).toString("base64"),
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000), // REST only — never hangs the flush
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

/* ---------- the composer ---------- */
function buildPrompt(batch) {
  const lines = [
    "You are Notch, Pavan's personal assistant on Windows. You are about to send ONE WhatsApp message to Pavan (your boss) on his phone.",
    "Write that message now, from the events below.",
    "",
    "Rules:",
    '- Start with "Hey boss —".',
    "- Plain text only: no markdown, no headers, no bold, at most 2 emoji total.",
    "- Hard limit " + MAX_CHARS + " characters. Tight and factual; no filler, no offers to help.",
    "- Lead with anything broken (CI failures); group related items together.",
    "- For items marked [reply #n], end the message with exactly: reply <n> <your reply text> and I'll post it to GitHub.",
    "- If everything is good news, keep it to one cheerful line.",
    "",
    "Events:",
  ];
  batch.forEach((ev, i) => {
    lines.push((i + 1) + ". " + (ev.n ? "[reply #" + ev.n + "] " : "") + ev.text);
  });
  lines.push("", "Reply with ONLY the WhatsApp message text.");
  return lines.join("\n");
}

function collect(list, t0) {
  const mine = (list || [])
    .filter((m) => m.type === "assistant" && (m.time && m.time.created || 0) >= t0)
    .sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0));
  let text = "";
  for (const m of mine) {
    for (const c of m.content || []) {
      if (c.type === "text" && c.text) text += (text ? "\n\n" : "") + c.text;
    }
  }
  return text;
}

/* One model attempt: fresh session -> pin -> prompt -> poll -> delete.
   The session is deleted on EVERY path (finally), so the process never
   leaves Notch HeyBoss sessions piling up in the sidebar. */
async function runTurn(model, prompt) {
  const api = apiFn || defaultApi;
  const s0 = await api("POST", "/api/session", { title: SESSION_TITLE, agent: "general" });
  const sid = s0 && s0.data && s0.data.id;
  if (!sid) throw new Error("session create returned no id");
  try {
    await api("POST", "/api/session/" + sid + "/model", { model });
    const t0 = Date.now();
    const res = await api("POST", "/api/session/" + sid + "/prompt", { text: prompt });
    const startedAt = (res && res.data && res.data.time && res.data.time.created) || t0;
    const deadline = Date.now() + COMPOSE_MS;
    let text = "";
    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      let arr = [];
      try {
        const list = await api("GET", "/api/session/" + sid + "/message?order=desc&limit=50");
        arr = (list && list.data) || [];
      } catch { /* transient poll miss — keep polling until the deadline */ }
      const idle = arr.find((m) => m.type === "idle" && ((m.time && m.time.created) || 0) >= startedAt);
      const got = collect(arr, startedAt);
      if (got) text = got;
      if (idle) {
        if (idle.outcome === "failed") {
          const err = idle.error || {};
          throw new Error("turn failed: " + String(err.message || err.type || "unknown").slice(0, 140));
        }
        break;
      }
    }
    if (!text) throw new Error("composer produced no text");
    return text;
  } finally {
    try { await api("DELETE", "/api/session/" + sid); } catch { /* already gone */ }
  }
}

/* Free-model chain (same three the assistant/vision adapter use): each
   model gets its own session; the first that answers wins. */
async function compose(batch) {
  const prompt = buildPrompt(batch);
  let lastErr = null;
  for (const m of MODELS) {
    try {
      const text = await runTurn(m, prompt);
      logFn("heyboss composed with " + m.id + " (" + text.length + " chars)");
      return text;
    } catch (e) {
      lastErr = e;
      logFn("heyboss compose via " + m.id + " failed: " + String(e.message).slice(0, 140));
    }
  }
  throw lastErr || new Error("composer unavailable");
}

/* The safety net: exactly what ghwatch would have said, one message.
   Events are NEVER dropped because a model was down. */
function rawDigest(batch) {
  const head = "Hey boss — " + batch.length + " update" + (batch.length === 1 ? "" : "s") + ":";
  return [head, ...batch.map((e) => (e.n ? "#" + e.n + " " : "") + e.text)].join("\n");
}

function chunk(text) {
  const outLines = [];
  let cur = "";
  for (const line of String(text).split(/\r?\n/)) {
    if (cur && (cur + "\n" + line).length > CHUNK) { outLines.push(cur); cur = line; }
    else cur = cur ? cur + "\n" + line : line;
  }
  if (cur) outLines.push(cur);
  return outLines;
}

/* ---------- queue + flush ---------- */
function scheduleFlush(ms) {
  if (typeof cancelFlush === "function") { try { cancelFlush(); } catch {} cancelFlush = null; }
  const impl = scheduleImpl || ((fn, delay) => { const t = setTimeout(fn, delay); return () => clearTimeout(t); });
  cancelFlush = impl(() => {
    cancelFlush = null;
    Promise.resolve(flush()).catch((e) => logFn("heyboss flush err " + e.message));
  }, ms);
}

/* Accept events from ghwatch. Returns how many were queued (0 = ignored:
   digest off). Replyable events get their stable #n NOW so the composed
   prompt can cite it. */
function push(evs) {
  if (!enabled()) return 0;
  const s = st();
  let added = 0;
  for (const ev of [].concat(evs || [])) {
    if (!ev || !ev.text) continue;
    let n = null;
    if (ev.reply && ev.reply.kind && ev.reply.number != null && ev.reply.repo) {
      n = s.nextN++;
      s.replyables.push({
        n,
        kind: ev.reply.kind === "pr" ? "pr" : "issue",
        repo: String(ev.reply.repo),
        number: ev.reply.number,
        label: String(ev.text).slice(0, 90),
        at: Date.now(),
      });
      while (s.replyables.length > MAX_REPLYABLES) s.replyables.shift();
    }
    s.pending.push({ kind: ev.kind || "event", urgent: !!ev.urgent, text: String(ev.text), n, at: Date.now() });
    added++;
  }
  if (!added) return 0;
  save();
  const urgent = s.pending.some((p) => p.urgent);
  scheduleFlush(urgent ? FLUSH_URGENT_MS : FLUSH_CALM_MS);
  logFn("heyboss queued " + added + " event(s)" + (urgent ? " (urgent)" : ""));
  return added;
}

/* Compose + send one digest from everything queued. Safe to call
   directly (tests do); returns the sent text, or null when empty/busy. */
async function flush() {
  if (composing) return null;
  const s = st();
  if (!s.pending.length) return null;
  if (typeof cancelFlush === "function") { try { cancelFlush(); } catch {} cancelFlush = null; }
  composing = true;
  try {
    const batch = s.pending.splice(0);
    save(); // queue cleared up-front: a crash mid-send can never double-send
    let text = null;
    try { text = await compose(batch); }
    catch (e) { logFn("heyboss compose failed -> raw lines: " + String(e.message).slice(0, 120)); }
    if (!text) text = rawDigest(batch);
    for (const c of chunk(text)) {
      try { await out(c); } catch (e) { logFn("heyboss send err " + e.message); }
    }
    s.lastAt = Date.now();
    s.lastCount = batch.length;
    save();
    logFn("heyboss digest sent (" + text.length + " chars, " + batch.length + " event(s))");
    return text;
  } finally {
    composing = false;
  }
}

/* ---------- reply-on-demand ---------- */
function defaultGhComment(item, body) {
  const sp = spawnImpl || ((a, b, c) => spawn(a, b, c));
  const args = item.kind === "pr"
    ? ["pr", "comment", String(item.number), "--repo", item.repo, "--body", body]
    : ["issue", "comment", String(item.number), "--repo", item.repo, "--body", body];
  return new Promise((resolve, reject) => {
    let p;
    try { p = sp("gh", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { return reject(e); }
    let err = "";
    if (p.stderr && typeof p.stderr.on === "function") p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.slice(0, 200) || "gh exit " + code))));
  });
}

/* "1 on it" (or "reply 1 on it") -> post the comment to the GH item. */
async function handleReply(raw) {
  const s = st();
  const m = String(raw == null ? "" : raw).match(/^(?:reply\s+)?#?(\d+)\s+([\s\S]+)$/i);
  if (!m) return "⚠️ usage: reply <n> <your text> — n from the hey boss digest";
  const n = parseInt(m[1], 10);
  const body = m[2].trim();
  if (!body) return "⚠️ usage: reply <n> <your text>";
  const item = s.replyables.find((r) => r.n === n);
  if (!item) {
    return "⚠️ no replyable #" + n +
      (s.replyables.length ? " — pending: " + s.replyables.map((r) => "#" + r.n).join(", ") : " (none pending)");
  }
  try {
    await (ghCommentFn || defaultGhComment)(item, body);
  } catch (e) {
    return "⚠️ could not post to " + item.repo + "#" + item.number + ": " + String(e.message).slice(0, 140);
  }
  s.replyables = s.replyables.filter((r) => r.n !== n);
  s.lastReplyAt = Date.now();
  save();
  logFn("heyboss reply #" + n + " posted to " + item.repo + "#" + item.number);
  return "✅ posted to " + item.repo + "#" + item.number + ":\n" + body;
}

/* ---------- chat command: heyboss [on|off|status] ---------- */
async function handle(arg) {
  const a = String(arg == null ? "" : arg).trim().toLowerCase();
  const s = st();
  if (a === "on") {
    s.enabled = true;
    save();
    logFn("heyboss ON");
    return out("🧠 hey boss digests ON — ghwatch events now arrive as ONE composed message" +
      " (reply <n> <text> posts your answer to GitHub)");
  }
  if (a === "off") {
    s.enabled = false;
    save();
    logFn("heyboss OFF");
    return out("🧠 hey boss digests OFF — raw ghwatch lines are back");
  }
  const pend = s.pending.length;
  const reps = s.replyables.map((r) => "#" + r.n + " " + r.repo + "#" + r.number);
  return out("🧠 hey boss: " + (s.enabled ? "ON" : "OFF") +
    " · queued: " + pend +
    " · replyables: " + (reps.length ? reps.join(" · ") : "none") +
    " · last digest: " + (s.lastAt ? new Date(s.lastAt).toTimeString().slice(0, 5) : "never") +
    "\nheyboss on · heyboss off · reply <n> <text>");
}

/* ---------- lifecycle ---------- */
function start(deps) {
  deps = deps || {};
  sendFn = deps.send || null;
  logFn = deps.log || (() => {});
  apiFn = deps.api || null;
  ghCommentFn = deps.ghComment || null;
  scheduleImpl = deps.schedule || null;
  spawnImpl = deps.spawn || null;
  stateFile = deps.stateFile || STATE_FILE;
  state = load(); // fresh read from (possibly injected) file
  return stop;
}
function stop() {
  if (typeof cancelFlush === "function") { try { cancelFlush(); } catch {} }
  cancelFlush = null;
}

module.exports = {
  STATE_FILE,
  SESSION_TITLE,
  MODELS,
  FLUSH_URGENT_MS,
  FLUSH_CALM_MS,
  start,
  stop,
  enabled,
  push,
  flush,
  handle,
  handleReply,
  buildPrompt,
  _state: () => state,
};
