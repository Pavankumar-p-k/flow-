/* Tier 3 - local Ollama runtime (paper Section II-B):
   - live completion against 127.0.0.1:11434 answers at Tier 3
   - a dead Ollama port skips straight to Tier 4 WITHOUT hanging
     (per-tier timeout is what keeps the one-at-a-time queue moving)
   - Tier 2 configured but refused -> still reaches Tier 3
   - ollama.enabled=false removes Tier 3 from the chain entirely
   The live probe needs a real model; skip it loudly if Ollama is down. */
const providers = require("../providers");

function t(label, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (cond ? "" : "  <- " + (extra || "")));
  if (!cond) process.exitCode = 1;
}

const logs = [];
providers._setLog((l) => logs.push(String(l)));

const ok = (text) => ({
  ok: true, status: 200,
  json: async () => ({ choices: [{ message: { content: text } }] }),
  text: async () => "",
});
const refuse = (msg) => async () => { throw new Error(msg); };

(async () => {
  // --- (1) live Ollama: Tier 3 answers for real ---
  providers._setConfig({
    providers: [],                                   // no Tier 2 -> straight to Ollama
    ollama: { baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama",
              model: providers.OLLAMA_MODEL, enabled: true },
  });
  providers._setFetch(null);                          // real fetch
  const t0 = Date.now();
  let r = null, liveErr = "";
  try {
    r = await providers.route("Reply with the single word OK.", { maxTokens: 8, timeoutMs: 60000 });
  } catch (e) { liveErr = String(e && e.message || e); }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  if (r && r.tier === 3 && r.reply) {
    t("live ollama answers at tier 3", true);
    console.log("  (" + secs + "s) " + r.reply.replace(/\s+/g, " ").slice(0, 60));
    t("live reply is non-empty text", r.reply.trim().length > 0);
    t("live FAILOVER logged", logs.some((l) => l.includes("FAILOVER tier=3")), logs.join(" / "));
  } else {
    // Ollama genuinely down - report, don't fake a pass.
    t("live ollama answers at tier 3 (OLLAMA DOWN: " + (liveErr || JSON.stringify(r)) + ")", false);
  }

  // --- (2) dead port skips to Tier 4 quickly ---
  providers._setConfig({
    providers: [],
    ollama: { baseURL: "http://127.0.0.1:9/v1", apiKey: "x", model: "nope", enabled: true },
  });
  providers._setFetch(refuse("connect ECONNREFUSED 127.0.0.1:9"));
  logs.length = 0;
  const t1 = Date.now();
  r = await providers.route("anything", { state: () => ({ queue: "idle" }) });
  const took = Date.now() - t1;
  t("dead ollama lands on tier4", r.tier === 4, JSON.stringify(r));
  t("dead ollama does not hang", took < 5000, took + "ms");
  t("dead ollama reply is substantive", /idle/i.test(r.reply), r.reply.slice(0, 60));
  t("dead ollama logged FAILOVER tier=4", logs.some((l) => l.includes("FAILOVER tier=4")), logs.join(" / "));

  // --- (3) Tier 2 refused, Tier 3 healthy -> tier3 ---
  providers._setConfig({
    providers: [{ name: "c2", baseURL: "http://tier2.test/v1", apiKey: "k", model: "m2" }],
    ollama: { baseURL: "http://tier3.test/v1", apiKey: "o", model: "m3", enabled: true },
  });
  providers._setFetch(async (u) => {
    const s = String(u);
    if (s.includes("tier2.test")) throw new Error("getaddrinfo ENOTFOUND tier2.test");
    if (s.includes("tier3.test")) return ok("from local tier3");
    return ok("from offline");
  });
  r = await providers.route("hi");
  t("tier2 net failure -> tier3", r.tier === 3 && r.reply === "from local tier3", JSON.stringify(r));
  t("reason records tier2 failure", /tier2\/c2/.test(r.reason || ""), r.reason);

  // --- (4) ollama disabled removes Tier 3 ---
  providers._setConfig({
    providers: [{ name: "c2", baseURL: "http://tier2.test/v1", apiKey: "k", model: "m2" }],
    ollama: { enabled: false },
  });
  providers._setFetch(refuse("connect ECONNREFUSED"));
  r = await providers.route("hi");
  t("ollama disabled -> straight to tier4", r.tier === 4, JSON.stringify(r));
  t("disabled ollama not attempted", !/tier3|ollama/.test(r.reason || "none"), r.reason);

  console.log(process.exitCode ? "TIER3 FAILURES" : "tier3 ok");
})().catch((e) => { console.log("THREW " + (e && e.stack || e)); process.exitCode = 1; });
