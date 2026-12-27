/* Phase 2A: brain-watch.js — the OpenCode service (brain) watchdog.
   Verifies (1) healthy() probes service.json + /api/info with Basic
   auth and a hard timeout, never throwing, (2) kick() respawns the CLI
   only when the brain is actually down and reports recovery, (3) an
   already-healthy brain is never respawned, (4) cooldown + escalating
   backoff prevent spawn storms, (5) a missing CLI degrades with a log
   line instead of a throw, (6) the default EXE path exists on this
   machine, (7) start() probes immediately + on the interval and stop()
   halts it. All fakes — no network, no spawned processes. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const bw = require("../brain-watch");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpSvc(tag) {
  const f = path.join(os.tmpdir(), "bw-" + tag + ".json");
  fs.writeFileSync(f, JSON.stringify({ url: "http://127.0.0.1:9", password: "pw" }));
  return f;
}
const j = (obj, status) =>
  new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json" },
  });

(async () => {
  /* ---- 1. healthy(): probe shape ---- */
  console.log("\n== 1. healthy(): probe, auth, never throws ==");
  const f1 = tmpSvc("a");
  let seenAuth = null;
  let seenSignal = null;
  const okFetch = async (url, init) => {
    seenAuth = init.headers.Authorization;
    seenSignal = init.signal;
    return j({ version: "2.3.0" });
  };
  ok((await bw.healthy({ serviceFile: f1, fetchImpl: okFetch })) === true, "200 -> healthy");
  ok(!!seenAuth && seenAuth.indexOf("Basic ") === 0, "Basic auth attached", seenAuth);
  ok(seenSignal instanceof AbortSignal, "hard timeout signal on the probe");
  ok(
    (await bw.healthy({ serviceFile: f1, fetchImpl: async () => { throw Error("ECONNREFUSED"); } })) === false,
    "fetch throw -> unhealthy (never throws out)",
  );
  ok(
    (await bw.healthy({ serviceFile: f1, fetchImpl: async () => new Response("", { status: 500 }) })) === false,
    "500 -> unhealthy",
  );
  ok(
    (await bw.healthy({ serviceFile: path.join(os.tmpdir(), "bw-missing.json"), fetchImpl: okFetch })) === false,
    "no service.json -> unhealthy",
  );

  /* ---- 2. kick() leaves a healthy brain alone ---- */
  console.log("\n== 2. kick(): healthy brain is never respawned ==");
  let spawned = 0;
  const spawnCount = () => {
    spawned++;
    return { unref() {} };
  };
  const r2 = await bw.kick({ serviceFile: f1, fetchImpl: okFetch, spawnImpl: spawnCount, exe: __filename });
  ok(r2 === true, "kick on a healthy brain answers true");
  ok(spawned === 0, "no spawn while healthy", String(spawned));

  /* ---- 3. kick() revives a dead brain ---- */
  console.log("\n== 3. kick(): respawn + recovery ==");
  const f2 = tmpSvc("b");
  const logs = [];
  let up = false;
  const fx = async () => {
    if (up) return j({});
    throw Error("ECONNREFUSED");
  };
  let clock = 1000000;
  const tick = () => (clock += 10);
  const r3 = await bw.kick({
    log: (m) => logs.push(m),
    serviceFile: f2,
    fetchImpl: fx,
    spawnImpl: () => {
      spawned++;
      up = true;
      return { unref() {} };
    },
    exe: __filename,
    pollMs: 5,
    startupMs: 40,
    now: tick,
  });
  ok(r3 === true, "down brain -> respawn -> healthy", String(r3));
  ok(spawned === 1, "exactly one spawn", String(spawned));
  ok(logs.some((l) => l.indexOf("BRAIN down") === 0), "down logged", logs.join(" | "));
  ok(logs.some((l) => l.indexOf("BRAIN up") === 0), "recovery logged", logs.join(" | "));

  /* ---- 4. cooldown blocks a second spawn ---- */
  console.log("\n== 4. kick(): cooldown prevents spawn storms ==");
  up = false;
  const r4 = await bw.kick({
    log: (m) => logs.push(m),
    serviceFile: f2,
    fetchImpl: fx,
    spawnImpl: spawnCount,
    exe: __filename,
    pollMs: 5,
    startupMs: 40,
    now: tick,
  });
  ok(r4 === false, "immediate second kick is blocked");
  ok(spawned === 1, "no second spawn inside the cooldown", String(spawned));

  /* ---- 5. escalating backoff after a failed respawn ---- */
  console.log("\n== 5. kick(): escalating backoff ==");
  clock += 25000; // past the 20s first cooldown
  const r5 = await bw.kick({
    log: (m) => logs.push(m),
    serviceFile: f2,
    fetchImpl: fx, // spawn will NOT fix this brain
    spawnImpl: spawnCount,
    exe: __filename,
    pollMs: 5,
    startupMs: 40,
    now: tick,
  });
  ok(r5 === false, "failed respawn answers false");
  ok(spawned === 2, "attempt 2 spawned", String(spawned));
  ok(logs.some((l) => l.indexOf("still down") > 0), "failure logged with backoff", logs[logs.length - 1]);
  clock += 5000; // inside the new 60s cooldown
  await bw.kick({ serviceFile: f2, fetchImpl: fx, spawnImpl: spawnCount, exe: __filename, pollMs: 5, startupMs: 40, now: tick });
  ok(spawned === 2, "backoff holds (60s window)", String(spawned));
  clock += 61000; // past the 60s window
  await bw.kick({ serviceFile: f2, fetchImpl: fx, spawnImpl: spawnCount, exe: __filename, pollMs: 5, startupMs: 40, now: tick });
  ok(spawned === 3, "attempt 3 spawned after the longer wait", String(spawned));

  /* ---- 6. missing CLI degrades with a log, never a throw ---- */
  console.log("\n== 6. kick(): missing CLI degrades cleanly ==");
  clock += 310000; // past the 300s cap
  const r6 = await bw.kick({
    log: (m) => logs.push(m),
    serviceFile: f2,
    fetchImpl: fx,
    spawnImpl: spawnCount,
    exe: path.join(os.tmpdir(), "bw-no-such-cli.exe"),
    now: tick,
  });
  ok(r6 === false, "missing CLI answers false");
  ok(spawned === 3, "nothing spawned", String(spawned));
  ok(logs.some((l) => l.indexOf("CLI missing") > 0), "missing CLI logged", logs[logs.length - 1]);

  /* ---- 7. the real default target exists on this machine ---- */
  console.log("\n== 7. default spawn target ==");
  ok(fs.existsSync(bw.EXE), "opencode CLI present at the default path", bw.EXE);
  ok(typeof bw.CHECK_MS === "number" && bw.CHECK_MS >= 5000, "periodic check is sane", String(bw.CHECK_MS));

  /* ---- 8. start(): immediate + interval probe; stop() halts ---- */
  console.log("\n== 8. start()/stop() ==");
  let probes = 0;
  const probeFetch = async () => {
    probes++;
    throw Error("down");
  };
  const stop = bw.start({
    log: () => {},
    serviceFile: f2,
    fetchImpl: probeFetch,
    spawnImpl: spawnCount,
    exe: path.join(os.tmpdir(), "bw-no-such-cli.exe"),
    intervalMs: 15,
    now: tick,
  });
  await sleep(90);
  const whileRunning = probes;
  stop();
  await sleep(20);
  const afterStop = probes;
  await sleep(60);
  ok(whileRunning >= 3, "start() probes immediately + on the interval", String(whileRunning));
  ok(probes === afterStop, "stop() halts the timer", afterStop + " -> " + probes);
  stop(); // idempotent
  ok(true, "stop() is idempotent");

  fs.unlinkSync(f1);
  fs.unlinkSync(f2);
  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error("UNCAUGHT", e);
  process.exit(1);
});
