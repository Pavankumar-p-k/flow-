/* Notchy — natural-language personal assistant over WhatsApp.
   Free-form messages go to a persistent OpenCode session; we wait for it to
   finish, then hand back its reply plus any file paths it found so the bridge
   can push those files into the chat. */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { writeAtomic } = require("./fsutil");
const { runPs } = require("./psrun");
const sheettext = require("./sheettext");
const { spawn } = require("child_process");
const providers = require("./providers");

// formats whose bytes are a ZIP/XML container (or plain text) — extract to
// text before prompting; images stay vision attachments, pdfs go through
// pdfscan.py (text + rendered pages), everything else attaches as-is.
function sheetExt(ext) {
  return [".xlsx", ".xlsm", ".docx", ".pptx", ".csv", ".tsv", ".txt", ".md", ".json", ".log"].includes(ext);
}

/* #pdf — PDFs are binary; the model can't read them from a base64
   attachment. scripts/pdfscan.py extracts the text AND (for scanned/diagram
   PDFs) renders pages to PNG so the model can look at them with vision.
   Returns { ok, text, images[], error }. */
function runPdfScan(filePath) {
  return new Promise((resolve) => {
    const py = process.env.VOICE_PYTHON || "python";
    const outDir = path.join(__dirname, "chat-inbox");
    let child;
    try {
      child = spawn(py, [path.join(__dirname, "scripts", "pdfscan.py"), filePath, outDir],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { resolve({ ok: false, text: "", images: [], error: e.message }); return; }
    let out = "", err = "";
    const killer = setTimeout(() => { try { child.kill(); } catch {} }, 60000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", () => {
      clearTimeout(killer);
      try {
        const line = out.trim().split("\n").pop() || "";
        const j = JSON.parse(line);
        if (j.error) { resolve({ ok: false, text: "", images: [], error: j.error }); return; }
        resolve({ ok: true, text: j.text || "", images: j.images || [], error: "" });
      } catch (e) {
        resolve({ ok: false, text: "", images: [], error: String(err).slice(0, 200) || "no output" });
      }
    });
    child.on("error", (e) => { clearTimeout(killer); resolve({ ok: false, text: "", images: [], error: e.message }); });
  });
}

const SERVICE_FILE = path.join(os.homedir(), ".local", "state", "opencode", "service.json");
const STATE_FILE = path.join(__dirname, "assistant.json");
const DEBUG = path.join(__dirname, "debug.log");

const TIMEOUT_MS = 480000;   // hard cap — computer-use turns can legitimately take minutes
const MAX_FILES = 5;
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const POLL_MS = 2000;
const STALL_MS = 60000;      // give up if NOTHING changes (no text, no tools) this long

// The default session model can point at a provider that is out of credits
// (OpenRouter 402s killed every request once). Pin ours to a free model —
// the same one this app's own session uses: MiMo-V2.6-Flash Free.
// #13 — fallback chain: if the current model starts failing (402/404/quota),
// the next entry is pinned automatically and the turn is retried once.
const MODEL_CHAIN = [
  { providerID: "opencode", id: "mimo-v2.6-flash-free" },
  { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
  { providerID: "opencode", id: "hy4-flash-free" },
];
let modelIdx = 0;
const ASSIST_MODEL = MODEL_CHAIN[modelIdx];
const MODEL_ERR = /HTTP (402|403|404|429)|free usage|quota|credit|model.*not.*found|no.*models/i;

const PROTOCOL = [
  "PROTOCOL — you are Notchy, a personal assistant the user messages from their phone over WhatsApp.",
  "They send short free-form lines. Help them find and retrieve files on this Windows PC,",
  "launch apps, control music, and open websites. Understand their natural language — no fixed commands.",
  "Actually search the disk with Glob/Grep/Read. Home: C:\\Users\\peter.",
  "Screenshots: C:\\Users\\peter\\OneDrive\\Pictures\\Screenshots (existing captures, named notch-yyyy-MM-dd-HHmmss.png — the timestamp IS the capture time). Blender files usually sit in C:\\Users\\peter\\Documents.",
  "Reply BRIEFLY and plainly — it renders as one chat bubble. No markdown headers, no bullet walls.",
  "SYSTEM AWARENESS — every message carries a LIVE SYSTEM SNAPSHOT: the foreground window, all open windows, and per-browser tab counts. Answer \"what's open\", \"which app is in front\", \"how many tabs\" directly from it — no tools needed. If it's absent, say you couldn't read the system state.",
  "",
  "FILES — if the user asked for files, end your reply with this block, up to 5 absolute paths that really exist and are under 200MB:",
  "<files>",
  "C:\\full\\path\\to\\file.ext",
  "</files>",
  "INBOUND FILES — the user may attach a photo or document to their message; it arrives as a file on this turn. Images arrive as vision attachments; spreadsheets/documents arrive ALREADY EXTRACTED as plain text in the prompt (see \"CONTENT OF\" / \"[Sheet:\" markers); PDFs arrive as extracted text and/or rendered page images — answer from those. Examine attachments before answering. With no caption, the text is just \"what is in this image?\" / \"what is in this document?\" — answer from the attachment itself. If you cannot read it, say so plainly instead of guessing.",
  "Leave the block out entirely when there is nothing to send. Never invent a path.",
  "",
  "ACTIONS — to make the PC do things, put action lines in this block at the very end of your reply:",
  "<action>",
  "app:notepad",
  "</action>",
  "Action types (one per line, as many as needed):",
  "- app:NAME  → launch a program by its exe name (notepad, calc, chrome, msedge, spotify, vlc, explorer, code…). To find installed apps, list C:\\Users\\peter\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu and C:\\ProgramData\\Microsoft\\Windows\\Start Menu.",
  "- media:playpause | media:next | media:prev | media:stop  → media keys, but they ONLY work while a player or browser tab is already playing/paused. There are NO desktop music apps on this PC — music means YouTube in Chrome.",
  "- browser:URL  → open a URL in the default browser (must include https://). For \"search the web for X\" you may browse yourself and answer in text instead.",
  "- file:PATH  → open a file or folder with its default app.",
  "- focus:TITLE  → bring an existing window to the front (substring of its title), e.g. focus:Notepad or focus:Google Chrome.",
  "SCREENSHOTS — you have NO screenshot action. A FRESH capture only ever happens when the user sends the slash command /screenshot (or /screen) themselves; the bridge intercepts it before you. NEVER pretend you captured anything. If the user asks naturally (\"take a screenshot\", \"show my screen\"), reply telling them to send /screenshot (add \"window\" for the front app). For OLD / earlier / saved screenshots (\"my old screenshot\", \"the screenshot from yesterday\"), list C:\\Users\\peter\\OneDrive\\Pictures\\Screenshots (files are named notch-yyyy-MM-dd-HHmmss.png — the timestamp IS the capture time), pick by date, and send the matching file via the <files> block.",
  "- remind:in 10m TEXT | remind:at 18:30 TEXT | remind:tomorrow 9am TEXT  → set a reminder; the user gets a ping in this chat when it's due. Use for \"remind me to …\", \"in 10 minutes tell me to …\". Time forms: in <n><s|m|h|d>, at <HH:MM> [am/pm], tomorrow <H:MM> [am/pm].",
  "- copy:TEXT  → put TEXT on the PC clipboard so the user can paste it on the desktop. Use for \"copy this to my clipboard\", \"copy the error\", \"put the key on my clipboard\".",
  "- clipboard:  → READ the PC clipboard (write nothing after the colon); the bridge sends its content back as a chat message. Use for \"what's in my clipboard\", \"what did I copy\", \"paste what I copied\".",
  "MUSIC RECIPE — to play a specific song: a YouTube /results SEARCH page never plays anything, so never emit one for a play request. Instead: (1) use browser tools to find a direct link — browser_navigate to https://www.youtube.com/results?search_query=<song>, then browser_read_links and take the FIRST /watch?v=VIDEO_ID link; (2) emit browser:https://www.youtube.com/watch?v=VIDEO_ID as your action. Chrome autoplays direct watch URLs immediately. One search, first link, done — keep it under ~20 seconds. For pause/next/prev while something is already playing, just emit the media: action.",
  "SPEED RULE — for app / browser / focus requests, emit the action block IMMEDIATELY and reply in one line. Do NOT run shell commands: shell here is slow and often access-denied. Browser tools are allowed ONLY for the music recipe above and for answering web questions.",
  "NEVER launch a program by simulating keys or clicking the UI (no Win+R, no Start-menu clicking, no explorer tricks) — that is slow and fails. Launching = the app: action, always. Use open-computer-use tools only for WORKING INSIDE an already-open app.",
  "CONTINUE — for tasks that need an app open first (\"open Paint and draw a circle\", \"open Chrome and go to…\"), do BOTH in one reply: (1) emit the launch action, (2) end the reply with this block telling your next turn what to do once the app is up:",
  "<continue>",
  "Now that Paint is open, use open-computer-use to draw a blue circle.",
  "</continue>",
  "The notch runs your action, waits a few seconds, then sends the continue text back to you as a new turn so you can finish the job with the computer-use tools. Omit the block when no follow-up work is needed.",
  "The notch executes actions instantly and reliably — prefer action blocks over shell for launching/opening things.",
  "After actions, say in one short line what you did (e.g. \"Opened Notepad ✅\").",
].join("\n");

let sessionID = null;
let busy = false;
let waiter = null; // { sid, kind: 'idle'|'failed', resolve }
let stateProvider = null; // Tier 4 offline state, supplied by bridge.js

function log(line) {
  try { fs.appendFileSync(DEBUG, new Date().toISOString() + " ASSIST " + line + "\n"); } catch {}
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readService() {
  try { return JSON.parse(fs.readFileSync(SERVICE_FILE, "utf8")); } catch { return null; }
}

function authHeader() {
  const svc = readService();
  if (!svc) return null;
  return "Basic " + Buffer.from("opencode:" + svc.password).toString("base64");
}

async function api(method, p, body) {
  const svc = readService();
  if (!svc || !svc.url) throw new Error("opencode service unavailable");
  const res = await fetch(svc.url + p, {
    method,
    headers: { Authorization: authHeader(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    /* Phase 2A: this fetch had NO bound — with the service half-dead
       the 09:15 voice ask hung 64s before failover. REST only (no SSE
       rides this function), and prompt POSTs/message GETs answer in
       seconds, so a hard cap makes a dead brain fail fast instead of
       stalling voice. brain-watch.js revives the service meanwhile. */
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

/* ---------- session persistence ---------- */

function persist() {
  try { writeAtomic(STATE_FILE, JSON.stringify({ sessionID })); } catch {}
}

function restore() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s.sessionID) sessionID = s.sessionID;
  } catch {}
}

async function ensureSession() {
  if (sessionID) {
    try {
      await api("GET", "/api/session/" + sessionID); // throws 404 if deleted
      await pinModel();
      return sessionID;
    } catch (e) {
      log("session " + sessionID + " gone (" + e.message.slice(0, 60) + ") — recreating");
      sessionID = null;
    }
  }
  const res = await api("POST", "/api/session", { title: "Notchy Assistant", agent: "general" });
  sessionID = res.data.id;
  persist();
  log("created session " + sessionID);
  await pinModel();
  return sessionID;
}

/* Force the free model — survives config defaults and provider credit runs. */
async function pinModel() {
  if (!sessionID) return;
  const m = MODEL_CHAIN[modelIdx];
  try {
    await api("POST", "/api/session/" + sessionID + "/model", { model: m });
    log("model pinned to " + m.providerID + "/" + m.id);
  } catch (e) {
    log("pin model failed: " + e.message.slice(0, 120));
  }
}

/* #13 — the current model looks unhealthy; step to the next one in the
   chain and re-pin. Returns false when the chain is exhausted. */
function advanceModel(reason) {
  if (modelIdx >= MODEL_CHAIN.length - 1) {
    log("model chain exhausted (" + reason + ")");
    return false;
  }
  modelIdx++;
  log("model fallback: " + reason + " -> " + MODEL_CHAIN[modelIdx].providerID + "/" + MODEL_CHAIN[modelIdx].id);
  return true;
}

/* ---------- completion signalling (SSE) + polling fallback ---------- */

function notify(sid, kind) {
  if (waiter && waiter.sid === sid && (!waiter.kind || waiter.kind === kind)) {
    const w = waiter;
    waiter = null;
    w.resolve(kind);
  }
}

function waitFor(sid, kind, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (waiter && waiter.sid === sid) waiter = null;
      resolve("timeout");
    }, ms);
    waiter = {
      sid,
      kind,
      resolve: (k) => { clearTimeout(timer); resolve(k); },
    };
  });
}

async function fetchMessages(sid) {
  const res = await api("GET", "/api/session/" + sid + "/message?order=desc&limit=100");
  const list = (res && res.data) || [];
  return list.sort((a, b) => (b.time?.created || 0) - (a.time?.created || 0));
}

/* ---------- reply + file extraction ---------- */

function extractFiles(text) {
  const files = [];
  let clean = text;
  const block = text.match(/<files>\s*([\s\S]*?)\s*<\/files>/i);
  if (block) {
    clean = text.replace(block[0], "");
    for (const line of block[1].split(/\r?\n/)) {
      const p = line.trim().replace(/^[-*•]\s*/, "").replace(/^["'`]|["'`]$/g, "");
      if (p) files.push(p);
    }
  }
  // Safety net: if the model forgot the block but wrote real paths, pick them up.
  if (!files.length) {
    const re = /[A-Za-z]:\\[^\s"'<>|?*]+/g;
    let m;
    while ((m = re.exec(text))) {
      let p = m[0].replace(/[.,;:)\]]+$/, "");
      if (p) files.push(p);
    }
  }
  const seen = new Set();
  const valid = [];
  for (const p of files) {
    const norm = p.replace(/\//g, "\\");
    if (seen.has(norm)) continue;
    seen.add(norm);
    try {
      const st = fs.statSync(norm);
      if (st.isFile() && st.size <= MAX_FILE_BYTES) valid.push({ path: norm, size: st.size });
    } catch {}
  }
  return { reply: clean.replace(/\n{3,}/g, "\n\n").trim(), files: valid.slice(0, MAX_FILES) };
}

function extractActions(text) {
  const actions = [];
  let clean = text;
  const block = text.match(/<action>\s*([\s\S]*?)\s*<\/action>/i);
  if (block) {
    clean = text.replace(block[0], "");
    for (const line of block[1].split(/\r?\n/)) {
      const s = line.trim().replace(/^[-*•]\s*/, "");
      const m = s.match(/^(app|media|browser|file|focus|remind|copy|clipboard)\s*:\s*(.*)$/i);
      if (!m) continue;
      const value = m[2].trim().replace(/^["'`]|["'`]$/g, "");
      const type = m[1].toLowerCase();
      // "clipboard:" is a read — an empty value is the point; other types need one.
      if (value || type === "clipboard") actions.push({ type, value });
    }
  }
  return { reply: clean.replace(/\n{3,}/g, "\n\n").trim(), actions };
}

/* Multi-step requests: the model launches the app in this turn and leaves a
   follow-up instruction the bridge feeds back once the app is open. */
function extractContinue(text) {
  const block = text.match(/<continue>\s*([\s\S]*?)\s*<\/continue>/i);
  if (!block) return { reply: text, cont: null };
  return {
    reply: text.replace(block[0], "").replace(/\n{3,}/g, "\n\n").trim(),
    cont: block[1].trim(),
  };
}

function collectReply(list, t0) {
  const mine = list
    .filter((m) => m.type === "assistant" && (m.time?.created || 0) >= t0)
    .sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
  let text = "";
  for (const m of mine) {
    for (const c of m.content || []) {
      if (c.type === "text" && c.text) text += (text ? "\n\n" : "") + c.text;
    }
  }
  return text;
}

/* Signature of everything that happened after our prompt — message count plus
   per-message content sizes. Any tool call or streamed token changes it, so a
   busy tool-only turn never looks idle to the stall detector. */
function activitySig(list, t0) {
  const parts = [];
  for (const m of list) {
    if ((m.time?.created || 0) < t0) continue;
    let sz = 0;
    for (const c of m.content || []) {
      sz += c.type === "text" ? (c.text || "").length : 1;
      if (c.type === "tool") sz += (c.state && c.state.status ? c.state.status.length : 0);
    }
    parts.push(m.type + ":" + sz);
  }
  return parts.join("|");
}

/* ---------- public API ---------- */

async function ask(userText, retried = false, files = null) {
  if (busy) return { reply: "Still working on your last request — send that again in a minute.", files: [], actions: [], busy: true };
  busy = true;
  let res;
  try {
    res = await askOnce(userText, retried, files);
  } finally {
    busy = false;
    waiter = null;
  }
  // #13 — model fallback: askOnce flagged a quota/model failure and we
  // pinned the next free model; retry now that cleanup has run (a retry
  // from inside askOnce would race its own finally). Files must ride along:
  // a retry that drops them would answer a photo with "nothing came through".
  if (res && res.__retry) return ask(userText, true, files);
  // Four-tier chain: Tier 1 (this agent) genuinely failed - quota, refused
  // connection, or total network loss. Fall through to Tier 2 (cloud) ->
  // Tier 3 (local Ollama) -> Tier 4 (deterministic offline) instead of
  // handing the user an error string. Those tiers are TEXT-ONLY: no actions,
  // files or continue blocks, so nothing bypasses the permission gate.
  if (res && res.error && !res.busy) {
    const fb = await fallbackReply(userText, res.error);
    if (fb) return fb;
  }
  return res;
}

/* Ask providers.js to try Tiers 2-4. Returns null when nothing worked, so
   the caller can fall back to the original error message. */
async function fallbackReply(userText, why) {
  try {
    const r = await providers.route(userText, { state: stateProvider || undefined });
    if (!r || !r.reply) return null;
    log("tier1 failed (" + String(why).slice(0, 80) + ") -> tier " + r.tier +
        " ms=" + r.ms + (r.reason ? " after: " : ""));
    return {
      reply: r.reply,
      files: [], actions: [],          // text-only: never gated-bypassing
      tier: r.tier,
      fallbackReason: why,
    };
  } catch (e) {
    log("fallback route failed: " + String(e && e.message || e).slice(0, 160));
    return null;
  }
}

/* bridge.js supplies queue/weather/digest/watchdog state for Tier 4. */
function setStateProvider(fn) { stateProvider = typeof fn === "function" ? fn : null; }

async function askOnce(userText, retried, inFiles) {
  try {
    const sid = await ensureSession();
    const t0 = Date.now();
    log("prompt -> " + sid + " :: " + userText.slice(0, 90).replace(/\n/g, " "));

    // Register the waiter before prompting so a fast completion isn't missed.
    const completion = waitFor(sid, null, TIMEOUT_MS);

    // Live system snapshot (foreground window, open windows, browser tab
    // counts) so the model can answer awareness questions without tools.
    let snap = "";
    try {
      snap = await runPs(path.join(__dirname, "scripts", "system-info.ps1"), [],
        { timeoutMs: 12000 });
    } catch (e) { log("system snapshot failed: " + e.message); }
    const prompt = PROTOCOL
      + (snap ? "\n\nLIVE SYSTEM SNAPSHOT (right now):\n" + snap : "")
      + "\n\nUSER: " + userText;

    // #8 — inbound attachments (photos/files from the phone). The prompt API
    // inlines them as base64 from a file:/// URI — a plain path is a 400.
    // (Parameter is `inFiles`: this try block declares its own `files` later
    // via extractFiles — same name would be a TDZ error.)
    let text = prompt;
    const body = { text };
    if (inFiles && inFiles.length) {
      const atts = [];
      for (const f of inFiles) {
        try {
          const p = String(f);
          if (!fs.existsSync(p)) continue;
          if (fs.statSync(p).size > MAX_FILE_BYTES) continue;
          const ext = path.extname(p).toLowerCase();
          // #pdf — binary PDFs: extract text, and render scanned/diagram
          // pages to PNG so the model can READ them (vision) instead of
          // saying "I got the file but I can't read it".
          if (ext === ".pdf") {
            const scan = await runPdfScan(p);
            if (scan.ok) {
              if (scan.text.trim()) {
                text += "\n\nCONTENT OF " + path.basename(p) + " (extracted text):\n" + scan.text;
              }
              for (const img of scan.images) {
                if (fs.existsSync(img)) {
                  atts.push({ uri: "file:///" + img.replace(/\\/g, "/"), name: path.basename(img) });
                }
              }
              log("pdfscan " + path.basename(p) + ": " + scan.text.length + " chars, " +
                scan.images.length + " page image(s)");
              continue;
            }
            log("pdfscan failed " + path.basename(p) + ": " + scan.error);
            // fall through — attach the original binary as a last resort
          } else if (sheetExt(ext)) {
            // spreadsheets/documents are BINARY zips: the model can't read
            // them from a base64 attachment (it answered from chat context
            // instead of the sheet). Extract cells/paragraphs to text and put
            // THAT in the prompt; images keep going as vision attachments.
            const ex = sheettext.extract(p);
            if (ex.ok) {
              text += "\n\nCONTENT OF " + path.basename(p) + ":" + ex.text;
              log("extracted " + ext + " " + path.basename(p) + " -> " + ex.text.length + " chars");
              continue;
            }
            // extraction failed — fall through and attach the binary anyway
            log("extract failed " + path.basename(p) + ": " + ex.error);
          }
          atts.push({
            uri: /^file:\/\//i.test(p) ? p : "file:///" + p.replace(/\\/g, "/"),
            name: path.basename(p),
          });
        } catch {}
      }
      body.text = text;
      if (atts.length) {
        body.files = atts;
        log("attaching " + atts.length + " file(s): " + atts.map((a) => a.name).join(", "));
      }
    }

    const res = await api("POST", "/api/session/" + sid + "/prompt", body);
    const startedAt = (res.data && res.data.time && res.data.time.created) || t0;

    // Poll for an idle marker after our prompt; SSE notify short-circuits it.
    // Progress = ANY change in the thread (text, tool calls, reasoning) — a
    // tool-only turn must not look "stalled" just because no text appeared yet.
    const deadline = Date.now() + TIMEOUT_MS;
    let lastText = "";
    let lastSig = "";
    let lastChange = Date.now();
    let outcome = "timeout";

    while (Date.now() < deadline) {
      const raced = await Promise.race([
        completion.then((k) => ({ done: true, kind: k })),
        sleep(POLL_MS).then(() => ({ done: false })),
      ]);

      let list = [];
      try { list = await fetchMessages(sid); } catch (e) { log("fetch failed: " + e.message.slice(0, 80)); }

      const text = collectReply(list, startedAt);
      if (text) lastText = text;

      const sig = activitySig(list, startedAt);
      if (sig !== lastSig) { lastSig = sig; lastChange = Date.now(); }

      const idleMsg = list.find((m) => m.type === "idle" && (m.time?.created || 0) >= startedAt);
      if (idleMsg) {
        // A failed turn (quota, provider error) arrives as an idle marker too —
        // never report it as "finished but said nothing".
        if (idleMsg.outcome === "failed") {
          const err = idleMsg.error || {};
          log("turn failed: " + (err.type || "?") + " " + String(err.message || "").slice(0, 160));
          return {
            reply: "⚠️ Assistant backend error (" + (err.type || "failed") + "): " +
              String(err.message || "unknown").slice(0, 300),
            files: [], actions: [], error: err.type || "failed",
          };
        }
        outcome = "idle"; break;
      }

      if (raced.done) {
        if (raced.kind === "failed") { outcome = "failed"; break; }
        if (raced.kind === "idle") { outcome = "idle"; break; }
      }
      // Compaction counts as activity. Opencode rewrites a huge thread
      // before the model sees it: the compaction message lands right after
      // the prompt but does NOT grow while the engine works (70s+ on the
      // long-lived assistant session), so without this the 60s stall
      // detector interrupts it — and the NEXT prompt re-triggers
      // compaction from scratch, deadlocking every ask into "All model
      // tiers unreachable" (seen 2026-12-27). The 480s hard cap still
      // bounds the turn, so a genuinely hung compaction can't live forever.
      if (list.some((m) => m.type === "compaction" && (m.time?.created || 0) >= startedAt)) {
        lastChange = Date.now();
      }
      // Nothing at all changed for a long while → the turn is truly stuck.
      if (Date.now() - lastChange > STALL_MS) { outcome = lastText ? "stalled" : "stuck"; break; }
    }

    if ((outcome === "timeout" || outcome === "stuck") && !lastText) {
      // Stop the runaway turn so the session is free for the next request.
      try { await api("POST", "/api/session/" + sid + "/interrupt"); log("interrupted stuck turn"); } catch {}
      return { reply: "⏰ That took too long and produced no reply. Try a narrower request.", files: [], actions: [], error: "timeout" };
    }

    // No reply at all → re-check why before blaming the wording (quota and
    // provider failures land here when the SSE path beat the poll).
    if (!lastText) {
      try {
        const list = await fetchMessages(sid);
        const idleMsg = list.find((m) => m.type === "idle" && (m.time?.created || 0) >= startedAt);
        if (idleMsg && idleMsg.outcome === "failed") {
          const err = idleMsg.error || {};
          const detail = (err.type || "?") + " " + String(err.message || "");
          log("turn failed (post-loop): " + detail.slice(0, 160));
          // #13 — quota/model failure → step to the next free model and retry.
          if (MODEL_ERR.test(detail) && !retried && advanceModel(detail.slice(0, 80))) {
            await pinModel();
            return { __retry: true };
          }
          return {
            reply: "⚠️ Assistant backend error (" + (err.type || "failed") + "): " +
              String(err.message || "unknown").slice(0, 300),
            files: [], actions: [], error: err.type || "failed",
          };
        }
      } catch {}
    }

    const finalText = lastText || "";
    // Actions first: their file: lines must not be mistaken for <files> paths.
    const acted = extractActions(finalText);
    const contd = extractContinue(acted.reply);
    const { reply, files } = extractFiles(contd.reply);
    const actions = acted.actions;
    const cont = contd.cont;
    log("done outcome=" + outcome + " chars=" + finalText.length + " files=" + files.length + " actions=" + actions.length + " cont=" + (cont ? 1 : 0));

    if (!reply && !files.length && !actions.length && !cont) {
      return { reply: "🤔 The assistant finished but said nothing. Try rewording.", files: [], actions: [] };
    }
    return { reply, files, actions, cont, outcome };
  } catch (e) {
    log("ask error: " + e.message);
    // #13 — the prompt itself was rejected (quota/model) → fall back too.
    if (!retried && MODEL_ERR.test(e.message) && advanceModel(e.message.slice(0, 80))) {
      await pinModel();
      return { __retry: true };
    }
    const offline = /service unavailable|ENOTFOUND|ECONNREFUSED|fetch failed/i.test(e.message);
    return {
      reply: offline
        ? "⚠️ OpenCode isn't running, so I can't think right now."
        : "⚠️ Assistant error: " + String(e.message).slice(0, 180),
      files: [],
      actions: [],
      error: e.message,
    };
  }
}

restore();

module.exports = {
  ask, notify, get sessionID() { return sessionID; }, MAX_FILE_BYTES, _runPdfScan: runPdfScan,
  setStateProvider, fallbackReply,
  // Tony pack #2 - the daily health probe reads the chain and steps it
  chain: () => MODEL_CHAIN.map((m) => ({ ...m })),
  currentModel: () => ({ ...MODEL_CHAIN[modelIdx] }),
  advanceModel,
};
