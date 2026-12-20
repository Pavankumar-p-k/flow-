/* opensky-voice.js — bridge to the Opensky repo's local voice stack
 * (Phase 1B rework: use github.com/saadkamal/opensky instead of rolling
 * our own).
 *
 * Reuses three MIT modules from the repo clone (Copyright 2026 Saad Kamal
 * and Opensky contributors):
 *   app/whisper.js  — WhisperServer: spawns the packaged whisper.cpp server
 *                     (whisper-server.exe + ggml-base-q5_1.bin), secret
 *                     path, /health warm-up, compat fallback;
 *   app/speech.js   — wave(): PCM16 -> WAV data-URI (the exact format the
 *                     whisper server is fed in the app);
 *   app/commands.js — local(): the model-free built-in command router
 *                     ("scroll down" -> {action:"scroll",dy:600} with no AI
 *                     call at all — Opensky's sub-300 ms fast path).
 *
 * The inference POST mirrors the app's own local-services.js transcribe():
 * multipart file + response_format=json + temperature=0, no language token
 * so Whisper auto-detects (the user mixes Telugu and English).
 *
 * Everything degrades: if the repo clone or the packaged runtime is missing,
 * available()/createTranscriber()/localStep() return false/null and voice.js
 * keeps the pre-existing transcribe.py path. Paths and network are
 * injectable for tests.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_REPO = "C:\\Users\\peter\\tools\\opensky-repo\\app";
const DEFAULT_RUNTIME = "C:\\Users\\peter\\tools\\opensky\\resources\\whisper";
const WIN_FILES = ["whisper-server.exe", "whisper-server-compat.exe", "ggml-base-q5_1.bin", "LICENSE"];

function repoDir(cfg) {
  return (cfg && cfg.voiceOpenskyRepo) || DEFAULT_REPO;
}
function runtimeDir(cfg) {
  return (cfg && cfg.voiceWhisperDir) || DEFAULT_RUNTIME;
}

/* Load the three repo modules from the clone. Returns null when the clone
   is absent or broken — never throws. */
function modules(cfg, load) {
  const dir = repoDir(cfg);
  if (!fs.existsSync(path.join(dir, "whisper.js"))) return null;
  const req = load || ((p) => require(p));
  try {
    return {
      whisper: req(path.join(dir, "whisper.js")),
      speech: req(path.join(dir, "speech.js")),
      commands: req(path.join(dir, "commands.js")),
    };
  } catch {
    return null;
  }
}

/* The packaged whisper runtime (server binaries + model) is complete. */
function runtimeReady(cfg) {
  const dir = runtimeDir(cfg);
  return WIN_FILES.every((n) => fs.existsSync(path.join(dir, n)));
}

/* Repo present (needed for the built-in command router). */
function hasCommands(cfg, load) {
  const m = modules(cfg, load);
  return !!(m && m.commands && typeof m.commands.local === "function");
}

/* Repo + runtime both present (needed for local transcription). */
function available(cfg, load) {
  const m = modules(cfg, load);
  return !!(m && m.whisper && typeof m.whisper.WhisperServer === "function" && runtimeReady(cfg));
}

/* PCM16 -> WAV bytes. Prefers the repo's own wave() so the bytes that reach
   Whisper are built by Opensky's code; the minimal RIFF fallback exists only
   for the no-repo case (transcribe.py still needs a real file). */
function pcmToWav(pcm, rate, cfg, load) {
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const r = Number(rate) > 0 ? Number(rate) : 16000;
  const m = modules(cfg, load);
  if (m && m.speech && typeof m.speech.wave === "function") {
    const uri = m.speech.wave(buf, r);
    return Buffer.from(String(uri).split(",")[1] || "", "base64");
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(buf.length + 36, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(r, 24);
  h.writeUInt32LE(r * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(buf.length, 40);
  return Buffer.concat([h, buf]);
}

/* The built-in command classifier: text -> step or null. Uses Opensky's
   commands.local() so "scroll down" spoken aloud routes straight to the
   desktop engine with no model and no "desk" prefix. */
function localStep(text, cfg, load) {
  const m = modules(cfg, load);
  if (!m) return null;
  try {
    const language = (cfg && cfg.voiceLanguage) || "en";
    return m.commands.local(String(text == null ? "" : text), language, "win32") || null;
  } catch {
    return null;
  }
}

/* A ready-to-use transcriber bound to the packaged runtime, or null when
   either half is missing (caller falls back to transcribe.py).
   deps: { cfg, load, request, spawn } — request/spawn injectable for tests;
   they are handed to WhisperServer exactly like the app does. */
function createTranscriber(deps) {
  const cfg = deps.cfg;
  const m = modules(cfg, deps.load);
  if (!m || !runtimeReady(cfg)) return null;
  const request = deps.request || ((...a) => fetch(...a));
  const server = new m.whisper.WhisperServer(runtimeDir(cfg), {
    request,
    ...(deps.spawn ? { spawn: deps.spawn } : {}),
  });

  return {
    kind: "opensky-whisper",
    warm() {
      /* Pre-start the server in the background so the first utterance does
         not pay the ~2 s spawn+load (Opensky starts it on first use; we
         start it at app boot because our hotkey can fire any time). */
      server.start().catch(() => {});
    },
    async transcribe(wavBuffer) {
      const url = await server.start();
      const form = new FormData();
      form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "clip.wav");
      form.append("response_format", "json");
      form.append("temperature", "0");
      const res = await request(url + "/inference", {
        method: "POST",
        body: form,
        redirect: "error",
      });
      if (!res.ok) throw Error("whisper returned " + res.status);
      const data = await res.json();
      return String((data && data.text) || "").trim();
    },
    close() {
      try { server.close(); } catch {}
    },
  };
}

module.exports = {
  DEFAULT_REPO,
  DEFAULT_RUNTIME,
  repoDir,
  runtimeDir,
  modules,
  runtimeReady,
  hasCommands,
  available,
  pcmToWav,
  localStep,
  createTranscriber,
};
