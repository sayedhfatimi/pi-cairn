# Changelog

All notable changes to `@sayedhfatimi/pi-cairn` are documented in this file.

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
