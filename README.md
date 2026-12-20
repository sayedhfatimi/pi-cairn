# pi-cairn

> Official Pi coding agent extension bringing [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn)'s 4-zone KV-cache-aware context pruning, task boundaries, branch-native Pins/Lessons, and lossless archive restoration to [Pi](https://pi.dev) (`pi >= 1.10`).

[![npm](https://img.shields.io/npm/v/@sayedhfatimi/pi-cairn?logo=npm&color=cb3837)](https://www.npmjs.com/package/@sayedhfatimi/pi-cairn)
[![CI](https://github.com/sayedhfatimi/pi-cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/sayedhfatimi/pi-cairn/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

## Install

Install directly from npm using Pi's package manager (`pi >= 1.10`):

```bash
pi install npm:@sayedhfatimi/pi-cairn
```

Try it for a single session without installing permanently:

```bash
pi -e npm:@sayedhfatimi/pi-cairn
```

For local development against a checkout:

```bash
pi -e /absolute/path/to/pi-cairn/src/index.ts
```

Optional configuration lives in `~/.pi/agent/cairn.json` (global) or `.pi/cairn.json` (project-local, loaded only when the project is trusted):

```json
{
  "approvalMode": "strict",
  "coldCacheMode": "advisory",
  "autoMask": true,
  "showStatus": true
}
```

## Quickstart

`pi-cairn` fits two distinct workflows cleanly — casual interactive coding in Pi's TUI where you barely touch slash commands, and structured orchestrated pipelines where a parent agent drives Pi worker subsessions over RPC with surgical precision.

### 1. Everyday Interactive Coding (For Humans)

You don't need to write upfront sprint plans or memorize commands. Just chat and code normally — `cairn` stays invisible until you tell it a task is done (and Pi's TUI gives you tab completion for `/cairn` and a compact footer HUD once active):

```text
# 1. Start working normally (read, edit, bash). No /cairn setup required.

# 2. When you finish a piece of work and are about to move on to the next thing, close it:
/cairn close Fixed JWT validation and got validator tests passing

# 3. Want the agent to remember an exact contract before you close? Let it do the typing:
> Propose a pin with the validateToken signature and error codes we settled on.
/cairn approve prop-...
# (Or jot a quick plain-English note yourself: /cairn pin JWT aud must stay "checkout-api")

# 4. Keep chatting on the next task. Zone 4 is now clean, pinned decisions stay in Zone 3,
#    and your Pi session JSONL history & scrollback stay 100% untouched. Need an old detail back? Just ask:
> Check the archive from the JWT task for that exact error constant name.
```

If you hit a debugging dead end, run `/cairn abandon <why>` to drop the noisy trail without polluting the next attempt. Because `cairn` state is stored directly on Pi's session tree, `/fork`, `/clone`, `/tree`, and `/resume` keep branch-isolated `cairn` state automatically.

### 2. Automated & Orchestrated Workflows (Multi-Agent / Pi RPC Subsessions)

Because `/cairn` commands are deterministic, zero-LLM-cost (`disposition: "handled"` over `pi --mode rpc`), and isolated per Pi session branch, an **orchestrating agent, harness, or CI runner** managing worker sessions or nested subsessions over `pi --mode rpc` can manage a worker's context window with precision:

```text
/cairn plan Checkout service refactor: (1) validator, (2) pricing, (3) ledger, (4) router
# ... worker subsession runs Task 1 (reads, edits, runs tests, calls cairn_propose_pin) ...
/cairn inspect
/cairn approve prop-...     # or inject exact contracts directly with /cairn pin ...
/cairn close Task 1: validator fixed and tests passing
# ... Task 2 runs on the same warm session with an empty Zone 4 and approved contracts in Zone 3 ...
```

In `strict` mode (the default), worker subagents can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, while the orchestrator remains the sole authority that approves or prunes between subtasks — keeping Zone 1 KV-cache warm across tasks without spawning cold sessions or paying LLM summarization costs.

Read the full **[User Guide & Configuration Reference (docs/usage.md)](docs/usage.md)** for both workflows in depth, the complete `/cairn` command & model-tool reference, `cairn.json` options, and provider notes.

## How It Works

`pi-cairn` hooks cleanly into Pi's first-class Extension API without mutating Pi's persisted session transcript:

- **Branch-native persistence (`pi.appendEntry` + `ctx.sessionManager.getBranch()`):** Every `cairn` event and boundary cursor is persisted as an invisible custom entry directly on Pi's JSONL session tree — zero sidecar files, and native support for `/resume`, `/reload`, `/fork`, `/clone`, `/tree`, and `--no-session`.
- **Universal Zone 1 cache-warmth (`pi.on("context")`):** Pi's leading `SystemMessage` (Zone 1: base system prompt + tool definitions) stays **100% immutable across `/cairn close`** on Anthropic, OpenAI, and Gemini alike. Zones 2–3 (Living Plan + Consolidated Survivors) are placed cleanly at the top of the active conversation, closed-task turns are pruned at atomic `toolCall`/`toolResult` boundaries (zero LLM summarization), oversized older `toolResult`s undergo deterministic Stage-1 batch masking with restorable `ArchiveRef` placeholders, and sessions not using `cairn` pass through untouched (zero-harm baseline).
- **Native Pi UX:** `/cairn` slash command with TUI tab autocomplete (`getArgumentCompletions`), compact footer HUD (`ctx.ui.setStatus("cairn", ...)`), 5 model-callable tools (`cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, `cairn_restore`), and `session_before_compact` / `session_compact` coordination.

## Live Verified Benchmarks (`pi v1.10.0`)

Measured end-to-end on 2026-12-20 across **Anthropic (`claude-sonnet-4-6`), OpenAI (`gpt-5.4-mini`), and Google Gemini (`gemini-3.5-flash-lite`)** driving a real isolated local `pi v1.10.0` RPC process (`--agent-dir`, `--session-dir`, `--no-context-files`, 100% cold start per run with fresh workspace nonces). See [docs/benchmarks.md](docs/benchmarks.md) for per-task curves, reproduction commands, and methodology notes.

### Benchmark B — 8-Task Real Coding Sprint (`read` → `edit` → `bun test`, `bun run live:sprint`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost | Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | -----------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-4-6`  |     833,268 |       194,127 |     **76.7%** |   $0.51243 |     $0.27206 |    **46.9%** |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     589,172 |       182,085 |     **69.1%** |   $0.12147 |     $0.07809 |    **35.7%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |   1,149,685 |       409,526 |     **64.4%** |   $0.08305 |     $0.08000 |     **3.7%** |              PASS / **PASS** |            **PASS** |

Because Pi's Zone 1 base prompt + 4 core tools is only ~2.6k tokens and `pi.on("context")` keeps Zone 1 100% immutable across all three providers, a larger fraction of every request is prunable working history — yielding stronger percentage savings and lower absolute cost than heavier harnesses on the exact same 8-task sprint (see [Cross-Harness Comparison in docs/benchmarks.md](docs/benchmarks.md#cross-harness-comparison-pi-cairn-vs-opencode-cairn)).

### Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`bun run live:ab`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |      Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ----------------: | -----: | --------------: |
| `anthropic/claude-sonnet-4-6`  |     379,843 |        96,665 |     **74.6%** |   $0.34259 |     $0.24322 |         **29.0%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |     223,914 |        94,947 |     **57.6%** |   $0.04778 |     $0.03749 |         **21.5%** |    6/6 |       partial\* |
| `google/gemini-3.5-flash-lite` |     187,809 |       100,801 |     **46.3%** |   $0.02430 |     $0.02790 | −14.8% _(+0.36¢)_ |    6/6 |        **PASS** |

_\*On OpenAI Benchmark A, `gpt-5.4-mini` invoked `cairn_restore` cleanly and restored Task 1 verbatim; the `ARCHIVE_CANARY` token was omitted only because `gpt-5.4-mini` used a partial `read` slice on Task 1 that stopped before that line. See [docs/benchmarks.md](docs/benchmarks.md) for details._

## Development

```bash
bun install
bun run check                               # Biome + strict tsc + bun test
PI_CAIRN_LIVE_TEST=1 bun run live:ab        # 6-task multi-provider scaling benchmark
PI_CAIRN_LIVE_TEST=1 bun run live:sprint    # 8-task real read/edit/test sprint benchmark
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
