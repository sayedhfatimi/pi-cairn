# pi-cairn

> Official Pi coding agent extension bringing [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn)'s 4-zone KV-cache-aware context pruning, task boundaries, branch-native Pins/Lessons, and lossless archive restoration to [Pi](https://pi.dev) (`pi >= 1.10`).

[![npm](https://img.shields.io/npm/v/@sayedhfatimi/pi-cairn?logo=npm&color=cb3837)](https://www.npmjs.com/package/@sayedhfatimi/pi-cairn)
[![CI](https://github.com/sayedhfatimi/pi-cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/sayedhfatimi/pi-cairn/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

## Why `cairn` Instead of Blanket Auto-Compaction

Blanket auto-compaction (such as summarizing an entire session into one recap around 400K / ~367K tokens) waits until your context window is huge, then replaces it with a single lossy summary with no designed way back to dropped details. `pi-cairn` keeps your Pi JSONL session tree 100% intact while giving the model a small, reversible way to manage its own view at task boundaries:

- **Record vs. View — with designed access back:** Nothing is deleted from your Pi session history or scrollback. When finished phases are pruned from outbound prompts, the model gets a designed, read-only filtered retrieval tool (`cairn_restore`) to pull exact error codes, contracts, or tool outputs back on demand.
- **Flat per-request windows instead of a 367K sawtooth:** Out of the box (`controllerMode: "autonomous"`), the model pins settled facts (`cairn_pin`), tidies rolling `[MODEL]` pins (`cairn_supersede_pin` / `cairn_unpin`), and prunes finished phases losslessly (`cairn_close_task`) when Zone 4 hits `budget.zone4NudgeThreshold` (default `36,000` tokens, or 75% of `compactionThreshold`; set `0` to disable) — keeping per-request prompts short, clean, and KV-cache-warm with zero LLM summarization.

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
  "controllerMode": "autonomous",
  "coldCacheMode": "advisory",
  "autoMask": true,
  "showStatus": true,
  "budget": {
    "compactionThreshold": 48000,
    "zone4NudgeThreshold": 36000
  }
}
```

## Quickstart

`pi-cairn` works with **zero setup** in its default autonomous mode, while still giving you explicit manual control in Pi's TUI or orchestrator-grade precision over `pi --mode rpc` whenever you want it.

### 1. Zero-Config Autonomous Mode (Default)

Install the package and code normally — no `/cairn` commands or upfront plans required:

```text
# 1. Start working normally (read, edit, bash). Pi's footer HUD activates automatically.
# 2. As Zone 4 active working tokens reach budget.zone4NudgeThreshold (default 36,000 = 75% of
#    compactionThreshold; set 0 to disable), cairn injects a KV-cache-safe in-loop nudge.
# 3. At task or sub-phase boundaries, the model pins settled facts (cairn_pin), supersedes
#    stale rolling [MODEL] pins (cairn_supersede_pin), and prunes finished phases losslessly
#    (cairn_close_task) with zero LLM summarization.
# 4. Need a dropped detail back later? Just ask — the model pulls it via cairn_restore.
```

Model-authored pins and stubs are clearly tagged `[MODEL]`, and core `cairn` strictly forbids autonomous tools from unpinning or superseding human-authored Pins. Because `cairn` state is stored directly on Pi's session tree, `/fork`, `/clone`, `/tree`, and `/resume` preserve branch-isolated state automatically. Switch to strict manual control anytime with `/cairn controller human`.

### 2. Manual Interactive Control (`/cairn controller human`)

Prefer to own every task boundary and pin yourself (with zero extra Zone 1 controller tool schemas)? Set `"controllerMode": "human"` in `~/.pi/agent/cairn.json` or run `/cairn controller human`:

```text
# 1. Work normally until a task is finished, then close it (tab completion works on /cairn):
/cairn close Fixed JWT validation and got validator tests passing

# 2. Pin an exact contract before closing (or let the agent draft it for your approval):
> Propose a pin with the validateToken signature and error codes we settled on.
/cairn approve prop-...
# (Or write it directly: /cairn pin JWT aud must stay "checkout-api")

# 3. Hit a debugging dead end? Drop the noisy trail without polluting the next attempt:
/cairn abandon Dead-end retry loop on legacy parser
```

### 3. Automated & Orchestrated Workflows (Multi-Agent / Pi RPC Subsessions)

Because `/cairn` commands are deterministic, zero-LLM-cost (`disposition: "handled"` over `pi --mode rpc`), and isolated per Pi session branch, an **orchestrating agent, harness, or CI runner** can either let autonomous mode manage worker windows automatically or drive worker subsessions explicitly in `"human"` mode over `pi --mode rpc`:

```text
/cairn plan Checkout service refactor: (1) validator, (2) pricing, (3) ledger, (4) router
# ... worker subsession runs Task 1 (reads, edits, runs tests, calls cairn_propose_pin) ...
/cairn inspect
/cairn approve prop-...     # or inject exact contracts directly with /cairn pin ...
/cairn close Task 1: validator fixed and tests passing
# ... Task 2 runs on the same warm session with an empty Zone 4 and approved contracts in Zone 3 ...
```

In `"human"` + `"strict"` mode, worker subagents can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, while the orchestrator remains the sole authority that approves or prunes between subtasks — keeping Zone 1 KV-cache warm across tasks without spawning cold sessions or paying LLM summarization costs.

Read the full **[User Guide & Configuration Reference (docs/usage.md)](docs/usage.md)** for all workflows in depth, the complete `/cairn` command & model-tool reference, `cairn.json` options (including `budget.zone4NudgeThreshold`), and provider notes.

## How It Works

`pi-cairn` hooks cleanly into Pi's first-class Extension API without mutating Pi's persisted session transcript:

- **Branch-native persistence (`pi.appendEntry` + `ctx.sessionManager.getBranch()`):** Every `cairn` event and boundary cursor is persisted as an invisible custom entry directly on Pi's JSONL session tree — zero sidecar files, and native support for `/resume`, `/reload`, `/fork`, `/clone`, `/tree`, and `--no-session`.
- **Universal Zone 1 cache-warmth (`pi.on("context")`):** Pi's leading `SystemMessage` (Zone 1: base system prompt + tool definitions) stays **100% immutable across `/cairn close`** on Anthropic, OpenAI, and Gemini alike. Zones 2–3 (Living Plan + Consolidated Survivors) are placed cleanly at the top of the active conversation, closed-task turns are pruned at atomic `toolCall`/`toolResult` boundaries (zero LLM summarization), oversized older `toolResult`s undergo deterministic Stage-1 batch masking with restorable `ArchiveRef` placeholders, and sessions not using `cairn` pass through untouched (zero-harm baseline).
- **Native Pi UX & 3-tier controller modes:** `/cairn` slash command with TUI tab autocomplete (`getArgumentCompletions`), compact footer HUD (`ctx.ui.setStatus("cairn", ...)`), 5 core epistemic tools (`cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, `cairn_restore`), and 3-tier `controllerMode` (**`"autonomous"` default**, enabling `[MODEL]`-tagged `cairn_pin` / `cairn_unpin` / `cairn_supersede_pin` + `cairn_close_task` / `cairn_abandon_task` with hard core protection against mutating human Pins and KV-cache-safe Zone 4 pressure nudges; `"reversible"` for task-closing only; or `"human"` opt-in for manual control with zero extra Zone 1 tool-schema tokens), plus `session_before_compact` / `session_compact` coordination.

## Live Verified Benchmarks (`pi v1.10.0`)

Measured end-to-end on 2026-12-20 across **Anthropic (`claude-sonnet-5-5`), OpenAI (`gpt-5.4-mini`), and Google Gemini (`gemini-3.5-flash-lite`)** driving a real isolated local `pi v1.10.0` RPC process (`--agent-dir`, `--session-dir`, `--no-context-files`, 100% cold start per run with fresh workspace nonces). See [docs/benchmarks.md](docs/benchmarks.md) for per-task curves, Sonnet 5.5 cache-pricing analysis, deterministic output-quality verification, and reproduction commands.

### Deterministic Output-Quality Verification — 10-Task Adversarial Policy Engine (`bun run live:quality`)

Zero-LLM-judge, 100-point hidden deterministic grader (44 checks, 440 seeded property-fuzz trials) covering superseding ADR contradictions (`v1 → v2 → v3`), 224 KB of noisy production logs, legacy refactor compatibility, and deleted-log archive archaeology via `cairn_restore`:

| Mode (`anthropic/claude-sonnet-5-5`)                                    |     Quality Score | Total Input | Input Savings | `cacheWrite` |   Total Cost | Cost Savings |   Duration |
| ----------------------------------------------------------------------- | ----------------: | ----------: | ------------: | -----------: | -----------: | -----------: | ---------: |
| Stock Pi (unpruned)                                                     |     100.0 (44/44) |   2,719,090 |             — |      124,118 |     $0.89705 |            — |     225.0s |
| `cairn` (harness `/cairn` control, `v0.3.0`)                            | **100.0** (44/44) |     786,228 |     **71.1%** |      144,782 |     $0.74912 |    **16.5%** | **220.7s** |
| **`cairn` (`controllerMode: "autonomous"`, 0 `/cairn` cmds, `v0.4.0`)** | **100.0** (44/44) | **665,968** |     **75.5%** |      163,383 | **$0.80124** |    **10.7%** |     231.2s |

### Benchmark B — 8-Task Real Coding Sprint (`read` → `edit` → `bun test`, `bun run live:sprint`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |        Cost Savings | `bun test` (Stock / `cairn`) | `cairn_propose_pin` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ------------------: | ---------------------------: | ------------------: |
| `anthropic/claude-sonnet-5-5`  |     287,668 |       211,591 |     **26.4%** |   $0.11866 |     $0.20448 | −72.3% _(see note)_ |              PASS / **PASS** |            **PASS** |
| `openai/gpt-5.4-mini`          |     589,172 |       182,085 |     **69.1%** |   $0.12147 |     $0.07809 |           **35.7%** |              PASS / **PASS** |            **PASS** |
| `google/gemini-3.5-flash-lite` |   1,149,685 |       409,526 |     **64.4%** |   $0.08305 |     $0.08000 |            **3.7%** |              PASS / **PASS** |            **PASS** |

_Note on `claude-sonnet-5-5` Bench B warm-cache USD:_ On this short 8-task sprint, `claude-sonnet-5-5` used short-slice reads (stock wrote only `17.1k` cache-write tokens over 8 tasks) while `claude-sonnet-5-5` bills cache writes at **25×** cache reads (`$2.50/M` vs. `$0.10/M`, double `claude-sonnet-4-6`'s 12.5× ratio), so `cairn`'s per-task Zone 3 rewrites (`52.9k` cache-write) outweighed warm cache-read savings despite **−26.4%** fewer input tokens. On full-file reads (Bench A below: **−66.9% input / −4.1% cost**), heavier engineering workloads (Tier-1 quality suite: **−59.4% input**), or after any 5-minute cold-cache pause, `cairn` reduces both tokens and cost. See [docs/benchmarks.md](docs/benchmarks.md) for full details and the deprecated `claude-sonnet-4-6` baseline (`−76.7%` input / `−46.9%` cost).

### Benchmark A — 6-Task Multi-File Scaling & `cairn_restore` (`bun run live:ab`)

| Model                          | Stock Input | `cairn` Input | Input Savings | Stock Cost | `cairn` Cost |      Cost Savings | Recall | `cairn_restore` |
| ------------------------------ | ----------: | ------------: | ------------: | ---------: | -----------: | ----------------: | -----: | --------------: |
| `anthropic/claude-sonnet-5-5`  |     374,316 |       123,716 |     **66.9%** |   $0.20528 |     $0.19687 |          **4.1%** |    6/6 |        **PASS** |
| `openai/gpt-5.4-mini`          |     223,914 |        94,947 |     **57.6%** |   $0.04778 |     $0.03749 |         **21.5%** |    6/6 |       partial\* |
| `google/gemini-3.5-flash-lite` |     187,809 |       100,801 |     **46.3%** |   $0.02430 |     $0.02790 | −14.8% _(+0.36¢)_ |    6/6 |        **PASS** |

_\*On OpenAI Benchmark A, `gpt-5.4-mini` invoked `cairn_restore` cleanly and restored Task 1 verbatim; the `ARCHIVE_CANARY` token was omitted only because `gpt-5.4-mini` used a partial `read` slice on Task 1 that stopped before that line. See [docs/benchmarks.md](docs/benchmarks.md) for details._

## Development

```bash
bun install
bun run check                               # Biome + strict tsc + bun test
PI_CAIRN_LIVE_TEST=1 bun run live:ab        # 6-task multi-provider scaling benchmark
PI_CAIRN_LIVE_TEST=1 bun run live:sprint    # 8-task real read/edit/test sprint benchmark
PI_CAIRN_LIVE_TEST=1 bun run live:quality   # 10-task deterministic output-quality suite
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
