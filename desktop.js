/* Desktop control through the Opensky CLI — Phase 1A (additive, default OFF).

   Nothing existing loads this file except the /desk branch in bridge.js, and
   enabled() is false unless config.json sets "deskControl": true, so simply
   shipping this file changes no current behaviour (Rule 1). Rollback = set
   the flag false; no code reverts.

   What runs here: Opensky's BUILT-IN local commands — open, scroll, click,
   type, press, label, show numbers, saved workflows. They need no model, no
   API key and no account, and they finish in milliseconds.

   What deliberately does NOT run here:
     - model-proposed click/type batches: on Windows the CLI reads approval
       from /dev/tty and rejects them (docs/cli.md), so those belong to
       Phase 1B's embedded runner + WhatsApp approver;
     - screenshot / copy region / record: they shell out to PowerShell and
       Defender AMSI blocks that capture script on this machine (verified
       2026-12-20: ScriptContainedMaliciousContent, Defender events
       amsi:\...\powershell.exe). Notch's own scripts/screenshot.ps1 is NOT
       affected — bridge.takeScreenshot keeps handling every screenshot.

   Every run is audited through the log() callback bridge passes in.
*/
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

// Stable home for the unpacked Opensky 0.9.6 CLI (extracted from app.asar).
const DEFAULT_CLI_DIR = "C:\\Users\\peter\\tools\\opensky-cli-app";
const DEFAULT_TIMEOUT = 45000; // built-ins are ms; slack for a slow machine
const MAX_INPUT = 400;

// Commands the headless Windows CLI cannot honour (Electron-only) or that
// AMSI blocks — refused up front with a pointer to Notch's own capture.
const BLOCKED = /^(?:screenshot|screen[\s-]?shot|copy[\s-]?region|record)\b/i;

function readConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
    return c && typeof c === "object" ? c : {};
  } catch { return {}; }
}

/* Flag check. cfg is injectable so tests assert the CODE default (absent key
   === false) regardless of what the local config.json holds. Read fresh on
   every call, so flipping the flag needs no restart — same as main.js. */
function enabled(cfg) {
  const c = cfg || readConfig();
  return c.deskControl === true;
}

/* One step of an NDJSON "action" event → a readable line. Unknown actions
   fall through generically rather than throwing: upstream may add steps. */
function describe(step) {
  const a = String(step.action || "");
  switch (a) {
    case "label": return 'label "' + step.text + '"';
    case "open": return "open " + step.text;
    case "scroll": return "scroll " + (Number(step.dy) > 0 ? "down" : "up") +
      (Number.isFinite(Number(step.dy)) ? " (" + step.dy + ")" : "");
    case "click": return "click " + step.x + "," + step.y;
    case "move": return "move " + step.x + "," + step.y;
    case "type": return 'type "' + step.text + '"';
    case "press": return "press " + (step.keys || step.key || "?");
    case "wait": return "wait " + step.ms + "ms";
    default:
      return a + (step.text != null ? " " + step.text : "") +
        (step.x != null ? " @" + step.x + "," + step.y : "");
  }
}

/* NDJSON text -> { events, error, lines }. Pure: tests feed it strings, and
   non-JSON noise (warnings, prompts) is skipped instead of throwing. */
function parseEvents(out) {
  const events = [];
  for (const raw of String(out == null ? "" : out).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object") events.push(e);
    } catch { /* not NDJSON — ignore */ }
  }
  const errEvent = events.find((e) => e.type === "error");
  const lines = [];
  for (const e of events) {
    if (e.type === "action" && Array.isArray(e.steps)) {
      for (const s of e.steps) lines.push(describe(s));
    } else if (e.type === "mark") {
      lines.push(describe(e));
    } else if (e.type === "done" && e.text) {
      lines.push("\u2713 " + e.text);
    }
  }
  return {
    events,
    error: errEvent ? String(errEvent.message || "unknown error") : null,
    // action + mark often describe the same step — collapse the repeat.
    lines: lines.filter((l, i) => i === 0 || l !== lines[i - 1]),
  };
}

/* Spawn node <entry> --json <cmd> in dir. Resolves { code, stdout, stderr,
   timedOut }; never rejects — callers turn the result into a reply. */
function execCli(entry, dir, cmd, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [entry, "--json", cmd], {
        cwd: dir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ code: -1, stdout: "", stderr: e.message, timedOut: false });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + " " + e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, timedOut });
    });
  });
}

/* Run one desktop command. Returns { ok, reply, lines, error } — the reply
   is the exact WhatsApp text bridge should send. opts: cliDir, timeoutMs,
   log, cfg (all optional; tests inject cliDir/timeoutMs/log). */
async function runDesk(text, opts = {}) {
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const cmd = String(text == null ? "" : text).trim();

  if (!cmd) {
    return { ok: false, reply: "\u26a0\ufe0f desk: empty command \u2014 try /desk open downloads" };
  }
  if (cmd.length > MAX_INPUT) {
    return { ok: false, reply: "\u26a0\ufe0f desk: command too long (" + cmd.length + " chars, max " + MAX_INPUT + ")." };
  }
  if (BLOCKED.test(cmd)) {
    return {
      ok: false,
      reply: "\u26a0\ufe0f desk: \"" + cmd.split(/\s+/)[0] + "\" can't run headless on Windows " +
        "(PowerShell capture is AMSI-blocked here) \u2014 use /screenshot instead.",
    };
  }

  const cfg = opts.cfg || readConfig();
  const dir = opts.cliDir || cfg.deskCli || DEFAULT_CLI_DIR;
  const entry = path.join(dir, "bin", "opensky-cli.js");
  if (!fs.existsSync(entry)) {
    return { ok: false, reply: "\u26a0\ufe0f desk: CLI not found at " + entry };
  }

  log("desk run: " + cmd);
  const started = Date.now();
  const r = await execCli(entry, dir, cmd, opts.timeoutMs || DEFAULT_TIMEOUT);
  const secs = ((Date.now() - started) / 1000).toFixed(1);

  if (r.timedOut) {
    log("desk timeout after " + secs + "s: " + cmd);
    return { ok: false, reply: "\u23f1\ufe0f desk timed out after " + secs + "s." };
  }

  const p = parseEvents(r.stdout);
  if (p.error) {
    log("desk error (" + secs + "s): " + p.error);
    return { ok: false, reply: "\u26a0\ufe0f desk: " + p.error, error: p.error };
  }
  if (r.code !== 0 || !p.events.length) {
    const tail = String(r.stderr || r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
    const msg = "exit " + r.code + (tail ? " \u2014 " + tail.slice(0, 200) : "");
    log("desk failed (" + secs + "s): " + msg);
    return { ok: false, reply: "\u26a0\ufe0f desk failed: " + msg };
  }

  log("desk ok (" + secs + "s): " + cmd);
  const body = p.lines.length ? p.lines.join("\n") : "\u2713 done";
  return { ok: true, reply: "\u{1F5A5}\uFE0F " + cmd + "\n" + body, lines: p.lines };
}

module.exports = { enabled, runDesk, parseEvents, describe, readConfig, DEFAULT_CLI_DIR };
