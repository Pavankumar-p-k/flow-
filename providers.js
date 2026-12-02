/* Four-tier provider-agnostic inference chain (paper Section II-B).

   Tier 1 - hosted session API   : assistant.js MODEL_CHAIN (unchanged, agent)
   Tier 2 - OpenAI-compatible     : providers.local.json -> POST {base}/v1/chat/completions
   Tier 3 - local runtime         : Ollama at 127.0.0.1:11434 (same dialect)
   Tier 4 - deterministic offline : offlineReply(), zero I/O by construction

   Tiers 2-4 are TEXT-ONLY. They never return actions/files/continue, so a
   fallback model can never launch a program or send a file past the
   permission gate - only Tier 1 (the OpenCode agent) can do that.

   Two deliberately different failure rules coexist:
     - model HEALTH inside Tier 1 (modelprobe/README): a transport error is
       not judged and never advances MODEL_CHAIN, because a laptop that is
       offline must not demote healthy models.
     - tier ROUTING here: an unreachable tier DOES advance the router, which
       is how ENOTFOUND lands us on Tier 3/4. Different scope, both correct.

   chat() and route() take an injectable fetch so tests can drive them with
   no real network at all. */
const fs = require("fs");
const path = require("path");

const DEBUG = path.join(__dirname, "debug.log");

const LOCAL_FILE = path.join(__dirname, "providers.local.json");
const EXAMPLE_FILE = path.join(__dirname, "providers.example.json");

const OLLAMA_BASE = "http://127.0.0.1:11434/v1";
const OLLAMA_MODEL = "qwen2.5-coder:3b";   // glm4:* never load on this box

// The queue is strictly one-at-a-time, so a slow tier blocks everything.
const TIMEOUT_MS = { 2: 20000, 3: 45000, 4: 0 };

let logFn = null;              // null -> default: append to debug.log
let fetchImpl = null;          // tests inject here
let configOverride = null;     // tests inject here (stands in for providers.local.json)
let lastResult = null;         // { tier, ms, reason, at } for chain status

/* FAILOVER lines must reach debug.log so the self-audit reader can surface
   them - that is the paper's "failing tier and reason" claim. */
function log(line) {
  const s = String(line);
  if (logFn) { try { logFn(s); } catch {} return; }
  try { fs.appendFileSync(DEBUG, new Date().toISOString() + " PROVIDER " + s + "\n"); } catch {}
}

function doFetch() {
  if (fetchImpl) return fetchImpl;
  if (typeof fetch === "function") return fetch;
  throw new Error("no fetch available");
}

/* ---------- config ---------- */

function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch { return null; }
}

/* providers.local.json holds the keys; tests stand an object in for it. */
function localConfig() {
  if (configOverride) return configOverride;
  return readJson(LOCAL_FILE);
}

/* Tier 2 entries. providers.local.json is gitignored (it holds keys);
   providers.example.json documents the shape and is committed. */
function loadProviders() {
  const local = localConfig();
  const list = Array.isArray(local) ? local : (local && Array.isArray(local.providers) ? local.providers : null);
  if (!list) return [];
  return list
    .filter((p) => p && p.baseURL && p.model && p.enabled !== false)
    .map((p) => ({
      name: String(p.name || p.baseURL),
      baseURL: String(p.baseURL).replace(/\/+$/, ""),
      apiKey: String(p.apiKey || ""),
      model: String(p.model),
    }));
}

function loadOllama() {
  const local = localConfig() || {};
  const o = local.ollama || {};
  if (o.enabled === false) return null;
  return {
    name: "ollama",
    baseURL: String(o.baseURL || OLLAMA_BASE).replace(/\/+$/, ""),
    apiKey: String(o.apiKey || "ollama"),
    model: String(o.model || OLLAMA_MODEL),
  };
}

/* ---------- OpenAI-compatible dialect (shared by Tier 2 and Tier 3) ---------- */

function classify(status, err) {
  if (status === 429) return "limit";                 // transient, recovers alone
  if (status >= 400) return "fail";                   // HTTP answer: judge it
  if (err) return "net";                              // transport: unreachable
  return "ok";
}

/* One chat completion. Returns { ok, text, status, ms, cls, err }. */
async function chat(tier, messages, opts = {}) {
  const timeout = opts.timeoutMs != null ? opts.timeoutMs : (TIMEOUT_MS[tier.n] || 20000);
  const t0 = Date.now();
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctl && timeout > 0 ? setTimeout(() => { try { ctl.abort(); } catch {} }, timeout) : null;
  try {
    const r = await doFetch()(tier.baseURL + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + (tier.apiKey || ""),
        "User-Agent": "agent-notch/1.0",
      },
      body: JSON.stringify({
        model: tier.model,
        messages,
        max_tokens: opts.maxTokens || 700,
        stream: false,
      }),
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    const ms = Date.now() - t0;
    if (!r.ok) {
      const cls = classify(r.status, null);
      let body = "";
      try { body = (await r.text()).slice(0, 200); } catch {}
      return { ok: false, status: r.status, ms, cls, err: "HTTP " + r.status + (body ? " " + body : ""), text: "" };
    }
    let j = null;
    try { j = await r.json(); } catch { j = null; }
    const text = j && j.choices && j.choices[0] && j.choices[0].message
      ? String(j.choices[0].message.content || "") : "";
    if (!text) return { ok: false, status: r.status, ms, cls: "fail", err: "empty completion", text: "" };
    return { ok: true, status: r.status, ms, cls: "ok", err: "", text };
  } catch (e) {
    const ms = Date.now() - t0;
    const aborted = e && (e.name === "AbortError" || /abort/i.test(e.message || ""));
    return {
      ok: false, status: 0, ms,
      cls: aborted ? "fail" : "net",      // our own timeout = fail (advance); unreachable = net (advance)
      err: aborted ? "timeout " + timeout + "ms" : String((e && e.message) || e),
      text: "",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ---------- Tier 4 - deterministic offline ---------- */

/* Safe stringification: a state value may be anything (null, an object whose
   toString throws, a getter that throws) and must never break Tier 4. */
function str(v) {
  try {
    if (v == null) return "";
    return String(v);
  } catch { return ""; }
}

/* Pure: reads only the state object handed in. No fs, no fetch, no timers,
   so it cannot fail. Falls back to a hard-coded string if state is absent. */
function offlineReply(state) {
  const s = state && typeof state === "object" ? state : {};
  const lines = ["📴 All model tiers unreachable - here's what I already know:"];

  const parts = [
    ["🧾", "queue"], ["🌤", "weather"], ["📰", "digest"],
    ["📁", "repos"], ["🐕", "watchdog"], ["🧠", "model"],
  ];
  for (const [icon, key] of parts) {
    let v = "";
    try { v = str(s[key]); } catch { v = ""; }
    if (v) lines.push(icon + " " + v);
  }

  if (lines.length === 1) {
    lines.push("No cached state available. Network and local models are both down.");
  }
  lines.push("", "Try again once you're online, or start Ollama for on-device replies.");
  return lines.join("\n");
}

/* Tier 4 must be unable to fail: even a hostile/broken state object cannot
   escape. If anything throws, we still return a usable answer. */
function safeOffline(state) {
  try {
    const r = offlineReply(state);
    if (typeof r === "string" && r.trim()) return r;
  } catch (e) {
    log("tier4 offlineReply threw: " + String(e && e.message || e).slice(0, 120));
  }
  return "📴 All model tiers unreachable and no cached state could be read. " +
         "Try again once you're online, or start Ollama for on-device replies.";
}

/* ---------- the router ---------- */

/* Walks Tier 2 -> Tier 3 -> Tier 4. Tier 1 is handled by assistant.js
   before we ever get here. Returns { reply, tier, ms, reason, cls }. */
async function route(prompt, opts = {}) {
  const t0 = Date.now();
  const system = opts.system
    || "You are Notchy, a personal assistant reached over WhatsApp on a Windows PC. " +
       "Reply BRIEFLY and plainly - it renders as one chat bubble. No markdown headers, " +
       "no bullet walls. You have no tools here: answer from the question itself.";
  const messages = [
    { role: "system", content: system },
    { role: "user", content: String(prompt || "") },
  ];

  const t2 = loadProviders();
  const t3 = loadOllama();
  const tiers = [
    ...t2.map((p) => ({ ...p, n: 2 })),
    ...(t3 ? [{ ...t3, n: 3 }] : []),
  ];

  const failures = [];
  for (const t of tiers) {
    const r = await chat(t, messages, opts);
    if (r.ok) {
      const ms = Date.now() - t0;
      const reason = failures.length ? failures.join(" | ") : "";
      log("FAILOVER tier=" + t.n + " provider=" + t.name + " ms=" + r.ms +
          (reason ? " after: " + reason : " (first try)"));
      lastResult = { tier: t.n, provider: t.name, ms, reason, at: Date.now() };
      return { reply: r.text.trim(), tier: t.n, ms, reason, cls: "ok" };
    }
    failures.push("tier" + t.n + "/" + t.name + ": " + r.cls + " " + r.err);
    log("tier " + t.n + " (" + t.name + ") " + r.cls + ": " + String(r.err).slice(0, 160));
  }

  // Tier 4 - never fails.
  let st = null;
  try { st = opts.state ? opts.state() : null; } catch (e) {
    log("tier4 state provider threw: " + String(e && e.message || e).slice(0, 120));
  }
  const reply = safeOffline(st);
  const ms = Date.now() - t0;
  const reason = failures.join(" | ");
  log("FAILOVER tier=4 provider=offline ms=" + ms + " after: " + reason);
  lastResult = { tier: 4, provider: "offline", ms, reason, at: Date.now() };
  return { reply, tier: 4, ms, reason, cls: "ok" };
}

/* ---------- chain status (the `chain` command) ---------- */

async function probe(tier, n) {
  const r = await chat(tier, [{ role: "user", content: "ping" }],
    { maxTokens: 1, timeoutMs: Math.min(TIMEOUT_MS[n] || 20000, 8000) });
  return { name: tier.name, n, ok: r.ok, cls: r.cls, ms: r.ms, err: r.err, model: tier.model };
}

async function status() {
  const rows = [];
  const t2 = loadProviders();
  for (const p of t2) rows.push(await probe({ ...p }, 2));
  const t3 = loadOllama();
  if (t3) rows.push(await probe(t3, 3));
  rows.push({ name: "offline", n: 4, ok: true, cls: "ok", ms: 0, err: "", model: "deterministic" });
  return rows;
}

function last() { return lastResult; }

function reset() { lastResult = null; }

module.exports = {
  route, chat, classify, offlineReply, status, probe, last, reset,
  loadProviders, loadOllama, safeOffline,
  _setLog: (fn) => { logFn = fn || null; },
  _setFetch: (fn) => { fetchImpl = fn || null; },
  _setConfig: (obj) => { configOverride = obj || null; },
  TIMEOUT_MS, OLLAMA_BASE, OLLAMA_MODEL,
  LOCAL_FILE, EXAMPLE_FILE,
};
