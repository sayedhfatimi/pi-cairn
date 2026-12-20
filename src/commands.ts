import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  type ApprovalMode,
  type ArchiveRef,
  asPinId,
  asProposalId,
  type ColdCacheMode,
  type ControllerMode,
  parseArchiveRef,
} from "@sayedhfatimi/cairn/core";
import type { PiModelInfo } from "./provider-bridge.js";
import { formatInspection, type PiCairnManager } from "./session-manager.js";

const SUBCOMMANDS: readonly {
  readonly name: string;
  readonly description: string;
}[] = [
  {
    name: "inspect",
    description:
      "Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
  },
  { name: "plan", description: "Set or update the Zone 2 Living Plan" },
  {
    name: "pin",
    description:
      "Pin a settled decision in-place (promotes to Zone 3 on close)",
  },
  { name: "unpin", description: "Deactivate an existing Pin by ID" },
  {
    name: "lesson",
    description: "Record a durable cross-task Lesson (token-capped)",
  },
  {
    name: "close",
    description:
      "Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
  },
  { name: "abandon", description: "Abandon current task and reset Zone 4" },
  {
    name: "restore",
    description: "Restore an archived task/turn/tool output by ArchiveRef",
  },
  { name: "approve", description: "Approve a pending model proposal by ID" },
  { name: "reject", description: "Reject a pending model proposal by ID" },
  {
    name: "mask",
    description:
      "Run Stage-1 deterministic batch masking on older tool outputs",
  },
  {
    name: "mode",
    description: "Set epistemic approval mode (strict | provisional)",
  },
  {
    name: "controller",
    description:
      "Set controller authority mode (human | reversible | autonomous)",
  },
  {
    name: "cold-cache",
    description: "Set cold-cache resume guardrail (advisory | confirm)",
  },
  { name: "ack", description: "Acknowledge a cold-cache confirmation prompt" },
  {
    name: "reset",
    description: "Clear cairn state on this Pi branch (history stays intact)",
  },
  { name: "help", description: "Show /cairn command reference" },
];

const HELP_TEXT = [
  "cairn commands (/cairn <subcommand>):",
  "  /cairn inspect                     Show active task, Living Plan, Pins, Lessons, Stubs, and prefix FP",
  "  /cairn plan <text>                 Set or update the Zone 2 Living Plan",
  "  /cairn pin <text>                  Pin a settled decision (stays in-place in Zone 4; promotes on close)",
  "  /cairn unpin <pinId>               Remove an active Pin",
  "  /cairn lesson <text>               Add a durable Lesson (subject to token cap)",
  "  /cairn close <stub summary>        Zero-summarization task-boundary prune (resets Zone 4, promotes Pins)",
  "  /cairn abandon <stub summary>      Abandon current task and reset Zone 4",
  "  /cairn restore <cairn://...>       Restore an archived task/turn/tool output into Zone 4",
  "  /cairn approve <proposalId>        Approve a pending model proposal",
  "  /cairn reject <proposalId>         Reject a pending model proposal",
  "  /cairn mask                        Run Stage-1 deterministic batch masking on older tool outputs",
  "  /cairn mode <strict|provisional>   Set epistemic approval mode",
  "  /cairn controller <human|reversible|autonomous> Set controller authority mode",
  "  /cairn cold-cache <advisory|confirm> Set cold-cache resume guardrail mode",
  "  /cairn ack                         Acknowledge a cold-cache confirmation guardrail",
  "  /cairn reset                       Clear cairn state for this Pi branch",
].join("\n");

/** Provides live tab-completion in Pi's TUI for `/cairn <subcommand>`. */
export function getCairnArgumentCompletions(
  prefix: string,
): AutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  if (/\s/.test(trimmedStart)) {
    const [rawSub, ...restParts] = trimmedStart.split(/\s+/);
    const sub = rawSub?.toLowerCase() ?? "";
    const argPrefix = restParts.join(" ").toLowerCase();
    if (sub === "mode") {
      const modes = ["strict", "provisional"].filter((m) =>
        m.startsWith(argPrefix),
      );
      return modes.length > 0
        ? modes.map((m) => ({ value: `mode ${m}`, label: m }))
        : null;
    }
    if (sub === "controller") {
      const modes = ["human", "reversible", "autonomous"].filter((m) =>
        m.startsWith(argPrefix),
      );
      return modes.length > 0
        ? modes.map((m) => ({ value: `controller ${m}`, label: m }))
        : null;
    }
    if (sub === "cold-cache") {
      const modes = ["advisory", "confirm"].filter((m) =>
        m.startsWith(argPrefix),
      );
      return modes.length > 0
        ? modes.map((m) => ({ value: `cold-cache ${m}`, label: m }))
        : null;
    }
    return null;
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

export async function executeCairnCommand(
  manager: PiCairnManager,
  rawArgs: string,
  model?: PiModelInfo,
): Promise<string> {
  return manager.runExclusive(() =>
    executeCairnCommandInner(manager, rawArgs, model),
  );
}

async function executeCairnCommandInner(
  manager: PiCairnManager,
  rawArgs: string,
  model?: PiModelInfo,
): Promise<string> {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    const { snapshot, cursor } = await manager.inspect(model);
    return `${formatInspection(snapshot, cursor, { cacheTTLMs: manager.getOptions().defaultCacheTTLMs })}\n\nRun "/cairn help" for all subcommands.`;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const sub = (match?.[1] ?? trimmed).toLowerCase();
  const rest = (match?.[2] ?? "").trim();

  if (sub === "help") {
    return HELP_TEXT;
  }

  if (sub === "inspect" || sub === "status") {
    const { snapshot, cursor } = await manager.inspect(model);
    return formatInspection(snapshot, cursor, {
      cacheTTLMs: manager.getOptions().defaultCacheTTLMs,
    });
  }

  if (sub === "reset") {
    await manager.resetSession();
    return "cairn state cleared for this Pi branch (transcript preserved).";
  }

  if (sub === "close" || sub === "abandon") {
    if (rest.length === 0) {
      return `Usage: /cairn ${sub} <one-line task stub summary>`;
    }
    const outcome = sub === "close" ? "completed" : "abandoned";
    const closed = await manager.closeAndAdvanceTask({
      outcome,
      stubLine: rest,
      model,
    });
    const pendingWarning =
      closed.pendingProposalCount > 0
        ? ` (${closed.pendingProposalCount} pending proposal(s) remain unapproved — run "/cairn inspect")`
        : "";
    return `Task ${outcome} (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.${pendingWarning}`;
  }

  if (sub === "plan") {
    if (rest.length === 0) return "Usage: /cairn plan <living plan text>";
    const session = await manager.getOrOpen(model);
    await session.updatePlan(rest, "Updated via /cairn plan");
    const rev = session.state.livingPlan?.revision ?? 1;
    return `Living Plan updated to rev ${rev}.`;
  }

  if (sub === "pin") {
    if (rest.length === 0) return "Usage: /cairn pin <settled decision text>";
    const session = await manager.getOrOpen(model);
    const pinId = await session.pin({ kind: "verbatim", content: rest });
    return `Pinned ${pinId} in-place (Zone 4 — zero prefix invalidation; promotes to Zone 3 on /cairn close).`;
  }

  if (sub === "unpin") {
    if (rest.length === 0) return "Usage: /cairn unpin <pinId>";
    if (!manager.hasActiveState()) {
      return "No active cairn state on this Pi branch.";
    }
    const session = await manager.getOrOpen(model);
    await session.unpin(asPinId(rest), "Unpinned via /cairn unpin");
    return `Unpinned ${rest}.`;
  }

  if (sub === "lesson") {
    if (rest.length === 0) return "Usage: /cairn lesson <lesson text>";
    const session = await manager.getOrOpen(model);
    const lessonId = await session.addLesson(rest);
    return `Recorded Lesson ${lessonId}.`;
  }

  if (sub === "restore") {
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
  }

  if (sub === "approve") {
    if (rest.length === 0) return "Usage: /cairn approve <proposalId>";
    if (!manager.hasActiveState()) {
      return "No active cairn state on this Pi branch.";
    }
    const session = await manager.getOrOpen(model);
    await session.approveProposal(asProposalId(rest));
    return `Approved proposal ${rest}.`;
  }

  if (sub === "reject") {
    if (rest.length === 0) return "Usage: /cairn reject <proposalId>";
    if (!manager.hasActiveState()) {
      return "No active cairn state on this Pi branch.";
    }
    const session = await manager.getOrOpen(model);
    await session.rejectProposal(asProposalId(rest));
    return `Rejected proposal ${rest}.`;
  }

  if (sub === "mask") {
    if (!manager.hasActiveState()) {
      return "No active cairn state on this Pi branch to mask.";
    }
    const session = await manager.getOrOpen(model);
    const result = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    return `Stage-1 masking complete: ${result.stage1MaskedCount} tool output(s) masked (~${result.stage1ReclaimedTokens} tokens reclaimed).`;
  }

  if (sub === "mode") {
    if (rest !== "strict" && rest !== "provisional") {
      return "Usage: /cairn mode <strict|provisional>";
    }
    const session = await manager.getOrOpen(model);
    await session.setApprovalMode(rest as ApprovalMode);
    return `Approval mode set to "${rest}".`;
  }

  if (sub === "controller") {
    if (rest !== "human" && rest !== "reversible" && rest !== "autonomous") {
      return "Usage: /cairn controller <human|reversible|autonomous>";
    }
    const session = await manager.getOrOpen(model);
    await session.setControllerMode(rest as ControllerMode);
    return `Controller mode set to "${rest}".`;
  }

  if (sub === "cold-cache") {
    if (rest !== "advisory" && rest !== "confirm") {
      return "Usage: /cairn cold-cache <advisory|confirm>";
    }
    const session = await manager.getOrOpen(model);
    await session.setColdCacheMode(rest as ColdCacheMode);
    return `Cold-cache mode set to "${rest}".`;
  }

  if (sub === "ack") {
    if (!manager.hasActiveState()) {
      return "No active cairn state on this Pi branch.";
    }
    await manager.acknowledgeNextColdCache();
    return "Cold-cache resume acknowledged for the next request.";
  }

  return `Unknown /cairn subcommand "${sub}".\n\n${HELP_TEXT}`;
}
