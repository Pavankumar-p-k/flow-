/* Phase 1C: desk-session.js — Opensky's vision loop embedded in-process.
   Verifies (1) missing repo degrades to available()===false with the
   assistant path intact, (2) warm() wires THEIR createSession with our
   injected approve/createScreen/emit seams and the cfg vision model,
   (3) origin policy: voice auto-approves (Skydive), other origins deny,
   (4) emit events map to log lines and flip `acted` (the no-double-act
   guard), (5) the injected screen returns data: URLs and speaks Opensky's
   0-1000 crop grid, (6) voice.route prefers vision over ask, falls back
   only when the session can't run or failed WITHOUT touching the screen,
   and never steals the prefix/fast-path routes. Sections 8-10 cover the
   opencode brain: desk-opencode.js prompt flattening + steps-to-tool_calls
   translation + session lifecycle against a scripted service, their REAL
   ChatCompletions driving the adapter end-to-end, and warm()'s brain
   selection (auto/forced/missing -> ollama fallback), the isOurs session
   registry behind the WhatsApp ping fix, and bridge.js's guard wiring.
   All fakes — no
   PowerShell, no Ollama, no Electron, no koffi, no network. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const ds = require("../desk-session");
const oc = require("../desk-opencode");
const voice = require("../voice");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}

/* A fake cli module shaped like app/headless/cli.js exports. onRun lets
   each test drive the injected session seams (approve/emit) itself. */
function fakeWorld(onRun) {
  const cap = { runs: [], logs: [], events: [] };
  const cli = {
    providers: { ollama: {} },
    selectProvider(options, env, table) {
      cap.sel = { options, env, table };
      return { id: "ollama", model: options.model || "qwen3-vl:2b-instruct", key: "", Client: class {}, options: {} };
    },
    createSession(sess) {
      cap.sess = sess;
      return {
        get busy() { return false; },
        async run(text) { cap.runs.push(text); return onRun ? onRun(sess, text) : { ok: true, text: "did " + text }; },
        cancel() {},
        close() { cap.closed = true; },
      };
    },
  };
  return { cli, cap, log: (l) => cap.logs.push(l) };
}

(async () => {
  console.log("== 1. missing repo degrades, never throws ==");
  const gone = ds.createDeskSession({
    cliDir: path.join(os.tmpdir(), "no-opensky-here"),
    log: () => {},
  });
  ok(gone.available() === false, "no cli.js -> available false");
  const g = await gone.run("open settings", { origin: "voice" });
  ok(g.ok === false && g.unavailable === true && /vision unavailable|no such|module/i.test(g.message), "run() returns unavailable result", g.message);
  ok(g.acted === false, "unavailable run never claims it acted");

  console.log("\n== 2. warm(): injected seams + cfg model ==");
  const w1 = fakeWorld();
  const s1 = ds.createDeskSession({ cfg: { deskVisionProvider: "ollama", deskVisionModel: "llava:7b" }, cli: w1.cli, log: w1.log });
  ok(s1.warm() === true, "warm succeeds with fake cli");
  ok(s1.available() === true, "available true after warm");
  ok(w1.cap.sel && w1.cap.sel.options.provider === "ollama", "selectProvider asked for ollama");
  ok(w1.cap.sel.options.model === "llava:7b", "cfg.deskVisionModel overrides the default", w1.cap.sel.options.model);
  ok(w1.cap.sel.env === process.env && w1.cap.sel.table === w1.cli.providers, "their selectProvider signature honored");
  ok(typeof w1.cap.sess.approve === "function", "approve seam injected");
  ok(typeof w1.cap.sess.createScreen === "function", "createScreen seam injected");
  ok(typeof w1.cap.sess.emit === "function", "emit seam injected");
  ok(w1.cap.logs.some((l) => l.indexOf("VISION ready") === 0 && l.indexOf("llava:7b") > 0), "ready line names the model", w1.cap.logs.join(" | "));
  ok(s1.warm() === true && w1.cap.runs.length === 0, "warm is idempotent (no session churn)");

  const wDef = fakeWorld();
  const sDef = ds.createDeskSession({ cfg: { deskVisionProvider: "ollama" }, cli: wDef.cli, log: wDef.log });
  sDef.warm();
  ok(wDef.cap.sel.options.model === undefined, "no cfg model -> their default (qwen3-vl) flows through");

  console.log("\n== 3. origin policy: voice approves, the rest deny ==");
  const w2 = fakeWorld(async (sess) => {
    try {
      await sess.approve([{ action: "click" }, { action: "type" }], new AbortController().signal);
      return { ok: true, text: "clicked" };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });
  const s2 = ds.createDeskSession({ cli: w2.cli, log: w2.log });
  const v = await s2.run("click the blue button", { origin: "voice" });
  ok(v.ok === true && v.text === "clicked", "voice origin auto-approved (Skydive parity)", JSON.stringify(v));
  ok(w2.cap.logs.some((l) => l.indexOf("DESK approved (voice): click, type") === 0), "approval logged with actions", w2.cap.logs.join(" | "));
  const c = await s2.run("click the blue button", { origin: "chat" });
  ok(c.ok === false && /Approval needed: click, type/.test(c.message), "non-voice origin denied until the panel approver", c.message);
  ok(w2.cap.logs.some((l) => l.indexOf("DESK approval denied (chat)") === 0), "denial logged");

  const w2b = fakeWorld(async (sess) => {
    try { await sess.approve([{ action: "click" }], new AbortController().signal); return { ok: true, text: "yes" }; }
    catch (e) { return { ok: false, message: e.message }; }
  });
  const s2b = ds.createDeskSession({
    cli: w2b.cli, log: w2b.log,
    approvePolicy: (origin, steps) => origin === "panel" && steps.length === 1,
  });
  ok((await s2b.run("x", { origin: "panel" })).ok === true, "injected approvePolicy can allow (future WhatsApp/panel approver)");
  ok((await s2b.run("x", { origin: "voice" })).ok === false, "policy override beats the voice default");

  console.log("\n== 4. emit -> log lines + acted flag ==");
  const w3 = fakeWorld(async (sess) => {
    sess.emit({ type: "status", text: "Looking at the screen\u2026" });
    sess.emit({ type: "action", steps: [{ action: "click" }, { action: "type" }] });
    sess.emit({ type: "mark", action: "click", text: "Submit", x: 412, y: 88 });
    sess.emit({ type: "done", text: "Submitted the form" });
    return { ok: true, text: "Submitted the form" };
  });
  const s3 = ds.createDeskSession({ cli: w3.cli, log: w3.log });
  const e3 = await s3.run("submit the form", { origin: "voice" });
  ok(e3.acted === true, "action event flips acted (double-act guard)", JSON.stringify(e3));
  ok(w3.cap.logs.some((l) => l === "DESK Looking at the screen\u2026"), "status logged");
  ok(w3.cap.logs.some((l) => l === "DESK acting: click, type"), "action logged with both steps");
  ok(w3.cap.logs.some((l) => l.indexOf("DESK mark click") === 0 && l.indexOf("412,88") > 0), "mark logged with position");
  ok(w3.cap.logs.some((l) => l === "DESK done: Submitted the form"), "done logged");
  const seen = [];
  const w3b = fakeWorld(async (sess) => { sess.emit({ type: "error", message: "boom" }); return { ok: false, message: "boom" }; });
  const s3b = ds.createDeskSession({ cli: w3b.cli, log: () => {}, onEvent: (ev) => seen.push(ev.type) });
  await s3b.run("x");
  ok(seen.join(",") === "error", "onEvent hook forwards raw events (generative panel seam)", seen.join(","));

  console.log("\n== 5. injected screen: data URLs + Opensky's 0-1000 grid ==");
  const shots = [];
  const native = { bounds: async () => ({ x: 0, y: 0, width: 1920, height: 1080 }), cursor: async () => ({ x: 5, y: 6 }) };
  const screen = ds.createInjectedScreen({
    nativeScreen: native,
    shot: async (args, signal) => { shots.push(args); return args.length ? "data:image/png;base64,QUJD" : "data:image/jpeg;base64,REVG"; },
  });
  ok(typeof screen.bounds === "function" && typeof screen.cursor === "function", "native bounds/cursor passthrough");
  ok((await screen.bounds()).width === 1920, "bounds resolves through");
  ok(await screen.frame(null) === "data:image/jpeg;base64,REVG", "frame is a data: URL (local-vision validates this)");
  const cropUrl = await screen.crop({ x: 100, y: 200, w: 300, h: 400 }, null);
  ok(cropUrl === "data:image/png;base64,QUJD", "crop is a data: URL");
  ok(JSON.stringify(shots[1]) === JSON.stringify(["-Mode", "crop", "-X", "100", "-Y", "200", "-W", "300", "-H", "400"]), "grid args passed verbatim", JSON.stringify(shots[1]));
  let badCrop = null;
  try { await screen.crop({ x: "click me" }, null); } catch (e) { badCrop = e; }
  ok(badCrop && /Invalid crop region/.test(badCrop.message), "model text can never reach the script (numeric guard)");

  const tmpPng = path.join(os.tmpdir(), "ds-fixture.png");
  fs.writeFileSync(tmpPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  ok(ds.fileToDataUrl(tmpPng) === "data:image/png;base64,iVBORw==", "fileToDataUrl picks png mime + base64");
  fs.unlinkSync(tmpPng);

  console.log("\n== 6. voice.route: vision > ask, with safe fallbacks ==");
  const mk = (impl) => {
    const calls = { ask: 0, desk: [], vision: 0, spoken: [] };
    const deps = {
      desk: { runDesk: async (t) => { calls.desk.push(t); return { ok: true, reply: "ran: " + t }; } },
      assistant: { ask: async () => { calls.ask++; return { reply: "chat reply", actions: [] }; } },
      bridge: { runAction: () => true },
      speak: (t) => calls.spoken.push(t),
      log: () => {},
      opensky: { localStep: (t) => (t === "scroll down" ? { action: "scroll", dy: 600 } : null) },
      deskSession: {
        available: () => impl.available !== false,
        run: async (t, o) => { calls.vision++; calls.origin = o.origin; return impl.run(t, o); },
      },
    };
    return { calls, deps };
  };

  const a = mk({ run: async () => ({ ok: true, text: "Opened Settings", acted: false }) });
  const ra = await voice.route("open the settings app", a.deps);
  ok(ra.kind === "vision" && ra.ok === true, "plain request goes to the vision loop", JSON.stringify(ra));
  ok(a.calls.ask === 0 && a.calls.vision === 1, "assistant NOT called when vision answers");
  ok(a.calls.spoken[0] === "Opened Settings", "reply spoken", a.calls.spoken.join("|"));
  ok(a.calls.origin === "voice", "origin defaults to voice", String(a.calls.origin));

  const b = mk({ available: false, run: async () => ({ ok: true }) });
  const rb = await voice.route("open the settings app", b.deps);
  ok(rb.kind === "ask" && b.calls.ask === 1 && b.calls.vision === 0, "session unavailable -> original ask path", JSON.stringify(rb));

  const c2 = mk({ run: async () => ({ ok: false, acted: false, message: "ollama is not running" }) });
  const rc = await voice.route("open the settings app", c2.deps);
  ok(rc.kind === "ask" && c2.calls.ask === 1, "failed WITHOUT acting -> assistant fallback", JSON.stringify(rc));

  const d = mk({ run: async () => ({ ok: false, acted: true, message: "Paused - you took control" }) });
  const rd = await voice.route("open the settings app", d.deps);
  ok(rd.kind === "vision" && d.calls.ask === 0, "failed AFTER acting -> never double-act via assistant", JSON.stringify(rd));
  ok(d.calls.spoken[0] === "Paused - you took control", "the reason is spoken", d.calls.spoken.join("|"));

  const e = mk({ run: async () => { throw Error("kaboom"); } });
  const re = await voice.route("open the settings app", e.deps);
  ok(re.kind === "ask" && e.calls.ask === 1, "throwing session -> assistant fallback", JSON.stringify(re));

  const f = mk({ run: async () => { throw Error("kaboom"); } });
  const rf = await voice.route("scroll down", f.deps);
  ok(rf.kind === "local" && f.calls.vision === 0 && f.calls.ask === 0, "built-in fast path still beats vision", JSON.stringify(rf));
  const rg = await voice.route("desk scroll down", f.deps);
  ok(rg.kind === "desk" && f.calls.vision === 0, "explicit desk prefix still beats vision", JSON.stringify(rg));

  const g2 = mk({ run: async () => ({ ok: true, text: "first line\nsecond line" }) });
  const rg2 = await voice.route("what is on screen", g2.deps);
  ok(g2.calls.spoken[0] === "first line", "vision reply spoken as first line only", g2.calls.spoken.join("|"));

  console.log("\n== 7. wiring + scripts ==");
  const voiceSrc = fs.readFileSync(path.join(__dirname, "..", "voice.js"), "utf8");
  ok(voiceSrc.indexOf("desk.createDeskSession") >= 0 && voiceSrc.indexOf("deskSession.warm()") >= 0, "voice.start builds + warms the session");
  ok(voiceSrc.indexOf("kind: \"vision\"") >= 0, "route can return the vision kind");
  ok(voiceSrc.indexOf("deskSession.run(text, { origin:") >= 0, "route passes the origin through");
  const dsSrc = fs.readFileSync(path.join(__dirname, "..", "desk-session.js"), "utf8");
  ok(dsSrc.indexOf("approve: makeApprover") >= 0 && dsSrc.indexOf("createScreen: () => createInjectedScreen") >= 0, "their createSession gets our seams");
  ok(dsSrc.indexOf("origin === \"voice\"") >= 0 && dsSrc.indexOf("Approval needed") >= 0, "deny-by-default policy present");
  const shotSrc = fs.readFileSync(path.join(__dirname, "..", "scripts", "vision-shot.ps1"), "utf8");
  ok(shotSrc.indexOf("DllImport") < 0 && shotSrc.indexOf("Add-Type @") < 0, "vision-shot.ps1 has no inline C# (AMSI-safe by file)");
  ok(shotSrc.indexOf("Add-Type -AssemblyName System.Drawing") >= 0, "uses assembly-only Add-Type");
  ok(shotSrc.indexOf("1440") >= 0 && shotSrc.indexOf("ImageFormat]::Png") >= 0 && shotSrc.indexOf("image/jpeg") < 0, "frame <=1440 PNG — screenshot.ps1's AMSI-proven save shape");
  ok(shotSrc.indexOf("/ 1000") >= 0, "crop speaks the 0-1000 grid");
  ok(fs.existsSync(ds.SHOT_PS1), "SHOT_PS1 resolves to the real script");

  /* ---- 8. desk-opencode: prompt build, steps JSON, the transport ---- */
  console.log("\n== 8. opencode brain: prompt build, steps, transport ==");

  const img = { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } };
  const sysMsg = { role: "system", content: "You are Opensky SYS" };
  const visionMsgs = (text) => [sysMsg, { role: "user", content: [{ type: "text", text }, img] }];
  const tools = [
    {
      type: "function",
      function: { name: "desktop", description: "Do desktop things", parameters: { type: "object", required: ["steps"] } },
    },
  ];
  const call = (transport, body) =>
    transport.request("http://opencode.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify(body),
    });
  const drain = () => new Promise((r) => setTimeout(r, 10));
  const fakeSvcFile = (tag) => {
    const f = path.join(os.tmpdir(), "ds-oc-" + tag + ".json");
    fs.writeFileSync(f, JSON.stringify({ url: "http://127.0.0.1:9", password: "pw" }));
    return f;
  };
  /* Scripted OpenCode service: sessions, pins, prompts, message polls. */
  function fakeOpencode(opts) {
    opts = opts || {};
    const st = { creates: 0, pins: [], prompts: [], deletes: [], interrupts: 0, turn: 0 };
    const j = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
    const fetchImpl = async (url, init) => {
      const method = (init && init.method) || "GET";
      const u = String(url);
      if (method === "POST" && /\/api\/session$/.test(u)) {
        st.creates++;
        return j({ data: { id: "s" + st.creates } });
      }
      if (method === "POST" && /\/model$/.test(u)) {
        st.pins.push(JSON.parse(init.body).model);
        return j({ data: {} });
      }
      if (method === "POST" && /\/prompt$/.test(u)) {
        st.turn++;
        st.prompts.push(JSON.parse(init.body));
        if (opts.prompt404 && st.turn <= opts.prompt404) return new Response("gone", { status: 404 });
        if (opts.failPrompts && st.turn <= opts.failPrompts) return new Response("rate limited", { status: 429 });
        return j({ data: { time: { created: Date.now() } } });
      }
      if (method === "POST" && /\/interrupt$/.test(u)) {
        st.interrupts++;
        return j({ data: {} });
      }
      if (method === "DELETE") {
        st.deletes.push(u);
        return j({ data: {} });
      }
      if (method === "GET" && /\/message/.test(u)) {
        const now = Date.now();
        if (opts.neverIdle) {
          /* an old-stamped thread that never advances: a true stall */
          return j({ data: [{ type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "thinking" }] }] });
        }
        const reply = opts.replies ? opts.replies[st.turn - 1] : undefined;
        if (reply && reply.failed) {
          return j({
            data: [{ type: "idle", time: { created: now }, outcome: "failed", error: { type: "failed", message: reply.failed } }],
          });
        }
        const text = reply && typeof reply === "object" ? JSON.stringify({ steps: reply.steps }) : String(reply == null ? "ok" : reply);
        return j({
          data: [
            { type: "assistant", time: { created: now }, content: [{ type: "text", text }] },
            { type: "idle", time: { created: now }, outcome: "success" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };
    return { st, fetchImpl };
  }

  const bp = oc.buildPrompt([
    { role: "system", content: "SYS" },
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: [{ type: "text", text: "current task" }, img] },
  ]);
  ok(bp.system === "SYS", "system message extracted");
  ok(bp.prior.indexOf("User: q1") >= 0 && bp.prior.indexOf("Assistant: a1") >= 0, "prior turns role-labelled", bp.prior);
  ok(bp.current === "current task" && bp.delta === null, "current text isolated, no delta");
  ok(bp.images.length === 1 && bp.images[0].indexOf("data:image/png") === 0, "only the last user's image is attached");
  const bpM = oc.buildPrompt([sysMsg, { role: "user", content: [{ type: "text", text: oc.MARKER }, img] }]);
  ok(bpM.delta === oc.MARKER, "iteration marker detected as continuation delta");
  const bpT = oc.buildPrompt([
    { role: "user", content: "click" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "desktop", arguments: '{"steps":[{"action":"click"}]}' } }] },
    { role: "tool", tool_call_id: "c1", content: "Executed" },
  ]);
  ok(bpT.prior.indexOf("called the desktop tool") >= 0 && bpT.prior.indexOf("Screen result: Executed") >= 0, "tool calls + results flattened", bpT.prior);

  ok(JSON.stringify(oc.parseSteps('{"steps":[{"action":"click"}]}')) === '[{"action":"click"}]', "plain steps JSON parsed");
  ok(oc.parseSteps('```json\n{"steps":[{"action":"click"}]}\n```') !== null, "fenced steps JSON parsed");
  ok(oc.parseSteps('Here is the plan:\n{"steps":[{"action":"type","text":"hi"}]}\nDone.') !== null, "steps buried in prose parsed");
  ok(oc.parseSteps("just chatting, no actions") === null, "plain text answer -> null (no dispatch)");
  ok(oc.parseSteps('{"steps":"nope"}') === null, "malformed steps shape -> null");
  const proto = oc.toolProtocol({ name: "desktop", description: "Do desktop things", parameters: { type: "object", required: ["steps"] } });
  ok(proto.indexOf("desktop") >= 0 && proto.indexOf('"steps"') >= 0 && proto.indexOf("Do desktop things") >= 0, "reply protocol carries tool name + schema");

  const svc1 = fakeSvcFile("a");
  const fx1 = fakeOpencode({ replies: ["Opened Notepad"] });
  const t1 = oc.createOpencodeTransport({ serviceFile: svc1, fetchImpl: fx1.fetchImpl, pollMs: 5 });
  const r1 = await call(t1, {
    model: "mimo-v2.6-flash-free",
    messages: [sysMsg, { role: "user", content: "open notepad" }],
    tools,
  });
  const j1 = await r1.json();
  ok(r1.ok && j1.choices[0].finish_reason === "stop", "plain answer resolves as stop");
  ok(j1.choices[0].message.content === "Opened Notepad", "model text passes through untouched", j1.choices[0].message.content);
  ok(
    fx1.st.creates === 1 && fx1.st.pins.length === 1 && fx1.st.pins[0].providerID === "opencode" && fx1.st.pins[0].id === "mimo-v2.6-flash-free",
    "session created + free model pinned",
    JSON.stringify(fx1.st.pins),
  );
  ok(fx1.st.prompts[0].text.indexOf("You are Opensky SYS") === 0, "system prompt leads the first turn", fx1.st.prompts[0].text.slice(0, 40));
  ok(fx1.st.prompts[0].text.indexOf("To act on the screen") > 0 && fx1.st.prompts[0].text.indexOf("open notepad") > 0, "reply protocol + request both present");
  ok(!fx1.st.prompts[0].files, "no image in the message -> no files attached");
  t1.close();
  fs.unlinkSync(svc1);

  const svc2 = fakeSvcFile("b");
  const fx2 = fakeOpencode({ replies: ['{"steps":[{"action":"click","effect":"none","x":41,"y":52}]}'] });
  const t2 = oc.createOpencodeTransport({ serviceFile: svc2, fetchImpl: fx2.fetchImpl, pollMs: 5 });
  const r2 = await call(t2, { messages: visionMsgs("click the blue button"), tools });
  const j2 = await r2.json();
  const tc = j2.choices[0].message.tool_calls;
  ok(j2.choices[0].finish_reason === "tool_calls" && tc && tc.length === 1, "text steps become native tool_calls");
  ok(tc[0].function.name === "desktop" && tc[0].type === "function" && typeof tc[0].id === "string", "call shaped for their wholeMessage + dispatch checks");
  const argSteps = JSON.parse(tc[0].function.arguments).steps;
  ok(argSteps.length === 1 && argSteps[0].x === 41 && argSteps[0].y === 52, "arguments parse back to the steps");
  const f0 = fx2.st.prompts[0].files && fx2.st.prompts[0].files[0];
  ok(!!f0 && f0.uri.indexOf("file:///") === 0 && /\.png$/.test(f0.name), "frame attached as a file:/// png", JSON.stringify(f0));
  if (f0) {
    const tmpPath = f0.uri.replace("file:///", "").replace(/\//g, "\\");
    ok(!fs.existsSync(tmpPath), "temp screenshot unlinked after the turn", tmpPath);
  }
  t2.close();
  fs.unlinkSync(svc2);

  const svc3 = fakeSvcFile("c");
  const fx3 = fakeOpencode({ replies: ['{"steps":[{"action":"click","effect":"none","x":1,"y":2}]}', "Clicked it"] });
  const t3 = oc.createOpencodeTransport({ serviceFile: svc3, fetchImpl: fx3.fetchImpl, pollMs: 5 });
  await call(t3, { messages: visionMsgs("click"), tools });
  await call(t3, {
    messages: [
      sysMsg,
      { role: "user", content: [{ type: "text", text: "click" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "desktop", arguments: '{"steps":[{"action":"click"}]}' } }] },
      { role: "tool", tool_call_id: "c1", content: "Executed" },
      { role: "user", content: [{ type: "text", text: oc.MARKER }, img] },
    ],
    tools,
  });
  ok(fx3.st.creates === 1, "iteration 2 reuses the session (no churn)", String(fx3.st.creates));
  ok(fx3.st.prompts[1].text === oc.MARKER, "continuation sends delta only", JSON.stringify(fx3.st.prompts[1].text));
  const sidA = t3._sid();
  ok(oc.isOurs(sidA), "live session registered as ours (isOurs)", String(sidA));
  await call(t3, { messages: visionMsgs("now scroll"), tools });
  ok(fx3.st.creates === 2, "a new ask gets a fresh session", String(fx3.st.creates));
  await drain();
  ok(fx3.st.deletes.length === 1, "the previous task's session is deleted", String(fx3.st.deletes.length));
  ok(fx3.st.prompts[2].text.indexOf("You are Opensky SYS") === 0, "fresh session receives system + protocol again");
  const sidB = t3._sid();
  ok(sidB !== sidA && oc.isOurs(sidB) && !oc.isOurs(sidA), "rotation re-registers: old forgotten, new is ours", sidA + " -> " + sidB);
  t3.close();
  ok(!oc.isOurs(sidB), "close() forgets the session");
  fs.unlinkSync(svc3);

  const svc4 = fakeSvcFile("d");
  const fx4 = fakeOpencode({ replies: [{ failed: "quota exceeded for this model" }, "recovered"] });
  const t4 = oc.createOpencodeTransport({ serviceFile: svc4, fetchImpl: fx4.fetchImpl, pollMs: 5 });
  const r4 = await call(t4, { messages: visionMsgs("hello"), tools });
  const j4 = await r4.json();
  ok(j4.choices[0].message.content === "recovered", "failed turn retried on the next chain model", j4.choices[0].message.content);
  ok(fx4.st.pins.length === 2 && fx4.st.pins[1].id === "deepseek-v4.1-flash-free", "chain advanced + repinned", JSON.stringify(fx4.st.pins));
  ok(fx4.st.creates === 1, "retry reuses the same session", String(fx4.st.creates));
  t4.close();
  fs.unlinkSync(svc4);

  const svc5 = fakeSvcFile("e");
  const fx5 = fakeOpencode({ failPrompts: 9, replies: ["never"] });
  const t5 = oc.createOpencodeTransport({ serviceFile: svc5, fetchImpl: fx5.fetchImpl, pollMs: 5 });
  const r5 = await call(t5, { messages: visionMsgs("hi"), tools });
  ok(r5.status === 429, "exhausted chain answers 429 -> their rate-limit message", String(r5.status));
  ok(fx5.st.pins.length === 3, "stepped the whole free-model chain", String(fx5.st.pins.length));
  t5.close();
  fs.unlinkSync(svc5);

  const t6 = oc.createOpencodeTransport({ serviceFile: path.join(os.tmpdir(), "ds-oc-none-here.json"), fetchImpl: fx5.fetchImpl, pollMs: 5 });
  let rej6 = null;
  try {
    await call(t6, { messages: visionMsgs("hi"), tools });
  } catch (e) {
    rej6 = e;
  }
  ok(!!rej6 && /service not running/.test(rej6.message), "missing service.json REJECTS (route falls back to the assistant)", rej6 && rej6.message);
  ok(!!rej6 && rej6.cause && rej6.cause.code === "ECONNREFUSED", "shaped for their network-error map");

  const svc7 = fakeSvcFile("f");
  const fx7 = fakeOpencode({ replies: ["x"] });
  const t7 = oc.createOpencodeTransport({ serviceFile: svc7, fetchImpl: fx7.fetchImpl, pollMs: 5 });
  const ac = new AbortController();
  ac.abort();
  let rej7 = null;
  try {
    await t7.request("http://x", { method: "POST", body: JSON.stringify({ messages: visionMsgs("hi"), tools }), signal: ac.signal });
  } catch (e) {
    rej7 = e;
  }
  ok(rej7 !== null, "aborted signal rejects instead of hanging");
  t7.close();
  fs.unlinkSync(svc7);

  const svc8 = fakeSvcFile("g");
  const fx8 = fakeOpencode({ neverIdle: true });
  const t8 = oc.createOpencodeTransport({ serviceFile: svc8, fetchImpl: fx8.fetchImpl, pollMs: 5, stallMs: 30, maxMs: 120 });
  let rej8 = null;
  try {
    await call(t8, { messages: visionMsgs("hi"), tools });
  } catch (e) {
    rej8 = e;
  }
  ok(!!rej8 && rej8.name === "TimeoutError", "never-idle turn times out (their 'timed out' message)", rej8 && rej8.name);
  ok(fx8.st.interrupts >= 1, "the stalled turn was interrupted", String(fx8.st.interrupts));
  t8.close();
  fs.unlinkSync(svc8);

  const svc9 = fakeSvcFile("h");
  const fx9 = fakeOpencode({ prompt404: 1, replies: ["ignored", "second try"] });
  const t9 = oc.createOpencodeTransport({ serviceFile: svc9, fetchImpl: fx9.fetchImpl, pollMs: 5 });
  const r9 = await call(t9, { messages: visionMsgs("hi"), tools });
  const j9 = await r9.json();
  ok(fx9.st.creates === 2, "gone session recreated", String(fx9.st.creates));
  ok(j9.choices[0].message.content === "second try", "replay after 404 succeeded", j9.choices[0].message.content);
  t9.close();
  fs.unlinkSync(svc9);

  /* ---- 9. their real ChatCompletions drives our adapter end-to-end ---- */
  console.log("\n== 9. their ChatCompletions <-> adapter contract ==");
  const ccPath = path.join(ds.DEFAULT_CLI_DIR, "app", "chat-completions.js");
  if (!fs.existsSync(ccPath)) {
    ok(true, "opensky repo absent - contract test skipped");
  } else {
    const ChatCompletions = require(ccPath);
    const svcC = fakeSvcFile("contract");
    const fxC = fakeOpencode({
      replies: ['{"steps":[{"action":"open","effect":"none","text":"notepad"}]}', "Opened Notepad"],
    });
    const transport = oc.createOpencodeTransport({ serviceFile: svcC, fetchImpl: fxC.fetchImpl, pollMs: 5 });
    const Gateway = oc.makeGatewayClass(ChatCompletions, transport);
    const seen = { acts: [], done: [], status: [], err: null };
    let armed = 0;
    const cbs = {
      provider: "custom",
      model: "mimo-v2.6-flash-free",
      language: "en-US",
      preferences: "",
      baseUrl: "http://127.0.0.1:1",
      frame: async () => "data:image/png;base64,AAAA",
      act: async (steps) => {
        seen.acts.push(steps);
        return "Executed";
      },
      status: (t) => seen.status.push(t),
      done: (t) => seen.done.push(t),
      error: (m) => {
        seen.err = m;
      },
      arm: () => {
        armed++;
      },
      cancel: () => {},
    };
    const client = new Gateway("", cbs);
    await client.ask("open notepad");
    ok(!seen.err, "their ask() completed without error", seen.err);
    ok(
      seen.acts.length === 1 && seen.acts[0][0].action === "open",
      "synthesized tool_calls dispatched through THEIR validate()",
      JSON.stringify(seen.acts),
    );
    ok(seen.done[0] === "Opened Notepad", "second iteration returned the text answer", JSON.stringify(seen.done));
    ok(fxC.st.creates === 1 && fxC.st.prompts.length === 2, "one session, two turns", fxC.st.creates + "/" + fxC.st.prompts.length);
    ok(fxC.st.prompts[1].text === oc.MARKER, "their iteration marker flowed as the delta");
    ok(seen.status.indexOf("Looking\u2026") >= 0, "their status callbacks still fire", seen.status.join("|"));
    ok(armed === 0, "think-phase monitor never armed during a real run");
    cbs.arm();
    ok(armed === 1, "callbacks copied, not mutated (their object keeps the real arm)");
    client.close();
    await drain();
    fs.unlinkSync(svcC);
  }

  /* ---- 10. warm(): brain selection + fallbacks ---- */
  console.log("\n== 10. warm(): opencode brain auto/forced, ollama fallback ==");
  const svcOk = path.join(os.tmpdir(), "ds-oc-warm.json");
  fs.writeFileSync(svcOk, JSON.stringify({ url: "http://127.0.0.1:9", password: "x" }));
  const svcNo = path.join(os.tmpdir(), "ds-oc-warm-missing.json");
  class FakeCC {
    constructor(key, callbacks) {
      this.key = key;
      this.callbacks = callbacks;
    }
  }

  const wOc = fakeWorld();
  const sOc = ds.createDeskSession({ cfg: { deskOpencodeServiceFile: svcOk }, cli: wOc.cli, log: wOc.log, chat: FakeCC });
  ok(sOc.warm() === true, "auto: service.json present -> opencode brain");
  ok(!wOc.cap.sel, "selectProvider skipped for opencode");
  ok(wOc.cap.sess.provider.id === "opencode", "provider.id is opencode");
  ok(wOc.cap.sess.provider.model === "mimo-v2.6-flash-free", "default free model selected", wOc.cap.sess.provider.model);
  ok(typeof wOc.cap.sess.provider.Client === "function", "gateway class built on their ChatCompletions");
  ok(
    wOc.cap.logs.some((l) => l.indexOf("VISION ready") === 0 && l.indexOf("opencode/mimo-v2.6-flash-free") > 0),
    "ready line names the opencode brain",
    wOc.cap.logs.join(" | "),
  );

  const wForce = fakeWorld();
  const sForce = ds.createDeskSession({
    cfg: { deskVisionProvider: "opencode", deskOpencodeServiceFile: svcOk, deskVisionModel: "deepseek-v4.1-flash-free" },
    cli: wForce.cli,
    log: wForce.log,
    chat: FakeCC,
  });
  sForce.warm();
  ok(wForce.cap.sess && wForce.cap.sess.provider.model === "deepseek-v4.1-flash-free", "cfg.deskVisionModel pins the brain model");

  const wMiss = fakeWorld();
  const sMiss = ds.createDeskSession({
    cfg: { deskVisionProvider: "opencode", deskOpencodeServiceFile: svcNo },
    cli: wMiss.cli,
    log: wMiss.log,
    chat: FakeCC,
  });
  ok(sMiss.warm() === false, "forced opencode without service file degrades, never throws");
  ok(wMiss.cap.logs.some((l) => l.indexOf("VISION unavailable") === 0), "fallback logged for the missing brain");

  const wAuto2 = fakeWorld();
  const sAuto2 = ds.createDeskSession({ cfg: { deskOpencodeServiceFile: svcNo }, cli: wAuto2.cli, log: wAuto2.log });
  ok(sAuto2.warm() === true && !!wAuto2.cap.sel && wAuto2.cap.sel.options.provider === "ollama", "auto: no service file -> ollama fallback");

  sOc.close();
  fs.unlinkSync(svcOk);

  /* ---- 11. bridge.js never WhatsApp-pings vision sessions ---- */
  console.log("\n== 11. bridge.js: vision sessions stay out of the WA ping ==");
  ok(typeof oc.isOurs === "function", "desk-opencode exports isOurs");
  const bridgeSrc = fs.readFileSync(path.join(__dirname, "..", "bridge.js"), "utf8");
  ok(bridgeSrc.indexOf('require("./desk-opencode")') >= 0, "bridge requires desk-opencode");
  const guardIdx = bridgeSrc.indexOf("deskOpencode.isOurs(id)");
  ok(guardIdx >= 0, "registry guard present in the execution handler");
  ok(
    // Phase 3A broadened the exact "Notch Desk Vision" check to any
    // Notch-prefixed title (the heyboss composer's "Notch HeyBoss"
    // sessions are app-internal too) — same guard, wider net.
    bridgeSrc.indexOf('/^Notch /.test(sessionTitle(id, state)') >= 0,
    "title fallback guard present (external-process sessions)",
  );
  const sendIdx = bridgeSrc.indexOf('"session finished: "');
  ok(sendIdx > guardIdx && guardIdx >= 0, "guards run BEFORE the wa.send ping", guardIdx + " < " + sendIdx);

  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("UNCAUGHT", e); process.exit(1); });
