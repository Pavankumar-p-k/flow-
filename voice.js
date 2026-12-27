/* voice.js — Phase 1B: local push-to-talk voice control (Skydive parity).
 *
 * Ctrl+Alt+V toggles a hidden capture window that records the LAPTOP's own
 * mic using Opensky's vendored PCM worklet (voice-pcm.js); the second press
 * stops it and the clip is transcribed by Opensky's own local stack
 * (opensky-voice.js -> whisper-server + ggml-base-q5_1, all on-device),
 * then routed:
 *   "desk …"           → desktop.runDesk (the Phase 1A engine, explicit)
 *   built-in command   → desktop.runDesk via Opensky's commands.local()
 *                        fast path (no model, no prefix — "scroll down"
 *                        just runs, their sub-300 ms route)
 *   anything else      → desk-session.js: Opensky's vision loop embedded
 *                        in-process (model sees the screen, clicks/types,
 *                        voice auto-approved — Skydive parity), falling
 *                        back to assistant.ask when it can't run or
 *                        answered without touching the screen
 * and the reply is spoken back locally with Windows SAPI (plus a start/stop
 * beep so you know the mic is live).
 *
 * Fallbacks keep Rule 1: if the Opensky repo clone or packaged runtime is
 * missing, transcription falls back to the pre-existing scripts/transcribe.py
 * path and routing falls back to prefix+ask only. Gated by
 * config.voiceControl === true — default OFF, so the WhatsApp remote path
 * and every hotkey behave exactly as before until the flag is flipped.
 * Every side effect takes injected deps (spawn/transcribe/desk/assistant/
 * bridge/speak/log/tmpDir/opensky/pcmToWav) so scripts/test-voiceptt.js and
 * scripts/test-openskyvoice.js can drive the whole pipeline with fakes — no
 * mic, no Electron, no Python in the tests.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const osv = require("./opensky-voice");
const desk = require("./desk-session");

const HOTKEY = "CommandOrControl+Alt+V";
const MAX_CLIP_BYTES = 25 * 1024 * 1024;   // ~2 min of opus is < 2 MB; hard cap
const MAX_SPOKEN = 700;                    // chars SAPI speaks per reply

/* The flag. Absent/false/off-by-default = nothing registers, nothing loads. */
function enabled(cfg) {
  return !!(cfg && cfg.voiceControl === true);
}

/* "desk open downloads" → "open downloads"; "DESK label hi" → "label hi";
   "desk" alone → ""; anything that is not the prefix → null. */
function deskCmdOf(text) {
  const m = /^\s*desk\b[\s:,-]*(.*)$/i.exec(String(text == null ? "" : text));
  return m ? m[1].trim() : null;
}

/* Windows SAPI speak script. The text sits in a single-quoted PowerShell
   literal (only ' needs doubling) and newlines collapse so the one-liner
   holds — this is the escaping the test locks down. */
function speakScript(text) {
  const t = String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, MAX_SPOKEN);
  if (!t) return "";
  return "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak('" +
    t.replace(/'/g, "''") + "')";
}

/* Speak text locally. spawn is injected in tests; detached+ignore so a slow
   TTS never blocks the pipeline. Returns false when there is nothing to say. */
function speak(text, deps) {
  const script = speakScript(text);
  if (!script) return false;
  const sp = (deps && deps.spawn) || spawn;
  try {
    sp("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, stdio: "ignore", detached: true });
    return true;
  } catch { return false; }
}

/* Short start/stop chirp so the user knows the mic state without looking.
   Same escape discipline as speak() (no user text involved, but same path). */
function beep(kind, deps) {
  const sound = kind === "stop" ? "Asterisk" : "Exclamation";
  const sp = (deps && deps.spawn) || spawn;
  try {
    sp("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[System.Media.SystemSounds]::" + sound + ".Play();"],
      { windowsHide: true, stdio: "ignore", detached: true });
    return true;
  } catch { return false; }
}

/* Speak only the first line of an engine reply ("✓ Scroll down.\nscroll down
   (600)…" becomes "✓ Scroll down.") — step listings sound like nonsense out
   loud. Assistant replies are spoken in full (speak() truncates at 700). */
function firstLine(text) {
  const line = String(text == null ? "" : text).split("\n").map((s) => s.trim()).find(Boolean);
  return line || "";
}

/* Route one transcript through the SAME seams the WhatsApp bridge already
   uses. deps: { desk, assistant, bridge, speak, log } — all injectable. */
async function route(text, deps) {
  const say = typeof deps.speak === "function" ? deps.speak : () => false;
  const log = typeof deps.log === "function" ? deps.log : () => {};

  const cmd = deskCmdOf(text);
  if (cmd !== null) {
    const r = await deps.desk.runDesk(cmd);
    const reply = (r && r.reply) || ((r && r.ok) ? "done" : "desk failed");
    log("voice desk: " + cmd + " -> " + reply);
    say(firstLine(reply) || reply);
    return { kind: "desk", cmd, reply, ok: !!(r && r.ok) };
  }

  // Phase 3A: reply-on-demand — "reply 2 on it" posts the boss's answer to
  // the GitHub item #n from the last hey boss digest (same executor the
  // WhatsApp command uses). Strictly numbered: null = not a reply command,
  // fall through to the desk/vision/assistant chain exactly as before.
  if (deps.bridge && typeof deps.bridge.runReply === "function") {
    const rr = await deps.bridge.runReply(text);
    if (rr !== null && rr !== undefined) {
      const reply = String(rr);
      log("voice reply -> " + reply.slice(0, 100).replace(/\n/g, " "));
      say(firstLine(reply) || reply);
      return { kind: "reply", reply, ok: !/^⚠️/.test(reply) };
    }
  }

  // Opensky fast path: a built-in command ("scroll down", "open downloads",
  // "type hello"…) classified by their commands.local() runs on the desktop
  // engine directly — no model, no "desk" prefix. Chat text falls through.
  if (deps.opensky) {
    let step = null;
    try { step = deps.opensky.localStep(text); } catch {}
    if (step) {
      const r = await deps.desk.runDesk(text);
      const reply = (r && r.reply) || ((r && r.ok) ? "done" : "desk failed");
      log("voice local: " + text + " -> " + JSON.stringify(step));
      say(firstLine(reply) || reply);
      return { kind: "local", step, reply, ok: !!(r && r.ok) };
    }
  }

  // Phase 1C: Opensky's vision loop embedded in-process (desk-session.js) —
  // the model SEES the screen and clicks/types, voice auto-approved
  // (Skydive parity). Falls through to the assistant when the session is
  // unavailable, or when it answered "no" WITHOUT touching the screen
  // (never after it acted — that would double-act through two engines).
  if (deps.deskSession && deps.deskSession.available()) {
    let vr = null;
    try {
      vr = await deps.deskSession.run(text, { origin: (deps && deps.origin) || "voice" });
    } catch (e) {
      log("voice vision threw: " + e.message);
    }
    if (vr && (vr.ok || vr.acted)) {
      const reply = vr.text || vr.message || "";
      log("voice vision -> ok=" + !!vr.ok + " acted=" + !!vr.acted);
      if (reply) say(firstLine(reply));
      return { kind: "vision", ok: !!vr.ok, acted: !!vr.acted, reply };
    }
    log("voice vision miss -> ask (" + ((vr && vr.message) || "session unavailable") + ")");
  }

  const r = await deps.assistant.ask(text);
  const reply = (r && r.reply) || "";
  const actions = (r && Array.isArray(r.actions)) ? r.actions : [];
  let ran = 0;
  for (const a of actions) {
    try { if (deps.bridge.runAction(a)) ran++; } catch { /* one bad action must not kill the rest */ }
  }
  log("voice ask -> " + actions.length + " action(s), ran " + ran);
  if (reply) say(reply);
  return { kind: "ask", reply, actions: actions.length, ran };
}

/* Transcribe one recorded clip and route it. Accepts either the capture
   window's { pcm, rate } (PCM16 blocks — converted to WAV with Opensky's
   wave()) or raw wav bytes (Buffer). deps adds { transcribe, tmpDir,
   pcmToWav? } on top of route()'s. The temp wav is always unlinked, even
   when transcription throws. */
function createController(deps) {
  let busy = false;

  async function onClip(buf) {
    if (busy) return { ok: false, reason: "busy" };
    busy = true;
    try {
      let bytes;
      if (buf && typeof buf === "object" && !Buffer.isBuffer(buf) && buf.pcm) {
        const toWav = deps.pcmToWav || ((pcm, rate) => osv.pcmToWav(pcm, rate));
        bytes = toWav(buf.pcm, buf.rate);
      } else {
        bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
      }
      if (!bytes.length) return { ok: false, reason: "empty" };
      if (bytes.length > MAX_CLIP_BYTES) return { ok: false, reason: "too-large" };

      const file = path.join(deps.tmpDir || os.tmpdir(),
        "notch-voice-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".wav");
      fs.writeFileSync(file, bytes);

      let text = "";
      try {
        text = String((await deps.transcribe(file)) || "").trim();
      } finally {
        try { fs.unlinkSync(file); } catch {}
      }

      if (!text) {
        const reply = "didn't catch that";
        if (typeof deps.speak === "function") deps.speak(reply);
        return { ok: false, text: "", reply };
      }
      const r = await route(text, deps);
      return Object.assign({ ok: true, text }, r);
    } catch (e) {
      return { ok: false, reason: "error", error: String((e && e.message) || e) };
    } finally {
      busy = false;
    }
  }

  return { onClip, isBusy: () => busy };
}

/* Debounced push-to-talk toggle. Windows RegisterHotKey auto-repeats while
   a key is held (the log once showed 7 toggles in 700 ms), so presses closer
   than minGapMs are ignored. Handlers and clock are injectable for tests;
   a throwing handler never breaks the toggle. */
function createToggle({ onStart, onStop, log, minGapMs = 600, now }) {
  let on = false;
  let last = -Infinity;
  const clock = typeof now === "function" ? now : Date.now;
  const fn = () => {
    const t = clock();
    if (t - last < minGapMs) {
      if (log) log("VOICE toggle ignored (debounce: held-key repeat)");
      return on;
    }
    last = t;
    on = !on;
    try {
      if (on) onStart();
      else onStop();
    } catch (e) {
      if (log) log("VOICE toggle err " + e.message);
    }
    return on;
  };
  fn.isOn = () => on;
  return fn;
}

/* Electron wiring: hidden capture window + global hotkey. Only called by
   main.js when the flag is on, and the only place voice.js touches Electron —
   require() is lazy so plain-node tests never load it.
   deps: { ilog, cfg?, electron? } */
function start(deps) {
  const el = deps.electron || require("electron");
  const log = typeof deps.ilog === "function" ? deps.ilog : () => {};
  const cfg = deps.cfg || {};

  const wa = require("./whatsapp");
  // Prefer Opensky's local whisper (repo clone + packaged runtime); fall back
  // to the pre-existing transcribe.py path when either half is missing.
  const transcriber = osv.createTranscriber({ cfg });
  // Phase 1C: Opensky's vision loop embedded in-process. warm() logs
  // "VISION ready …" or "VISION unavailable …" once; either way the route
  // below keeps working (unavailable == previous assistant.ask behavior).
  const deskSession = desk.createDeskSession({ cfg, log });
  deskSession.warm();
  // Phase 2B: the ear — AssemblyAI cloud STT first (key lives in
  // providers.local.json), local whisper fallback on ANY cloud failure.
  // cfg.voiceStt === "whisper" forces today's local-only path; with no
  // key createEar() IS the local function, so behavior never changes
  // silently. The brain (OpenCode free models) only ever sees text.
  const stt = require("./stt-assemblyai");
  const localTranscribe = transcriber
    ? (file) => transcriber.transcribe(fs.readFileSync(file))
    : (file) => wa._transcribe(file);
  const ear = cfg.voiceStt === "whisper" ? localTranscribe : stt.createEar({ local: localTranscribe, log });
  const cloudEar = ear !== localTranscribe;
  const controller = createController({
    transcribe: ear,
    pcmToWav: (pcm, rate) => osv.pcmToWav(pcm, rate, cfg),
    desk: require("./desktop"),
    assistant: require("./assistant"),
    bridge: require("./bridge"),
    // Built-in command fast path needs only the repo (commands.local), not
    // the whisper runtime — chat still reaches the assistant either way.
    opensky: osv.hasCommands(cfg) ? { localStep: (t) => osv.localStep(t, cfg) } : null,
    deskSession,
    speak: (t) => {
      const spoken = speak(t);
      // A reply that failed to spawn must show up in the log, not vanish.
      if (!spoken && String(t == null ? "" : t).trim()) {
        log("voice speak FAILED (spawn error) for: " + String(t).slice(0, 60));
      }
      return spoken;
    },
    log,
  });
  if (cloudEar) log("VOICE transcribe: AssemblyAI cloud ear (local whisper fallback)");
  if (transcriber) {
    transcriber.warm();
    log("VOICE transcribe: Opensky local whisper (" + osv.runtimeDir(cfg) + ")");
  } else {
    log("VOICE transcribe: fallback scripts/transcribe.py (Opensky runtime not found)");
  }

  el.ipcMain.on("voice-clip", (_e, buf) => {
    controller.onClip(buf)
      .then((r) => log("voice clip -> " + JSON.stringify(r)))
      .catch((e) => log("voice clip err " + e.message));
  });

  // Recorder states from the capture window. These were previously dropped
  // on the floor — a denied mic or a dead recorder must be audible, not
  // invisible (the reason a failed attempt looks like "nothing happened").
  el.ipcMain.on("voice-state", (_e, s) => {
    log("voice state: " + s);
    if (s === "mic-denied") speak("Microphone access is denied. Allow microphone access for desktop apps in Windows settings.");
    else if (s === "error") speak("Recording failed. Try again.");
  });

  const cap = new el.BrowserWindow({
    show: false, width: 1, height: 1, skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "voice-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  cap.loadFile(path.join(__dirname, "voice-capture.html"));

  const toggle = createToggle({
    log,
    onStart: () => {
      if (!cap.isDestroyed()) cap.webContents.send("voice-start");
      beep("start");
      log("VOICE recording (Ctrl+Alt+V to stop)");
    },
    onStop: () => {
      if (!cap.isDestroyed()) cap.webContents.send("voice-stop");
      beep("stop");
      log("VOICE stop — transcribing");
    },
  });
  const ok = el.globalShortcut.register(HOTKEY, toggle);
  log("VOICE shortcut Ctrl+Alt+V " + (ok ? "registered" : "ALREADY TAKEN"));

  return { controller, capture: cap, deskSession, isRecording: () => toggle.isOn() };
}

module.exports = {
  HOTKEY,
  MAX_CLIP_BYTES,
  enabled,
  deskCmdOf,
  firstLine,
  speakScript,
  speak,
  beep,
  route,
  createController,
  createToggle,
  start,
};
