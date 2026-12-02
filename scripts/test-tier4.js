/* Tier 4 - deterministic offline responder (paper Section II-B, injection (iii)):
   - route() with every model tier disabled makes ZERO fetch calls
   - with fs.readFileSync patched to THROW, Tier 4 still answers
     (offlineReply is pure: it reads the state object it is handed, nothing else)
   - a state provider that throws does not break the router
   - hostile/broken state objects cannot make Tier 4 throw
   - no state at all still yields a usable answer, not an error object */
const fs = require("fs");
const providers = require("../providers");

function t(label, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + label + (cond ? "" : "  <- " + (extra || "")));
  if (!cond) process.exitCode = 1;
}

const NO_TIERS = { providers: [], ollama: { enabled: false } };

let fetches = 0;
const countingFetch = async () => { fetches++; throw new Error("network must not be touched"); };

const realRead = fs.readFileSync;

(async () => {
  providers._setConfig(NO_TIERS);
  providers._setFetch(countingFetch);

  // --- (1) pure function: no state, no fs, no network ---
  fetches = 0;
  fs.readFileSync = () => { throw new Error("Tier 4 must not read the filesystem"); };
  let reply = null, threw = "";
  try {
    const r = await providers.route("what's happening?");
    reply = r.reply;
    t("route returns tier 4", r.tier === 4, JSON.stringify(r));
  } catch (e) { threw = String(e && e.message || e); }
  fs.readFileSync = realRead;

  t("Tier 4 did not throw with fs blocked", threw === "", threw);
  t("Tier 4 made zero fetch calls", fetches === 0, String(fetches));
  t("Tier 4 with no state is still usable",
    typeof reply === "string" && /unreachable/i.test(reply), String(reply).slice(0, 90));
  t("Tier 4 with no state is not an error object",
    !/^\s*\{/.test(reply || "") && !/undefined/.test(reply || ""), String(reply).slice(0, 90));

  // --- (2) state is passed through verbatim ---
  const r2 = await providers.route("q", {
    state: () => ({
      queue: "3 waiting, 1 running",
      weather: "28C clear in Visakhapatnam",
      digest: "last digest Tue 06:18",
      repos: "flow-: 2 open issues",
      watchdog: "last run 42s ago",
      model: "chain: mimo -> deepseek -> hy4",
    }),
  });
  t("queue state appears", /3 waiting, 1 running/.test(r2.reply), r2.reply.slice(0, 120));
  t("weather cache appears", /28C clear/.test(r2.reply));
  t("digest appears", /last digest Tue 06:18/.test(r2.reply));
  t("repos appear", /2 open issues/.test(r2.reply));
  t("watchdog appears", /last run 42s ago/.test(r2.reply));
  t("model chain appears", /mimo -> deepseek -> hy4/.test(r2.reply));
  t("tier is 4", r2.tier === 4);

  // --- (3) a state provider that throws is survivable ---
  const r3 = await providers.route("q", { state: () => { throw new Error("state exploded"); } });
  t("throwing state provider does not break route", r3.tier === 4 && !!r3.reply,
    JSON.stringify(r3).slice(0, 120));
  t("still a usable answer", /unreachable/i.test(r3.reply), r3.reply.slice(0, 90));

  // --- (4) hostile state shapes ---
  const hostile = [
    null, undefined, 42, "just a string", [], { queue: null, weather: undefined },
    { get queue() { throw new Error("getter boom"); } },
    { queue: { toString() { throw new Error("toString boom"); } } },
  ];
  let bad = null;
  for (const h of hostile) {
    try {
      const out = providers.offlineReply(h);
      if (typeof out !== "string" || !out.trim()) { bad = "non-string for " + JSON.stringify(h); break; }
    } catch (e) { bad = (e && e.message) + " for " + JSON.stringify(h); break; }
  }
  t("offlineReply survives every hostile state", bad === null, bad);

  // --- (5) empty state object ---
  const r5 = providers.offlineReply({});
  t("empty state still answers", typeof r5 === "string" && r5.length > 20, r5);

  console.log(process.exitCode ? "TIER4 FAILURES" : "tier4 ok");
})().catch((e) => {
  fs.readFileSync = realRead;
  console.log("THREW " + (e && e.stack || e));
  process.exitCode = 1;
});
