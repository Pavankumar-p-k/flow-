/* Tier 2 - OpenAI-compatible cloud (paper Section II-B, injection (i)(iii)):
   - 200            -> answered at Tier 2, no lower tier touched
   - 402 quota      -> advances to Tier 3, FAILOVER logged with reason
   - 429 limit      -> advances too (at TIER level a quota error is terminal
                       for that endpoint, even though modelprobe's health
                       rule treats 429 as transient - different scope)
   - ENOTFOUND/net  -> advances, AND Tier 1's MODEL_CHAIN is NOT demoted
                       (the README "transport is never judged" rule must
                       survive the router existing)
   - everything dead-> Tier 4 offline reply, never throws
   - classify() unit checks
   No real network: fetch and config are both injected. */
const path = require("path");

const assistant = require("../assistant");   // for currentModel() - Tier 1 health
const providers = require("../providers");

function t(label, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (cond ? "" : "  <- " + (extra || "")));
  if (!cond) process.exitCode = 1;
}

const CFG = {
  providers: [
    { name: "fakecloud", baseURL: "http://tier2.test/v1", apiKey: "k", model: "m2" },
  ],
  ollama: { baseURL: "http://tier3.test/v1", apiKey: "o", model: "m3", enabled: true },
};

const logs = [];
let M2 = "ok";               // tier2 behaviour: ok | 402 | 429 | net | dead
let M3 = "ok";               // tier3 behaviour
let calls = [];

function ok(text) {
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }),
           text: async () => "" };
}
function http(code) {
  return { ok: false, status: code, json: async () => ({ error: "x" }), text: async () => "boom" };
}
function behav(mode, host) {
  if (mode === "net") throw new Error("getaddrinfo ENOTFOUND " + host);
  if (mode === "dead") throw new Error("connect ECONNREFUSED 127.0.0.1:9");
  if (mode === "402") return http(402);
  if (mode === "429") return http(429);
  return null;
}

async function fakeFetch(url, opts) {
  const u = String(url);
  const body = opts && opts.body ? JSON.parse(opts.body) : {};
  calls.push(u + " " + body.model);
  const is2 = u.includes("tier2.test");
  const is3 = u.includes("tier3.test");
  const r = behav(is2 ? M2 : is3 ? M3 : "ok", is2 ? "tier2.test" : "tier3.test");
  if (r) return r;
  if (is2) return ok("reply from tier2");
  if (is3) return ok("reply from tier3");
  return ok("reply from tier4");
}

providers._setLog((l) => logs.push(String(l)));
providers._setFetch(fakeFetch);
providers._setConfig(CFG);

(async () => {
  // --- classify() ---
  t("classify 402 = fail", providers.classify(402, null) === "fail");
  t("classify 429 = limit", providers.classify(429, null) === "limit");
  t("classify 200 = ok", providers.classify(200, null) === "ok");
  t("classify throw = net", providers.classify(0, new Error("x")) === "net");

  // --- (1) healthy Tier 2 ---
  M2 = "ok"; M3 = "ok"; calls = []; logs.length = 0;
  let r = await providers.route("hello");
  t("tier2 answers", r.tier === 2 && r.reply === "reply from tier2", JSON.stringify(r));
  t("tier2 only one call", calls.length === 1, calls.join(","));
  t("tier2 logged FAILOVER", logs.some((l) => l.includes("FAILOVER tier=2")), logs.join(" / "));

  // --- (2) quota 402 -> advance to Tier 3 ---
  M2 = "402"; M3 = "ok"; calls = []; logs.length = 0;
  r = await providers.route("hello");
  t("402 advances to tier3", r.tier === 3 && r.reply === "reply from tier3", JSON.stringify(r));
  t("402 reason names tier2", /tier2\/fakecloud/.test(r.reason || ""), r.reason);
  t("402 logged FAILOVER tier=3", logs.some((l) => l.includes("FAILOVER tier=3")), logs.join(" / "));

  // --- (3) 429 advances at tier level ---
  M2 = "429"; M3 = "ok"; calls = []; logs.length = 0;
  r = await providers.route("hello");
  t("429 advances to tier3", r.tier === 3, JSON.stringify(r));

  // --- (4) transport ENOTFOUND advances, Tier 1 NOT demoted ---
  const before = assistant.currentModel();
  M2 = "net"; M3 = "ok"; calls = []; logs.length = 0;
  r = await providers.route("hello");
  t("net advances to tier3", r.tier === 3, JSON.stringify(r));
  t("net classified in reason", /net/.test(r.reason || ""), r.reason);
  const after = assistant.currentModel();
  t("Tier 1 model NOT demoted by transport error",
    before.providerID === after.providerID && before.id === after.id,
    before.id + " -> " + after.id);

  // --- (5) everything dead -> Tier 4, never throws ---
  M2 = "dead"; M3 = "dead"; calls = []; logs.length = 0;
  r = await providers.route("what's the queue?", { state: () => ({ queue: "2 waiting, 1 running" }) });
  t("all dead lands on tier4", r.tier === 4, JSON.stringify(r));
  t("tier4 is substantive not an error", /2 waiting/i.test(r.reply) && /unreachable/i.test(r.reply), r.reply.slice(0, 80));
  t("tier4 logged FAILOVER tier=4", logs.some((l) => l.includes("FAILOVER tier=4")), logs.join(" / "));
  t("last() reports tier4", (providers.last() || {}).tier === 4);

  console.log(process.exitCode ? "TIER2 FAILURES" : "tier2 ok");
})().catch((e) => { console.log("THREW " + (e && e.stack || e)); process.exitCode = 1; });
