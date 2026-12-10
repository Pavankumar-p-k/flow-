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

/* Tests repoint this so a write test never touches the real
   providers.local.json that the running app re-reads on every request. */
let localFileOverride = null;
function localFile() { return localFileOverride || LOCAL_FILE; }

/* providers.local.json holds the keys; tests stand an object in for it. */
function localConfig() {
  if (configOverride) return configOverride;
  return readJson(localFile());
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

/* ---------- provider switching (the `provider` command) ----------

   The WRITE side of the chain; `chain`/`tiers`/`providers` stay read-only
   status. Only two things are ever mutated in providers.local.json: the
   `enabled` flag and the array ORDER. API keys are never read into a reply
   and never rewritten, and config.json is never opened - so a chat command
   cannot leak a key or move one into the tracked config.

   Every function re-reads the file (localConfig), which is why a change
   made here takes effect on the very next request with no restart.

   Tests point _setLocalFile at a temp path and/or _setConfig at an object;
   with a config override nothing touches disk. */

/* Canonical { providers: [...] } object, keeping whatever else the file
   held (ollama, _comment). A bare-array file is wrapped - loadProviders()
   reads both shapes, so normalising on write is lossless and self-healing.
   null means there is no config at all. */
function normalizeLocal() {
  const cur = localConfig();
  if (Array.isArray(cur)) return { obj: { providers: cur.slice() }, fresh: false };
  if (cur && typeof cur === "object") {
    return {
      obj: { ...cur, providers: Array.isArray(cur.providers) ? cur.providers.slice() : [] },
      fresh: false,
    };
  }
  return null;
}

/* No config yet: seed from the committed example so the command works on a
   fresh install. Any entry still carrying the example's REPLACE_ME
   placeholder is forced OFF - a placeholder key must never become an
   active Tier 2 endpoint that every request then burns a round trip
   failing against. */
function ensureLocal() {
  const n = normalizeLocal();
  if (n) return n;
  const ex = readJson(EXAMPLE_FILE);
  const obj = ex && typeof ex === "object" && Array.isArray(ex.providers)
    ? JSON.parse(JSON.stringify(ex))
    : { providers: [] };
  let placeholders = 0;
  for (const p of obj.providers) {
    if (p && typeof p.apiKey === "string" && /REPLACE_ME/.test(p.apiKey)) {
      p.enabled = false;
      placeholders++;
    }
  }
  log("providers.local.json missing - seeded from example (" +
      placeholders + " placeholder key(s) left off)");
  return { obj, fresh: true };
}

/* Always writes canonical object form (see normalizeLocal). With a config
   override the test's object is updated in memory instead of the disk. */
function persistLocal(n) {
  if (configOverride) { configOverride = n.obj; return; }
  fs.writeFileSync(localFile(), JSON.stringify(n.obj, null, 2) + "\n", "utf8");
}

function findEntry(n, name) {
  const want = String(name || "").trim().toLowerCase();
  if (!want) return -1;
  return n.obj.providers.findIndex((p) =>
    p && String((p.name || p.baseURL) || "").trim().toLowerCase() === want);
}

function labelOf(p, fallback) {
  return String((p && (p.name || p.baseURL)) || fallback);
}

/* Raw Tier 2 entries INCLUDING the disabled ones and their position - the
   `provider` list has to show what's off, which loadProviders() hides. */
function listLocal() {
  const n = normalizeLocal() || { obj: { providers: [] }, fresh: true };
  const o = (n.obj && n.obj.ollama) || {};
  return {
    missing: n.fresh,                       // true: file doesn't exist yet
    entries: (n.obj.providers || []).map((p, i) => ({
      i,
      name: labelOf(p, "#" + (i + 1)),
      model: String((p && p.model) || ""),
      enabled: !!(p && p.enabled !== false),
    })),
    ollama: {
      enabled: o.enabled !== false,
      model: String(o.model || OLLAMA_MODEL),
    },
  };
}

function setEnabled(name, on) {
  const n = ensureLocal();
  const i = findEntry(n, name);
  if (i < 0) return { ok: false, reason: "no provider named '" + name + "' in Tier 2" };
  n.obj.providers[i].enabled = !!on;
  persistLocal(n);
  log("provider " + (on ? "on" : "off") + ": " + labelOf(n.obj.providers[i], String(name)));
  return {
    ok: true, name: labelOf(n.obj.providers[i], String(name)),
    enabled: !!on, created: n.fresh,
  };
}

function moveToFront(name) {
  const n = ensureLocal();
  const i = findEntry(n, name);
  if (i < 0) return { ok: false, reason: "no provider named '" + name + "' in Tier 2" };
  const label = labelOf(n.obj.providers[i], String(name));
  if (i === 0) return { ok: true, name: label, position: 1, already: true, created: n.fresh };
  const [entry] = n.obj.providers.splice(i, 1);
  n.obj.providers.unshift(entry);
  persistLocal(n);
  log("provider use: " + label + " -> position 1 (was " + (i + 1) + ")");
  return { ok: true, name: label, position: 1, was: i + 1, created: n.fresh };
}

function setOllama(on) {
  const n = ensureLocal();
  if (!n.obj.ollama || typeof n.obj.ollama !== "object") n.obj.ollama = {};
  n.obj.ollama.enabled = !!on;
  persistLocal(n);
  log("ollama (tier 3) " + (on ? "on" : "off"));
  return {
    ok: true, enabled: !!on, created: n.fresh,
    model: String(n.obj.ollama.model || OLLAMA_MODEL),
  };
}

/* Explicit "start from the example" — the panel's add button. Writes the
   seeded copy only when there is no file yet, so it can never clobber
   keys the user already filled in. */
function seedLocal() {
  const existed = !!normalizeLocal();
  const n = ensureLocal();
  if (!existed) persistLocal(n);
  log(existed ? "seed requested but providers.local.json already exists"
              : "providers.local.json created from example (panel)");
  return { ok: true, created: !existed, existed, ...listLocal() };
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
  listLocal, setEnabled, moveToFront, setOllama, seedLocal,
  _setLog: (fn) => { logFn = fn || null; },
  _setFetch: (fn) => { fetchImpl = fn || null; },
  _setConfig: (obj) => { configOverride = obj || null; },
  _setLocalFile: (p) => { localFileOverride = p || null; },
  TIMEOUT_MS, OLLAMA_BASE, OLLAMA_MODEL,
  LOCAL_FILE, EXAMPLE_FILE,
};
