/* Phase 3A: heyboss.js — proactive "Hey boss" digests + reply-on-demand.
   Verifies (1) OFF by default: push() ignores events, (2) heyboss
   on/off/status command, (3) queueing: replyables get stable numbers,
   urgent events schedule an 8s flush, calm ones 120s, debounce
   cancels the previous timer, (4) compose happy path: full session
   lifecycle (create -> pin mimo -> prompt -> poll idle -> DELETE),
   prompt carries the events + reply numbers, the composed text is
   sent and the queue drained, (5) reply-on-demand: gh comment posted
   with the right args, confirmation sent, replyable consumed; bad
   number / usage / gh failure all answer with ⚠️, (6) model chain:
   mimo 402 -> deepseek wins, every session deleted, (7) total
   composer failure falls back to the raw lines (events never lost),
   (8) ghwatch seam: onEvents(true) = structured evs + flash + NO raw
   lines; false / absent / throwing = raw announce unchanged,
   (9) bridge/voice wiring (source + exported seams). All fakes — no
   network, no processes. heyboss-state.json and ghwatch-state.json
   are snapshotted/restored (live-app state). */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const HBSTATE = path.join(__dirname, "..", "heyboss-state.json");
const GHSTATE = path.join(__dirname, "..", "ghwatch-state.json");
function snap(f) { try { return fs.readFileSync(f, "utf8"); } catch { return null; } }
const origHb = snap(HBSTATE);
const origGh = snap(GHSTATE);
function restoreAll() {
  try {
    if (origHb != null) fs.writeFileSync(HBSTATE, origHb);
    else if (fs.existsSync(HBSTATE)) fs.unlinkSync(HBSTATE);
    if (origGh != null) fs.writeFileSync(GHSTATE, origGh);
    else if (fs.existsSync(GHSTATE)) fs.unlinkSync(GHSTATE);
  } catch {}
}

const heyboss = require("../heyboss");
const voice = require("../voice");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmpN = 0;
function freshStart(extra) {
  extra = extra || {};
  const stateFile = path.join(os.tmpdir(), "hb-" + (++tmpN) + "-" + Date.now() + ".json");
  // New state files come up ENABLED (the flag's off-by-default rule is
  // section 1's job, with { off: true }).
  if (!extra.off) fs.writeFileSync(stateFile, JSON.stringify({ enabled: true }));
  const { off, ...rest } = extra;
  const sent = [];
  const scheduled = [];
  const logs = [];
  const deps = {
    stateFile,
    send: async (t) => { sent.push(String(t)); },
    log: (m) => logs.push(String(m)),
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      const rec = scheduled[scheduled.length - 1];
      return () => { rec.cancelled = true; };
    },
    ghComment: async (item, body) => { (deps.__gh = deps.__gh || []).push({ item, body }); },
    ...rest,
  };
  heyboss.start(deps);
  return { stateFile, sent, scheduled, logs, deps };
}

(async () => {
  /* ---- 1. OFF by default (Rule 1) ---- */
  console.log("\n== 1. default: OFF, events ignored ==");
  const a = freshStart({ off: true });
  ok(heyboss.enabled() === false, "enabled() false with an empty state file");
  ok(heyboss.push([{ text: "anything", urgent: true }]) === 0, "push while off queues nothing");
  ok(a.scheduled.length === 0, "no flush scheduled while off");
  ok(heyboss.MODELS[0].id === "mimo-v2.6-flash-free", "chain starts on the free MiMo model", heyboss.MODELS[0].id);

  /* ---- 2. heyboss on / off / status ---- */
  console.log("\n== 2. heyboss command ==");
  await heyboss.handle("on");
  ok(heyboss.enabled() === true, "on flips the flag");
  ok(a.sent.some((s) => /hey boss digests ON/.test(s)), "on confirms", a.sent[a.sent.length - 1]);
  await heyboss.handle("");
  ok(a.sent.some((s) => /hey boss: ON/.test(s)), "status reports ON + counts", a.sent[a.sent.length - 1]);
  await heyboss.handle("off");
  ok(heyboss.enabled() === false, "off flips it back");
  await heyboss.handle("on"); // leave ON for section 3

  /* ---- 3. queueing: numbers + scheduling ---- */
  console.log("\n== 3. push(): reply numbers + flush scheduling ==");
  const n1 = heyboss.push([
    { kind: "pr", urgent: false, text: "o/r new PR #5 · fresh pr", reply: { kind: "pr", repo: "o/r", number: 5 } },
    { kind: "ci-green", urgent: false, text: "o/r CI green again" },
  ]);
  ok(n1 === 2, "two events queued", String(n1));
  const s3 = heyboss._state();
  ok(s3.pending.length === 2, "pending holds both");
  ok(s3.replyables.length === 1 && s3.replyables[0].n === 1, "replyable got #1", JSON.stringify(s3.replyables));
  ok(s3.replyables[0].kind === "pr" && s3.replyables[0].number === 5, "replyable keeps kind+number");
  ok(s3.pending[0].n === 1 && s3.pending[1].n === null, "only the replyable item carries #n");
  ok(a.scheduled.length === 1 && a.scheduled[0].ms === heyboss.FLUSH_CALM_MS, "calm events -> 120s batch", String(a.scheduled[0] && a.scheduled[0].ms));
  const n2 = heyboss.push([{ kind: "ci-fail", urgent: true, text: "o/r CI FAILED · build" }]);
  ok(n2 === 1, "urgent event queued");
  ok(a.scheduled.length === 2 && a.scheduled[1].ms === heyboss.FLUSH_URGENT_MS, "urgent -> 8s flush", String(a.scheduled[1].ms));
  ok(a.scheduled[0].cancelled === true, "debounce cancelled the previous timer");

  /* ---- 4. compose happy path ---- */
  console.log("\n== 4. flush(): session lifecycle + composed send ==");
  const composed = "Hey boss — PR #5 landed and CI is green. All clear.";
  const apiCalls = [];
  const t0 = Date.now();
  const happyApi = async (method, p, body) => {
    apiCalls.push({ method, p, body });
    if (method === "POST" && p === "/api/session") return { data: { id: "ses_hb1" } };
    if (method === "POST" && /\/model$/.test(p)) return { ok: true };
    if (method === "POST" && /\/prompt$/.test(p)) return { data: { time: { created: t0 } } };
    if (method === "GET" && /\/message/.test(p)) {
      return { data: [
        { type: "assistant", time: { created: t0 + 1 }, content: [{ type: "text", text: composed }] },
        { type: "idle", time: { created: t0 + 2 }, outcome: "success" },
      ] };
    }
    if (method === "DELETE") return { ok: true };
    throw new Error("unexpected " + method + " " + p);
  };
  const b = freshStart({ api: happyApi });
  heyboss.push([
    { kind: "pr", urgent: false, text: "o/r new PR #5 · fresh pr", reply: { kind: "pr", repo: "o/r", number: 5 } },
    { kind: "ci-green", urgent: false, text: "o/r CI green again" },
  ]);
  const sentText = await heyboss.flush();
  ok(sentText === composed, "flush returns the composed text", String(sentText));
  ok(b.sent.length === 1 && b.sent[0] === composed, "exactly one WhatsApp send", JSON.stringify(b.sent));
  ok(heyboss._state().pending.length === 0, "queue drained");
  ok(typeof heyboss._state().lastAt === "number", "lastAt stamped");
  const promptCall = apiCalls.find((c) => c.method === "POST" && /\/prompt$/.test(c.p));
  ok(!!promptCall, "prompt posted");
  ok(promptCall.body.text.indexOf("Hey boss") >= 0, "prompt demands the Hey boss opener");
  ok(promptCall.body.text.indexOf("o/r new PR #5") >= 0, "prompt carries the event text");
  ok(promptCall.body.text.indexOf("[reply #1]") >= 0, "prompt cites the reply number");
  ok(promptCall.body.text.indexOf("reply <n> <your reply text>") >= 0, "prompt carries the reply instruction");
  const modelCall = apiCalls.find((c) => c.method === "POST" && /\/model$/.test(c.p));
  ok(modelCall.body.model && modelCall.body.model.id === "mimo-v2.6-flash-free", "MiMo pinned on the session");
  ok(apiCalls.some((c) => c.method === "DELETE" && /ses_hb1$/.test(c.p)), "session deleted after the turn");
  ok(heyboss._state().replyables.length === 1, "replyable survives the digest (boss may reply later)");

  /* ---- 5. reply-on-demand ---- */
  console.log("\n== 5. handleReply(): gh comment ==");
  const ok5 = await heyboss.handleReply("1 on it");
  ok(/^✅ posted to o\/r#5/.test(ok5), "confirmation sent", ok5);
  ok(b.deps.__gh.length === 1, "gh invoked once");
  ok(b.deps.__gh[0].item.kind === "pr" && b.deps.__gh[0].item.number === 5 && b.deps.__gh[0].item.repo === "o/r",
    "gh got the right item", JSON.stringify(b.deps.__gh[0]));
  ok(b.deps.__gh[0].body === "on it", "gh got the reply body");
  ok(heyboss._state().replyables.length === 0, "replyable consumed");
  const miss = await heyboss.handleReply("1 again");
  ok(/^⚠️ no replyable #1/.test(miss), "unknown number answered with a hint", miss);
  const usage = await heyboss.handleReply("hello there");
  ok(/^⚠️ usage/.test(usage), "non-numbered input gets usage", usage);
  // gh failure path: reload with a failing commenter FIRST (start() re-reads
  // the state file), then seed a replyable in memory
  heyboss.start({ ...b.deps, ghComment: async () => { throw new Error("gh not installed"); } });
  heyboss._state().replyables.push({ n: 9, kind: "issue", repo: "o/r", number: 9, label: "x", at: Date.now() });
  const fail5 = await heyboss.handleReply("9 fix it");
  ok(/^⚠️ could not post to o\/r#9/.test(fail5), "gh failure reported, replyable kept", fail5);
  ok(heyboss._state().replyables.some((r) => r.n === 9), "failed reply stays pending");
  heyboss.start(b.deps); // restore the working commenter

  /* ---- 6. model chain: mimo 402 -> deepseek ---- */
  console.log("\n== 6. compose(): free-model chain ==");
  let sessions = 0;
  const chainCalls = [];
  const t6 = Date.now();
  const chainApi = async (method, p, body) => {
    chainCalls.push({ method, p, body });
    if (method === "POST" && p === "/api/session") return { data: { id: "ses_c" + (++sessions) } };
    if (method === "POST" && /\/model$/.test(p)) {
      if (body.model.id === "mimo-v2.6-flash-free") throw new Error("HTTP 402 free usage exceeded");
      return { ok: true };
    }
    if (method === "POST" && /\/prompt$/.test(p)) return { data: { time: { created: t6 } } };
    if (method === "GET" && /\/message/.test(p)) {
      return { data: [
        { type: "assistant", time: { created: t6 + 1 }, content: [{ type: "text", text: "Hey boss — via deepseek." }] },
        { type: "idle", time: { created: t6 + 2 }, outcome: "success" },
      ] };
    }
    if (method === "DELETE") return { ok: true };
    throw new Error("unexpected " + method + " " + p);
  };
  const c = freshStart({ api: chainApi });
  heyboss.push([{ kind: "issue", urgent: false, text: "o/r new issue #7" }]);
  const t6start = Date.now();
  const t6text = await heyboss.flush();
  ok(t6text === "Hey boss — via deepseek.", "second model answered", String(t6text));
  ok(sessions === 2, "two sessions created (one per attempt)", String(sessions));
  ok(chainCalls.filter((x) => x.method === "DELETE").length === 2, "BOTH sessions deleted");
  ok(c.logs.some((l) => /mimo-v2.6-flash-free failed/.test(l)), "mimo failure logged", c.logs.join(" | "));
  ok(Date.now() - t6start < 5000, "chain did not hang", (Date.now() - t6start) + "ms");

  /* ---- 7. total failure -> raw lines (events never lost) ---- */
  console.log("\n== 7. composer down -> raw fallback ==");
  const deadApi = async () => { throw new Error("ECONNREFUSED"); };
  const d = freshStart({ api: deadApi });
  heyboss.push([{ kind: "ci-fail", urgent: true, text: "o/r CI FAILED · build (main)\nhttps://x" }]);
  const dText = await heyboss.flush();
  ok(/^Hey boss — 1 update:/.test(dText), "raw digest keeps the opener", String(dText).slice(0, 60));
  ok(/CI FAILED · build/.test(dText), "raw event line preserved");
  ok(d.sent.length === 1, "still sent exactly one message", String(d.sent.length));
  ok(heyboss._state().pending.length === 0, "queue drained even on failure");
  ok(d.logs.some((l) => /compose failed -> raw lines/.test(l)), "fallback logged", d.logs.join(" | "));

  /* ---- 8. ghwatch seam ---- */
  console.log("\n== 8. ghwatch onEvents seam ==");
  const gh = { issues: [], prs: [], runs: [] };
  const issue = (n, title) => ({ number: n, title, user: { login: "alice" }, html_url: "https://github.com/o/r/issues/" + n });
  const run = (id, name, conclusion) => ({ id, name, conclusion, head_branch: "main", html_url: "https://github.com/o/r/actions/runs/" + id });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (/api\.github\.com/.test(u)) {
      let data = {};
      if (/\/actions\/runs/.test(u)) data = { workflow_runs: gh.runs };
      else if (/\/pulls\?/.test(u)) data = gh.prs;
      else if (/\/issues\?/.test(u)) data = gh.issues;
      return { ok: true, status: 200, json: async () => data, headers: { get: () => "application/json" }, text: async () => "{}" };
    }
    throw new Error("unexpected fetch " + u);
  };
  fs.writeFileSync(GHSTATE, JSON.stringify({ repo: "o/r", issues: { 1: "old" }, prs: {}, lastRunId: 100, lastRunFail: false }));
  const ghwatch = require("../ghwatch");
  const gSent = [];
  const gFlashes = [];
  gh.issues = [issue(7, "fresh bug")];
  gh.runs = [run(101, "build", "failure")];
  let gotEvs = null;
  ghwatch.start({
    send: async (t) => { gSent.push(String(t)); },
    onEvent: (e) => { if (e && e.type === "gh") gFlashes.push(e); },
    onEvents: (evs) => { gotEvs = evs; return true; },
    log: () => {},
  });
  const g1 = await ghwatch.tick();
  ok(g1 === 2, "tick counted both findings", String(g1));
  ok(Array.isArray(gotEvs) && gotEvs.length === 2, "onEvents received structured events", JSON.stringify(gotEvs && gotEvs.map((e) => e.kind)));
  const ciEv = gotEvs.find((e) => e.kind === "ci-fail");
  const isEv = gotEvs.find((e) => e.kind === "issue");
  ok(ciEv && ciEv.urgent === true, "CI failure is urgent");
  ok(isEv && isEv.reply && isEv.reply.kind === "issue" && isEv.reply.number === 7 && isEv.reply.repo === "o/r",
    "issue event carries its reply target", JSON.stringify(isEv && isEv.reply));
  ok(gSent.length === 0, "handled path sends NO raw lines", JSON.stringify(gSent));
  ok(gFlashes.length >= 1, "notch still flashes");
  // seam returns false -> raw announce (heyboss off)
  gh.issues = [issue(8, "second bug")];
  ghwatch.start({
    send: async (t) => { gSent.push(String(t)); },
    onEvent: () => {},
    onEvents: () => false,
    log: () => {},
  });
  await ghwatch.tick();
  ok(gSent.some((s) => /new issue #8 · second bug/.test(s)), "false -> raw line announced", JSON.stringify(gSent));
  // no seam at all -> original behavior
  gh.issues = [issue(9, "third bug")];
  ghwatch.start({ send: async (t) => { gSent.push(String(t)); }, onEvent: () => {}, log: () => {} });
  await ghwatch.tick();
  ok(gSent.some((s) => /new issue #9 · third bug/.test(s)), "absent seam -> raw line announced");
  // throwing seam -> raw announce (events never lost)
  gh.issues = [issue(10, "fourth bug")];
  ghwatch.start({
    send: async (t) => { gSent.push(String(t)); },
    onEvent: () => {},
    onEvents: () => { throw new Error("boom"); },
    log: () => {},
  });
  await ghwatch.tick();
  ok(gSent.some((s) => /new issue #10 · fourth bug/.test(s)), "throwing seam -> raw line announced");
  ghwatch.stop();
  globalThis.fetch = origFetch;

  /* ---- 9. bridge wiring ---- */
  console.log("\n== 9. bridge wiring ==");
  const bsrc = fs.readFileSync(path.join(__dirname, "..", "bridge.js"), "utf8");
  ok(bsrc.indexOf('require("./heyboss")') >= 0, "bridge requires heyboss");
  ok(/heyboss\.start\(\{\s*send:/.test(bsrc), "heyboss started in bridge.start");
  ok(bsrc.indexOf("onEvents: (evs)") >= 0, "ghwatch gets the onEvents seam");
  ok(/heyboss\.enabled\(\)\) return false/.test(bsrc), "seam returns false while the flag is off");
  ok(bsrc.indexOf("reply\\s+#?(\\d+)") >= 0, "reply command pattern present");
  ok(bsrc.indexOf("heyboss.handleReply") >= 0, "reply routes to heyboss");
  ok(bsrc.indexOf("heyboss.handle(m[1])") >= 0, "heyboss command present");
  ok(/module\.exports = \{[^}]*\brunReply\b/.test(bsrc.replace(/\n/g, " ")), "runReply exported");
  ok(bsrc.indexOf('/^Notch /') >= 0, "session ping guard covers Notch-prefixed titles");
  ok(bsrc.indexOf("heyboss.stop()") >= 0, "bridge.stop stops heyboss");
  const bridge = require("../bridge");
  ok(typeof bridge.runReply === "function", "bridge.runReply is a function");
  ok(await bridge.runReply("hello there") === null, "runReply: non-numbered text -> null (voice falls through)");
  const rr = await bridge.runReply("reply 7 fix the flaky test");
  ok(typeof rr === "string", "runReply: numbered text reaches heyboss", String(rr).slice(0, 60));

  /* ---- 10. voice routing ---- */
  console.log("\n== 10. voice route ==");
  const spoken = [];
  let deskCalled = 0;
  const vdeps = {
    speak: (t) => { spoken.push(String(t)); return true; },
    log: () => {},
    desk: { runDesk: async () => { deskCalled++; return { ok: false }; } },
    bridge: { runReply: async (t) => (/^\s*reply\s+#?\d+/i.test(t) ? "✅ posted to o/r#5:\non it" : null) },
    assistant: { ask: async () => ({ reply: "assistant says hi", actions: [] }) },
  };
  const v1 = await voice.route("reply 1 on it", vdeps);
  ok(v1.kind === "reply" && v1.ok === true, "voice reply routed", JSON.stringify(v1));
  ok(spoken.length === 1 && spoken[0].indexOf("posted to o/r#5") >= 0, "spoken confirmation", JSON.stringify(spoken));
  ok(deskCalled === 0, "desk engine never touched");
  const v2 = await voice.route("what is the weather", vdeps);
  ok(v2.kind === "ask" && v2.reply === "assistant says hi", "non-reply text still reaches the assistant", JSON.stringify(v2));
  const v3 = await voice.route("reply 1 broken", { ...vdeps, bridge: { runReply: async () => "⚠️ no replyable #1" } });
  ok(v3.kind === "reply" && v3.ok === false, "failed reply speaks the ⚠️ and reports ok=false", JSON.stringify(v3));

  heyboss.stop();
  restoreAll();
  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  restoreAll();
  console.error("UNCAUGHT", e);
  process.exit(1);
});
