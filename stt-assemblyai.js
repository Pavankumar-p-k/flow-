/* stt-assemblyai.js — Phase 2B: the ear.
 *
 * The stack decision: OpenCode free models are the brain, but they read
 * text and images — they cannot hear audio. Something must turn the
 * mic clip into text first. This module is that "voice MCP" ear:
 * AssemblyAI cloud STT (the user's key lives in providers.local.json —
 * gitignored, never committed) as PRIMARY, with the existing local
 * whisper stack kept as FALLBACK. Any cloud failure (offline, quota,
 * key, API change) logs one line and degrades to exactly the
 * transcription path Notch already had. Rule 1.
 *
 * Their REST flow for a local wav:
 *   POST /v2/upload            raw bytes          -> {upload_url}
 *   POST /v2/transcript        {audio_url}        -> {id}
 *   GET  /v2/transcript/{id}   poll               -> completed text
 *
 * createEar() is what voice.js wires in: it takes the ORIGINAL local
 * transcribe function untouched, so with no key present the behavior
 * is byte-identical to today.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

const API = "https://api.assemblyai.com/v2";
const PROVIDERS_FILE = path.join(__dirname, "providers.local.json");

function readKey(providersFile) {
  try {
    const j = JSON.parse(fs.readFileSync(providersFile || PROVIDERS_FILE, "utf8"));
    const k = j && j.assemblyai && j.assemblyai.apiKey;
    return typeof k === "string" && k ? k : null;
  } catch {
    return null;
  }
}

/* One cloud transcriber bound to a key. Returns null when no key —
   callers treat that as "ear unavailable, use the local path". */
function createTranscriber({
  key,
  providersFile,
  fetchImpl,
  log,
  pollMs,
  maxMs,
  apiBase,
} = {}) {
  // Explicit key (trimmed) wins; undefined looks the file up; an empty
  // string is an explicit kill switch for the cloud ear.
  const k = key === undefined ? readKey(providersFile) : String(key || "").trim();
  if (!k) return null;
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : (...a) => fetch(...a);
  const base = apiBase || API;
  const logger = typeof log === "function" ? log : () => {};
  const poll = Number.isFinite(pollMs) ? pollMs : 500;
  const budget = Number.isFinite(maxMs) ? maxMs : 20000;
  const auth = { authorization: k };

  async function call(pathname, init, timeoutMs) {
    const res = await doFetch(base + pathname, {
      ...init,
      headers: { ...auth, ...(init && init.headers) },
      signal: AbortSignal.timeout(timeoutMs || 15000),
    });
    const raw = await res.text();
    let json = {};
    try {
      if (raw) json = JSON.parse(raw);
    } catch {}
    if (!res.ok) {
      const msg = (json && (json.error || json.message)) || raw || res.statusText;
      throw Error("assemblyai " + pathname + " -> " + res.status + " " + String(msg).slice(0, 160));
    }
    return json;
  }

  /* bytes (wav Buffer) -> transcript text. Throws on any cloud
     problem so the caller can fall back to local whisper. */
  async function transcribe(buffer) {
    const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
    if (!body.length) throw Error("empty audio clip");
    const up = await call(
      "/upload",
      {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body,
      },
      30000, // upload can take a while on slow links
    );
    if (!up.upload_url) throw Error("assemblyai upload returned no upload_url");
    const t = await call("/transcript", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audio_url: up.upload_url }),
    });
    if (!t.id) throw Error("assemblyai transcript create returned no id");
    const deadline = Date.now() + budget;
    for (;;) {
      const s = await call("/transcript/" + t.id, undefined, 10000);
      if (s.status === "completed") return String(s.text || "").trim();
      if (s.status === "error") throw Error("assemblyai transcription failed: " + String(s.error || "unknown"));
      if (s.status === "failed") throw Error("assemblyai transcription " + s.status);
      if (Date.now() >= deadline) throw Error("assemblyai timed out after " + Math.max(1, Math.round(budget / 1000)) + "s (" + s.status + ")");
      await new Promise((r) => setTimeout(r, poll));
    }
  }

  return { transcribe };
}

/* What voice.js wires into deps.transcribe: cloud first, local
   fallback. `local` receives the ORIGINAL argument (path or buffer)
   exactly as the caller passed it, so the pre-existing whisper /
   transcribe.py paths keep working unchanged. With no key this IS
   the local function — zero behavior change. */
function createEar({ key, providersFile, local, log, ...deps } = {}) {
  const cloud = createTranscriber({ key, providersFile, log, ...deps });
  if (!cloud) return local;
  const logger = typeof log === "function" ? log : () => {};
  const localFn = typeof local === "function" ? local : () => "";
  return async (clip) => {
    try {
      const buf = typeof clip === "string" ? fs.readFileSync(clip) : clip;
      return await cloud.transcribe(buf);
    } catch (e) {
      logger("STT cloud failed -> local whisper: " + String(e.message).slice(0, 140));
      return localFn(clip);
    }
  };
}

module.exports = { API, PROVIDERS_FILE, readKey, createTranscriber, createEar };
