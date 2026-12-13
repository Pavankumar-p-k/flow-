# How the four-tier chain compares

> **Scope and honesty note.** Every number below was measured on the machine this
> project runs on (Windows, Ollama at `127.0.0.1:11434`) on **2026-12-13**, using the
> project's own `providers.js` — not copied from a vendor page. Tier 2 is marked
> **not measured** because no cloud API key is configured here, so quoting a cloud
> latency would be a guess. This document makes **no claim** about which model is
> "smarter"; it compares *availability, safety and failure behaviour*, which are the
> properties a personal assistant actually lives or dies on.

## The chain

```
Tier 1  OpenCode session   agent: tools, files, actions (permission-gated)
                            └─ own 3-model chain: mimo-v2.6-flash-free
                               → deepseek-v4.1-flash-free → hy4-flash-free
Tier 2  OpenAI-compatible  cloud endpoints listed in providers.local.json
Tier 3  Local Ollama       127.0.0.1:11434, quantized on-device models
Tier 4  Deterministic      offline reply from cached queue/digest/watchdog state
```

**Fallback happens at two independent levels**, which is the part most single-model
setups miss:

1. **Model-level, inside Tier 1.** The session chain walks `mimo-v2.6-flash-free` →
   `deepseek-v4.1-flash-free` → `hy4-flash-free`, advancing on
   `HTTP 402/403/404/429`, `free usage`, `quota`, `credit`, `model … not … found`
   or `no … models`, and logging
   `model fallback: <reason> -> <provider>/<id>`.
2. **Tier-level, across the four tiers.** If the whole session tier is unreachable,
   the router walks Tier 2 → Tier 3 → Tier 4 with per-tier timeouts.

So a quota wall on one model is not an outage: it is a logged, expected hop — and if
every model and every cloud endpoint is gone, Tier 4 still answers.

| | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
|---|---|---|---|---|
| **Runs on** | hosted OpenCode session | any OpenAI-compatible cloud API | your own PC | your own PC |
| **Needs network** | yes | yes | **no** | **no** |
| **Needs an API key** | session auth | yes | no — dummy literal | no |
| **Can act** (files, tools, actions) | **yes** — permission-gated | no — text only | no — text only | no — text only |
| **Timeout** | session-managed | 20 000 ms | 45 000 ms | none — it cannot block |
| **Failure mode** | session drops | quota / refusal / transport | model not loaded | none — always answers |

The load-bearing rule: **Tiers 2–4 are text-only.** They never return an action, a
file, or a continue block, so a fallback model physically cannot launch a program or
push a file past the permission gate. Only Tier 1 can do that, and Tier 1 is the
permission-gated agent. That is a structural guarantee, not a prompt instruction.

## Measured latency

Measured by calling `providers.route()` and `providers.offlineReply()` directly.

| Path | Result | How measured |
|---|---|---|
| **Tier 4** — `offlineReply()` | **0 ms** avg, 0 ms max | 50 consecutive runs, pure function |
| **Tier 4** — through `route()` | **2 ms** avg | 3 runs (includes reading config files) |
| **Tier 3** — Ollama warm | **72–81 ms** | `qwen2.5-coder:3b`, 2nd and 3rd runs |
| **Tier 3** — Ollama cold | **7 958 ms** | first run, model load from disk |
| **Tier 3** — latest live run | **301 ms** | `route()` with no `providers.local.json` |
| **Tier 2** | **not measured** | no API key configured on this machine |

Two things worth reading twice:

- **Tier 4 is 0 ms because it does no I/O.** It reads already-cached state and
  formats a string. It cannot hang, and it cannot fail.
- **Tier 3's cold start is ~100× its warm cost.** That is why the chain treats a
  slow tier as a *failure to advance past*, not as a hang: the router has a 45 s
  budget and moves on.

## Against a single-model / single-provider setup

This is the comparison that matters. A single-model assistant answers from exactly
one place; when that place is unreachable, so is the answer.

| Property | Single model / single provider | This project |
|---|---|---|
| Cloud quota exhausted | request fails | drops to local Ollama |
| No network at all | dead | Tier 3 + Tier 4 both answer |
| No API key configured | dead | Tier 1 / 3 / 4 still answer |
| Model not loaded locally | dead | falls through to Tier 4 |
| Fallback can act on your files | depends on the model | **impossible** — Tiers 2–4 are text-only |
| API keys visible to the UI | often in a tracked config | gitignored file, **never returned over IPC** |
| Keys echoed into replies | a real risk | **never** — 43 assertions audit every reply |
| Change provider | restart the app | **no restart** — file re-read per request |
| Which tier actually answered | usually opaque | `FAILOVER tier=N … after: <reason>` logged |
| Offline behaviour | error string | substantive reply from cached state |

## Why the "best" claim is narrow — and defensible

"Best" here does **not** mean "highest benchmark score." It means the reply keeps
arriving, and the dangerous tier stays dangerous-free:

1. **Availability is layered, not lucky.** Four independent places to get an answer,
   in a fixed order, each with its own timeout.
2. **The dangerous capability is quarantined.** Acting on your machine is confined to
   the one tier that is permission-gated. Falling back *reduces* capability instead of
   quietly expanding it.
3. **Keys never leave the file that holds them.** `prov-list` returns only
   `name` / `model` / `enabled` / `position` — no `apiKey` field exists in the payload.
4. **Failure is legible.** Every failover writes `FAILOVER tier=N provider=… ms=…
   after: <reason>`, so a bad night is diagnosable instead of mysterious.

## The actual models in play

**Tier 1 — session chain** (`assistant.js`, three models, walked in order):

| # | Model | Advances when it hits |
|---|---|---|
| 1 | `opencode/mimo-v2.6-flash-free` | 402 / 403 / 404 / 429, `free usage`, `quota`, `credit`, `model … not … found`, `no … models` |
| 2 | `opencode/deepseek-v4.1-flash-free` | same |
| 3 | `opencode/hy4-flash-free` | same — floor, no further hop |

**Tier 3 — local lineup**, pulled live from this machine's Ollama registry:

| Model | Notes |
|---|---|
| `qwen2.5-coder:3b` | **default** — the configured Tier 3 model |
| `glm4:9b` | available; hangs on this box (see below) |
| `glm4:opt` | available; same caveat |
| `llava:7b` | available (vision) |
| `nomic-embed-text` | available (embeddings) |

> `glm4:*` models hang on this hardware, so `qwen2.5-coder:3b` is the default. Swapping
> is a one-line change in `providers.local.json` — no restart.

**Tier 2 — cloud**, seeded from the example and both **off** until you add real keys:
`openrouter` (`deepseek/deepseek-chat`) and `groq` (`llama-3.1-8b-instant`). Any
OpenAI-compatible endpoint can be added; order in the file is priority order.

## Evidence

The claims above are backed by the suite, not by prose:

| Test file | What it proves |
|---|---|
| `test-tier2.js` | `402 → fail` and `429 → limit` classification, exactly **one** call per tier, `FAILOVER tier=2` logged, `402` advances to Tier 3 |
| `test-tier3.js` | live Ollama answers at Tier 3; with Ollama **dead**, lands on Tier 4 in **< 5 000 ms** with a substantive reply |
| `test-tier4.js` | Tier 4 with **`fs` blocked** does not throw, made **zero fetch calls**, and still answers with no state at all |
| `test-provider-cmd.js` | 43 assertions, including a **planted-key positive control** proving the audit is not vacuous, and that no API key appears in any reply |

Suite status: **30 test files** (31 on disk, `test-continue` excluded) —
`29 PASS / 1 FLAKE / 0 REAL-FAIL`.

## What this document does not claim

Stated plainly so nobody has to guess:

- **No cross-vendor model benchmark.** No MMLU, no GPQA, no arena ranking — none were
  run, so none are asserted.
- **No Tier 2 latency figure.** No API key here, therefore no measurement.
- **No comparison against other notch/dashboard tools.** Their feature sets were not
  verified, so no matrix is drawn.
- **No uptime SLA.** The 0 ms and 2 ms Tier 4 figures are local measurements, not
  guarantees.

---

Back to [README](../README.md).
