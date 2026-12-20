# Changelog

All notable changes to `@sayedhfatimi/pi-cairn` are documented in this file.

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
