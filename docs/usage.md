# Using `@sayedhfatimi/pi-cairn`

This guide covers how to install, configure, and use `pi-cairn` effectively in Pi (`pi >= 1.10`) across both **everyday human coding sessions** and **automated / multi-agent orchestrated workflows**.

## How It Works (30-Second Mental Model)

Normal coding sessions are append-only: every file read, verbose test log, and failed debugging attempt from Task 1 gets re-sent to the model on Tasks 2, 3, …, 10.

`pi-cairn` separates **your Pi session JSONL tree** (kept 100% intact for scrollback, `/fork`, `/tree`, and HTML export) from **what the model sees on each request**, organized into four zones from most stable to most volatile:

```text
[ Zone 1: Pi Base System + Tools ] <- Pi's leading SystemMessage (100% immutable across closes)
[ Zone 2: Living Plan ]            <- optional sprint objective (/cairn plan)
[ Zone 3: Consolidated Survivors ] <- promoted Pins + Lessons + one-line Task Stubs (ArchiveRefs)
----------- ACTIVE WORKING BOUNDARY -----------
[ Zone 4: Active Task ]            <- only the current task's messages, in-place mid-task Pins,
                                      restored archive spans, and masked tool outputs
```

**Zero-harm default:** If you open a Pi session and never run `/cairn`, the extension returns `undefined` from the `context` hook and passes everything through untouched. You only engage it when a session spans multiple tasks, hits a dead end, or runs long.

**Branch-native persistence:** All `cairn` events and cursors are persisted directly as invisible custom entries (`cairn:event`, `cairn:cursor`, `cairn:reset`) on Pi's append-only JSONL tree. `/resume`, `/reload`, `/fork`, `/clone`, `/tree`, and `--no-session` all inherit exact branch-isolated `cairn` state automatically — with zero sidecar files.

---

## Workflow 1: Interactive Coding (Human Developers)

You do **not** need to plan a session upfront, memorize 15 subcommands, or hand-type TypeScript signatures into `/cairn pin`. In day-to-day human use, **3 commands cover ~90% of the value**: `/cairn close`, `/cairn abandon`, and `/cairn approve` (or `/cairn pin`).

### 1. Just start coding normally

Open Pi and chat as you always do. Don't worry about `/cairn plan` unless you're kicking off a multi-step refactor and genuinely want a high-level checklist pinned in Zone 2 — it's completely optional. Typing `/cairn ` and pressing `Tab` in Pi's TUI autocompletes all subcommands.

### 2. Let the agent draft detailed Pins for you

If you work through a tricky module and settle on a contract or edge case that later work needs to respect, you don't have to transcribe it yourself. Just ask in plain English:

```text
> Propose a pin with the exported function signature and error codes we just settled on.
```

The agent calls `cairn_propose_pin` with the exact symbols and constraints. Because `cairn` never lets the model silently promote its own notes into authoritative state, Pi's footer HUD updates to show `1prop`, and you confirm it in one command:

```text
/cairn inspect
/cairn approve <proposalId>
```

For quick human decisions ("we're keeping SQLite for local dev", "don't touch the v1 webhook payload"), typing `/cairn pin <short note>` directly is even faster. Mid-task Pins live **in-place inside Zone 4**, so pinning never busts your prompt cache mid-task.

### 3. Close the task when you switch gears

This is the single highest-leverage habit in `pi-cairn`. Whenever you finish a bugfix, feature slice, or investigation and are about to ask for the next thing, run:

```text
/cairn close Fixed JWT validation and got validator tests passing
```

Closing a task does **zero LLM summarization**:

- Syncs the active task's completed turns (including the final assistant reply) into the lossless archive.
- Promotes your active mid-task Pins into **Zone 3** so they carry forward for the rest of the session.
- Appends a one-line **Task Stub** carrying a restorable `ArchiveRef` (`cairn://<session>/<task>`).
- Resets **Zone 4** on the very next turn so all the file reads, diffs, and test logs from that task stop costing tokens.
- Updates Pi's footer status bar (`cairn:task-... 1pin 6pruned`) while leaving your Pi chat scrollback completely untouched.

### 4. Abandon dead ends immediately

Spent 10 turns chasing a broken hypothesis or staring at giant stack traces before pivoting? Clear the noise before trying the next approach:

```text
/cairn abandon Dead-end WebSocket pooling approach; switching to HTTP keep-alive
```

Zone 4 resets immediately so the model stops anchoring on failed attempts, while the abandoned trail stays safely archived.

### 5. Ask for old details in plain English

You rarely need to copy-paste a `cairn://` URI yourself. If a later task needs an exact line, error constant, or stack trace from a closed task, just ask:

```text
> Check the archive from the JWT task for the exact error constant name.
```

The agent sees the archived Task Stubs in Zone 3 and calls `cairn_restore` to pull the verbatim turns into Zone 4 without busting Zones 1–3 (and `pi-cairn` deduplicates tool-restored spans so they are never duplicated into the trailing working envelope). You can also run `/cairn restore <cairn://...>` manually anytime.

### 6. Branch safely with `/fork` and `/tree`

Because `pi-cairn` stores its event log on Pi's JSONL tree:

- Navigating to an earlier node with `/tree` automatically restores the exact `cairn` plan, pins, and cursor from that point in time.
- Forking a session with `/fork` or `/clone` preserves the inherited `cairn` `SessionId` and `ArchiveRef`s on the new branch so `cairn_restore` keeps working seamlessly while new pins/closes stay isolated to the fork.

### 7. Let automatic safeguards handle the rest

- **Long single tasks (`autoMask: true` by default):** If a single task accumulates huge `toolResult` outputs past `budget.compactionThreshold`, `cairn` automatically runs deterministic Stage-1 batch masking on older tool outputs (keeping recent turns verbatim and preserving 1-to-1 `toolCall`/`toolResult` pairing) with restorable `ArchiveRef` placeholders. Run `/cairn mask` to trigger it manually.
- **Cold-cache resumes:** After sitting idle past `defaultCacheTTLMs` (default 5 minutes), the first turn back pays full uncached write rates. By default, `cairn` adds a non-blocking advisory notice for the model. Run `/cairn cold-cache confirm` to be told yourself instead: Pi cannot hold a prompt from an extension hook, so the first request back is sent anyway and counts as acknowledged. `cairn` shows you a warning (the model sees no cold-cache notice) and records the request so the following steps are warm. To trim before paying the cold write, run `/cairn close <summary>` before you resume; `/cairn ack` acknowledges the next cold request in advance (no warning).

---

## Workflow 2: Automated & Orchestrated Workflows (Multi-Agent / Pi RPC Subsessions)

While humans usually drive `cairn` casually with `/cairn close` and plain-English prompts, `pi-cairn` is equally powerful as a **precision context control plane for orchestrating agents, multi-agent harnesses, and automated workflows** managing Pi worker subsessions via `pi --mode rpc` or Pi's in-process SDK.

### Why `pi-cairn` works so well under an orchestrator

1. **Deterministic, zero-LLM RPC control commands:** Every `/cairn` subcommand sent over `pi --mode rpc` executes locally (`disposition: "handled"`, zero model tokens, zero latency) and emits its structured status back via `extension_ui_request` (`method: "notify"`). Commands are also internally serialized so pipelined RPC calls never hit sequence conflicts.
2. **Branch- and session-isolated state:** Each Pi session (and every `/tree` branch) carries its own `cairn` event log directly inside Pi's JSONL file — parallel worker sessions never collide and leave no external sidecar databases behind.
3. **Built-in epistemic authority between orchestrator and worker:** In `strict` mode (default), a worker subagent can propose Pins, Lessons, and Plan updates via `cairn_propose_*`, **but cannot silently promote its own output into Zones 2–3**. The orchestrator inspects the worker's diff/test results, verifies proposals via `/cairn inspect`, and explicitly promotes (`/cairn approve <id>`) or rejects (`/cairn reject <id>`) them — or injects verified interface contracts directly via `/cairn pin`.
4. **Warm KV cache across subtasks (without cold-spawning fresh sessions):** Instead of choosing between letting one worker session bloat linearly or spawning a brand-new cold Pi process per subtask, the orchestrator reuses one warm Pi RPC session across subtasks and sends `/cairn close <stub>` between them: Zone 1 stays 100% cache-warm on Anthropic, OpenAI, and Gemini; Zone 3 carries only approved contracts; Zone 4 resets to empty; and the worker retains lossless `cairn_restore` access to every closed subtask.

### Orchestrator loop pattern (`pi --mode rpc`)

```text
# 1. Seed the worker session's Zone 2 Living Plan from the orchestrator's task graph
/cairn plan Implement checkout service: (1) validator, (2) pricing, (3) ledger, (4) router

# 2. Dispatch Subtask 1 to the worker session
#    Worker reads files, edits code, runs tests, and optionally calls cairn_propose_pin

# 3. Orchestrator verifies outputs (tests/diffs) and curates Zone 3 before advancing
/cairn inspect
/cairn approve <proposalId>     # or /cairn reject <proposalId>
/cairn pin validator.ts exports validateToken(token: AuthToken, nowMs: number): ValidationResult (missing_sub, bad_audience, token_expired)

# 4. Deterministically prune Zone 4 at the subtask boundary (zero LLM summarization)
/cairn close Task 1: validateToken fixed and validator.test.ts passing

# 5. Dispatch Subtask 2 on the SAME warm Pi session
#    Worker starts with an empty Zone 4, warm Zone 1, Living Plan in Zone 2,
#    approved Task 1 contract in Zone 3, and lossless cairn_restore access to Task 1
```

Send `/cairn close` once the worker's run has finished (on `agent_end` or later): a close sent while a run is still in progress is refused if that run may have started the current task, because the prompt it is working on would be archived. A run counts as finished once its final assistant reply is in the session, even while Pi is still settling (post-run compaction check) or starting the next prompt. pi-cairn takes the running run to begin where Pi started it (its run-start event), together with any `!cmd` or `!!cmd` output, extension message, or branch or compaction summary just before it, never before the open task's start, so a close during a later run of the same task (one started after a tool returned `terminate: true`, or by an extension's custom message) goes ahead and keeps that run's prompt for the next task. A follow-up Pi delivers inside a run counts as a prompt too: a close while it is processed goes ahead and keeps the follow-up for the next task, and a close is refused while the follow-up that opened the current task is processed. If Pi was restarted mid-run or compacted during it, the run's prompt is read off the session instead, which can refuse such a close (retry once the run finishes). When the open task starts at a compaction summary, the session cannot tell whether a later run opened the task, so the run's prompt is read off the session from the task's start, as before: a close during the run that follows the compaction is refused when only the summary and kept `!cmd` output or extension messages precede it, or when the run started without a fresh user prompt (an extension's message, or a prompt right after a `terminate: true` tool result).

If a worker attempt fails verification (tests fail, wrong design, tool loop), send `/cairn abandon <reason>` and retry the subtask cleanly on the same warm session without carrying the failed attempt's stack traces into the retry.

> **Reference implementation:** [`scripts/pi-rpc-harness.ts`](../scripts/pi-rpc-harness.ts) and [`scripts/live-coding-sprint.ts`](../scripts/live-coding-sprint.ts) demonstrate this exact automated RPC pattern end-to-end against a real local `pi` process across Anthropic, OpenAI, and Google Gemini.

### Controller Modes (`autonomous` Default, `reversible`, `human`)

By default (`controllerMode: "autonomous"`), the model manages its own context hygiene at task boundaries using `[MODEL]`-tagged pins and lossless task closes, assisted by a KV-cache-safe in-loop Zone 4 pressure nudge when active working tokens reach `budget.zone4NudgeThreshold` (defaults to **75% of `compactionThreshold`**, i.e. `36,000` tokens; set `0` to disable). Switch modes per session or in `cairn.json`:

```text
/cairn controller autonomous   # default: cairn_close_task, cairn_abandon_task, and [MODEL] pin tools
/cairn controller reversible   # exposes cairn_close_task & cairn_abandon_task (lossless/reversible only)
/cairn controller human        # strict human-only control (zero extra Zone 1 tool schemas)
```

- **Human-pin protection:** Even in `"autonomous"` mode, core `cairn` strictly forbids `model_autonomous` from unpinning or superseding human-authored Pins (`/cairn pin` or `/cairn approve`). Model-authored pins and stubs are explicitly tagged `[MODEL]` in Zone 3, Zone 4, `/cairn inspect`, and compaction preservation. Zone 4 pressure nudges never fire in `"human"` mode.
- **Footer HUD:** Displays `cairn[rev]:...` in `"reversible"` mode and `cairn[auto]:...` in `"autonomous"` mode.

### Optional: Provisional mode

If you (or your orchestrator) want pending model proposals to be immediately visible to the worker as clearly marked `[PROVISIONAL — UNAPPROVED]` notes in Zone 4 before formal approval, switch modes:

```text
/cairn mode provisional
```

Switch back to `"strict"` anytime with `/cairn mode strict`.

---

## Best Practices (From Our Live Benchmarks)

1. **Pin exact contracts when downstream tasks will import them — without typing them by hand.**
   - _Human tip:_ Ask the agent to _"propose a pin with the exported signature and error codes"_ and run `/cairn approve <id>`.
   - _Orchestrator tip:_ Inject verified contracts via `/cairn pin` right before `/cairn close`.
   - Exact types/signatures let later integration tasks wire modules cleanly without wasting turns re-reading closed files.
2. **Close at real task boundaries, not every 2 turns.**
   - Closing after meaningful units of work (a bugfix, a module + tests, an investigation) maximizes cache warmth and token savings — in our 8-task live coding sprint on `pi v1.10.0`, closing per module cut input tokens by **64%–77%** and real USD cost by **46.9% on Anthropic**, **35.7% on OpenAI**, and **3.7% on Gemini Flash-Lite**.
3. **Abandon failed debugging loops (and failed worker retries) early.**
   - Dead-end investigations are the #1 source of both token bloat and context rot. Running `/cairn abandon <why>` keeps the next attempt sharp and cheap.
4. **Keep Zone 3 lean.**
   - Remove obsolete decisions with `/cairn unpin <pinId>` and use `/cairn lesson <rule>` sparingly for true cross-task engineering rules (Lessons are strictly token-capped so Zone 3 never silently bloats).

---

## Command Reference (`/cairn`)

| Command                                             | Description                                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `/cairn` or `/cairn inspect`                        | Show full session HUD (Living Plan, Pins, Lessons, Stubs, Proposals, pruned count, prefix FP)        |
| `/cairn help`                                       | Print command summary                                                                                |
| `/cairn plan <text>`                                | Create or update the Zone 2 Living Plan                                                              |
| `/cairn pin <text>`                                 | Record an authoritative verbatim Pin in-place in Zone 4 (promotes to Zone 3 on close)                |
| `/cairn unpin <pinId>`                              | Deactivate an existing Pin                                                                           |
| `/cairn lesson <text>`                              | Record a durable cross-task Lesson (enforces `budget.lessonsCap`)                                    |
| `/cairn close <stub>`                               | Zero-summarization task-boundary prune: promotes mid-task Pins to Zone 3, resets Zone 4              |
| `/cairn abandon <stub>`                             | Mark the active task abandoned and reset Zone 4                                                      |
| `/cairn restore <cairn://...>`                      | Restore an archived task, turn, or masked tool output into Zone 4                                    |
| `/cairn approve <proposalId>`                       | Promote a pending model proposal to authoritative state                                              |
| `/cairn reject <proposalId>`                        | Reject a pending model proposal                                                                      |
| `/cairn mask`                                       | Manually run Stage-1 deterministic batch masking on older large tool outputs                         |
| `/cairn mode <strict\|provisional>`                 | Switch epistemic approval mode                                                                       |
| `/cairn controller <human\|reversible\|autonomous>` | Switch controller authority mode (`"autonomous"` default; dynamically updates Pi's active tool list) |
| `/cairn cold-cache <advisory\|confirm>`             | Switch cold-cache resume guardrail mode                                                              |
| `/cairn ack`                                        | Acknowledge the next cold-cache request in advance (confirm mode: no warning)                        |
| `/cairn reset`                                      | Append a `cairn:reset` marker for the current Pi branch (leaves Pi history untouched)                |

## Model-Callable Tools

`pi-cairn` registers five core tools in all modes, plus up to five controller tools dynamically toggled via Pi's `setActiveTools` (all five active by default in `controllerMode: "autonomous"`; zero Zone 1 schema overhead when disabled in `"human"` mode):

| Tool                        | Mode Required                | Authority                           | Purpose                                                                                        |
| --------------------------- | ---------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `cairn_inspect`             | Always active                | Read-only                           | Inspect Living Plan, Pins, Lessons, archived Task Stubs (`ArchiveRef`s), and pending proposals |
| `cairn_propose_pin`         | Always active                | Derived (requires `/cairn approve`) | Suggest a settled decision or invariant to pin                                                 |
| `cairn_propose_lesson`      | Always active                | Derived (requires `/cairn approve`) | Suggest a cross-task engineering lesson                                                        |
| `cairn_propose_plan_update` | Always active                | Derived (requires `/cairn approve`) | Suggest a Living Plan revision                                                                 |
| `cairn_restore`             | Always active                | Read-only (Zone 4)                  | Filtered, read-only lookup of archived task/turn/tool content by `ArchiveRef`                  |
| `cairn_close_task`          | `reversible` or `autonomous` | `model_autonomous` (reversible)     | Close & archive completed task into a `[MODEL]` stub and prune Zone 4 losslessly               |
| `cairn_abandon_task`        | `reversible` or `autonomous` | `model_autonomous` (reversible)     | Abandon dead-end task into a `[MODEL]` stub and reset Zone 4 losslessly                        |
| `cairn_pin`                 | `autonomous` only            | `model_autonomous` (`[MODEL]`)      | Create an in-place `[MODEL]` Pin in Zone 4 (promotes to Zone 3 on task close)                  |
| `cairn_unpin`               | `autonomous` only            | `model_autonomous` (`[MODEL]` only) | Unpin an existing `[MODEL]` Pin (strictly blocked on human Pins)                               |
| `cairn_supersede_pin`       | `autonomous` only            | `model_autonomous` (`[MODEL]` only) | Replace an existing `[MODEL]` Pin (strictly blocked on human Pins)                             |

---

## Configuration Reference (`cairn.json`)

Place optional configuration in `~/.pi/agent/cairn.json` (or `$PI_CODING_AGENT_DIR/cairn.json`), and optionally override per-project in `<project>/.pi/cairn.json` (honored only when the project is trusted in Pi):

```json
{
  "approvalMode": "strict",
  "controllerMode": "autonomous",
  "coldCacheMode": "advisory",
  "autoMask": true,
  "showStatus": true,
  "defaultContextWindow": 200000,
  "defaultCacheTTLMs": 300000,
  "budget": {
    "compactionThreshold": 48000,
    "zone4NudgeThreshold": 36000,
    "maskRecencyTurns": 2,
    "minMaskTargetTokens": 400,
    "minReclaimTokens": 2000
  }
}
```

| Option                 | Default          | Description                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approvalMode`         | `"strict"`       | `"strict"` hides pending model proposals from prompts until approved; `"provisional"` renders them in Zone 4 marked `[PROVISIONAL — UNAPPROVED]`                                                                                                                                                                                                         |
| `controllerMode`       | `"autonomous"`   | `"autonomous"` (default) exposes `cairn_close_task`, `cairn_abandon_task`, and `[MODEL]`-tagged `cairn_pin` / `cairn_unpin` / `cairn_supersede_pin` (strictly protecting human Pins) with KV-cache-safe Zone 4 pressure nudges; `"reversible"` exposes only task-closing tools; `"human"` exposes only the 5 core tools (zero extra Zone 1 tool schemas) |
| `coldCacheMode`        | `"advisory"`     | `"advisory"` emits a non-blocking notice after `idle > cacheTTL`; `"confirm"` warns you (`ui.notify`) instead of the model and counts the cold request, which Pi sends anyway, as acknowledged, so later steps are warm                                                                                                                                  |
| `autoMask`             | `true`           | Automatically run Stage-1 deterministic batch masking (never Stage-2 summarization) when Zone 4 exceeds `budget.compactionThreshold`                                                                                                                                                                                                                     |
| `showStatus`           | `true`           | Display compact status (`cairn:<task> <N>pin <M>pruned`) in Pi's TUI footer bar once active                                                                                                                                                                                                                                                              |
| `defaultContextWindow` | `200000`         | Fallback context window budget (tokens) when the active model omits `contextWindow`                                                                                                                                                                                                                                                                      |
| `defaultCacheTTLMs`    | `300000`         | Provider prompt-cache TTL in ms (default 5 min) used for cold-cache detection. Only a finite number greater than `0` is accepted; `0`, negative, non-finite or non-numeric values are ignored, so a lower config layer's value applies, else the 5-minute default                                                                                        |
| `budget`               | `cairn` defaults | Partial `BudgetConfig` overrides (`compactionThreshold`, `zone4NudgeThreshold` — defaults to 75% of `compactionThreshold` = `36000`, set `0` to disable — `maskRecencyTurns`, `minMaskTargetTokens`, `minReclaimTokens`, `lessonsCap`, `pinsSoftCap`, `minWorkingHeadroom`, etc.)                                                                        |

Every key is checked the same way wherever it comes from: either `cairn.json` file, options passed in code to `createPiCairnExtension(overrides)` or `loadPiCairnOptions({ overrides })`, and options handed straight to `PiCairnManager`. Mode keys must be one of the values above, `autoMask` and `showStatus` must be booleans, `defaultContextWindow` and `defaultCacheTTLMs` must be finite numbers greater than `0`, and `budget` keeps only known keys with valid values. An invalid value is ignored, so the next layer applies (a code override falls back to the `cairn.json` value), else the default.

---

## Provider Notes

Because `pi-cairn` leaves Pi's leading `SystemMessage` (Zone 1: base system prompt + tool declarations) **100% immutable** across `/cairn close` and places Zones 2–3 cleanly at the top of the active conversation:

- **Anthropic:** `pi-ai` places `cache_control` on `tools[last]`, `params.system[0]` (Zone 1), and `messages[last]` (active-task tail) — giving 100% Zone 1 cache hits across every `/cairn close` and 100% prefix cache hits across every turn within a task (`−46.9%` USD cost on the 8-task sprint).
- **OpenAI:** Hierarchical automatic prefix caching keeps Zone 1 warm across closes and delivers strong input & cost savings (`−69.1%` input / `−35.7%` cost on the 8-task sprint).
- **Gemini:** Keeping `systemInstruction` 100% immutable preserves Gemini's implicit prompt cache across closes — achieving **net positive cost savings (`−3.7%` USD cost, `−64.4%` input tokens)** even on warm `gemini-3.5-flash-lite` sprints.

## FAQ

- **Does `/cairn close` delete my Pi conversation history?**
  No. Pi's JSONL session tree, TUI scrollback, `/tree` branches, and `/export` HTML stay 100% intact. `cairn` only prunes the outbound message list inside Pi's `context` hook.
- **I installed the package, why doesn't anything look different yet?**
  By design (zero-harm baseline). Just work normally and run `/cairn close <summary>` when you finish a task (or `/cairn pin ...` / `/cairn plan ...` if you want to pin context early); for long single tasks, automatic Stage-1 masking also kicks in once Zone 4 crosses `compactionThreshold`.
- **How do I completely clear `cairn` from a session branch?**
  Run `/cairn reset`. That appends a `cairn:reset` custom entry on the active Pi branch without affecting Pi's messages (and earlier `/tree` ancestors keep their pre-reset state).
