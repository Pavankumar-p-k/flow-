/* Phase 2B: stt-assemblyai.js — the ear (AssemblyAI cloud, local fallback).
   Verifies (1) readKey from providers.local.json (present/absent/malformed),
   (2) no key -> no cloud transcriber, (3) the happy path: upload bytes ->
   create transcript -> poll to completed, with auth on every call,
   (4) API error/failed/timeout all THROW so the ear can fall back,
   (5) createEar: key present = cloud first, any cloud failure logs one
   line and hands the ORIGINAL argument to the local transcriber,
   (6) no key -> the ear IS the local function (byte-identical behavior).
   All fakes — no network. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const stt = require("../stt-assemblyai");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpProviders(tag, obj) {
  const f = path.join(os.tmpdir(), "stt-" + tag + ".json");
  fs.writeFileSync(f, typeof obj === "string" ? obj : JSON.stringify(obj));
  return f;
}
const j = (obj, status) =>
  new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json" },
  });

(async () => {
  /* ---- 1. readKey ---- */
  console.log("\n== 1. readKey ==");
  const withKey = tmpProviders("key", { assemblyai: { apiKey: "k123" }, other: 1 });
  const noKey = tmpProviders("nokey", { ollama: {} });
  const broken = tmpProviders("broken", "{not json");
  ok(stt.readKey(withKey) === "k123", "key read from providers file");
  ok(stt.readKey(noKey) === null, "missing assemblyai entry -> null");
  ok(stt.readKey(broken) === null, "malformed file -> null, never throws");
  ok(stt.readKey(path.join(os.tmpdir(), "stt-absent.json")) === null, "absent file -> null");

  /* ---- 2. no key -> no cloud ---- */
  console.log("\n== 2. createTranscriber without a key ==");
  ok(stt.createTranscriber({ providersFile: noKey }) === null, "no key -> null (use local)");
  ok(stt.createTranscriber({ key: "" }) === null, "empty key -> null");

  /* ---- 3. happy path ---- */
  console.log("\n== 3. cloud happy path: upload -> create -> poll ==");
  const calls = [];
  let polls = 0;
  const fx = async (url, init) => {
    calls.push({ url: String(url), method: (init && init.method) || "GET", init });
    if (/\/upload$/.test(url)) return j({ upload_url: "https://up.example/x" });
    if (/\/transcript$/.test(url)) return j({ id: "tr_1" });
    polls++;
    return j(polls < 2 ? { status: "queued" } : { status: "completed", text: "  open notepad  " });
  };
  const cloud = stt.createTranscriber({ key: "k123", fetchImpl: fx, pollMs: 5 });
  const text = await cloud.transcribe(Buffer.from("RIFFfake"));
  ok(text === "open notepad", "completed text returned trimmed", JSON.stringify(text));
  ok(calls.length === 4, "upload + create + 2 polls", String(calls.length));
  ok(calls[0].method === "POST" && calls[0].init.body.length === Buffer.byteLength("RIFFfake"), "raw bytes uploaded", String(calls[0].init.body.length));
  ok(calls[0].init.headers["content-type"] === "audio/wav", "wav content type");
  ok(
    calls.every((c) => c.init.headers.authorization === "k123"),
    "auth header on every call",
  );
  const created = JSON.parse(calls[1].init.body);
  ok(created.audio_url === "https://up.example/x", "create references the upload", calls[1].init.body);
  ok(/\/transcript\/tr_1$/.test(calls[2].url), "polls the transcript id", calls[2].url);

  /* ---- 4. failures throw (so the ear falls back) ---- */
  console.log("\n== 4. cloud failures throw ==");
  const fx500 = async (url, init) => {
    if (/\/upload$/.test(url)) return j({ error: "server exploded" }, 500);
    return j({});
  };
  let e1 = null;
  try {
    await stt.createTranscriber({ key: "k", fetchImpl: fx500 }).transcribe(Buffer.from("x"));
  } catch (e) {
    e1 = e;
  }
  ok(!!e1 && /500/.test(e1.message) && /server exploded/.test(e1.message), "upload 500 throws with the API message", e1 && e1.message);

  const fxErr = async (url) => {
    if (/\/upload$/.test(url)) return j({ upload_url: "u" });
    if (/\/transcript$/.test(url)) return j({ id: "t" });
    return j({ status: "error", error: "bad audio" });
  };
  let e2 = null;
  try {
    await stt.createTranscriber({ key: "k", fetchImpl: fxErr }).transcribe(Buffer.from("x"));
  } catch (e) {
    e2 = e;
  }
  ok(!!e2 && /bad audio/.test(e2.message), "status=error throws with reason", e2 && e2.message);

  const fxStuck = async (url) => {
    if (/\/upload$/.test(url)) return j({ upload_url: "u" });
    if (/\/transcript$/.test(url)) return j({ id: "t" });
    return j({ status: "processing" });
  };
  let e3 = null;
  const t0 = Date.now();
  try {
    await stt.createTranscriber({ key: "k", fetchImpl: fxStuck, maxMs: 60, pollMs: 10 }).transcribe(Buffer.from("x"));
  } catch (e) {
    e3 = e;
  }
  ok(!!e3 && /timed out/.test(e3.message), "stuck transcript times out", e3 && e3.message);
  ok(Date.now() - t0 < 2000, "timeout honors maxMs, no hang", Date.now() - t0 + "ms");

  let e4 = null;
  try {
    await stt.createTranscriber({ key: "k", fetchImpl: async () => { throw Error("ECONNREFUSED"); } }).transcribe(Buffer.from("x"));
  } catch (e) {
    e4 = e;
  }
  ok(!!e4 && /ECONNREFUSED/.test(e4.message), "network failure throws", e4 && e4.message);

  /* ---- 5. createEar: cloud first, local fallback ---- */
  console.log("\n== 5. createEar: fallback chain ==");
  const logs = [];
  const localCalls = [];
  const local = (clip) => {
    localCalls.push(clip);
    return Promise.resolve("LOCAL:" + String(clip));
  };
  const ear = stt.createEar({
    key: "k123",
    fetchImpl: fx, // healthy cloud
    pollMs: 5,
    local,
    log: (m) => logs.push(m),
  });
  const clipFile = path.join(os.tmpdir(), "stt-clip.wav");
  fs.writeFileSync(clipFile, "RIFFdata");
  const got = await ear(clipFile);
  ok(got === "open notepad", "cloud answer wins when healthy", JSON.stringify(got));
  ok(localCalls.length === 0, "local NOT used when cloud works", String(localCalls.length));
  ok(fs.existsSync(clipFile), "clip file untouched (caller owns unlink)");

  const earDown = stt.createEar({
    key: "k123",
    fetchImpl: async () => { throw Error("offline"); },
    local,
    log: (m) => logs.push(m),
  });
  const got2 = await earDown(clipFile);
  ok(got2 === "LOCAL:" + clipFile, "cloud failure -> local fallback with the ORIGINAL argument", String(got2));
  ok(logs.some((l) => l.indexOf("STT cloud failed") === 0), "fallback logged once", logs.join(" | "));
  ok(logs.every((l) => l.indexOf("k123") < 0), "key never appears in logs");

  const earNoKey = stt.createEar({ providersFile: noKey, local, log: (m) => logs.push(m) });
  ok(earNoKey === local, "no key -> the ear IS today's local function (zero change)");

  /* ---- 6. voice.js wiring ---- */
  console.log("\n== 6. voice.js wiring ==");
  const vsrc = fs.readFileSync(path.join(__dirname, "..", "voice.js"), "utf8");
  ok(vsrc.indexOf('require("./stt-assemblyai")') >= 0, "voice.js requires the ear module");
  ok(vsrc.indexOf("stt.createEar({ local: localTranscribe, log })") >= 0, "createEar wired with the local fallback");
  ok(vsrc.indexOf('cfg.voiceStt === "whisper"') >= 0, "voiceStt escape hatch present");
  ok(vsrc.indexOf("transcribe: ear,") >= 0, "controller receives the ear");
  ok(vsrc.indexOf("AssemblyAI cloud ear") >= 0, "active ear is logged at start");

  fs.unlinkSync(withKey);
  fs.unlinkSync(noKey);
  fs.unlinkSync(broken);
  fs.unlinkSync(clipFile);
  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error("UNCAUGHT", e);
  process.exit(1);
});
