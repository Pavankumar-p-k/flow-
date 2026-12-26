/* desk-session.js — Phase 1C: Opensky's vision loop embedded in-process.
 *
 * Skydive parity needs the model to SEE the screen and click/type by voice.
 * The spawned CLI (Phase 1A) could never do that on Windows: approval read
 * /dev/tty and its PowerShell capture is AMSI-blocked. But the CLI's own
 * createSession() ships with injectable seams, so we run THEIR entire loop
 * in-process with three replacements:
 *   approve     — origin-aware: voice auto-approves (Skydive-style); any
 *                 other origin waits for the Phase 2 panel / WhatsApp
 *                 approver (deny-by-default until then)
 *   createScreen — Notch's AMSI-safe scripts/vision-shot.ps1 for frame/crop
 *                 (their win32 scripts are the AMSI-blocked ones), their
 *                 native koffi user32 half for bounds/cursor
 *   emit        — every status/mark/action/done/error line goes to ilog, so
 *                 you SEE what it is doing (and onEvent can drive the
 *                 generative panel later)
 * The brain is the OpenCode free API models — mimo-v2.6-flash-free and
 * its chain, the same models this app's assistant uses — via
 * desk-opencode.js, a fetch-shaped adapter that translates their
 * chat-completions client onto the OpenCode session API. Auto-selected
 * when ~/.local/state/opencode/service.json exists (cfg.deskVisionProvider
 * forces "opencode"/"ollama" either way); Ollama stays the fallback brain
 * with cfg.deskVisionModel (default qwen3-vl:2b-instruct). warm() runs
 * once at voice.start and the session lives for the process lifetime —
 * no respawn per command.
 *
 * Rule 1: nothing here can break what works. Every failure mode (repo moved,
 * koffi load error, provider explosion) is caught by warm() and degrades to
 * available() === false, which leaves voice.route()'s assistant.ask path
 * exactly as it was. All side effects take injected deps (cli/shot/native
 * screen/log/onEvent) so scripts/test-desksession.js runs with fakes — no
 * PowerShell, no Ollama, no Electron.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

/* Same extraction desktop.js spawns (Phase 1A); cfg.deskCli overrides. */
const DEFAULT_CLI_DIR = "C:\\Users\\peter\\tools\\opensky-cli-app";
const SHOT_PS1 = path.join(__dirname, "scripts", "vision-shot.ps1");
const SHOT_TIMEOUT_MS = 20000;

/* data URL from a PNG/JPEG the shot script printed a path for. */
function fileToDataUrl(file) {
  const buf = fs.readFileSync(file);
  const mime = path.extname(file).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
  return "data:" + mime + ";base64," + buf.toString("base64");
}

/* Run vision-shot.ps1, read the printed path into a data URL, unlink the
   temp file. signal aborts the child — the frame contract their session
   passes one. spawn is injectable for tests. */
function runShot(args, signal, deps) {
  return new Promise((resolve, reject) => {
    const sp = (deps && deps.spawn) || spawn;
    let child;
    try {
      child = sp("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", SHOT_PS1, ...args,
      ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return reject(e);
    }
    let out = "", err = "", settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const onAbort = () => { try { child.kill(); } catch {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, SHOT_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); done(reject, e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal && signal.aborted) return done(reject, Error("cancelled"));
      const file = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || "";
      if (code !== 0 || !file || !fs.existsSync(file)) {
        return done(reject, Error(("vision shot failed: " + (err || "no image")).slice(0, 300)));
      }
      try {
        const url = fileToDataUrl(file);
        done(resolve, url);
      } catch (e) {
        done(reject, e);
      } finally {
        try { fs.unlinkSync(file); } catch {}
      }
    });
  });
}

/* The screen contract their session expects: {bounds, cursor, frame, crop}.
   bounds/cursor come from THEIR native user32 half (koffi, no PowerShell —
   it works); frame/crop are replaced with vision-shot.ps1 because their
   win32 PowerShell scripts are the AMSI-blocked ones. nativeScreen is
   injectable so tests never load koffi; shot is injectable so tests never
   spawn PowerShell. frame/crop return data: URLs — the exact shape their
   local-vision client validates. */
function createInjectedScreen({ cliDir, nativeScreen, shot, log }) {
  let theirs = nativeScreen;
  if (!theirs) {
    theirs = require(path.join(cliDir, "app", "headless", "capture.js")).createScreen();
  }
  const shoot = typeof shot === "function" ? shot : (args, signal) => runShot(args, signal, {});
  return {
    bounds: () => theirs.bounds(),
    cursor: () => theirs.cursor(),
    frame: (signal) => shoot([], signal),
    crop: (region, signal) => {
      const r = {};
      for (const k of ["x", "y", "w", "h"]) {
        r[k] = Number(region && region[k]);
        if (!Number.isFinite(r[k])) return Promise.reject(Error("Invalid crop region."));
      }
      return shoot(["-Mode", "crop", "-X", String(r.x), "-Y", String(r.y), "-W", String(r.w), "-H", String(r.h)], signal);
    },
  };
}

/* Origin-aware approver for their approve(steps, signal) seam. voice →
   auto-approve (Skydive parity, the whole point); everything else denies
   until the Phase 2 panel/WhatsApp approver lands (deny-by-default, Rule 1
   for safety). approvePolicy(origin, steps) is injectable for tests and
   that future approver. Every decision is logged — visible feedback. */
function makeApprover(state, log, approvePolicy) {
  return async function approve(steps, signal) {
    const origin = state.origin || "voice";
    const names = (Array.isArray(steps) ? steps : []).map((s) => s && s.action).filter(Boolean).join(", ") || "steps";
    let allow;
    if (typeof approvePolicy === "function") allow = !!(await approvePolicy(origin, steps));
    else allow = origin === "voice";
    if (!allow) {
      log("DESK approval denied (" + origin + "): " + names);
      throw Error("Approval needed: " + names);
    }
    if (signal && signal.aborted) throw Error("cancelled");
    log("DESK approved (" + origin + "): " + names);
    return steps;
  };
}

/* Session events -> ilog (plus onEvent hook for the generative panel).
   Also flips state.acted so voice.route() knows the screen was touched —
   a run that acted must never fall back to the assistant (double-act). */
function makeEmit(state, log, onEvent) {
  return (event) => {
    try {
      if (event.type === "action") {
        state.acted = true;
        log("DESK acting: " + (Array.isArray(event.steps) ? event.steps : []).map((s) => s && s.action).filter(Boolean).join(", "));
      } else if (event.type === "status") {
        log("DESK " + event.text);
      } else if (event.type === "mark") {
        log("DESK mark " + event.action + (event.text ? " \u201c" + event.text + "\u201d" : "") + " @ " + event.x + "," + event.y);
      } else if (event.type === "done") {
        log("DESK done: " + event.text);
      } else if (event.type === "error") {
        log("DESK error: " + event.message);
      }
      if (typeof onEvent === "function") onEvent(event);
    } catch { /* a log hook must never kill the run */ }
  };
}

/* One warm session for the process. Everything is lazy and cached: warm()
   runs once (voice.start), available() reuses the verdict, run() reuses the
   same session object — no per-command respawn (Opensky-level speed). */
function createDeskSession({ cfg, log, cli, cliDir, shot, nativeScreen, approvePolicy, onEvent, opencode, opencodeFetch, chat } = {}) {
  const logger = typeof log === "function" ? log : () => {};
  const state = { origin: "voice", acted: false };
  let session = null;
  let gateway = null;
  let failure = null;
  let warmed = false;

  function warm() {
    if (warmed) return !!session;
    warmed = true;
    try {
      const dir = cliDir || (cfg && cfg.deskCli) || DEFAULT_CLI_DIR;
      const mod = cli || require(path.join(dir, "app", "headless", "cli.js"));
      if (!mod || typeof mod.createSession !== "function" || typeof mod.selectProvider !== "function") {
        throw Error("opensky cli.js exports incomplete");
      }
      /* Brain selection: OpenCode free models when service.json exists
         (or cfg forces it), Ollama otherwise — Rule 1: every failure
         below degrades to available()===false, i.e. the original
         assistant route, never a broken voice. */
      const oc = opencode || require("./desk-opencode.js");
      const svcFile = (cfg && cfg.deskOpencodeServiceFile) || undefined;
      const forced = cfg && cfg.deskVisionProvider;
      const useOpencode =
        forced === "ollama" ? false : forced === "opencode" ? true : typeof oc.available === "function" && oc.available(svcFile);
      let provider;
      let transport = null;
      if (useOpencode) {
        if (typeof oc.available !== "function" || !oc.available(svcFile)) {
          throw Error("OpenCode service not running (no service.json)");
        }
        const model = (cfg && cfg.deskVisionModel) || oc.DEFAULT_MODEL;
        transport = oc.createOpencodeTransport({
          model,
          serviceFile: svcFile,
          log: logger,
          fetchImpl: opencodeFetch,
        });
        const CC = chat || require(path.join(dir, "app", "chat-completions.js"));
        if (typeof CC !== "function") throw Error("opensky chat-completions.js exports incomplete");
        provider = {
          id: "opencode",
          model,
          key: "",
          options: {},
          Client: oc.makeGatewayClass(CC, transport),
        };
      } else {
        provider = mod.selectProvider(
          { provider: "ollama", model: (cfg && cfg.deskVisionModel) || undefined },
          process.env,
          mod.providers,
        );
      }
      session = mod.createSession({
        provider,
        emit: makeEmit(state, logger, onEvent),
        approve: makeApprover(state, logger, approvePolicy),
        createScreen: () => createInjectedScreen({ cliDir: dir, nativeScreen, shot, log: logger }),
      });
      gateway = transport;
      logger(
        "VISION ready: Opensky session embedded (model " +
          (useOpencode ? "opencode/" + provider.model : provider.model) +
          ")",
      );
    } catch (e) {
      session = null;
      failure = String((e && e.message) || e);
      logger("VISION unavailable: " + failure + " \u2014 voice falls back to the assistant");
    }
    return !!session;
  }

  return {
    warm,
    available: () => warm(),
    /* run(text, {origin}) -> {ok, text, message, cancelled, acted}.
       Never throws: their session settles errors as {ok:false}. */
    async run(text, opts) {
      if (!warm()) return { ok: false, unavailable: true, acted: false, message: failure || "vision unavailable" };
      state.origin = (opts && opts.origin) || "voice";
      state.acted = false;
      try {
        const r = (await session.run(String(text == null ? "" : text))) || {};
        return {
          ok: !!r.ok,
          text: r.text || "",
          message: r.message || "",
          cancelled: !!r.cancelled,
          acted: state.acted,
        };
      } catch (e) {
        return { ok: false, text: "", message: String((e && e.message) || e), cancelled: false, acted: state.acted };
      }
    },
    close() {
      try { if (session && typeof session.close === "function") session.close(); } catch {}
      try { if (gateway && typeof gateway.close === "function") gateway.close(); } catch {}
    },
    /* test seam: the raw injected session (approve/emit/createScreen captured) */
    _raw: () => session,
  };
}

module.exports = {
  DEFAULT_CLI_DIR,
  SHOT_PS1,
  fileToDataUrl,
  runShot,
  createInjectedScreen,
  makeApprover,
  makeEmit,
  createDeskSession,
};
