/* `provider` command test — the WRITE side of the four-tier chain.

   Two guarantees are pinned here:
     1. only `enabled` and array ORDER are ever mutated in
        providers.local.json — an API key must never reach a chat reply,
        and the real providers.local.json (which the running app re-reads
        on every request) must be byte-identical afterwards;
     2. the command guard: multi-word prose ("provider is down what do I
        do") and the plural `providers` (read-only chain status) must NOT
        be swallowed by the command.

   The file is repointed at a temp path via _setLocalFile, so no test run
   can touch the live config.

   NOTE: bridge suppresses an identical message within 10s, so repeated
   inputs below use the `/provider …` form to stay distinct. */
const fs = require("fs");
const path = require("path");

const TMP_DIR = "C:\\Users\\peter\\AppData\\Local\\Temp\\opencode";
const TMP_FILE = path.join(TMP_DIR, "provider-cmd-test.local.json");
const REAL_LOCAL = path.join(__dirname, "..", "providers.local.json");

const providers = require("../providers");
const bridge = require("../bridge");

function t(label, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (cond ? "" : "  << " + (extra || "")));
  if (!cond) process.exitCode = 1;
}

const snap = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
const origReal = snap(REAL_LOCAL);
// bridge.start schedules timers; if a digest fired mid-test it would write
// this, so snapshot and restore it like test-config.js does.
const REAL_DIG = path.join(__dirname, "..", "digest-state.json");
const origDig = snap(REAL_DIG);

const sent = [];       // replies since the last reset() — for step assertions
const all = [];        // EVERY reply this run — the key-leak audit reads this
const fakeWa = {
  send: async (text) => { const s = String(text); sent.push(s); all.push(s); },
  sendFile: async () => {},
};
const last = () => sent[sent.length - 1] || "";
const reset = () => { sent.length = 0; };
const wait = () => new Promise((r) => setTimeout(r, 150));

const readTmp = () => { try { return JSON.parse(fs.readFileSync(TMP_FILE, "utf8")); } catch { return null; } };

function cleanup() {
  try { if (fs.existsSync(TMP_FILE)) fs.unlinkSync(TMP_FILE); } catch {}
  // the live file must be exactly as we found it (normally: absent)
  try {
    if (origReal == null) { if (fs.existsSync(REAL_LOCAL)) fs.unlinkSync(REAL_LOCAL); }
    else fs.writeFileSync(REAL_LOCAL, origReal);
  } catch {}
  try {
    if (origDig == null) { if (fs.existsSync(REAL_DIG)) fs.unlinkSync(REAL_DIG); }
    else fs.writeFileSync(REAL_DIG, origDig);
  } catch {}
}

(async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  cleanup();
  providers._setLocalFile(TMP_FILE);

  await bridge.start({ whatsapp: fakeWa, getState: () => null, onEvent: () => {} });

  // ---------- 1. the guard: what counts as the command ----------
  t("guard: bare 'provider'", bridge.isProviderCmd("provider"));
  t("guard: provider on <name>", bridge.isProviderCmd("provider on openrouter"));
  t("guard: provider use <name>", bridge.isProviderCmd("provider use groq"));
  t("guard: provider ollama off", bridge.isProviderCmd("provider ollama off"));
  t("guard: slash form", bridge.isProviderCmd("/provider list"));
  t("guard: one-token argument", bridge.isProviderCmd("provider wibble"));
  t("guard rejects: plural 'providers'", !bridge.isProviderCmd("providers"));
  t("guard rejects: prose 'provider is down…'",
    !bridge.isProviderCmd("provider is down what do I do"));
  t("guard rejects: mid-sentence", !bridge.isProviderCmd("the provider keeps failing"));

  // ---------- 2. list before the file exists ----------
  reset();
  await bridge.handleIncoming("provider");
  await wait();
  t("list shows tier 2 + tier 3 + tier 4",
    last().includes("TIER 2") && last().includes("Tier 3") && last().includes("Tier 4"),
    last().slice(0, 240));
  t("list flags the missing file", last().includes("doesn't exist yet"), last().slice(0, 300));
  t("list does NOT create the file", !fs.existsSync(TMP_FILE), TMP_FILE);

  // ---------- 3. first write seeds from the example ----------
  reset();
  await bridge.handleIncoming("provider on openrouter");
  await wait();
  const seeded = readTmp();
  const byName = (o, n) => o && o.providers.find((p) => (p.name || "").toLowerCase() === n);
  t("seed created the file", !!seeded && Array.isArray(seeded.providers),
    JSON.stringify(seeded && Object.keys(seeded)));
  t("seed notes it created the file", last().includes("created providers.local.json"),
    last().slice(0, 200));
  t("target enabled", !!(byName(seeded, "openrouter") && byName(seeded, "openrouter").enabled === true),
    JSON.stringify(seeded && seeded.providers));
  t("placeholder sibling forced OFF (groq keeps gsk_REPLACE_ME)",
    !!(byName(seeded, "groq") && byName(seeded, "groq").enabled === false),
    JSON.stringify(seeded && seeded.providers));
  t("seeded tier2 now loadable", providers.loadProviders().length >= 1,
    JSON.stringify(providers.loadProviders().map((p) => p.name)));

  // ---------- 4. off ----------
  reset();
  await bridge.handleIncoming("provider off openrouter");
  await wait();
  t("off writes enabled:false",
    readTmp().providers.find((p) => (p.name || "").toLowerCase() === "openrouter").enabled === false);
  t("off confirms in chat", last().includes("OFF"), last().slice(0, 160));
  t("off removes it from the ACTIVE tier",
    providers.loadProviders().every((p) => p.name !== "openrouter"),
    JSON.stringify(providers.loadProviders().map((p) => p.name)));

  // ---------- 5. use (reorder) ----------
  reset();
  await bridge.handleIncoming("provider use groq");
  await wait();
  t("use moves to position 1",
    readTmp().providers[0].name.toLowerCase() === "groq",
    JSON.stringify(readTmp().providers.map((p) => p.name)));
  t("use reports the move", last().includes("position 1") && last().includes("was 2"),
    last().slice(0, 200));

  // slash form: an identical message inside 10s would be deduped
  reset();
  await bridge.handleIncoming("/provider use groq");
  await wait();
  t("use on first is a no-op note", last().includes("already first"), last().slice(0, 200));

  // ---------- 6. order is what the router actually uses ----------
  reset();
  await bridge.handleIncoming("provider on groq");
  await wait();
  reset();
  await bridge.handleIncoming("provider on openrouter");
  await wait();
  const active = providers.loadProviders().map((p) => p.name);
  t("active order = file order (groq first)",
    active[0] === "groq" && active[1] === "openrouter", JSON.stringify(active));

  // ---------- 7. ollama (Tier 3), both word orders ----------
  reset();
  await bridge.handleIncoming("provider ollama off");
  await wait();
  t("ollama off written", readTmp().ollama && readTmp().ollama.enabled === false,
    JSON.stringify(readTmp().ollama));
  t("ollama off removes tier3", providers.loadOllama() === null,
    JSON.stringify(providers.loadOllama()));
  t("ollama off confirms tier 3", last().includes("Tier 3") && last().includes("OFF"),
    last().slice(0, 200));

  reset();
  await bridge.handleIncoming("provider off ollama");
  await wait();
  t("'provider off ollama' also works", readTmp().ollama.enabled === false);

  reset();
  await bridge.handleIncoming("provider on ollama");
  await wait();
  t("ollama back on", !!(providers.loadOllama() && providers.loadOllama().name === "ollama"));
  t("ollama model preserved", readTmp().ollama.model === providers.OLLAMA_MODEL,
    JSON.stringify(readTmp().ollama));

  // ---------- 8. errors and usage ----------
  reset();
  await bridge.handleIncoming("provider on banana");
  await wait();
  t("unknown name errors", last().includes("no provider named 'banana'"), last().slice(0, 220));
  t("unknown name does not write", !last().includes("→ ON"), last().slice(0, 220));

  reset();
  await bridge.handleIncoming("provider on");
  await wait();
  t("verb without a name -> usage", last().includes("usage: provider"), last().slice(0, 220));

  reset();
  await bridge.handleIncoming("provider wibble");
  await wait();
  t("unknown single token -> usage", last().includes("usage: provider"), last().slice(0, 220));

  reset();
  await bridge.handleIncoming("provider ollama maybe");
  await wait();
  t("bad ollama value -> usage", last().includes("usage: provider"), last().slice(0, 220));

  // ---------- 9. the Models tab's seed button: never clobbers keys ----------
  // seedLocal() is what "+ add from example" calls in the panel.
  const beforeSeed = snap(TMP_FILE);
  const s1 = providers.seedLocal();
  t("seed reports an existing file", s1 && s1.existed === true && s1.created === false,
    JSON.stringify(s1).slice(0, 160));
  t("seed leaves an existing file byte-identical", snap(TMP_FILE) === beforeSeed,
    "existing providers.local.json was rewritten");

  fs.unlinkSync(TMP_FILE);
  const s2 = providers.seedLocal();
  t("seed creates the file when it is absent", s2 && s2.created === true && fs.existsSync(TMP_FILE),
    JSON.stringify(s2).slice(0, 160));
  const seededObj = readTmp();
  const seededList = (seededObj && (seededObj.providers || seededObj.tier2)) || [];
  t("seeded entries exist and are placeholder keys left OFF",
    seededList.length > 0 && seededList.every((p) => p.enabled === false),
    JSON.stringify(seededList).slice(0, 200));
  t("panel list carries no apiKey field",
    !JSON.stringify(providers.listLocal()).includes("apiKey"));

  // ---------- 10. THE guarantee: no key ever reaches chat ----------
  // Audits every reply from every step above (not just the last one).
  const keyish = /sk-[A-Za-z0-9]{6,}|gsk_[A-Za-z0-9]{6,}|REPLACE_ME|"apiKey"/;
  // positive control: prove the audit would actually catch a leak, so the
  // check below can't pass just because the regex matches nothing.
  t("leak audit detects a planted key",
    keyish.test("my key is sk-or-v1-abcdef123456 and gsk_ABC123def456"),
    "regex matched no planted key — audit is vacuous");
  const leaks = all.filter((s) => keyish.test(s));
  t("no API key in ANY reply (" + all.length + " replies audited)", leaks.length === 0,
    (leaks[0] || "").slice(0, 200));

  // ---------- 11. the live file is untouched ----------
  t("real providers.local.json untouched", snap(REAL_LOCAL) === origReal,
    "orig=" + (origReal == null ? "absent" : origReal.length + "B"));

  bridge.stop();
  cleanup();
  console.log(process.exitCode ? "TEST FAILED" : "ALL PASS");
  process.exit(process.exitCode || 0);
})().catch((e) => { cleanup(); console.error("ERR", e && e.stack || e); process.exit(1); });
