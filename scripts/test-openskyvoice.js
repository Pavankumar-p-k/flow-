/* Phase 1B rework: opensky-voice.js — the Opensky repo bridge.
   Verifies (1) availability/fallback when the repo clone or packaged
   runtime is missing, (2) PCM -> WAV built by Opensky's wave() with a
   minimal RIFF fallback, (3) the transcriber POST shaped like the app's own
   local-services.js, (4) commands.local() fast-path routing through
   voice.route(), and (5) that the capture window now uses Opensky's vendored
   worklet instead of a from-scratch MediaRecorder. All fake dirs, no mic,
   no Electron, no Python, no network. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const osv = require("../opensky-voice");
const voice = require("../voice");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}

/* A fake repo clone + packaged runtime in a temp dir. */
function fakeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "osv-"));
  const repo = path.join(root, "app");
  const runtime = path.join(root, "whisper");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });

  fs.writeFileSync(path.join(repo, "speech.js"), `
    function wave(data, rate) {
      // Marker prefix proves THIS implementation was the one used.
      const payload = Buffer.concat([Buffer.from("FAKEWAV|"), data]);
      return "data:audio/wav;base64," + payload.toString("base64");
    }
    module.exports = { wave };
  `);
  fs.writeFileSync(path.join(repo, "whisper.js"), `
    const starts = [];
    class WhisperServer {
      constructor(dir, opts) { this.dir = dir; this.opts = opts; this.url = null; }
      async start() { starts.push(this.dir); return this.url || "http://127.0.0.1:59999/sekret"; }
      close() { this.closed = true; }
    }
    function files(platform) { return ["whisper-server.exe", "whisper-server-compat.exe", "ggml-base-q5_1.bin", "LICENSE"]; }
    module.exports = { WhisperServer, files, starts };
  `);
  fs.writeFileSync(path.join(repo, "commands.js"), `
    function local(input, language, platform) {
      const t = String(input || "").trim().toLowerCase();
      if (t === "scroll down") return { action: "scroll", dy: 600 };
      if (t === "open downloads") return { action: "open", text: "downloads" };
      return undefined;
    }
    module.exports = { local };
  `);
  for (const f of ["whisper-server.exe", "whisper-server-compat.exe", "ggml-base-q5_1.bin", "LICENSE"]) {
    fs.writeFileSync(path.join(runtime, f), "x");
  }
  return { root, cfg: { voiceOpenskyRepo: repo, voiceWhisperDir: runtime } };
}

(async () => {
  console.log("== 1. availability + fallback ==");
  const empty = { voiceOpenskyRepo: path.join(os.tmpdir(), "no-repo-here"), voiceWhisperDir: path.join(os.tmpdir(), "no-runtime-here") };
  ok(osv.available(empty) === false, "no repo -> available false");
  ok(osv.hasCommands(empty) === false, "no repo -> hasCommands false");
  ok(osv.createTranscriber({ cfg: empty }) === null, "no repo -> transcriber null (fallback engages)");
  ok(osv.localStep("scroll down", empty) === null, "no repo -> localStep null (ask path engages)");

  const w = fakeWorld();
  ok(osv.available(w.cfg) === true, "fake repo + runtime -> available true");
  ok(osv.hasCommands(w.cfg) === true, "fake repo -> hasCommands true");

  const wNoRuntime = fakeWorld();
  fs.rmSync(path.join(wNoRuntime.cfg.voiceWhisperDir, "ggml-base-q5_1.bin"));
  ok(osv.available(wNoRuntime.cfg) === false, "missing model -> available false");
  ok(osv.hasCommands(wNoRuntime.cfg) === true, "missing model does not kill commands.local");
  ok(osv.createTranscriber({ cfg: wNoRuntime.cfg }) === null, "missing model -> transcriber null");
  fs.rmSync(wNoRuntime.root, { recursive: true, force: true });

  console.log("\n== 2. pcmToWav (Opensky wave() first, RIFF fallback) ==");
  const pcm = Buffer.from([0, 1, 2, 3, 4, 5]);
  const viaRepo = osv.pcmToWav(pcm, 16000, w.cfg);
  ok(viaRepo.slice(0, 8).toString() === "FAKEWAV|", "repo wave() used when clone present", viaRepo.slice(0, 8).toString());

  const fallback = osv.pcmToWav(pcm, 22050, empty);
  ok(fallback.slice(0, 4).toString() === "RIFF" && fallback.slice(8, 12).toString() === "WAVE", "fallback writes RIFF/WAVE");
  ok(fallback.readUInt32LE(24) === 22050, "fallback carries the sample rate", String(fallback.readUInt32LE(24)));
  ok(fallback.readUInt32LE(40) === pcm.length, "fallback data chunk length");
  ok(fallback.length === 44 + pcm.length, "fallback 44-byte header + payload");
  ok(osv.pcmToWav(null, 0, empty).readUInt32LE(24) === 16000, "bad rate defaults to 16k");

  console.log("\n== 3. transcriber: shaped like the app's local-services POST ==");
  const calls = [];
  const fakeRes = (text) => ({ ok: true, json: async () => ({ text }) });
  const tr = osv.createTranscriber({
    cfg: w.cfg,
    request: async (url, opts) => { calls.push({ url, opts }); return fakeRes("  Scroll down.\n"); },
  });
  ok(tr && tr.kind === "opensky-whisper", "transcriber created from fake world");

  const startsBefore = require(path.join(w.cfg.voiceOpenskyRepo, "whisper.js")).starts.length;
  tr.warm();
  await new Promise((r) => setTimeout(r, 10));
  ok(require(path.join(w.cfg.voiceOpenskyRepo, "whisper.js")).starts.length === startsBefore + 1, "warm() pre-starts the server");

  const wav = osv.pcmToWav(pcm, 16000, w.cfg);
  const text = await tr.transcribe(wav);
  ok(text === "Scroll down.", "transcript trimmed and returned", text);
  ok(calls[0].url.endsWith("/inference"), "POST hits /inference", calls[0].url);
  ok(calls[0].opts.method === "POST" && calls[0].opts.redirect === "error", "POST + redirect:error (app parity)");
  ok(calls[0].opts.body.get("response_format") === "json", "response_format=json");
  ok(calls[0].opts.body.get("temperature") === "0", "temperature=0");
  ok(!calls[0].opts.body.has("language"), "no language token -> Whisper auto-detects Telugu/English");

  const trBad = osv.createTranscriber({ cfg: w.cfg, request: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
  let threw = false;
  try { await trBad.transcribe(wav); } catch { threw = true; }
  ok(threw, "non-2xx from whisper throws (controller catches)");

  console.log("\n== 4. localStep fast path ==");
  ok(JSON.stringify(osv.localStep("scroll down", w.cfg)) === JSON.stringify({ action: "scroll", dy: 600 }), "built-in classified", JSON.stringify(osv.localStep("scroll down", w.cfg)));
  ok(osv.localStep("what is the weather today", w.cfg) === null, "chat text -> null");

  console.log("\n== 5. voice.route: prefix > local fast path > ask ==");
  const calls5 = { desk: [], ask: 0, spoken: [] };
  const deps5 = {
    desk: { runDesk: async (t) => { calls5.desk.push(t); return { ok: true, reply: "ran: " + t }; } },
    assistant: { ask: async () => { calls5.ask++; return { reply: "chat reply", actions: [] }; } },
    bridge: { runAction: () => true },
    speak: (t) => calls5.spoken.push(t),
    log: () => {},
    opensky: { localStep: (t) => osv.localStep(t, w.cfg) },
  };
  const r5a = await voice.route("scroll down", deps5);
  ok(r5a.kind === "local" && r5a.step.action === "scroll", "'scroll down' hits fast path, no model", JSON.stringify(r5a));
  ok(calls5.desk[0] === "scroll down", "raw text handed to the engine");
  ok(calls5.ask === 0, "assistant NOT called for a built-in");

  const r5b = await voice.route("desk scroll down", deps5);
  ok(r5b.kind === "desk", "explicit 'desk' prefix still wins", JSON.stringify(r5b));

  const r5c = await voice.route("tell me a joke", deps5);
  ok(r5c.kind === "ask" && calls5.ask === 1, "chat text reaches the assistant");

  console.log("\n== 6. controller: {pcm, rate} -> wav file -> transcribe ==");
  const seen = {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "osvclip-"));
  const c6 = voice.createController({
    pcmToWav: (pcmBuf, rate) => osv.pcmToWav(pcmBuf, rate, w.cfg),
    transcribe: async (file) => {
      seen.path = file;
      seen.head = fs.readFileSync(file).slice(0, 8).toString();
      seen.ext = path.extname(file);
      return "open downloads";
    },
    desk: { runDesk: async (t) => ({ ok: true, reply: "ran " + t }) },
    assistant: { ask: async () => ({ reply: "", actions: [] }) },
    bridge: { runAction: () => true },
    opensky: { localStep: (t) => osv.localStep(t, w.cfg) },
    speak: () => true,
    log: () => {},
    tmpDir,
  });
  const rr6 = await c6.onClip({ pcm: Buffer.from([1, 2, 3, 4]).buffer, rate: 48000 });
  ok(rr6.ok === true && rr6.kind === "local", "{pcm,rate} clip transcribed + fast-pathed", JSON.stringify(rr6));
  ok(seen.ext === ".wav" && seen.head === "FAKEWAV|", "temp .wav built by repo wave()", seen.head);
  ok(fs.readdirSync(tmpDir).length === 0, "temp wav unlinked");

  console.log("\n== 7. capture window uses Opensky's worklet, not MediaRecorder ==");
  const html = fs.readFileSync(path.join(__dirname, "..", "voice-capture.html"), "utf8");
  ok(html.indexOf('addModule("voice-pcm.js")') >= 0, "loads the vendored worklet");
  ok(html.indexOf("MediaRecorder") < 0, "MediaRecorder gone (was the from-scratch path)");
  ok(html.indexOf("sendClip({ pcm:") >= 0, "sends raw PCM16 + rate");
  const worklet = fs.readFileSync(path.join(__dirname, "..", "voice-pcm.js"), "utf8");
  ok(worklet.indexOf("saadkamal/opensky") >= 0 && worklet.indexOf("MIT") >= 0, "worklet carries MIT attribution");
  ok(worklet.indexOf('registerProcessor("pcm"') >= 0, "worklet registers Opensky's processor name");

  console.log("\n== 8. wiring + flag ==");
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  ok(mainSrc.indexOf("voice.start({ ilog, cfg: loadConfig() })") >= 0, "main.js passes cfg into voice.start");
  const voiceSrc = fs.readFileSync(path.join(__dirname, "..", "voice.js"), "utf8");
  ok(voiceSrc.indexOf("fallback scripts/transcribe.py") >= 0, "transcribe.py fallback logged when runtime missing");
  ok(voiceSrc.indexOf("osv.createTranscriber") >= 0, "voice.js prefers the Opensky transcriber");
  ok(voice.enabled({}) === false && voice.enabled({ voiceControl: true }) === true, "flag still defaults OFF");
  ok(osv.DEFAULT_REPO.indexOf("opensky-repo") > 0 && osv.DEFAULT_RUNTIME.indexOf("resources\\whisper") > 0, "default paths point at the repo clone + packaged runtime");

  fs.rmSync(w.root, { recursive: true, force: true });
  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("UNCAUGHT", e); process.exit(1); });
