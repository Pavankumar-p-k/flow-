/* Phase 1A: desktop.js — the /desk engine.
   Verifies (1) the flag defaults OFF, (2) NDJSON parsing + reply formatting,
   (3) the Windows guards, and (4) the REAL spawn path against fake CLIs in a
   temp dir. No screen is touched and nothing is networked. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const desk = require("../desktop");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}

function fakeCli(name, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deskcli-" + name + "-"));
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "opensky-cli.js"), body, "utf8");
  return dir;
}

(async () => {
  console.log("== 1. flag defaults OFF (code default, injected cfg) ==");
  ok(desk.enabled({}) === false, "absent key -> false");
  ok(desk.enabled({ deskControl: false }) === false, "explicit false -> false");
  ok(desk.enabled({ deskControl: true }) === true, "explicit true -> true");
  ok(typeof desk.enabled() === "boolean", "live config read never throws");

  console.log("\n== 2. NDJSON parsing + reply formatting ==");
  const ndjson = [
    '{"type":"status","text":"Looking\u2026"}',
    '{"type":"action","steps":[{"action":"open","text":"downloads"}]}',
    '{"type":"mark","action":"label","x":500,"y":400,"text":"Hi"}',
    '{"type":"done","text":"Done"}',
    "not json at all",
    "",
  ].join("\n");
  const p = desk.parseEvents(ndjson);
  ok(p.events.length === 4, "4 events parsed (status+action+mark+done)", "got " + p.events.length);
  ok(p.error === null, "no error captured");
  ok(p.lines.some((l) => l === "open downloads"), "step line 'open downloads'", JSON.stringify(p.lines));
  ok(p.lines.some((l) => l.indexOf("\u2713 Done") === 0), "done line present");
  ok(p.lines.some((l) => l.indexOf('label "Hi"') >= 0), "mark line present");

  const pe = desk.parseEvents('{"type":"error","message":"Start Ollama and install qwen3-vl"}');
  ok(pe.error === "Start Ollama and install qwen3-vl", "error event captured", pe.error);

  const pg = desk.parseEvents("total garbage\n{}");
  ok(Array.isArray(pg.events) && pg.error === null, "garbage tolerated, no throw");

  console.log("\n== 3. guards ==");
  const empty = await desk.runDesk("   ");
  ok(empty.ok === false && /empty/.test(empty.reply), "empty command rejected", empty.reply);

  const long = await desk.runDesk("x".repeat(500));
  ok(long.ok === false && /too long/.test(long.reply), "oversized command rejected");

  const shot = await desk.runDesk("screenshot the screen");
  ok(shot.ok === false && /\/screenshot/.test(shot.reply), "screenshot redirected to /screenshot", shot.reply);

  const rec = await desk.runDesk("record the window");
  ok(rec.ok === false && /\/screenshot/.test(rec.reply), "record refused too");

  const missing = await desk.runDesk("open downloads", { cliDir: path.join(os.tmpdir(), "no-such-desk-cli") });
  ok(missing.ok === false && /CLI not found/.test(missing.reply), "missing CLI reported clearly");

  console.log("\n== 4. real spawn path (fake CLIs, no desktop) ==");
  const audited = [];
  const logFn = (s) => audited.push(s);

  const okDir = fakeCli("ok",
    "console.log('{\"type\":\"action\",\"steps\":[{\"action\":\"open\",\"text\":\"downloads\"}]}');\n" +
    "console.log('{\"type\":\"done\",\"text\":\"Done\"}');\n");
  const good = await desk.runDesk("open downloads", { cliDir: okDir, log: logFn });
  ok(good.ok === true, "exit 0 + NDJSON -> ok", good.reply.replace(/\n/g, " | "));
  ok(good.reply.indexOf("open downloads") >= 0 && good.reply.indexOf("\u2713 Done") >= 0, "reply carries steps + done");
  ok(audited.some((s) => s.indexOf("desk run: open downloads") === 0), "audit line written", audited[0]);
  ok(audited.some((s) => s.indexOf("desk ok") === 0), "success audited");

  const errDir = fakeCli("err", "console.error('boom'); process.exit(1);\n");
  const bad = await desk.runDesk("open downloads", { cliDir: errDir, log: logFn });
  ok(bad.ok === false && /exit 1/.test(bad.reply) && /boom/.test(bad.reply), "exit 1 -> failure reply", bad.reply);

  const slowDir = fakeCli("slow", "setTimeout(() => {}, 10000);\n");
  const t0 = Date.now();
  const slow = await desk.runDesk("open downloads", { cliDir: slowDir, timeoutMs: 700, log: logFn });
  const took = Date.now() - t0;
  ok(slow.ok === false && /timed out/.test(slow.reply), "timeout -> failure reply", slow.reply);
  ok(took < 4000, "killed promptly", took + "ms");

  const noiseDir = fakeCli("noise", "console.log('warning: nothing here');\n");
  const noise = await desk.runDesk("open downloads", { cliDir: noiseDir, log: logFn });
  ok(noise.ok === false && /exit 0/.test(noise.reply), "no NDJSON -> clear failure", noise.reply);

  console.log("\n" + (fails ? "FAILURES: " + fails : "ALL PASS"));
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.log("FAIL unexpected: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});
