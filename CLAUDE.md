# pi-cairn

Pi coding agent extension that runs `@sayedhfatimi/cairn` (4-zone KV-cache-aware context management) over Pi's session tree.

## Durable design memory

Specs, plans, decisions, trackers, and session logs live in `dev-vault` under `projects/cairn/` (cairn and both host plugins share one project):

- Project home: `~/Projects/dev-vault/projects/cairn/cairn.md`
- Open work (issue tracker): `~/Projects/dev-vault/projects/cairn/issues/open.md`
- Standing rules: `~/Projects/dev-vault/_shared/working-rules.md`

## Tooling & quality gate

- Use **`bun`** exclusively (`bun install`, `bun test`, `bun run check`). Never use npm/pnpm/yarn.
- Lint/format with **Biome** (`bun run lint`, `bun run lint:fix`).
- Before committing, `bun run check` (`biome check`, `tsc --noEmit`, `bun test`) must be green.
- Never run the `live:*` scripts without the owner: they call paid model APIs (and exit unless `PI_CAIRN_LIVE_TEST=1`).

## Behaviour that must not drift

- **Model-visible and persisted bytes are pinned by goldens** in `tests/golden/` (tool definitions, `/cairn` text and completions, Zones 2–4, a Pi branch written by 0.6.0). A refactor leaves every file in `tests/golden/__fixtures__/` unchanged; regenerate (`PI_CAIRN_UPDATE_GOLDENS=1 bun test tests/golden`) only for an owner-approved behaviour change, and say so in the changelog.
- **Persisted names never change:** the `cairn:event` / `cairn:cursor` / `cairn:reset` entry types, `PiSessionCursor` keys and turn ids (`pi-t…`).
- **Generic primitives belong in cairn core:** if logic is not Pi-specific (id sanitising, budget patches, cursor checks, mutexes, model-text constants), use or add the `@sayedhfatimi/cairn/core` export instead of a local copy.

## Paired changes with opencode-cairn

`sayedhfatimi/opencode-cairn` is this plugin's twin for OpenCode. A change to anything both plugins implement (tool names, descriptions and schemas, `/cairn` grammar and output, the Zone 2–4 renderers and nudge logic, cursor fields, config and budget keys, and `scripts/quality-suite.ts`, which stays identical in both repos apart from its line-1 comment naming the other copy) needs the matching change in opencode-cairn, or a tracker note saying why the plugins differ.
