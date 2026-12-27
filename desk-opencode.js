/* desk-opencode.js — the vision brain: OpenCode free models inside Opensky.
 *
 * The rule from day one: when Opensky looks at the screen, the brain is
 * the OpenCode free API models — mimo-v2.6-flash-free and its chain — the
 * same models this app's assistant already uses, which is why they answer
 * Skydive-fast. Opensky's clients speak OpenAI chat-completions (POST
 * {model, messages, tools} -> {choices:[{message}]}), but the OpenCode
 * service exposes only its session API: no /v1/chat/completions, no API
 * key, Basic auth from ~/.local/state/opencode/service.json. So this
 * module is the translator — a fetch-shaped function that their
 * ChatCompletions calls exactly like any other gateway, while behind it
 * an OpenCode session does the thinking.
 *
 * The loop, the validation and the dispatch stay 100% Opensky's:
 *   - their ask() sends system + history + frame; we flatten it into one
 *     prompt text (the session API takes text + files only) and attach
 *     the screenshot as a temp file:/// PNG — the prompt API inlines it;
 *   - payload.tools never reaches the session, so on a fresh ask we
 *     prepend the {"steps":[...]} reply protocol built from their own
 *     tool schema; the model answers in text and we re-attach the steps
 *     as NATIVE tool_calls (name taken from body.tools[0].function) so
 *     their wholeMessage validation and desktop dispatch run untouched;
 *   - their loop says "Updated screen after your actions." between
 *     iterations — that marker keeps one ask's iterations in the same
 *     session; anything else starts a fresh session (the old one is
 *     deleted) so one task's context never bleeds into the next.
 *
 * Failure policy (Rule 1): model output resolves normally; infrastructure
 * problems REJECT so their fail() path fires — voice.route() then falls
 * back to the assistant when nothing was touched yet, or speaks the
 * reason when it was. Every failure is ilogged ("VISION brain ...").
 * The whole turn is capped at 85 s (their per-request timeout is 90 s)
 * with stall interrupt, and the free-model chain steps deepseek -> hy4
 * on quota errors. Nothing here can hang voice.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const SERVICE_FILE = path.join(os.homedir(), ".local", "state", "opencode", "service.json");
const DEFAULT_MODEL = "mimo-v2.6-flash-free";
const FALLBACK_MODELS = ["deepseek-v4.1-flash-free", "hy4-flash-free"];
/* Their loop's iteration marker (chat-completions.js): content[0] of every
   user turn after the first. Detecting it tells us the next request belongs
   to the SAME ask and may reuse the session as a delta-only prompt. */
const MARKER = "Updated screen after your actions.";
const POLL_MS = 350;
const STALL_MS = 30000;
const MAX_MS = 85000;
const MODEL_ERR = /\b(402|403|429)\b|free usage|quota|credit|model.{0,40}not.{0,12}(?:found|available)|no.{0,12}models/i;

/* Session IDs this module created, in THIS process. bridge.js checks
   isOurs() before its WhatsApp "session finished" ping: the vision
   brain's turns are app-internal exactly like the assistant's own
   sessions, and pinging once per voice command would spam the chat (and
   risk WA rate limits). The title check there covers sessions created
   by an external process (scripts/_e2e-desk.js) this registry never saw. */
const ourSessions = new Set();
function isOurs(id) {
  return ourSessions.has(String(id));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* service.json is written by the opencode serve process; null when absent
   or malformed — callers treat that as "brain not available". */
function readService(serviceFile) {
  try {
    const s = JSON.parse(fs.readFileSync(serviceFile || SERVICE_FILE, "utf8"));
    return s && typeof s.url === "string" && s.url ? s : null;
  } catch {
    return null;
  }
}

function available(serviceFile) {
  return !!readService(serviceFile);
}

/* --- their message shape -> one prompt text --------------------------- */

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const p of content) {
    if (p && p.type === "text" && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("\n");
}

function firstText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const p of content) {
      if (p && p.type === "text" && typeof p.text === "string") return p.text;
    }
  }
  return "";
}

function extractImages(content) {
  const out = [];
  if (Array.isArray(content)) {
    for (const p of content) {
      const url = p && p.type === "image_url" && p.image_url && p.image_url.url;
      if (typeof url === "string" && url.indexOf("data:image") === 0) out.push(url);
    }
  }
  return out;
}

/* Split their rebuilt messages array into: system (first), prior turns
   (role-labelled text — tool results and earlier frames' text ride along),
   and the current user turn (its images become file attachments).
   delta is the current text when it is the iteration marker — the caller
   then sends only that, because the session already holds the rest. */
function buildPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const system = [];
  const rest = [];
  for (const m of list) {
    if (!m) continue;
    if (m.role === "system") system.push(contentText(m.content));
    else rest.push(m);
  }
  let current = null;
  if (rest.length && rest[rest.length - 1].role === "user") current = rest.pop();
  const lines = [];
  for (const m of rest) {
    const t = contentText(m.content).trim();
    if (m.role === "assistant") {
      const tc = Array.isArray(m.tool_calls) && m.tool_calls[0];
      const args = tc && tc.function && tc.function.arguments;
      lines.push("Assistant: " + (t || (args ? "called the desktop tool: " + args : "[no text]")));
    } else if (m.role === "tool") {
      lines.push("Screen result: " + (t || "[done]"));
    } else if (t) {
      lines.push("User: " + t);
    }
  }
  const currentText = current ? contentText(current.content).trim() : "";
  const delta = current && firstText(current.content) === MARKER ? currentText : null;
  return {
    system: system.filter(Boolean).join("\n"),
    prior: lines.length ? "Conversation so far:\n" + lines.join("\n\n") : "",
    current: currentText,
    delta,
    images: current ? extractImages(current.content) : [],
  };
}

/* The steps protocol payload.tools would have carried, rebuilt from their
   own tool definition so a text-only session model knows the reply shape. */
function toolProtocol(fn) {
  const desc = fn && fn.description ? String(fn.description) : "";
  const schema = fn && fn.parameters ? JSON.stringify(fn.parameters) : "";
  return [
    "To act on the screen, reply with ONLY one JSON object - no prose, no code fence:",
    '{"steps":[{"action":"...","effect":"none","x":0,"y":0,"w":0,"h":0,"text":"...","dy":0}]}',
    "Every step needs action and effect (effect is none unless the step sends, deletes, buys, moves, runs or agrees to something).",
    desc ? "Tool " + fn.name + ": " + desc : "",
    schema ? "Step schema: " + schema : "",
    "To answer in words instead, write plain text.",
  ].filter(Boolean).join("\n");
}

/* --- steps JSON out of a text reply ----------------------------------- */

function balancedEnd(s, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (!depth) return i;
    }
  }
  return -1;
}

/* Find the first parseable {"steps":[...]} object in the reply — plain,
   fenced, or buried in prose. Returns the steps array or null; their
   validate() still gets the final say when dispatching. */
function parseSteps(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  let idx = t.indexOf("{");
  let tries = 0;
  while (idx !== -1 && tries < 6) {
    const end = balancedEnd(t, idx);
    if (end < 0) break;
    tries++;
    try {
      const obj = JSON.parse(t.slice(idx, end + 1));
      if (obj && Array.isArray(obj.steps)) return obj.steps;
    } catch {}
    idx = t.indexOf("{", idx + 1);
  }
  return null;
}

/* --- temp image attachment -------------------------------------------- */

function writeImage(dataUrl, i) {
  const s = String(dataUrl);
  const comma = s.indexOf(",");
  if (s.indexOf("data:image/") !== 0 || comma < 0) throw Error("frame was not an image data URL");
  const ext = /png/i.test(s.slice(0, comma)) ? ".png" : ".jpg";
  const file = path.join(
    os.tmpdir(),
    "notch-vision-" + Date.now().toString(36) + "-" + i + "-" + Math.random().toString(36).slice(2, 7) + ext,
  );
  fs.writeFileSync(file, Buffer.from(s.slice(comma + 1), "base64"));
  return file;
}

/* --- the adapter ------------------------------------------------------ */

/* Errors shaped for THEIR requestFailure() map (chat-completions.js):
   name TimeoutError -> "OpenCode timed out", cause.code ECONNREFUSED ->
   "Could not reach OpenCode ...". voice speaks those, route() falls back
   to the assistant when the screen was never touched. */
function unreachable(msg) {
  const e = Error(msg);
  e.cause = { code: "ECONNREFUSED" };
  return e;
}
function timedOut(msg) {
  const e = Error(msg);
  e.name = "TimeoutError";
  return e;
}

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/* fetch-like entry: ChatCompletions calls request(endpoint, init) and
   validates the reply with their wholeMessage() rules —
   {choices:[{message:{role:"assistant",content|tool_calls},finish_reason}]} */
function createOpencodeTransport({ model, serviceFile, fetchImpl, log, pollMs, stallMs, maxMs } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : (...a) => fetch(...a);
  const logger = typeof log === "function" ? log : () => {};
  const poll = Number.isFinite(pollMs) ? pollMs : POLL_MS;
  const stall = Number.isFinite(stallMs) ? stallMs : STALL_MS;
  const budget = Number.isFinite(maxMs) ? maxMs : MAX_MS;
  const seed = model || DEFAULT_MODEL;
  const chain = [seed].concat(FALLBACK_MODELS.filter((m) => m !== seed));
  let chainIdx = 0;
  let sid = null;
  let seq = 0;
  let svc = null;

  function service() {
    if (svc) return svc;
    svc = readService(serviceFile);
    if (!svc) throw unreachable("OpenCode service not running (" + (serviceFile || SERVICE_FILE) + ")");
    return svc;
  }
  const auth = (s) => "Basic " + Buffer.from("opencode:" + (s.password || "")).toString("base64");

  async function api(method, p, body, signal) {
    const s = service();
    const res = await doFetch(s.url + p, {
      method,
      headers: Object.assign(
        body !== undefined ? { "Content-Type": "application/json" } : {},
        { Authorization: auth(s) },
      ),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal || AbortSignal.timeout(15000),
    });
    const raw = await res.text();
    let json = {};
    try {
      if (raw) json = JSON.parse(raw);
    } catch {}
    if (!res.ok) {
      const err = Error("opencode " + method + " " + p + " -> " + res.status + " " + String(raw).slice(0, 160));
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async function dropSession(id) {
    if (!id) return;
    try {
      const s = service();
      await doFetch(s.url + "/api/session/" + id, {
        method: "DELETE",
        headers: { Authorization: auth(s) },
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }

  /* Forget + best-effort delete the current session (rotation, 404,
     close). Always paired with ourSessions so isOurs() stays truthful. */
  function releaseSession() {
    const old = sid;
    sid = null;
    if (old) {
      ourSessions.delete(old);
      dropSession(old);
    }
  }

  async function pin() {
    if (!sid) return;
    await api("POST", "/api/session/" + sid + "/model", { model: { providerID: "opencode", id: chain[chainIdx] } });
  }

  async function pinSafe() {
    try {
      await pin();
    } catch (e) {
      logger("VISION pin failed: " + String(e.message).slice(0, 120));
    }
  }

  /* One session per ask: the previous task's context is dropped (best
     effort DELETE) and the free model is pinned before the first prompt. */
  async function newSession() {
    if (sid) releaseSession();
    const res = await api("POST", "/api/session", { title: "Notch Desk Vision", agent: "general" });
    const id = res.data && res.data.id;
    if (!id) throw Error("opencode session create returned no id");
    sid = id;
    ourSessions.add(id);
    await pinSafe();
    logger("VISION brain: opencode/" + chain[chainIdx] + " session " + String(id).slice(0, 8));
    return id;
  }

  async function fetchMessages(id, signal) {
    const res = await api(
      "GET",
      "/api/session/" + id + "/message?order=desc&limit=100",
      undefined,
      signal || AbortSignal.timeout(6000),
    );
    const list = (res && res.data) || [];
    return list.slice().sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
  }

  function collectText(list, startedAt) {
    const out = [];
    for (const m of list) {
      if (!m || m.type !== "assistant" || (m.time?.created || 0) < startedAt) continue;
      if (!Array.isArray(m.content)) continue;
      for (const part of m.content) {
        if (part && part.type === "text" && part.text) out.push(String(part.text));
      }
    }
    return out.join("\n").trim();
  }

  /* Poll the session until the idle marker for THIS prompt arrives.
     Progress = any change in the thread (text, tools, reasoning); 30 s
     without change interrupts the turn, 85 s hard cap beats their 90 s. */
  async function waitIdle(id, startedAt, signal) {
    const deadline = Date.now() + budget;
    let lastSig = "";
    let lastChange = Date.now();
    let graceAt = 0;
    let bad = 0;
    while (Date.now() < deadline) {
      if (signal && signal.aborted) throw signal.reason || Error("aborted");
      let list;
      try {
        list = await fetchMessages(id, signal);
        bad = 0;
      } catch (e) {
        if (signal && signal.aborted) throw signal.reason || Error("aborted");
        if (++bad >= 6) throw e;
        await sleep(poll);
        continue;
      }
      const mine = list.filter((m) => (m.time?.created || 0) >= startedAt);
      const sig = mine
        .map((m) => m.type + ":" + (m.time?.created || 0) + ":" + JSON.stringify(m.content || null).length)
        .join("|");
      if (sig !== lastSig) {
        lastSig = sig;
        lastChange = Date.now();
        if (graceAt) graceAt = 0;
      }
      const idle = mine.find((m) => m.type === "idle");
      if (idle) {
        if (idle.outcome === "failed") {
          const err = idle.error || {};
          throw Error("turn failed: " + (err.type || "error") + " " + String(err.message || "unknown").slice(0, 200));
        }
        return { text: collectText(mine, startedAt) };
      }
      if (!graceAt && Date.now() - lastChange > stall) {
        graceAt = Date.now();
        logger("VISION brain stalled - interrupting the turn");
        try {
          await api("POST", "/api/session/" + id + "/interrupt", {}, signal);
        } catch {}
      } else if (graceAt && Date.now() - graceAt > 8000) {
        const partial = collectText(mine, startedAt);
        if (partial) return { text: partial, stalled: true };
        throw timedOut("vision brain stalled (no answer after interrupt)");
      }
      await sleep(poll);
    }
    try {
      await api("POST", "/api/session/" + id + "/interrupt", {}, undefined);
    } catch {}
    throw timedOut("vision brain timed out after " + Math.round(budget / 1000) + "s");
  }

  /* Prompt + wait. Images ride as temp file:/// attachments the prompt API
     inlines as vision parts; they are unlinked the moment the turn ends. */
  async function runTurn({ text, images, signal }) {
    if (!String(text || "").trim()) throw Error("empty prompt (nothing to send the brain)");
    const id = sid || (await newSession());
    const files = [];
    try {
      const body = { text };
      const imgs = (Array.isArray(images) ? images : []).slice(0, 4);
      if (imgs.length) {
        body.files = imgs.map((u, i) => {
          const f = writeImage(u, i);
          files.push(f);
          return { uri: "file:///" + f.replace(/\\/g, "/"), name: path.basename(f) };
        });
      }
      const res = await api("POST", "/api/session/" + id + "/prompt", body, signal);
      const startedAt = (res.data && res.data.time && res.data.time.created) || Date.now();
      return await waitIdle(id, startedAt, signal);
    } finally {
      for (const f of files) {
        try {
          fs.unlinkSync(f);
        } catch {}
      }
    }
  }

  async function advance(msg) {
    if (chainIdx >= chain.length - 1) return false;
    chainIdx++;
    logger("VISION model fallback -> opencode/" + chain[chainIdx] + " (" + String(msg).slice(0, 80) + ")");
    await pinSafe();
    return true;
  }

  async function handle(url, init, attempt) {
    attempt = attempt || 0;
    const signal = init && init.signal;
    let payload;
    try {
      payload = JSON.parse(init && init.body);
    } catch {
      throw Error("bad gateway request body");
    }
    try {
      if (signal && signal.aborted) throw signal.reason || Error("aborted");
      const built = buildPrompt(payload.messages);
      const fn = Array.isArray(payload.tools) && payload.tools[0] && payload.tools[0].function;
      /* Continuation = same ask, same session: send only the delta. A
         fresh ask (attempt 0, not a marker turn) rotates the session so
         the previous task's context never bleeds into this one; retries
         of the SAME ask keep the session they started with. */
      const useDelta = built.delta !== null && sid;
      if (!useDelta && attempt === 0 && sid) releaseSession();
      const text = useDelta
          ? built.delta
          : [built.system, fn ? toolProtocol(fn) : "", built.prior, built.current]
              .filter((s) => s && String(s).trim())
              .join("\n\n");
      const out = await runTurn({ text, images: built.images, signal });
      if (out.stalled) logger("VISION brain answered after interrupt");
      const steps = parseSteps(out.text);
      if (steps && fn) {
        const id = "call" + ++seq + "-" + Date.now().toString(36);
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id, type: "function", function: { name: fn.name, arguments: JSON.stringify({ steps }) } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      /* Plain model text (or empty — their "No answer" check handles it). */
      return jsonResponse({
        choices: [{ message: { role: "assistant", content: (out.text || "").trim() }, finish_reason: "stop" }],
      });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (signal && signal.aborted) throw signal.reason || Error("aborted");
      logger("VISION brain error: " + msg.slice(0, 200));
      /* Session vanished mid-ask: recreate and replay as a full prompt. */
      if (e && e.status === 404 && attempt < 2) {
        releaseSession();
        return handle(url, init, attempt + 1);
      }
      const quota = (e && (e.status === 402 || e.status === 429)) || MODEL_ERR.test(msg);
      if (quota && attempt < 2 && (await advance(msg))) return handle(url, init, attempt + 1);
      /* Chain exhausted on quota: let their status map say "needs more
         credits" / "rate limit" instead of a generic transport error. */
      if (quota) {
        return new Response("", { status: /\b(429|rate|quota|limit)\b/i.test(msg) ? 429 : 402 });
      }
      throw e;
    }
  }

  return {
    request: (url, init) => handle(url, init),
    close() {
      releaseSession();
    },
    _sid: () => sid,
    _isOurs: (id) => isOurs(id),
    _model: () => chain[chainIdx],
  };
}

/* Their ChatCompletions, constructed the way createSession constructs any
   provider Client (new Client(key, callbacks)) but with OUR fetch-shaped
   transport in place of global fetch. statics mirror WhisperGateway's;
   endpoint is a placeholder — the transport never dials it. */
function makeGatewayClass(ChatCompletions, transport) {
  if (typeof ChatCompletions !== "function") throw Error("ChatCompletions class required");
  const request = typeof transport === "function" ? transport : transport && transport.request;
  if (typeof request !== "function") throw Error("transport with request() required");
  return class OpenCodeGateway extends ChatCompletions {
    static label = "OpenCode";
    static rate = 16000;
    constructor(key, callbacks) {
      /* Phase 2A: neutralize Opensky's think-phase input monitor.
         Their arm() samples the cursor every 100ms while the model
         decides and halts the run on ~10px of movement — at 09:15 it
         fired 1.2s after the hotkey, as the hand returned to the
         mouse, killing every voice command before it acted ("Paused ·
         You took control"). The client copies callbacks with
         Object.assign(this, callbacks), so handing it a COPY with a
         no-op arm leaves their own object untouched: thinking is never
         interrupted, while the runner's action-phase guard still runs
         — the run yields the moment the AI actually clicks or types. */
      const cbs =
        callbacks && typeof callbacks === "object"
          ? Object.assign({}, callbacks, { arm: () => {} })
          : callbacks;
      super(key, cbs, request);
      this.endpoint = "http://opencode.local/v1/chat/completions";
    }
  };
}

module.exports = {
  SERVICE_FILE,
  DEFAULT_MODEL,
  FALLBACK_MODELS,
  MARKER,
  isOurs,
  readService,
  available,
  buildPrompt,
  toolProtocol,
  parseSteps,
  writeImage,
  createOpencodeTransport,
  makeGatewayClass,
};

