/* brain-watch.js — Phase 2A: the brain must never stay dead.
 *
 * The OpenCode free models ARE the brain: vision, assistant and voice
 * all talk to the local `opencode serve --service` process described by
 * ~/.local/state/opencode/service.json. When that process dies (sleep,
 * crash, update), everything silently degrades — the 09:09 failure made
 * voice wait 64 seconds and answer "All model tiers unreachable".
 *
 * This watchdog:
 *   - probes GET /api/info at boot and every CHECK_MS
 *   - respawns the CLI detached (survives app restarts) when the probe
 *     fails, with an escalating cooldown (20s -> 60s -> 5min) so a
 *     broken install can never spawn-storm
 *   - exposes kick() for on-demand checks (main.js polls every 4s, so
 *     a dead brain is usually revived within ~5 seconds)
 *
 * Rule 1: this only ever ADDS a running service. When it can't, every
 * consumer falls back exactly as before — nothing here can break a
 * working system. All I/O is injectable (fetch/spawn/clock/serviceFile)
 * so the tests run with no network and no processes.
 */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const SERVICE_FILE = path.join(os.homedir(), ".local", "state", "opencode", "service.json");
const EXE = path.join(
  process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
  "npm",
  "node_modules",
  "@opencode",
  "cli",
  "bin",
  "opencode.exe",
);
const CHECK_MS = 30000;
const COOLDOWNS = [20000, 60000, 300000]; // escalating after failed respawns
const STARTUP_MS = 30000;
const POLL_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readService(serviceFile) {
  try {
    const s = JSON.parse(fs.readFileSync(serviceFile || SERVICE_FILE, "utf8"));
    return s && typeof s.url === "string" && s.url ? s : null;
  } catch {
    return null;
  }
}

/* One probe: does the service answer /api/info? Never throws. */
async function healthy({ serviceFile, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : (...a) => fetch(...a);
  const svc = readService(serviceFile);
  if (!svc) return false;
  try {
    const res = await doFetch(svc.url + "/api/info", {
      headers: {
        Authorization: "Basic " + Buffer.from("opencode:" + (svc.password || "")).toString("base64"),
      },
      signal: AbortSignal.timeout(4000),
    });
    return !!res.ok;
  } catch {
    return false;
  }
}

/* Module state (shared by poll-driven and interval-driven kicks). */
let lastKick = 0;
let fails = 0;
let timer = null;

/* Respawn if — and only if — the brain is actually down.
   Returns true when the brain answers at the end of the call.
   The cooldown check-and-set below is synchronous, so two overlapping
   kicks can never both spawn. Escalating cooldown caps retry rate when
   the CLI itself is broken. */
async function kick(opts = {}) {
  const { log, serviceFile, fetchImpl, spawnImpl, now, exe, pollMs, startupMs } = opts;
  const clock = typeof now === "function" ? now : Date.now;
  if (await healthy({ serviceFile, fetchImpl })) {
    if (fails && log) log("BRAIN up — opencode service answering again");
    fails = 0;
    return true;
  }
  const cooldown = COOLDOWNS[Math.min(fails, COOLDOWNS.length - 1)];
  if (clock() - lastKick < cooldown) return false;
  lastKick = clock();
  const bin = exe || EXE;
  if (!fs.existsSync(bin)) {
    fails++;
    if (log) log("BRAIN down and opencode CLI missing at " + bin);
    return false;
  }
  if (log) log("BRAIN down — respawning opencode serve (attempt " + (fails + 1) + ")");
  try {
    const doSpawn = typeof spawnImpl === "function" ? spawnImpl : (a, b, c) => spawn(a, b, c);
    const child = doSpawn(bin, ["serve", "--service"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    if (child && typeof child.unref === "function") child.unref();
  } catch (e) {
    fails++;
    if (log) log("BRAIN respawn failed: " + String(e.message).slice(0, 120));
    return false;
  }
  const wait = Number.isFinite(startupMs) ? startupMs : STARTUP_MS;
  const gap = Number.isFinite(pollMs) ? pollMs : POLL_MS;
  const deadline = clock() + wait;
  while (clock() < deadline) {
    await sleep(gap);
    if (await healthy({ serviceFile, fetchImpl })) {
      fails = 0;
      if (log) log("BRAIN up — opencode service answering again");
      return true;
    }
  }
  fails++;
  if (log) {
    const next = COOLDOWNS[Math.min(fails, COOLDOWNS.length - 1)] / 1000;
    log("BRAIN still down after respawn — next try in " + next + "s");
  }
  return false;
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/* Boot + periodic probe. Idempotent; returns stop(). */
function start({ log, intervalMs, ...deps } = {}) {
  if (timer) return stop;
  const run = () => {
    Promise.resolve(kick({ log, ...deps })).catch(() => {});
  };
  run();
  timer = setInterval(run, Number.isFinite(intervalMs) ? intervalMs : CHECK_MS);
  if (timer.unref) timer.unref();
  return stop;
}

module.exports = {
  SERVICE_FILE,
  EXE,
  CHECK_MS,
  COOLDOWNS,
  STARTUP_MS,
  readService,
  healthy,
  kick,
  start,
  stop,
};
