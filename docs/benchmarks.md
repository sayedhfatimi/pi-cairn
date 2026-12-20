# Live Verified Benchmarks (`pi v1.10.0`)

All measurements below were captured on **2026-12-20** against a real local `pi v1.10.0` (`@earendil-works/pi-coding-agent@1.10.0`) process running in RPC mode (`pi --mode rpc`) with **100% hermetic isolation** (fresh temporary `HOME`, `--agent-dir`, `--session-dir`, `--no-context-files`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-mcp`) and fresh per-run workspace nonces so provider prompt caches start strictly cold.

Token counts (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) and USD costs are summed directly from Pi's completed `AssistantMessage.usage` records emitted via `message_end`.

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

### Summary Results (8 Tasks, Cold Start, Nonce `pi-sprint-1797731537792`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-4-6`  |     833,268 |       194,127 |     **76.7%** |   $0.51243 |     $0.27206 |    **46.9%** |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     589,172 |       182,085 |     **69.1%** |   $0.12147 |     $0.07809 |    **35.7%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |   1,149,685 |       409,526 |     **64.4%** |   $0.08305 |     $0.08000 |     **3.7%** |              PASS / **PASS** |            **PASS** |

### Per-Task Input Token Scaling Curve (Benchmark B)

Notice how **stock** grows linearly with every completed module while **`pi-cairn` stays flat $O(1)$** per task — cutting Task 8 (`router.ts` integration) prompt volume by **59.7%–79.8%** across all three providers:

| Task           | Anthropic Stock |      Anthropic `cairn` | OpenAI Stock |         OpenAI `cairn` |  Gemini Stock |          Gemini `cairn` |
| -------------- | --------------: | ---------------------: | -----------: | ---------------------: | ------------: | ----------------------: |
| 1. `validator` |         +20,959 |                +24,859 |      +13,417 |                +16,109 |       +22,906 |                 +26,109 |
| 2. `pricing`   |         +46,407 |                +20,688 |      +31,755 |                +22,602 |       +53,878 |                 +92,911 |
| 3. `coupon`    |         +80,500 |                +20,847 |      +57,714 |                +17,114 |      +100,073 |                 +30,597 |
| 4. `tax`       |         +98,659 |                +18,571 |      +70,374 |                +17,802 |      +120,666 |                 +45,592 |
| 5. `ratelimit` |        +117,280 |                +27,780 |      +83,785 |                +18,857 |      +179,664 |                 +57,064 |
| 6. `webhook`   |        +135,740 |                +22,229 |      +96,628 |                +18,611 |      +201,623 |                 +32,861 |
| 7. `ledger`    |        +154,452 |                +23,004 |     +109,057 |                +24,902 |      +222,024 |                 +24,156 |
| 8. `router`    |    **+179,271** | **+36,149** _(-79.8%)_ | **+126,442** | **+46,088** _(-63.5%)_ |  **+248,851** | **+100,236** _(-59.7%)_ |
| **Total**      |     **833,268** |            **194,127** |  **589,172** |            **182,085** | **1,149,685** |             **409,526** |

### Why all three providers — including Gemini Flash-Lite — beat stock on USD cost

1. **Universal Zone 1 immutability:** `pi-cairn` never mutates Pi's leading `SystemMessage` (base system prompt + tool definitions). Across `/cairn close`, Zone 1 remains 100% cache-warm on Anthropic (`params.system[0]` + `tools[last]`), OpenAI (`developer[0]`), and Gemini (`systemInstruction`).
2. **Lean Pi base prompt (Amdahl's Law):** Because Pi ships with a compact ~2.6k-token Zone 1 floor (system prompt + 4 core tools: `read`, `bash`, `edit`, `write`), a much larger share of total input tokens belongs to the prunable working transcript rather than fixed harness overhead. Pruning closed-task file reads and test logs therefore crosses over into net USD savings early — even on Gemini Flash-Lite's $0.025/M cache-read floor (where `cairn` still saves **3.7%** over 8 warm tasks, and diverges sharply further on longer sessions or after a 5-minute cache TTL break).
3. **Zero-duplication `cairn_restore`:** Restores invoked through the `cairn_restore` tool keep their verbatim content strictly at the immutable `toolResult` turn position rather than duplicating it into the moving Zone 4 tail, preserving 100% prefix cache hits on subsequent turns.

### Cross-Harness Comparison (`pi-cairn` vs. `opencode-cairn`)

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

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |      Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ----------------: | -----: | --------------: |
| `anthropic/claude-sonnet-4-6`  |     379,843 |        96,665 |     **74.6%** |   $0.34259 |     $0.24322 |         **29.0%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |     223,914 |        94,947 |     **57.6%** |   $0.04778 |     $0.03749 |         **21.5%** |    6/6 |       partial\* |
| `google/gemini-3.5-flash-lite` |     187,809 |       100,801 |     **46.3%** |   $0.02430 |     $0.02790 | −14.8% _(+0.36¢)_ |    6/6 |        **PASS** |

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

# Optional flags: select specific models or save raw JSON telemetry
PI_CAIRN_LIVE_TEST=1 bun run live:sprint --models=anthropic/claude-sonnet-4-6 --out=/tmp/sprint.json
```
