import { StringEnum } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type ArchiveRef,
  asPinId,
  type ControllerMode,
  parseArchiveRef,
  type RestoreOptions,
  type SessionSnapshot,
} from "@sayedhfatimi/cairn/core";
import { Type } from "typebox";
import type { PiModelInfo } from "./provider-bridge.js";
import { formatInspection, type PiCairnManager } from "./session-manager.js";

const DEFAULT_RESTORE_MAX_CHARS = 24_000;
const MODEL_PIN_HYGIENE_THRESHOLD = 3;
const MAX_HYGIENE_PIN_LIST = 10;

function formatModelPinHygieneHint(snapshot: SessionSnapshot): string {
  const modelPins = [
    ...snapshot.consolidatedPins,
    ...snapshot.inPlacePins,
  ].filter((p) => p.authority === "model_autonomous");
  if (modelPins.length < MODEL_PIN_HYGIENE_THRESHOLD) {
    return "";
  }
  const shown = modelPins.slice(0, MAX_HYGIENE_PIN_LIST);
  const overflow = modelPins.length - shown.length;
  const lines = shown.map((p) => {
    const compact = p.content.replace(/\s+/g, " ").trim();
    const preview =
      compact.length > 72 ? `${compact.slice(0, 72)}...` : compact;
    return `  - ${p.pinId}: ${preview}`;
  });
  if (overflow > 0) {
    lines.push(`  ... and ${overflow} more (run cairn_inspect for full list)`);
  }
  return `\nActive [MODEL] pins (${modelPins.length}):\n${lines.join("\n")}\nTip: update rolling status/progress pins with cairn_supersede_pin(oldPinId, ...) or remove obsolete ones with cairn_unpin(pinId) instead of stacking duplicates.`;
}

export const REVERSIBLE_CAIRN_TOOLS = [
  "cairn_close_task",
  "cairn_abandon_task",
] as const;

export const AUTONOMOUS_ONLY_CAIRN_TOOLS = [
  "cairn_pin",
  "cairn_unpin",
  "cairn_supersede_pin",
] as const;

export const ALL_CONTROLLER_CAIRN_TOOLS: readonly string[] = [
  ...REVERSIBLE_CAIRN_TOOLS,
  ...AUTONOMOUS_ONLY_CAIRN_TOOLS,
];

const CONTROLLER_TOOL_SET = new Set<string>(ALL_CONTROLLER_CAIRN_TOOLS);

/** Returns the autonomous cairn tool names permitted for the given controllerMode. */
export function getAllowedControllerTools(
  mode: ControllerMode,
): readonly string[] {
  if (mode === "autonomous") {
    return ALL_CONTROLLER_CAIRN_TOOLS;
  }
  if (mode === "reversible") {
    return REVERSIBLE_CAIRN_TOOLS;
  }
  return [];
}

/**
 * Synchronizes Pi's active tool list for cairn's controller-gated tools while leaving
 * all non-cairn tools and base cairn tools untouched. Keeps Zone 1 tool schemas 100%
 * unchanged when `controllerMode` is `"human"`.
 */
export function syncActiveControllerTools(
  pi: ExtensionAPI,
  mode: ControllerMode,
): void {
  if (
    typeof pi.getActiveTools !== "function" ||
    typeof pi.setActiveTools !== "function"
  ) {
    return;
  }
  const allowed = getAllowedControllerTools(mode);
  const allowedSet = new Set<string>(allowed);
  const current = pi.getActiveTools();
  const next = current.filter(
    (name) => !CONTROLLER_TOOL_SET.has(name) || allowedSet.has(name),
  );
  const nextSet = new Set(next);
  for (const name of allowed) {
    if (!nextSet.has(name)) {
      next.push(name);
      nextSet.add(name);
    }
  }
  if (
    next.length === current.length &&
    next.every((name, idx) => name === current[idx])
  ) {
    return;
  }
  pi.setActiveTools(next);
}

function toModelInfo(ctx: ExtensionContext): PiModelInfo | undefined {
  if (ctx.model === undefined) return undefined;
  return {
    provider: ctx.model.provider,
    id: ctx.model.id,
    contextWindow: ctx.model.contextWindow,
  };
}

/**
 * Registers cairn's model-callable tools on Pi's ExtensionAPI.
 *
 * - Base tools (always active): `cairn_inspect`, `cairn_restore`, `cairn_propose_pin`,
 *   `cairn_propose_lesson`, `cairn_propose_plan_update`.
 * - Reversible-tier tools (`defaultActive: false`, enabled in `reversible` or `autonomous` mode):
 *   `cairn_close_task`, `cairn_abandon_task`.
 * - Autonomous-tier tools (`defaultActive: false`, enabled in `autonomous` mode only):
 *   `cairn_pin`, `cairn_unpin`, `cairn_supersede_pin` (strictly scoped to `[MODEL]` pins).
 */
export function registerCairnTools(
  pi: ExtensionAPI,
  manager: PiCairnManager,
  refreshStatus: (ctx: ExtensionContext) => Promise<void>,
): void {
  pi.registerTool({
    name: "cairn_inspect",
    label: "cairn inspect",
    description:
      "Inspect cairn Living Plan, Pins, Lessons, archived Task Stubs (ArchiveRefs), pending proposals, and Zone 4 working-window / warm-vs-cold cache telemetry. Read-only; writes no project files (safe in plan mode).",
    promptSnippet:
      "Inspect cairn plan, pins, lessons, archive refs, window/cache state",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { snapshot, cursor } = await manager.runExclusive(() =>
        manager.inspect(model),
      );
      return {
        content: [
          {
            type: "text",
            text: formatInspection(snapshot, cursor, {
              cacheTTLMs: manager.getOptions().defaultCacheTTLMs,
            }),
          },
        ],
        details: {
          sessionId: snapshot?.sessionId ?? null,
          activeTaskId: snapshot?.activeTask?.taskId ?? null,
          eventCount: snapshot?.eventCount ?? 0,
        },
      };
    },
  });

  pi.registerTool({
    name: "cairn_propose_pin",
    label: "cairn propose pin",
    description:
      "Propose a durable Pin (settled decision, contract, or invariant) for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    promptSnippet: "Propose a durable Pin for /cairn approve",
    parameters: Type.Object({
      content: Type.String({
        description: "Concise settled decision, contract, or invariant.",
      }),
      kind: Type.Optional(
        StringEnum(["verbatim", "distilled"] as const, {
          description: "verbatim or distilled (default distilled).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = params.content.trim();
      if (content.length === 0) {
        throw new Error("cairn_propose_pin: content must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const kind =
        params.kind === "verbatim" || params.kind === "distilled"
          ? params.kind
          : "distilled";
      const proposalId = await manager.runExclusive(async () => {
        const session = await manager.getOrOpen(model);
        return session.proposePin({
          kind,
          content,
        });
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Proposed Pin (${proposalId}, status=pending). Run "/cairn approve ${proposalId}" to promote it.`,
          },
        ],
        details: { proposalId, kind },
      };
    },
  });

  pi.registerTool({
    name: "cairn_propose_lesson",
    label: "cairn propose lesson",
    description:
      "Propose a durable cross-task Lesson for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    promptSnippet: "Propose a cross-task Lesson for /cairn approve",
    parameters: Type.Object({
      content: Type.String({
        description: "Durable engineering lesson.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = params.content.trim();
      if (content.length === 0) {
        throw new Error("cairn_propose_lesson: content must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const proposalId = await manager.runExclusive(async () => {
        const session = await manager.getOrOpen(model);
        return session.proposeLesson(content);
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Proposed Lesson (${proposalId}, status=pending). Run "/cairn approve ${proposalId}" to accept it.`,
          },
        ],
        details: { proposalId },
      };
    },
  });

  pi.registerTool({
    name: "cairn_propose_plan_update",
    label: "cairn propose plan update",
    description:
      "Propose a Zone 2 Living Plan update for /cairn approve. Modifies session context only; writes no project files (safe in plan mode).",
    promptSnippet: "Propose a Living Plan update for /cairn approve",
    parameters: Type.Object({
      content: Type.String({
        description: "Proposed full Living Plan markdown.",
      }),
      reason: Type.String({
        description: "Short reason for the update.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = params.content.trim();
      const reason = params.reason.trim();
      if (content.length === 0) {
        throw new Error(
          "cairn_propose_plan_update: content must not be empty.",
        );
      }
      if (reason.length === 0) {
        throw new Error("cairn_propose_plan_update: reason must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const proposalId = await manager.runExclusive(async () => {
        const session = await manager.getOrOpen(model);
        return session.proposePlanUpdate(content, reason);
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Proposed Living Plan update (${proposalId}, status=pending). Run "/cairn approve ${proposalId}" to promote it.`,
          },
        ],
        details: { proposalId },
      };
    },
  });

  pi.registerTool({
    name: "cairn_restore",
    label: "cairn restore",
    description:
      "Read-only lookup of archived content by ArchiveRef (cairn://<session>/<task>[/<turn>[/<toolCall>]]). Pass `query` (e.g. 'term1|term2') or `includeToolOutputs: false` to fetch only matching lines or replies instead of huge raw logs. Writes no project files (safe in plan mode).",
    promptSnippet:
      "Restore archived task/turn/tool content by ArchiveRef (prefer `query` or `includeToolOutputs: false` for large archives)",
    promptGuidelines: [
      "Only call cairn_restore when exact verbatim details are NOT already in Zone 3 Pins, Lessons, or Task Stubs, and ALWAYS pass `query` (supports `term1|term2` OR terms) or `includeToolOutputs: false` instead of dumping an entire task verbatim.",
    ],
    parameters: Type.Object({
      archiveRef: Type.String({
        description: "ArchiveRef URI (e.g. cairn://<session>/<task>).",
      }),
      query: Type.Optional(
        Type.String({
          description:
            "Case-insensitive filter (substring or `|`-separated OR terms) returning only matching lines + context.",
        }),
      ),
      contextLines: Type.Optional(
        Type.Number({
          description: "Context lines around each query match (default 2).",
        }),
      ),
      includeToolOutputs: Type.Optional(
        Type.Boolean({
          description:
            "Include raw tool outputs (default true; set false for compact prompts/replies).",
        }),
      ),
      maxChars: Type.Optional(
        Type.Number({
          description:
            "Max characters to return (default 24000; pass a larger value only when full verbatim output is required).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawRef = params.archiveRef.trim();
      const ref = rawRef as ArchiveRef;
      parseArchiveRef(ref);
      const restoreOptions: RestoreOptions = {
        ...(typeof params.query === "string" && params.query.trim().length > 0
          ? { query: params.query.trim() }
          : {}),
        ...(typeof params.contextLines === "number" &&
        Number.isFinite(params.contextLines)
          ? { contextLines: params.contextLines }
          : {}),
        ...(typeof params.includeToolOutputs === "boolean"
          ? { includeToolOutputs: params.includeToolOutputs }
          : {}),
        maxChars:
          typeof params.maxChars === "number" &&
          Number.isFinite(params.maxChars) &&
          params.maxChars > 0
            ? params.maxChars
            : DEFAULT_RESTORE_MAX_CHARS,
      };
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { content } = await manager.runExclusive(async () => {
        if (!manager.hasActiveState()) {
          throw new Error(
            "cairn_restore: no active cairn state on this Pi branch.",
          );
        }
        const session = await manager.getOrOpen(model);
        // Pure read-only archive lookup: tool-result delivers content at immutable turn position
        // without injecting a moving Zone 4 <cairn_working_context> restored span.
        const resolved = session.readArchive(ref, restoreOptions);
        return {
          content: resolved.content.length > 0 ? resolved.content : "(empty)",
        };
      });
      return {
        content: [
          {
            type: "text",
            text: `Restored ${rawRef} (read-only):\n${content}`,
          },
        ],
        details: {
          archiveRef: rawRef,
          ...(restoreOptions.query ? { query: restoreOptions.query } : {}),
        },
      };
    },
  });

  // --- Reversible-tier tools (defaultActive: false; enabled in "reversible" | "autonomous") ---

  pi.registerTool({
    name: "cairn_close_task",
    label: "cairn close task",
    defaultActive: false,
    description:
      "Close and archive a completed task or sub-phase with a concise one-line stub, promoting any active in-place Pins to Zone 3 and pruning Zone 4 working context losslessly (restorable via cairn_restore). Safe mid-turn during long single-prompt investigations or subagents — you stay in the same turn with a clean window. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    promptSnippet:
      "Close completed task into a Zone 3 stub and prune Zone 4 losslessly",
    parameters: Type.Object({
      stubLine: Type.String({
        description:
          "Concise one-line summary of the completed task (decisions, files, key outcomes).",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const stubLine = params.stubLine.trim();
      if (stubLine.length === 0) {
        throw new Error("cairn_close_task: stubLine must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { closed, pinHygieneHint } = await manager.runExclusive(
        async () => {
          const mode = await manager.getEffectiveControllerMode(model);
          if (mode !== "reversible" && mode !== "autonomous") {
            throw new Error(
              `cairn_close_task is disabled in controllerMode "${mode}". Enable with "/cairn controller reversible" or "/cairn controller autonomous".`,
            );
          }
          const result = await manager.closeAndAdvanceTask({
            outcome: "completed",
            stubLine,
            actor: "model_autonomous",
            model,
          });
          let hint = "";
          if (mode === "autonomous") {
            const { snapshot } = await manager.inspect(model);
            if (snapshot !== null) {
              hint = formatModelPinHygieneHint(snapshot);
            }
          }
          return { closed: result, pinHygieneHint: hint };
        },
      );
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Task completed (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.${pinHygieneHint}`,
          },
        ],
        details: {
          stubId: closed.stubId,
          archiveRef: closed.archiveRef,
          promotedCount: closed.promotedCount,
          nextTaskId: closed.nextTaskId,
          prunedMessageCount: closed.prunedMessageCount,
        },
      };
    },
  });

  pi.registerTool({
    name: "cairn_abandon_task",
    label: "cairn abandon task",
    defaultActive: false,
    description:
      "Abandon the current dead-end task with a concise one-line stub, archiving its transcript losslessly and resetting Zone 4. Requires controllerMode 'reversible' or 'autonomous'. Writes no project files.",
    promptSnippet:
      "Abandon dead-end task into a Zone 3 stub and reset Zone 4 losslessly",
    parameters: Type.Object({
      stubLine: Type.String({
        description: "Concise one-line summary of why the task was abandoned.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const stubLine = params.stubLine.trim();
      if (stubLine.length === 0) {
        throw new Error("cairn_abandon_task: stubLine must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const closed = await manager.runExclusive(async () => {
        const mode = await manager.getEffectiveControllerMode(model);
        if (mode !== "reversible" && mode !== "autonomous") {
          throw new Error(
            `cairn_abandon_task is disabled in controllerMode "${mode}". Enable with "/cairn controller reversible" or "/cairn controller autonomous".`,
          );
        }
        return manager.closeAndAdvanceTask({
          outcome: "abandoned",
          stubLine,
          actor: "model_autonomous",
          model,
        });
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Task abandoned (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.`,
          },
        ],
        details: {
          stubId: closed.stubId,
          archiveRef: closed.archiveRef,
          promotedCount: closed.promotedCount,
          nextTaskId: closed.nextTaskId,
          prunedMessageCount: closed.prunedMessageCount,
        },
      };
    },
  });

  // --- Autonomous-tier tools (defaultActive: false; enabled in "autonomous" only) ---

  pi.registerTool({
    name: "cairn_pin",
    label: "cairn pin",
    defaultActive: false,
    description:
      "Create an in-place [MODEL] Pin (settled finding, contract, or invariant) that stays in Zone 4 with zero prefix invalidation and promotes to Zone 3 on cairn_close_task. For rolling status or progress updates, prefer cairn_supersede_pin(oldPinId, ...) instead of stacking duplicate pins. Requires controllerMode 'autonomous'. Cannot mutate human Pins. Writes no project files.",
    promptSnippet: "Create an in-place [MODEL] Pin (autonomous mode)",
    parameters: Type.Object({
      content: Type.String({
        description: "Concise settled decision, contract, or key finding.",
      }),
      kind: Type.Optional(
        StringEnum(["verbatim", "distilled"] as const, {
          description: "verbatim or distilled (default distilled).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = params.content.trim();
      if (content.length === 0) {
        throw new Error("cairn_pin: content must not be empty.");
      }
      const kind =
        params.kind === "verbatim" || params.kind === "distilled"
          ? params.kind
          : "distilled";
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { pinId, pinHygieneHint } = await manager.runExclusive(async () => {
        const mode = await manager.getEffectiveControllerMode(model);
        if (mode !== "autonomous") {
          throw new Error(
            `cairn_pin requires controllerMode "autonomous" (current: "${mode}"). Enable with "/cairn controller autonomous" or use cairn_propose_pin.`,
          );
        }
        const session = await manager.getOrOpen(model);
        const createdId = await session.pin({
          kind,
          content,
          actor: "model_autonomous",
        });
        return {
          pinId: createdId,
          pinHygieneHint: formatModelPinHygieneHint(session.inspect()),
        };
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Pinned ${pinId} [MODEL] in-place (Zone 4 — promotes to Zone 3 on cairn_close_task).${pinHygieneHint}`,
          },
        ],
        details: { pinId, kind, authority: "model_autonomous" },
      };
    },
  });

  pi.registerTool({
    name: "cairn_unpin",
    label: "cairn unpin",
    defaultActive: false,
    description:
      "Unpin an existing [MODEL] Pin by pinId. Strictly cannot unpin human-authored Pins. Requires controllerMode 'autonomous'. Writes no project files.",
    promptSnippet: "Unpin an existing [MODEL] Pin by ID (autonomous mode)",
    parameters: Type.Object({
      pinId: Type.String({
        description: "ID of the [MODEL] Pin to unpin.",
      }),
      reason: Type.Optional(
        Type.String({
          description: "Short reason for unpinning.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawPinId = params.pinId.trim();
      if (rawPinId.length === 0) {
        throw new Error("cairn_unpin: pinId must not be empty.");
      }
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      await manager.runExclusive(async () => {
        const mode = await manager.getEffectiveControllerMode(model);
        if (mode !== "autonomous") {
          throw new Error(
            `cairn_unpin requires controllerMode "autonomous" (current: "${mode}").`,
          );
        }
        if (!manager.hasActiveState()) {
          throw new Error("cairn_unpin: no active cairn state on this branch.");
        }
        const session = await manager.getOrOpen(model);
        await session.unpin(
          asPinId(rawPinId),
          params.reason?.trim() || "Unpinned via cairn_unpin",
          { actor: "model_autonomous" },
        );
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Unpinned [MODEL] Pin ${rawPinId}.`,
          },
        ],
        details: { pinId: rawPinId },
      };
    },
  });

  pi.registerTool({
    name: "cairn_supersede_pin",
    label: "cairn supersede pin",
    defaultActive: false,
    description:
      "Replace an existing [MODEL] Pin with updated content. Strictly cannot supersede human-authored Pins. Requires controllerMode 'autonomous'. Writes no project files.",
    promptSnippet: "Supersede an existing [MODEL] Pin (autonomous mode)",
    parameters: Type.Object({
      oldPinId: Type.String({
        description: "ID of the [MODEL] Pin to supersede.",
      }),
      content: Type.String({
        description: "Updated Pin content.",
      }),
      kind: Type.Optional(
        StringEnum(["verbatim", "distilled"] as const, {
          description: "verbatim or distilled (default distilled).",
        }),
      ),
      reason: Type.Optional(
        Type.String({
          description: "Short reason for superseding.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawOldPinId = params.oldPinId.trim();
      const content = params.content.trim();
      if (rawOldPinId.length === 0) {
        throw new Error("cairn_supersede_pin: oldPinId must not be empty.");
      }
      if (content.length === 0) {
        throw new Error("cairn_supersede_pin: content must not be empty.");
      }
      const kind =
        params.kind === "verbatim" || params.kind === "distilled"
          ? params.kind
          : "distilled";
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const newPinId = await manager.runExclusive(async () => {
        const mode = await manager.getEffectiveControllerMode(model);
        if (mode !== "autonomous") {
          throw new Error(
            `cairn_supersede_pin requires controllerMode "autonomous" (current: "${mode}").`,
          );
        }
        if (!manager.hasActiveState()) {
          throw new Error(
            "cairn_supersede_pin: no active cairn state on this branch.",
          );
        }
        const session = await manager.getOrOpen(model);
        return session.supersedePin(asPinId(rawOldPinId), {
          kind,
          content,
          reason: params.reason?.trim() || "Superseded via cairn_supersede_pin",
          actor: "model_autonomous",
        });
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Superseded [MODEL] Pin ${rawOldPinId} with ${newPinId} [MODEL].`,
          },
        ],
        details: {
          oldPinId: rawOldPinId,
          newPinId,
          kind,
          authority: "model_autonomous",
        },
      };
    },
  });
}
