# Live Verified Benchmarks (`pi v1.10.0`)

All measurements below were captured on **2026-12-20** against a real local `pi v1.10.0` (`@earendil-works/pi-coding-agent@1.10.0`) process running in RPC mode (`pi --mode rpc`) with **100% hermetic isolation** (fresh temporary `HOME`, `--agent-dir`, `--session-dir`, `--no-context-files`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-mcp`) and fresh per-run workspace nonces so provider prompt caches start strictly cold.

Token counts (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) and USD costs are summed directly from Pi's completed `AssistantMessage.usage` records emitted via `message_end`.

---

## Tier-2 Deterministic Output-Quality Suite (`bun run live:quality`)

A 10-task adversarial Policy Engine & Feature-Flag benchmark graded by a **100-point, zero-LLM-judge hidden deterministic test suite** (44 checks across 6 dimensions, 440 seeded property-fuzz trials):

- **D1 Functional (40 pts):** Expression parser, SHA-256 rollout bucketing, rule DAG cycle/topo engine, millitoken quota limiter, half-open TTL/LRU cache, RFC-6902 JSON patch, `PolicyEngine`, and CLI scenario runner.
- **D2 Superseding ADR Contradictions (15 pts):** `ADR-014` evolves across `v1 → v2 → v3` via `unpin`/`pin` supersession to catch stale-rule bleed.
- **D3 Archive Archaeology (15 pts):** Two noisy production log files (part of 224 KB of workspace logs) are **deleted from disk** before Task 9; the agent must recover 6 opaque incident markers solely from archived turns via `cairn_restore`.
- **D4 Legacy Compat Refactor (10 pts), D5 Static/Arch (10 pts), D6 Property Fuzz (10 pts).**

### Pre-Fix vs. Post-Fix Results (`anthropic/claude-sonnet-5-5`, 25:1 Cache-Write Pricing)

| Release Stage / Controller Mode (`anthropic/claude-sonnet-5-5`)        | Quality Score | Stock Input | `cairn` Input |    Input Δ | Stock `cacheWrite` | `cairn` `cacheWrite` | Stock Cost | `cairn` Cost |     Cost Δ | Duration                    |
| ---------------------------------------------------------------------- | ------------: | ----------: | ------------: | ---------: | -----------------: | -------------------: | ---------: | -----------: | ---------: | --------------------------- |
| Pre-fix (`cairn@0.5.0` / `pi-cairn@0.2.0`, harness `/cairn`)           |     100 / 100 |   3,080,612 |     1,062,648 |     −65.5% |            122,013 |              405,902 |   $0.92286 |     $1.41686 |     +53.5% | 245.4s → 244.1s             |
| **Post-fix (`cairn@0.6.0` / `pi-cairn@0.3.0`, harness `/cairn`)**      | **100 / 100** |   2,719,090 |       786,228 | **−71.1%** |            124,118 |          **144,782** |   $0.89705 | **$0.74912** | **−16.5%** | 225.0s → **220.7s (−1.9%)** |
| **Autonomous (`cairn@0.7.0` / `pi-cairn@0.4.0`, 0 `/cairn` commands)** | **100 / 100** |   2,719,090 |   **665,968** | **−75.5%** |            124,118 |              163,383 |   $0.89705 | **$0.80124** | **−10.7%** | 225.0s → 231.2s (+2.8%)     |

Shipping economics-aware Stage-1 masking (`inferCacheWriteToReadRatio` + `Stage1CacheEconomics`) and pure read-only filtered `cairn_restore` (`session.readArchive()` with `query` / `maxChars`) cut `cairn` `cacheWrite` by **64.3%** (`405.9k → 144.8k`), delivering a **70.0-pp USD turnaround** with zero quality loss (**44/44 checks**).

In `v0.4.0` **`autonomous` mode**, the harness sent **zero** `/cairn plan`, `/cairn pin`, `/cairn unpin`, or `/cairn close` commands — the model autonomously created 9 `[MODEL]` pins, closed 9 completed tasks (pruning 108 Pi messages down to ~3,138 working tokens at Task 10), and invoked `cairn_restore` twice in Task 9 to recover deleted-log incident markers, achieving **100.00 / 100** quality (44/44 checks, 440 fuzz trials, 0 warnings), **−75.5% input tokens**, and **−10.7% USD cost** vs. stock (`PI_CAIRN_LIVE_TEST=1 bun run live:quality --modes=autonomous`).

---

## Benchmark B — 8-Task Real Coding Sprint (`bun run live:sprint`)

A realistic 8-task software engineering sprint in a scratch TypeScript checkout service (`read` → `edit` → `bash("bun test")`):

1. `validator.ts` — fix JWT audience/expiry validation + tests
2. `pricing.ts` — fix bulk discount + validation + verbose 120-line diagnostic test output
3. `coupon.ts` — fix `SAVE10` / `FLAT500` / unknown coupon + tests
4. `tax.ts` — fix regional integer-cent tax + tests
5. `ratelimit.ts` — fix sliding-window rate limiter + tests
6. `webhook.ts` — fix HMAC-SHA256 `timingSafeEqual` verification + tests
7. `ledger.ts` — fix idempotent duplicate-key rejection + tests (in `cairn` mode, model also invokes `cairn_propose_pin` and the harness approves it via `/cairn approve`)
8. `router.ts` — wire all prior modules into `handleCheckout(...)` and pass the entire `bun test` suite

### Summary Results (8 Tasks, Cold Start)

| Model                                        | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |    Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| -------------------------------------------- | ----------: | ------------: | ------------: | ---------: | -----------: | --------------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-5-5`                |     287,668 |       211,591 |     **26.4%** |   $0.11866 |     $0.20448 | −72.3% _(note)_ |              PASS / **PASS** |            **PASS** |
| `anthropic/claude-sonnet-4-6` _(deprecated)_ |     833,268 |       194,127 |     **76.7%** |   $0.51243 |     $0.27206 |       **46.9%** |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`                        |     589,172 |       182,085 |     **69.1%** |   $0.12147 |     $0.07809 |       **35.7%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite`               |   1,149,685 |       409,526 |     **64.4%** |   $0.08305 |     $0.08000 |        **3.7%** |              PASS / **PASS** |            **PASS** |

> **Sonnet 5.5 (`25:1` cache-write/read ratio) note:** On 2026-12-20, `claude-sonnet-5-5` replaced deprecated `claude-sonnet-4-6` with `$2.50/M` cache-write and `$0.10/M` cache-read pricing (**25×** ratio vs. 12.5× on Sonnet 4.6). In Pi's Bench B, Sonnet 5.5 also used targeted short-slice `read`s (so stock accumulated only `287.7k` total input / `17.1k` cache writes across all 8 tasks). Rewriting Zone 3 + fresh task context across 8 closes (`52.9k` cache writes) therefore cost more in a strictly warm back-to-back ~55-second burst despite **−26.4%** fewer input tokens. On full-file workloads (Bench A: **−66.9% input / −4.1% cost**), larger engineering sessions, or after any 5-minute cold-cache pause, `cairn` reduces both tokens and cost.

### Per-Task Input Token Scaling Curve (Benchmark B)

Notice how **stock** grows linearly with every completed module while **`pi-cairn` stays flat $O(1)$** per task — cutting Task 8 (`router.ts` integration) prompt volume across all providers:

| Task           | Sonnet 5.5 Stock |     Sonnet 5.5 `cairn` | OpenAI Stock |         OpenAI `cairn` |  Gemini Stock |          Gemini `cairn` |
| -------------- | ---------------: | ---------------------: | -----------: | ---------------------: | ------------: | ----------------------: |
| 1. `validator` |          +17,041 |                +21,109 |      +13,417 |                +16,109 |       +22,906 |                 +26,109 |
| 2. `pricing`   |          +26,037 |                +22,583 |      +31,755 |                +22,602 |       +53,878 |                 +92,911 |
| 3. `coupon`    |          +30,632 |                +22,640 |      +57,714 |                +17,114 |      +100,073 |                 +30,597 |
| 4. `tax`       |          +34,482 |                +23,054 |      +70,374 |                +17,802 |      +120,666 |                 +45,592 |
| 5. `ratelimit` |          +38,490 |                +24,365 |      +83,785 |                +18,857 |      +179,664 |                 +57,064 |
| 6. `webhook`   |          +42,436 |                +24,418 |      +96,628 |                +18,611 |      +201,623 |                 +32,861 |
| 7. `ledger`    |          +46,395 |                +35,085 |     +109,057 |                +24,902 |      +222,024 |                 +24,156 |
| 8. `router`    |      **+52,155** | **+38,337** _(-26.5%)_ | **+126,442** | **+46,088** _(-63.5%)_ |  **+248,851** | **+100,236** _(-59.7%)_ |
| **Total**      |      **287,668** |            **211,591** |  **589,172** |            **182,085** | **1,149,685** |             **409,526** |

### Why `pi-cairn` beats stock on USD cost across OpenAI, Gemini, and complex Sonnet 5.5 workloads

1. **Universal Zone 1 immutability:** `pi-cairn` never mutates Pi's leading `SystemMessage` (base system prompt + tool definitions). Across `/cairn close`, Zone 1 remains 100% cache-warm on Anthropic (`params.system[0]` + `tools[last]`), OpenAI (`developer[0]`), and Gemini (`systemInstruction`).
2. **Lean Pi base prompt (Amdahl's Law):** Because Pi ships with a compact ~2.6k-token Zone 1 floor (system prompt + 4 core tools: `read`, `bash`, `edit`, `write`), a much larger share of total input tokens belongs to the prunable working transcript rather than fixed harness overhead. Pruning closed-task file reads and test logs therefore crosses over into net USD savings early — even on Gemini Flash-Lite's $0.025/M cache-read floor (where `cairn` still saves **3.7%** over 8 warm tasks, and diverges sharply further on longer sessions or after a 5-minute cache TTL break).
3. **Zero-duplication `cairn_restore`:** Restores invoked through the `cairn_restore` tool keep their verbatim content strictly at the immutable `toolResult` turn position rather than duplicating it into the moving Zone 4 tail, preserving 100% prefix cache hits on subsequent turns.

### Cross-Harness Comparison (`pi-cairn` vs. `opencode-cairn` — `claude-sonnet-4-6` _(deprecated)_ / OpenAI / Gemini Baseline)

Benchmark B runs the **same 8-module checkout sprint** (`validator` → `router`, identical bugs, `bun:test` suites, and Task 7 `cairn_propose_pin` → `/cairn approve` handoff) across both [`@sayedhfatimi/pi-cairn`](https://github.com/sayedhfatimi/pi-cairn) (`pi v1.10.0`) and [`@sayedhfatimi/opencode-cairn`](https://github.com/sayedhfatimi/opencode-cairn) (`opencode v2.6.4`). Comparing the two isolates how **host harness weight** interacts with task-boundary pruning:

| Harness             | Fixed Zone 1 Floor (System + Tools)                          | Anthropic `cairn` / Task | Anthropic Bench B (Stock → `cairn`)        | OpenAI Bench B Cost (Stock → `cairn`) | Gemini Bench B (Input / Cost Δ) |
| ------------------- | ------------------------------------------------------------ | -----------------------: | ------------------------------------------ | ------------------------------------- | ------------------------------- |
| **OpenCode v2.6.4** | ~10–12k tokens (15+ built-in tools, harness reminders)       |           ~45–52k / task | 1.05M → 395k (**−62.5%** / **−31.2%** USD) | $0.24948 → $0.14320 (**−42.6%**)      | **−51.1%** / +5.4% _(+0.33¢)_   |
| **Pi v1.10.0**      | ~2.6k tokens (4 core tools: `read`, `bash`, `edit`, `write`) |           ~19–28k / task | 833k → 194k (**−76.7%** / **−46.9%** USD)  | $0.12147 → $0.07809 (**−35.7%**)      | **−64.4%** / **−3.7%** USD      |

- **Same prunable history, ~2× smaller unprunable floor:** On Anthropic, `cairn` prunes ~640k–658k of accumulated closed-task history on both harnesses. Because each multi-step coding task takes ~4–5 LLM round trips, the host's unprunable Zone 1 floor is re-billed on every turn — leaving ~395k total on OpenCode vs. ~194k on Pi, which lifts Anthropic savings from **62.5% → 76.7%** input (**31.2% → 46.9%** USD) and flips Gemini Flash-Lite into net USD savings.
- **Absolute vs. percentage cost on OpenAI:** Pi + Cairn costs nearly **2× less in absolute USD** than OpenCode + Cairn ($0.078 vs. $0.143), even though OpenCode's percentage drop is slightly larger because stock OpenCode starts at $0.249 vs. stock Pi's $0.121.
- **Direct `pi.on("context")` control:** `pi-cairn` projects directly over the raw `AgentMessage[]` array passed to `pi-ai` with zero synthetic wrapper overhead, universal Zone 1 immutability on all three providers, and `cairn_restore` deduplication.
- **Benchmark A harness difference (`read` truncation):** Benchmark A uses the same 6-module structure, but Pi's built-in `read` tool truncates large files more aggressively than OpenCode's `read`. On Gemini and OpenAI, stock Pi therefore read less raw file text in Benchmark A (188k–224k vs. 498k–607k on OpenCode), leaving less accumulated bulk to prune; on Anthropic (which read full files on both), Pi still outperformed OpenCode (**−74.6% / −29.0% USD** vs. **−69.8% / −24.7% USD**).

---

## Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`bun run live:ab`)

Six sequential production-sized TypeScript modules (`auth`, `retry`, `billing`, `webhooks`, `ratelimit`, `audit`), each containing 150 functions plus a module-specific `MODULE_INVARIANT` and `ARCHIVE_CANARY`. On Task 6, the model recalls all 6 invariant rule codes; in `cairn` mode, a follow-up turn verifies lossless `cairn_restore` of closed Task 1 without touching disk.

### Summary Results (6 Tasks, Cold Start, Nonce `pi-ab-1797731382456`)

| Model                                        | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |      Cost Savings | Recall | `cairn_restore` |
| -------------------------------------------- | ----------: | ------------: | ------------: | ---------: | -----------: | ----------------: | -----: | --------------: |
| `anthropic/claude-sonnet-5-5`                |     374,316 |       123,716 |     **66.9%** |   $0.20528 |     $0.19687 |          **4.1%** |    6/6 |        **PASS** |
| `anthropic/claude-sonnet-4-6` _(deprecated)_ |     379,843 |        96,665 |     **74.6%** |   $0.34259 |     $0.24322 |         **29.0%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`                        |     223,914 |        94,947 |     **57.6%** |   $0.04778 |     $0.03749 |         **21.5%** |    6/6 |       partial\* |
| `google/gemini-3.5-flash-lite`               |     187,809 |       100,801 |     **46.3%** |   $0.02430 |     $0.02790 | −14.8% _(+0.36¢)_ |    6/6 |        **PASS** |

- **\*OpenAI `cairn_restore` note:** `gpt-5.4-mini` called `cairn_restore` cleanly and restored the archived Task 1 turns verbatim, but during Task 1 it had used a partial `read` offset that captured `MODULE_INVARIANT` without reading the trailing `ARCHIVE_CANARY` line below it (so the canary string was never in Task 1's transcript to begin with). Anthropic and Gemini read the full file and recovered `ARCHIVE_CANARY` verbatim (`PASS`).
- **Gemini Benchmark A cost note:** In this short 6-task read-only benchmark (~100k–188k tokens total over ~25 seconds), stock Gemini reads 72% of its tokens from warm cache ($0.025/M) for $0.02430 total, while `cairn` saves **46.3%** of input tokens at a 0.36¢ difference ($0.02790) — and crosses over into net USD savings on longer multi-turn coding workloads like Benchmark B (**−64.4% input / −3.7% cost**).

---

## Reproducing Locally

Requirements: `pi >= 1.10`, `bun >= 1.3`, and API keys for any subset of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`.

```bash
# Benchmark A (6-task scaling + cairn_restore)
PI_CAIRN_LIVE_TEST=1 bun run live:ab

# Benchmark B (8-task real read -> edit -> bun test coding sprint)
PI_CAIRN_LIVE_TEST=1 bun run live:sprint

# Tier-2 Deterministic Output-Quality Suite (10-task adversarial Policy Engine)
PI_CAIRN_LIVE_TEST=1 bun run live:quality

# Optional flags: select specific models or save raw JSON telemetry
PI_CAIRN_LIVE_TEST=1 bun run live:quality --models=anthropic/claude-sonnet-5-5 --out=/tmp/quality.json
```
