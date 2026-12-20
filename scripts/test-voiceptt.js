/* Phase 1B: voice.js — local push-to-talk voice control.
   Verifies (1) the flag defaults OFF, (2) the "desk …" prefix router,
   (3) SAPI speak escaping, (4) the full clip → transcribe → route → speak
   pipeline with fakes (no mic, no Electron, no Python), and (5) that main.js
   only arms the hotkey behind the flag. Nothing here touches the network,
   the screen, or a real recorder. */
const fs = require("fs");
const path = require("path");
const os = require("os");
const voice = require("../voice");

let fails = 0;
function ok(cond, label, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? "  [" + extra + "]" : ""));
  if (!cond) fails++;
}

/* Fake seams shared by the route/controller tests. */
function fakes(over) {
  const calls = { desk: [], ask: [], actions: [], spoken: [] };
  const d = {
    calls,
    desk: { runDesk: async (cmd) => { calls.desk.push(cmd); return { ok: true, reply: "done: " + cmd }; } },
    assistant: { ask: async (t) => { calls.ask.push(t); return { reply: "sure thing", actions: [{ type: "media", value: "playpause" }] }; } },
    bridge: { runAction: (a) => { calls.actions.push(a); return true; } },
    speak: (t) => { calls.spoken.push(t); return true; },
    log: () => {},
    transcribe: async () => "hello",
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), "voiceptt-")),
  };
  return Object.assign(d, over || {});
}

(async () => {
  console.log("== 1. flag defaults OFF ==");
  ok(voice.enabled({}) === false, "absent key -> false");
  ok(voice.enabled({ voiceControl: false }) === false, "explicit false -> false");
  ok(voice.enabled({ voiceControl: "true" }) === false, "string 'true' -> false (strict)");
  ok(voice.enabled({ voiceControl: true }) === true, "explicit true -> true");
  ok(voice.enabled() === false, "no cfg at all -> false, never throws");

  console.log("\n== 2. desk prefix router ==");
  ok(voice.deskCmdOf("desk open downloads") === "open downloads", "prefix stripped", voice.deskCmdOf("desk open downloads"));
  ok(voice.deskCmdOf("  DESK label hi") === "label hi", "case-insensitive + leading space");
  ok(voice.deskCmdOf("desk,scroll down") === "scroll down", "comma separator");
  ok(voice.deskCmdOf("desk") === "", "bare 'desk' -> empty (guarded downstream)");
  ok(voice.deskCmdOf("what's the weather") === null, "plain chat -> null (ask path)");
  ok(voice.deskCmdOf("desklike x") === null, "prefix must be a whole word");
  ok(voice.deskCmdOf(null) === null, "null tolerated");

  console.log("\n== 3. SAPI speak escaping ==");
  const s1 = voice.speakScript("it's done");
  ok(s1.indexOf("it''s done") >= 0, "single quote doubled for PS literal", s1);
  ok(s1.indexOf("System.Speech") >= 0, "uses Windows SAPI");
  ok(voice.speakScript("line1\nline2") .indexOf("\n") < 0, "newlines collapsed (one-liner holds)");
  ok(voice.speakScript("   ") === "", "blank text -> empty script (nothing spawned)");
  ok(voice.speakScript("x".repeat(5000)).length < 1200, "long replies truncated at " + 700);
  ok(voice.speakScript(null) === "", "null tolerated");

  console.log("\n== 4. spawn injection (speak/beep) ==");
  const spawns = [];
  const fakeSpawn = (exe, args) => { spawns.push({ exe, args }); return { unref() {} }; };
  ok(voice.speak("hi", { spawn: fakeSpawn }) === true, "speak returns true");
  ok(spawns[0].exe === "powershell.exe", "spawns powershell.exe", spawns[0].exe);
  ok(spawns[0].args.includes("-Command"), "runs -Command");
  ok(spawns[0].args[3].indexOf("'hi'") >= 0, "text quoted in script", spawns[0].args[3]);
  ok(voice.speak("", { spawn: fakeSpawn }) === false && spawns.length === 1, "empty text spawns nothing");
  ok(voice.beep("start", { spawn: fakeSpawn }) === true && spawns.length === 2, "start beep spawned");
  ok(spawns[1].args[3].indexOf("Exclamation") >= 0, "start = Exclamation sound");
  voice.beep("stop", { spawn: fakeSpawn });
  ok(spawns[2].args[3].indexOf("Asterisk") >= 0, "stop = Asterisk sound");

  console.log("\n== 5. route: desk path (Phase 1A engine) ==");
  const f1 = fakes();
  const r1 = await voice.route("desk open downloads", f1);
  ok(r1.kind === "desk" && r1.cmd === "open downloads", "routed to desk", JSON.stringify(r1));
  ok(f1.calls.desk.length === 1 && f1.calls.ask.length === 0, "runDesk called, ask NOT called");
  ok(f1.calls.spoken[0] === "done: open downloads", "reply spoken locally", f1.calls.spoken[0]);

  const f2 = fakes();
  f2.desk.runDesk = async () => ({ ok: false, reply: "⚠️ desk: blocked" });
  const r2 = await voice.route("desk screenshot the screen", f2);
  ok(r2.ok === false && f2.calls.spoken[0] === "⚠️ desk: blocked", "desk failure reply still spoken");

  console.log("\n== 6. route: ask path (assistant + actions) ==");
  const f3 = fakes();
  const r3 = await voice.route("open notepad", f3);
  ok(r3.kind === "ask" && r3.reply === "sure thing", "assistant asked", JSON.stringify(r3));
  ok(f3.calls.ask[0] === "open notepad", "raw transcript passed through");
  ok(f3.calls.actions.length === 1 && r3.ran === 1, "action executed via bridge.runAction");
  ok(f3.calls.spoken[0] === "sure thing", "assistant reply spoken");

  const f4 = fakes();
  f4.assistant.ask = async () => ({ reply: "", actions: [{ type: "media", value: "x" }] });
  f4.bridge.runAction = () => { throw new Error("boom"); };
  const r4 = await voice.route("do a bad action", f4);
  ok(r4.ran === 0 && r4.actions === 1, "throwing action isolated, pipeline survives");

  console.log("\n== 7. controller: clip → transcribe → route → speak ==");
  const f5 = fakes();
  f5.transcribe = async (p) => {
    ok(fs.existsSync(p), "temp clip exists during transcription", path.basename(p));
    return "desk label VoiceOK";
  };
  const c5 = voice.createController(f5);
  const rr5 = await c5.onClip(Buffer.from("RIFFfake-webm-bytes"));
  ok(rr5.ok === true && rr5.text === "desk label VoiceOK", "clip transcribed + routed", JSON.stringify(rr5));
  ok(rr5.kind === "desk" && rr5.cmd === "label VoiceOK", "voice 'desk …' hits the engine");
  ok(f5.calls.desk[0] === "label VoiceOK", "runDesk got the command");
  ok(f5.calls.spoken.length === 1, "reply spoken once");
  const left = fs.readdirSync(f5.tmpDir);
  ok(left.length === 0, "temp clip unlinked after run", JSON.stringify(left));

  const f6 = fakes({ transcribe: async () => "" });
  const rr6 = await voice.createController(f6).onClip(Buffer.from("x"));
  ok(rr6.ok === false && rr6.reply === "didn't catch that", "empty transcript -> spoken fallback");
  ok(f6.calls.spoken[0] === "didn't catch that", "fallback spoken");
  ok(fs.readdirSync(f6.tmpDir).length === 0, "temp clip still unlinked on miss");

  const rr7 = await voice.createController(fakes()).onClip(Buffer.alloc(0));
  ok(rr7.ok === false && rr7.reason === "empty", "zero-byte clip rejected, nothing spawned");

  const f8 = fakes({ transcribe: async () => { throw new Error("python exploded"); } });
  const rr8 = await voice.createController(f8).onClip(Buffer.from("x"));
  ok(rr8.ok === false && rr8.reason === "error", "transcriber throw captured, not thrown");
  ok(fs.readdirSync(f8.tmpDir).length === 0, "temp clip unlinked even on error");

  const f9 = fakes({ transcribe: async () => { await new Promise((r) => setTimeout(r, 30)); return "desk scroll down"; } });
  const c9 = voice.createController(f9);
  const p1 = c9.onClip(Buffer.from("a"));
  const rr9 = await c9.onClip(Buffer.from("b"));
  ok(rr9.ok === false && rr9.reason === "busy", "second clip rejected while first in flight");
  const rr9b = await p1;
  ok(rr9b.ok === true, "first clip still completed");
  ok(c9.isBusy() === false, "controller free again");

  console.log("\n== 8. main.js arms it only behind the flag ==");
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  ok(mainSrc.indexOf('require("./voice")') >= 0, "main.js requires ./voice");
  ok(mainSrc.indexOf("voice.enabled(loadConfig())") >= 0, "hotkey gated by voice.enabled(loadConfig())");
  ok(mainSrc.indexOf("voiceControl") >= 0, "flag name referenced at the hook");
  const voiceSrc = fs.readFileSync(path.join(__dirname, "..", "voice.js"), "utf8");
  ok(!/^\s*require\("electron"\)/m.test(voiceSrc), "no top-level electron require (tests run in plain node)");
  ok(voice.HOTKEY === "CommandOrControl+Alt+V", "hotkey Ctrl+Alt+V", voice.HOTKEY);
  ok(!/Alt\+[Vv]"/.test(mainSrc.split('require("./voice")')[0]), "no V-hotkey registered before the voice hook in main.js");
  ok(fs.existsSync(path.join(__dirname, "..", "voice-capture.html")), "capture window page exists");
  ok(fs.existsSync(path.join(__dirname, "..", "voice-preload.js")), "capture preload exists");

  console.log("\n== 9. hotkey hardening: debounce + audible states + spoken first line ==");
  const events = [];
  let clock = 1000;
  const toggle = voice.createToggle({
    onStart: () => events.push("start"),
    onStop: () => events.push("stop"),
    log: (m) => events.push("log:" + m),
    now: () => clock,
  });
  ok(toggle() === true && events[0] === "start", "first press starts recording");
  clock += 100;
  toggle();
  ok(events.filter((e) => e === "start").length === 1 && events.some((e) => e.indexOf("debounce") >= 0),
    "held-key repeat within 600ms ignored (the 14:03 spam bug)");
  clock += 700;
  ok(toggle() === false && events[events.length - 1] === "stop", "press after the gap stops recording");
  clock += 700;
  const badToggle = voice.createToggle({
    onStart: () => { throw new Error("boom"); },
    onStop: () => {},
    log: (m) => events.push("log:" + m),
    now: () => clock,
  });
  badToggle();
  ok(events.some((e) => e.indexOf("boom") >= 0), "throwing handler isolated + logged");

  ok(voice.firstLine("✓ Scroll down.\nscroll down (600)\nmore") === "✓ Scroll down.",
    "engine reply spoken as first line only", JSON.stringify(voice.firstLine("✓ Scroll down.\nscroll down (600)")));
  ok(voice.firstLine("  \n hi there ") === "hi there", "firstLine skips blank lines");
  ok(voice.firstLine("") === "", "firstLine empty tolerated");

  const voiceSrc9 = fs.readFileSync(path.join(__dirname, "..", "voice.js"), "utf8");
  ok(voiceSrc9.indexOf('ipcMain.on("voice-state"') >= 0, "capture states are handled (were dropped)");
  ok(voiceSrc9.indexOf("Microphone access is denied") >= 0, "mic denial is spoken aloud");
  ok(voiceSrc9.indexOf("voice speak FAILED") >= 0, "reply speak failures reach the log");

  console.log("\n" + (fails === 0 ? "== ALL PASS ==" : "== " + fails + " FAIL =="));
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("UNCAUGHT", e); process.exit(1); });
