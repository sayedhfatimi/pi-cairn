# Changelog

All notable changes to `@sayedhfatimi/pi-cairn` are documented in this file.

## 0.10.0 - 2026-12-24

Sweep of the 2026-12-24 review. Requires `@sayedhfatimi/cairn` `^0.13.0`; no persisted names change. **Model-visible bytes change:** restored archive text is fenced, so the first request after upgrading that carries a restored span rewrites the cache from it.

### Model-visible changes

- A span restored with `/cairn restore` is fenced in the Zone 4 envelope: every line of the archived text is written as `| ` + line (a line ends at `\r\n` or at any of `\n`, `\r`, `\v`, `\f`, U+0085, U+2028, U+2029), so a tool output or reply can't forge a pin or the envelope's closing tag. The `[RESTORED ARCHIVE <ref>]:` header is unchanged. The first request after upgrading that carries a restored span rewrites the cache from it. Four golden fixtures changed (R6-02).
- When an earlier `context` extension changes the hook's list, what the model sees follows one rule: the hook's messages before the active task's first message are pruned, an extension's included, and everything from it on is kept (R5-06). That message is found by identity (role, `timestamp`, a tool result's `toolCallId`), or else by role and content. **Accepted cost:** after a close, an extension's messages placed before the active task's start (a prepended reminder) are pruned, as in 0.9.1.

### Fixes

- An earlier extension that prepends or appends messages, or drops the oldest ones (a sliding window), no longer turns recording, auto-masking and the Zone 4 nudge off for the task: Pi's branch is located in the hook's list and recorded whenever the two align (R5-07). A list from which an extension removes messages in the middle (for example Pi's plan-mode example filtering out its earlier messages) still can't be aligned, and records nothing on that request.
- Pi's own custom messages (an extension's `before_agent_start` or steered message), whose run copy carries another timestamp, no longer stop the lists aligning: a custom message's identity ignores its timestamp.

- A context edit at or before a compacted turn no longer fails open on every hook (RX-01). A log whose active task holds a `CompactionRecorded` span (written when pi-cairn 0.1.0 ran Stage 2) listed the compacted turn for withdrawal, which core refuses; history sync now passes cairn's `ReconcileOptions.compacted`, so compacted turns are never withdrawn and one an edit took out of the list is left out of the comparison.

### Dependencies

- `@sayedhfatimi/cairn` floor raised to `^0.13.0` (RX-03): the plugin uses its `fenceLines`, `ReconcileOptions.compacted` / `compactedTurnIds` and `ABORTED_TOOL_RESULT_TEXT`, and cairn 0.12.0's wider `toSingleLine`.

### Docs

- The 0.9.0 downgrade and recording notes are corrected (R1-02, R5-07): an older cairn fails open only when it must replay past a `TurnsWithdrawn` event, and pi-cairn's in-memory snapshots make it always replay.

## 0.9.1 - 2026-12-23

Sweep of open tracker items. Still on `@sayedhfatimi/cairn` `^0.11.0`; no persisted names change.

### Fixes

- A mid-run `/cairn close` or `abandon` is no longer refused when the run was started after a `terminate: true` tool result or by an extension message. The extension records where Pi starts each run and reads the run's prompt from there; idle `!cmd` output and extension messages stay with the prompt they precede.
- A close sent after Pi starts a new run but before that run's prompt arrives now goes ahead when the open task began before that run (after a run ending on `terminate: true`, or an aborted one).
- Unchanged: a close during the run right after a compaction is still refused when only the summary and kept `!cmd` output precede the run, or when the run started without a fresh user prompt (an extension message, or a prompt right after a `terminate: true` result) after an idle close and a `/compact` that kept the closed run.

### CI

- A second job checks the plugin against the newest `@sayedhfatimi/cairn` matching its range.

## 0.9.0 - 2026-12-23

Review sweep, phase 2: history sync. **Now depends on `@sayedhfatimi/cairn` `^0.11.0`**, and with it brings in cairn 0.10.0's changes (see cairn's changelog). **Downgrade note:** once a session has withdrawn turns, pi-cairn 0.8.0 or earlier can't replay its log and fails open (cairn stops shaping that session). An older cairn fails open only when it has to replay past a `TurnsWithdrawn` event: a state snapshot written after the last withdrawal would load without error, withdrawn turns included. pi-cairn keeps snapshots in memory only, so after a downgrade it always replays the log.

### Fixes

- Every path that records Pi history (the context hook, the close, the sync before compaction) reconciles Pi's saved branch against cairn's log, so a message is recorded once however often a hook runs (RX-03). Messages another extension appends to the hook's list, or rewrites in place, are never recorded. In this release, though, a hook recorded nothing at all when another extension had changed its list in any way other than appending messages only (the branch still a byte-equal prefix of the list) or changing it without changing its length: a rewrite plus an appended message, an inserted message or a dropped one turned recording, auto-masking and the Zone 4 nudge off for that task. 0.9.1 kept the same limit.
- A Pi context edit that changes earlier messages withdraws the recorded turns from the point where the history diverged; an edit to a closed task's content changes nothing.
- After a compaction, a stale cursor no longer records the wrong messages, and new messages are still recorded when Pi can't project the branch.
- A close no longer archives the messages it keeps for the next task twice, and it goes ahead when its sync can't withdraw changed turns.
- Sessions logged by pi-cairn 0.8.0 keep their active task on upgrade.

### Changed (model-visible)

- Model-written text in Zones 2–3 and in `/cairn inspect` / `cairn_inspect` (pins, stubs, a plan proposal's reason) is rendered on one line (R4-04).

## 0.8.0 - 2026-12-23

Review sweep, phase 1.

### Fixes

- `coldCacheMode: "confirm"`: the cold request Pi sends anyway now counts as acknowledged and the human is notified (`ui.notify`) instead of the model, so later steps are warm. The blocked request now renders like an acknowledged one.
- Messages not yet synced are archived before compaction.
- A `/cairn close` while the agent is busy keeps the run's prompt in view. It is refused while the run that opened the task is still running, and accepted as soon as that run's final reply is in the session, even while Pi is still settling.
- Summaries count as run prompts.

### Changed

- `/cairn ack` acknowledges the next cold-cache request in advance.

### Changed (model-visible)

- A second model close in the same assistant message is rejected.

## 0.7.3 - 2026-12-22

### Fixes

- Options passed in code (`createPiCairnExtension(overrides)`, `loadPiCairnOptions({ overrides })`) and `PiCairnManager` options follow the same rules as `cairn.json`: an invalid value is ignored and the config value, else the default, applies. Before, an invalid `approvalMode` passed in code was persisted, so every snapshot was rejected and each resume replayed the full log, and `autoMask: 0` turned masking off; it now falls back to the config value or the default (on).
- Unknown keys in overrides are no longer carried.

## 0.7.2 - 2026-12-22

### Fixes

- `defaultCacheTTLMs` is validated on every config path: a finite number `> 0`, else the next config layer, else 5 minutes. `cairn.json` already did this; programmatic overrides (`createPiCairnExtension(overrides)`, `loadPiCairnOptions({ overrides })`) and `PiCairnManager` options now do too. Before, an override of `0` made every resumed request cold, and `-1`, `NaN`, `Infinity` or a string made core throw, so the context hook failed open on every turn and cairn silently did nothing.

## 0.7.1 - 2026-12-21

### Fixes

- After a task closes, the fallback `archiveRef` (used only when the closed task's stub is not found in state) is now the ref core writes for that task, `makeArchiveRef(sessionId, closedTaskId)`, instead of the one-segment `cairn://<sessionId>`, which `parseArchiveRef` and `cairn_restore` reject. With today's core the stub is always found, so this path was latent.

### CI

- CI now checks that `scripts/quality-suite.ts` stays identical (from line 2) to the copy in `opencode-cairn`.

## 0.7.0 - 2026-12-21

Refactor pass 1. No behaviour change: tool names, descriptions, TypeBox schemas and prompt snippets, Zone 2–4 text, nudges, tool results and errors, `/cairn` output and completions, and every `cairn:*` session-tree entry are byte-identical to 0.6.0 (pinned by golden tests generated from 0.6.0, and by a 600-scenario base-vs-head differential run).

### Dependencies

- Upgraded to `@sayedhfatimi/cairn@^0.9.0` and adopted its shared primitives in place of private copies: `sanitizeIdSegment`, `sanitizeBudgetPatch` (still exported from `config.ts`, `undefined` when empty), `KeyedMutex` (one session queue, same FIFO), `inferCacheWriteToReadRatio` / `ProjectionPassthroughAdapter` (behind `PiProviderAdapter`, still `id: "pi"`), `formatRestoreToolResult`, `extractLegacyRestoreIds`, the cursor helpers, the mode tuples, `CAIRN_TOOL_NAMES` and `PROVISIONAL_MARKER`. The `cairn_restore` name check stays exact.

### Exports

- Added type exports: `CloseAndAdvanceTaskParams`, `CloseAndAdvanceTaskResult`, `FormatInspectionOptions`, `LoadPiCairnOptionsParams`, `PiCairnInspection`, `PiCairnManagerParams`, `PiProviderAdapterOptions`, `PiTurnConversion`, `ProjectContextParams`, `ProjectPiContextParams`. No export removed or renamed; some return types are now branded ids (`StubId`, `TaskId`), still assignable to `string`.

### Internals

- `session-manager.ts` renamed `cairn-manager.ts`; `projector.ts` split into `pi-messages`, `zone-render` and `format` modules; the `/cairn` command is table-driven; tools share their boilerplate helpers. None of these paths is reachable from the package's only export (`"."`).
- Tooling: `exactOptionalPropertyTypes` on (option types widened with `| undefined` only), `lib: ["ES2022"]`, Biome import organising, `.env*` ignored; added `CLAUDE.md`.

## 0.6.0 - 2026-12-21

### Features & Behavior Changes

- **Default `controllerMode` changed to `"autonomous"` (`src/types.ts`, `src/session-manager.ts`, `README.md`):**
  - Out of the box, `pi-cairn` now activates autonomous context management (`cairn_pin`, `cairn_unpin`, `cairn_supersede_pin`, `cairn_close_task`, `cairn_abandon_task`, plus KV-cache-safe Zone 4 pressure nudges) with zero configuration while keeping idle sessions below `zone4NudgeThreshold` zero-storage and hard-protecting human Pins in core `fold()`.
  - Explicit `"human"` mode (`"controllerMode": "human"` in `cairn.json` or `/cairn controller human`) remains available for strict manual control with zero extra Zone 1 tool-schema tokens.
- **Rolling-progress `[MODEL]` pin hygiene (`src/tools.ts`, upgraded to `@sayedhfatimi/cairn@^0.8.1`):**
  - When `>= 3` active `[MODEL]` pins exist, `cairn_pin` and `cairn_close_task` (in `"autonomous"` mode) append a bounded listing (up to 10 pins + overflow notice, excluding human pins) with exact `pinId`s and a tip to use `cairn_supersede_pin` / `cairn_unpin` instead of stacking duplicate progress pins.
- **Single-turn subagent sub-phase closing guidance (`src/projector.ts`, `src/tools.ts`):**
  - When the Zone 4 pressure nudge anchors on a `6+` post-user `toolResult` fallback tail (long single-prompt loops / subagents), appends deterministic guidance clarifying that calling `cairn_close_task` after a completed evidence/research sub-phase keeps the model in the same turn with a clean window.
- **Tests:** Updated and expanded `tests/autonomous-controller.test.ts` and `tests/extension-e2e.test.ts` (**21/21 tests, 265 assertions passing**).

## 0.5.0 - 2026-12-20

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.8.0` with KV-cache-safe in-loop Zone 4 pressure nudge (`src/types.ts`, `src/config.ts`, `src/branch-store.ts`, `src/session-manager.ts`, `src/projector.ts`):**
  - Anchors `Zone4PressureAdvisory` (`<cairn_advisory>`) **at most once per task** in place on the brand-new trusted `user` turn boundary (falling back to `toolResult` only after 6+ post-user messages in long single-prompt loops, avoiding prompt-injection suppression on `tool_result` outputs). Earlier cached turns are never mutated, and subsequent turns in the same task stay 100% byte-identical for provider KV caches.
  - Automatically wakes idle `"reversible"` / `"autonomous"` sessions once live Zone 4 working tokens reach `zone4NudgeThreshold` (default 75% of `compactionThreshold` = `36,000` tokens; `0` disables) on a nudgeable tail, while keeping default `"human"` sessions and sub-threshold idle sessions 100% zero-storage and untouched.
  - Whitelisted `budget.zone4NudgeThreshold` in `sanitizeBudgetPatch`, persisted `(nudgedTaskId, nudgedMsgIndex, nudgedMessage)` atomically in `PiBranchSessionStore`, cleared anchors cleanly on `cairn_close_task`, host compaction, history shrink, or mid-task mode downgrade (`"human"` / `"reversible"`), and surfaced the active nudge threshold in `/cairn inspect`.
- **Verification:** Verified live unprompted autonomous self-triggering on `anthropic/claude-sonnet-5-5` (zero `/cairn` commands and zero cairn prompt wording: model autonomously called `cairn_pin` → `edit` → `cairn_close_task`, pruning 9 messages from `~3,370 → ~114` working tokens with `33,554` cache reads warm), plus unit coverage in `tests/autonomous-controller.test.ts` (**21/21 tests, 250 assertions passing**).

## 0.4.0 - 2026-12-20

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.7.0` with 3-tier opt-in `controllerMode` (`src/types.ts`, `src/config.ts`, `src/tools.ts`, `src/commands.ts`, `src/extension.ts`, `src/session-manager.ts`, `src/projector.ts`):**
  - Added `controllerMode?: "human" | "reversible" | "autonomous"` (default `"human"`) in `cairn.json`, `PiCairnOptions`, and `/cairn controller <human|reversible|autonomous>` (with TUI tab completion and footer HUD tags `cairn[rev]:` / `cairn[auto]:`).
  - Registered `cairn_close_task` and `cairn_abandon_task` (`reversible` + `autonomous`) and `cairn_pin`, `cairn_unpin`, `cairn_supersede_pin` (`autonomous` only) with `defaultActive: false` and dynamic `pi.setActiveTools()` synchronization so `"human"` mode adds **zero** Zone 1 tool-schema tokens and enforces explicit mode allowlists at execution time.
  - Preserved mid-turn atomic `toolCall`/`toolResult` pairing during model-invoked `cairn_close_task` — including Pi's sequential multi-tool turns where earlier tool results (e.g. `cairn_pin`) already sit behind the in-flight assistant turn — while also preserving a fresh Task N+1 user prompt when the model closes as its first action.
  - Rendered `[MODEL]` provenance tags consistently across Zone 3 survivors, Zone 4 in-place pins, `/cairn inspect`, `cairn_inspect`, and `formatCompactionPreservation`, with core `fold()` strictly protecting human Pins from `model_autonomous` mutation.
- **Live autonomous Tier-2 benchmark verification (`scripts/live-quality.ts`, `docs/benchmarks.md`, `README.md`):**
  - Added `--modes=autonomous` to `scripts/live-quality.ts` (zero `/cairn` commands sent by the harness).
  - On `anthropic/claude-sonnet-5-5`, `pi-cairn@0.4.0` in `autonomous` mode achieved **100.00 / 100** quality (44/44 checks, 440 fuzz trials, 0 warnings), **−75.5% input tokens** (`665,968` vs. `2,719,090` stock), and **−10.7% USD cost** (`$0.80124` vs. `$0.89705` stock), autonomously pinning 9 `[MODEL]` invariants, closing 9 tasks, and invoking `cairn_restore` twice to recover deleted-log markers.
- **Tests:** Added `tests/autonomous-controller.test.ts` covering all 3 controller tiers, dynamic tool toggling, human-pin protection, `[MODEL]` rendering, mid-turn close boundaries, and sequential multi-tool turns (**20/20 tests, 220 expect() calls passing**).

## 0.3.0 - 2026-12-20

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.6.0` with economics-aware Stage-1 masking (`src/provider-bridge.ts`, `src/projector.ts`, `src/index.ts`):** Added and exported `inferCacheWriteToReadRatio(modelId)` (25:1 Claude 5.x/Vertex/Bedrock, 12.5:1 Claude 4.x/3.x, 10:1 GPT-5/o3/o4 & Gemini Flash, 2:1 GPT-4o, 4:1 default) and passed `cacheEconomics` into `compactWorkingMaterial()` so Stage-1 skips unamortized mid-task cache rewrites under high cache-write pricing.
- **Surgical, read-only `cairn_restore` (`src/tools.ts`, `src/projector.ts`):** Switched `cairn_restore` to `cairn`'s pure read-only `session.readArchive()` with `query`, `contextLines`, `includeToolOutputs`, and `maxChars` (`24,000` default) — avoiding full-task raw log dumps and zero-mutation Zone 4 lookups without ever suppressing a subsequent human `/cairn restore <sameRef>` (`suppressedRestoreIds` matches legacy `(restoreId=...)` only).
- **Window & cache telemetry + plan-mode clarity (`src/commands.ts`, `src/session-manager.ts`, `src/tools.ts`):** Enriched `/cairn inspect` and `cairn_inspect` with `Window & Cache: ~<tok> working tok (compaction threshold ...) | idle <sec>s / <ttl>s TTL (WARM|COLD)`, and clarified plan-mode safety (_"writes no project files (safe in plan mode)"_) on all 5 `cairn_*` tool descriptions.
- **Reproducible 10-task deterministic output-quality suite (`scripts/live-quality.ts`, `scripts/quality-suite.ts`, `bun run live:quality`):** Added a zero-LLM-judge 10-task adversarial Policy Engine benchmark (ADR v1→v2→v3 contradictions, 224 KB log noise, deleted-log archive archaeology, 44 checks, 440 property-fuzz trials). On `anthropic/claude-sonnet-5-5`, `pi-cairn@0.3.0` achieved **100.00 / 100** quality with **−71.1% input tokens** and **−16.5% USD cost** (a **70.0-pp** cost swing from pre-fix +53.5%).

## 0.2.0 - 2026-12-20

### Features

- **Upgraded to `@sayedhfatimi/cairn@^0.5.0` with anchor-keyed snapshot caching (`src/branch-store.ts`, `src/session-manager.ts`):** Added `loadEvents({ afterSeq })` and a zero-disk-bloat, 32-entry LRU in-memory snapshot cache keyed by `${sessionId}::${anchorEventId}` (`snapshotIntervalEvents: 10`), delivering O(1 + delta) `ContextSession.resume()` across `saveCursor`, Pi message appends, and delta events while preserving strict `/tree` & `/fork` branch isolation and `reset()` invalidation.
- **Smarter Pi compaction coordination (`src/extension.ts`, `src/session-manager.ts`):** Automatically cancels redundant Pi `threshold` compaction when `cairn` has already pruned Zone 4 well below the model's context window, and reconciles `syncedMessageCount` against Pi's kept messages after real compaction so kept turns are never re-archived as duplicates.
- **Packaging (`package.json`):** Added `"engines": { "node": ">=18.0.0" }`.

### Fixed & Hardened

- **Configuration & branch resilience (`src/config.ts`, `src/branch-store.ts`):** Switched to Pi's `getAgentDir()`, sanitized all `BudgetConfig` patches (including `overrides.budget`) to match `cairn` validation rules, normalized `SessionId` comparisons, and hardened `foldBranchEntries` against corrupt or mixed custom entries.
- **Context projection & KV-cache stability (`src/projector.ts`):**
  - Attached `<cairn_working_context>` onto the most recent `user` message instead of appending a synthetic trailing `user` message — eliminating consecutive `user` turns after `toolResult` and keeping Zone 4 prefix cache-warm across multi-tool loops.
  - Skipped aborted/errored `assistant` messages, synthesized error placeholders for mid-history unpaired tool calls while waiting on tail in-flight calls, sanitized and deduplicated `ToolCallId`s, and stopped double-counting trailing `user` turns.
  - Switched `autoMask` to explicit Stage-1-only masking while preserving `ColdCacheAdvisory` across re-runs; preserved Zones 2–3, in-place pins, provisional proposals, and Stage-1 masks when `prepareRequest` returns blocked; deduplicated repeated `ArchiveRef` restores and suppressed intentionally masked `cairn_restore` tool outputs unless re-restored later.
- **Extension, command, and tool hardening (`src/extension.ts`, `src/commands.ts`, `src/tools.ts`, `src/session-manager.ts`):**
  - Reset `activeSystemPrompt` on `session_start`, added fail-open `try/catch` to the `context` hook, and serialized `refreshStatus`, `session_before_compact`, `session_compact`, and `cairn_inspect` via `runExclusive`.
  - Made `inspect()` strictly read-only (`snapshot: null` when inactive), added Active Lessons and plan proposal reasons to `formatInspection`, shortened long task IDs in `formatStatusBar`, warned on pending proposals during `/cairn close` / `/cairn abandon`, fixed multiline `/cairn` argument parsing and case-insensitive tab completions, guarded inactive branches before `getOrOpen()`, validated non-empty tool inputs, returned validated `kind` in `cairn_propose_pin` details, and trimmed `archiveRef`.
- **Docs & tests (`docs/usage.md`, `tests/projector.test.ts`, `tests/hardening.test.ts`):** Updated `minReclaimTokens: 2000` and `coldCacheMode`/`autoMask` documentation, asserted live Stage-1 masking in `projector.test.ts`, and added comprehensive hardening regression tests.

## 0.1.0 - 2026-12-20

Initial release of `@sayedhfatimi/pi-cairn` — a [Pi coding agent](https://pi.dev) (`pi >= 1.10`) package integrating [`@sayedhfatimi/cairn`](https://github.com/sayedhfatimi/cairn) for 4-zone KV-cache-aware context pruning, task boundaries, branch-native Pins/Lessons, and lossless archive restoration.

### Features

- **Official Pi Package (`pi install npm:@sayedhfatimi/pi-cairn`):** Declares `"keywords": ["pi-package"]`, `"pi": { "extensions": ["./src/index.ts"] }`, single runtime dependency (`@sayedhfatimi/cairn@^0.3.0`), and host-provided Pi peer dependencies (`"*"`).
- **Branch-native persistence (`src/branch-store.ts`):** Stores `cairn` events (`cairn:event`), boundary cursors (`cairn:cursor`), and append-only resets (`cairn:reset`) directly on Pi's JSONL session tree via `pi.appendEntry` and `ctx.sessionManager.getBranch()` — giving `/resume`, `/reload`, `/fork`, `/clone`, `/tree`, and `--no-session` branch-isolated `cairn` state with zero sidecar files.
- **Universal Zone 1 cache-warm context projector (`src/projector.ts`):** Keeps Pi's leading `SystemMessage` (base prompt + tools) 100% immutable across `/cairn close` on Anthropic, OpenAI, and Gemini; places Zones 2–3 cleanly at the top of the active conversation; prunes closed tasks at atomic `toolCall`/`toolResult` boundaries (zero LLM summarization); applies deterministic Stage-1 batch observation masking; deduplicates tool-restored archive spans to prevent cache busting; and passes through untouched when unused (zero-harm baseline).
- **Native Pi UX & orchestrator support (`src/commands.ts`, `src/tools.ts`, `src/extension.ts`):**
  - `/cairn` slash command with live TUI tab completion (`getArgumentCompletions`) and serialized RPC execution (`disposition: "handled"`, zero LLM cost).
  - Compact TUI footer status bar (`ctx.ui.setStatus("cairn", ...)`, guarded by `ctx.hasUI`).
  - 5 model-callable tools (`cairn_inspect`, `cairn_propose_pin`, `cairn_propose_lesson`, `cairn_propose_plan_update`, `cairn_restore`) enforcing `cairn`'s epistemic authority invariant.
  - `session_before_compact` / `session_compact` coordination and trusted project-local `.pi/cairn.json` / global `~/.pi/agent/cairn.json` config support.
- **Live verified 3-provider benchmarks (`docs/benchmarks.md`, `scripts/live-ab.ts`, `scripts/live-coding-sprint.ts`):** Verified live on `pi v1.10.0` across Anthropic (`−76.7%` input / `−46.9%` cost), OpenAI (`−69.1%` input / `−35.7%` cost), and Google Gemini (`−64.4%` input / `−3.7%` cost) on the 8-task real coding sprint with 3/3 `bun test` and `cairn_propose_pin` pass rates.
