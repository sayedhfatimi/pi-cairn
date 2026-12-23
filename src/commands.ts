import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  APPROVAL_MODES,
  type ArchiveRef,
  asPinId,
  asProposalId,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  isOneOf,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
import type { PiCairnManager } from "./cairn-manager.js";
import { formatCloseResult, formatInspection } from "./format.js";
import type { PiModelInfo } from "./types.js";

/** What a `/cairn <sub> <rest>` handler receives. */
interface SubcommandContext {
  readonly manager: PiCairnManager;
  /** The lower-cased subcommand as typed (`status` reaches the `inspect` handler). */
  readonly sub: string;
  /** The trimmed text after the subcommand. */
  readonly rest: string;
  readonly model: PiModelInfo | undefined;
  /** `true` when Pi reported the agent idle (nothing can be in flight); see `ExecuteCairnCommandOptions`. */
  readonly agentIdle: boolean | undefined;
}

type SubcommandHandler = (cmd: SubcommandContext) => Promise<string>;

interface Subcommand {
  readonly name: string;
  /** Tab-completion description. */
  readonly description: string;
  /** Line in `/cairn help` (`help` itself has none). */
  readonly helpLine?: string;
  readonly run: SubcommandHandler;
}

const NO_ACTIVE_STATE = "No active cairn state on this Pi branch.";

async function inspectionText(
  manager: PiCairnManager,
  model: PiModelInfo | undefined,
): Promise<string> {
  const { snapshot, cursor } = await manager.inspect(model);
  return formatInspection(snapshot, cursor, {
    cacheTTLMs: manager.getOptions().defaultCacheTTLMs,
  });
}

async function closeOrAbandon({
  manager,
  sub,
  rest,
  model,
  agentIdle,
}: SubcommandContext): Promise<string> {
  if (rest.length === 0) {
    return `Usage: /cairn ${sub} <one-line task stub summary>`;
  }
  const outcome = sub === "close" ? "completed" : "abandoned";
  const closed = await manager.closeAndAdvanceTask({
    outcome,
    stubLine: rest,
    model,
    ...(agentIdle !== undefined ? { agentIdle } : {}),
  });
  const pendingWarning =
    closed.pendingProposalCount > 0
      ? ` (${closed.pendingProposalCount} pending proposal(s) remain unapproved — run "/cairn inspect")`
      : "";
  const keptWarning =
    closed.runKeptInView === true
      ? " The running prompt opened this task, so it and the run's work stay in view until the next close."
      : "";
  return formatCloseResult(outcome, closed, `${pendingWarning}${keptWarning}`);
}

/** The `/cairn` subcommands, in completion and help order. */
const SUBCOMMANDS: readonly Subcommand[] = [
  {
    name: "inspect",
    description:
      "Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
    helpLine:
      "  /cairn inspect                     Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
    run: ({ manager, model }) => inspectionText(manager, model),
  },
  {
    name: "plan",
    description: "Set or update the Zone 2 Living Plan",
    helpLine:
      "  /cairn plan <text>                 Set or update the Zone 2 Living Plan",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn plan <living plan text>";
      const session = await manager.getOrOpen(model);
      await session.updatePlan(rest, "Updated via /cairn plan");
      const rev = session.state.livingPlan?.revision ?? 1;
      return `Living Plan updated to rev ${rev}.`;
    },
  },
  {
    name: "pin",
    description:
      "Pin a settled decision in-place (promotes to Zone 3 on close)",
    helpLine:
      "  /cairn pin <text>                  Pin a settled decision (stays in-place in Zone 4; promotes on close)",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn pin <settled decision text>";
      const session = await manager.getOrOpen(model);
      const pinId = await session.pin({ kind: "verbatim", content: rest });
      return `Pinned ${pinId} in-place (Zone 4 — zero prefix invalidation; promotes to Zone 3 on /cairn close).`;
    },
  },
  {
    name: "unpin",
    description: "Deactivate an existing Pin by ID",
    helpLine: "  /cairn unpin <pinId>               Remove an active Pin",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn unpin <pinId>";
      if (!manager.hasActiveState()) return NO_ACTIVE_STATE;
      const session = await manager.getOrOpen(model);
      await session.unpin(asPinId(rest), "Unpinned via /cairn unpin");
      return `Unpinned ${rest}.`;
    },
  },
  {
    name: "lesson",
    description: "Record a durable cross-task Lesson (token-capped)",
    helpLine:
      "  /cairn lesson <text>               Add a durable Lesson (subject to token cap)",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn lesson <lesson text>";
      const session = await manager.getOrOpen(model);
      const lessonId = await session.addLesson(rest);
      return `Recorded Lesson ${lessonId}.`;
    },
  },
  {
    name: "close",
    description:
      "Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
    helpLine:
      "  /cairn close <stub summary>        Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
    run: closeOrAbandon,
  },
  {
    name: "abandon",
    description: "Abandon current task and reset Zone 4",
    helpLine:
      "  /cairn abandon <stub summary>      Abandon current task and reset Zone 4",
    run: closeOrAbandon,
  },
  {
    name: "restore",
    description: "Restore an archived task/turn/tool output by ArchiveRef",
    helpLine:
      "  /cairn restore <cairn://...>       Restore an archived task/turn/tool output into Zone 4",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) {
        return "Usage: /cairn restore <cairn://session/task[/turn[/toolCall]]>";
      }
      const ref = rest as ArchiveRef;
      parseArchiveRef(ref);
      if (!manager.hasActiveState()) {
        return "No active cairn state on this Pi branch to restore from.";
      }
      const session = await manager.getOrOpen(model);
      const restoreId = await session.restore(ref);
      return `Restored ${rest} into Zone 4 (restoreId=${restoreId}; Zones 1–3 prefix unchanged).`;
    },
  },
  {
    name: "approve",
    description: "Approve a pending model proposal by ID",
    helpLine:
      "  /cairn approve <proposalId>        Approve a pending model proposal",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn approve <proposalId>";
      if (!manager.hasActiveState()) return NO_ACTIVE_STATE;
      const session = await manager.getOrOpen(model);
      await session.approveProposal(asProposalId(rest));
      return `Approved proposal ${rest}.`;
    },
  },
  {
    name: "reject",
    description: "Reject a pending model proposal by ID",
    helpLine:
      "  /cairn reject <proposalId>         Reject a pending model proposal",
    run: async ({ manager, rest, model }) => {
      if (rest.length === 0) return "Usage: /cairn reject <proposalId>";
      if (!manager.hasActiveState()) return NO_ACTIVE_STATE;
      const session = await manager.getOrOpen(model);
      await session.rejectProposal(asProposalId(rest));
      return `Rejected proposal ${rest}.`;
    },
  },
  {
    name: "mask",
    description:
      "Run Stage-1 deterministic batch masking on older tool outputs",
    helpLine:
      "  /cairn mask                        Run Stage-1 deterministic batch masking on older tool outputs",
    run: async ({ manager, model }) => {
      if (!manager.hasActiveState()) {
        return "No active cairn state on this Pi branch to mask.";
      }
      const session = await manager.getOrOpen(model);
      const result = await session.compactWorkingMaterial({
        runStage1: true,
        runStage2: false,
      });
      return `Stage-1 masking complete: ${result.stage1MaskedCount} tool output(s) masked (~${result.stage1ReclaimedTokens} tokens reclaimed).`;
    },
  },
  {
    name: "mode",
    description: "Set epistemic approval mode (strict | provisional)",
    helpLine:
      "  /cairn mode <strict|provisional>   Set epistemic approval mode",
    run: async ({ manager, rest, model }) => {
      if (!isOneOf(APPROVAL_MODES, rest)) {
        return "Usage: /cairn mode <strict|provisional>";
      }
      const session = await manager.getOrOpen(model);
      await session.setApprovalMode(rest);
      return `Approval mode set to "${rest}".`;
    },
  },
  {
    name: "controller",
    description:
      "Set controller authority mode (human | reversible | autonomous)",
    helpLine:
      "  /cairn controller <human|reversible|autonomous> Set controller authority mode",
    run: async ({ manager, rest, model }) => {
      if (!isOneOf(CONTROLLER_MODES, rest)) {
        return "Usage: /cairn controller <human|reversible|autonomous>";
      }
      const session = await manager.getOrOpen(model);
      await session.setControllerMode(rest);
      return `Controller mode set to "${rest}".`;
    },
  },
  {
    name: "cold-cache",
    description: "Set cold-cache resume guardrail (advisory | confirm)",
    helpLine:
      "  /cairn cold-cache <advisory|confirm> Set cold-cache resume guardrail mode",
    run: async ({ manager, rest, model }) => {
      if (!isOneOf(COLD_CACHE_MODES, rest)) {
        return "Usage: /cairn cold-cache <advisory|confirm>";
      }
      const session = await manager.getOrOpen(model);
      await session.setColdCacheMode(rest);
      return `Cold-cache mode set to "${rest}".`;
    },
  },
  {
    name: "ack",
    description: "Acknowledge a cold-cache confirmation prompt",
    helpLine:
      "  /cairn ack                         Acknowledge a cold-cache confirmation guardrail",
    run: async ({ manager }) => {
      if (!manager.hasActiveState()) return NO_ACTIVE_STATE;
      await manager.acknowledgeNextColdCache();
      return "Cold-cache resume acknowledged for the next request.";
    },
  },
  {
    name: "reset",
    description: "Clear cairn state on this Pi branch (history stays intact)",
    helpLine:
      "  /cairn reset                       Clear cairn state for this Pi branch",
    run: async ({ manager }) => {
      await manager.resetSession();
      return "cairn state cleared for this Pi branch (transcript preserved).";
    },
  },
  {
    name: "help",
    description: "Show /cairn command reference",
    run: async () => HELP_TEXT,
  },
];

const HELP_TEXT = [
  "cairn commands (/cairn <subcommand>):",
  ...SUBCOMMANDS.flatMap((s) => (s.helpLine === undefined ? [] : [s.helpLine])),
].join("\n");

/** Handlers by subcommand name; `status` is an alias of `inspect`. */
const HANDLERS = new Map<string, SubcommandHandler>([
  ...SUBCOMMANDS.map((s): [string, SubcommandHandler] => [s.name, s.run]),
  ["status", ({ manager, model }) => inspectionText(manager, model)],
]);

/** Subcommands whose argument completes from a mode list. */
const MODE_ARGUMENTS = new Map<string, readonly string[]>([
  ["mode", APPROVAL_MODES],
  ["controller", CONTROLLER_MODES],
  ["cold-cache", COLD_CACHE_MODES],
]);

/** Provides live tab-completion in Pi's TUI for `/cairn <subcommand>`. */
export function getCairnArgumentCompletions(
  prefix: string,
): AutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  if (/\s/.test(trimmedStart)) {
    const [rawSub, ...restParts] = trimmedStart.split(/\s+/);
    const sub = rawSub?.toLowerCase() ?? "";
    const argPrefix = restParts.join(" ").toLowerCase();
    const modes = MODE_ARGUMENTS.get(sub);
    if (modes === undefined) return null;
    const matching = modes.filter((m) => m.startsWith(argPrefix));
    return matching.length > 0
      ? matching.map((m) => ({ value: `${sub} ${m}`, label: m }))
      : null;
  }

  const lower = trimmedStart.toLowerCase();
  const matches = SUBCOMMANDS.filter((s) => s.name.startsWith(lower));
  if (matches.length === 0) return null;
  return matches.map((s) => ({
    value: s.name,
    label: s.name,
    description: s.description,
  }));
}

/** Host state for `executeCairnCommand`. */
export interface ExecuteCairnCommandOptions {
  /**
   * Whether Pi's agent is idle (`ctx.isIdle()`). Pi runs commands at once, even mid-run:
   * `true` makes a close look for no in-flight tool call; `false` makes it keep the current
   * run's prompt in view. Omitted: only an unpaired tool call at the tail counts as in flight.
   */
  readonly agentIdle?: boolean | undefined;
}

export async function executeCairnCommand(
  manager: PiCairnManager,
  rawArgs: string,
  model?: PiModelInfo,
  options: ExecuteCairnCommandOptions = {},
): Promise<string> {
  return manager.runExclusive(() =>
    executeCairnCommandInner(manager, rawArgs, model, options.agentIdle),
  );
}

async function executeCairnCommandInner(
  manager: PiCairnManager,
  rawArgs: string,
  model: PiModelInfo | undefined,
  agentIdle: boolean | undefined,
): Promise<string> {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return `${await inspectionText(manager, model)}\n\nRun "/cairn help" for all subcommands.`;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const sub = (match?.[1] ?? trimmed).toLowerCase();
  const rest = (match?.[2] ?? "").trim();

  const handler = HANDLERS.get(sub);
  if (handler === undefined) {
    return `Unknown /cairn subcommand "${sub}".\n\n${HELP_TEXT}`;
  }
  return handler({ manager, sub, rest, model, agentIdle });
}
