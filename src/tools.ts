import { StringEnum } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type ArchiveRef, parseArchiveRef } from "@sayedhfatimi/cairn/core";
import { Type } from "typebox";
import type { PiModelInfo } from "./provider-bridge.js";
import { formatInspection, type PiCairnManager } from "./session-manager.js";

function toModelInfo(ctx: ExtensionContext): PiModelInfo | undefined {
  if (ctx.model === undefined) return undefined;
  return {
    provider: ctx.model.provider,
    id: ctx.model.id,
    contextWindow: ctx.model.contextWindow,
  };
}

/**
 * Registers cairn's 5 model-callable tools on Pi's ExtensionAPI.
 *
 * Epistemic authority invariant: every write tool callable by the model creates a
 * `derived` proposal (never silently promoting to authoritative Zone 2/3 state).
 * Only human or orchestrator `/cairn approve <proposalId>` commands promote proposals.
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
      "Inspect cairn's current session state: Living Plan, consolidated Zone 3 Pins, in-place Zone 4 Pins, Lessons, archived Task Stubs (with ArchiveRefs), and pending proposals.",
    promptSnippet:
      "Inspect cairn Living Plan, Pins, Lessons, archived Task Stubs (ArchiveRefs), and pending proposals",
    promptGuidelines: [
      "Use cairn_inspect when you need to look up archived Task Stub ArchiveRefs or review current cairn pins and proposals.",
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { snapshot, cursor } = await manager.runExclusive(() =>
        manager.inspect(model),
      );
      return {
        content: [{ type: "text", text: formatInspection(snapshot, cursor) }],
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
      "Propose a durable Pin (settled technical decision, interface signature, or invariant) for human/orchestrator approval. Proposals remain derived until approved via /cairn approve <proposalId>.",
    promptSnippet:
      "Propose a durable technical decision or interface contract to pin (requires /cairn approve)",
    promptGuidelines: [
      "Use cairn_propose_pin when asked to propose a pin or when recording an important settled contract for human/orchestrator approval.",
    ],
    parameters: Type.Object({
      content: Type.String({
        description:
          "The concise settled decision, contract, or invariant to pin.",
      }),
      kind: Type.Optional(
        StringEnum(["verbatim", "distilled"] as const, {
          description:
            "Whether the pin is verbatim or distilled (defaults to distilled).",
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
      "Propose a durable cross-task Lesson for human/orchestrator approval. Remains derived until approved via /cairn approve <proposalId>.",
    promptSnippet:
      "Propose a durable cross-task engineering lesson (requires /cairn approve)",
    promptGuidelines: [
      "Use cairn_propose_lesson when proposing a reusable cross-task engineering rule for approval.",
    ],
    parameters: Type.Object({
      content: Type.String({
        description: "The durable engineering lesson to propose.",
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
      "Propose an update to the Zone 2 Living Plan for human/orchestrator approval. Remains derived until approved via /cairn approve <proposalId>.",
    promptSnippet:
      "Propose an update to the Zone 2 Living Plan (requires /cairn approve)",
    promptGuidelines: [
      "Use cairn_propose_plan_update when proposing a revision to the session's Living Plan.",
    ],
    parameters: Type.Object({
      content: Type.String({
        description: "The proposed full Living Plan markdown content.",
      }),
      reason: Type.String({
        description: "Short explanation of why the Living Plan should change.",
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
      "Restore verbatim content from a closed task, archived turn, or Stage-1 masked tool output using its ArchiveRef (cairn://<session>/<task>[/<turn>[/<toolCall>]]).",
    promptSnippet:
      "Restore verbatim archived content from a closed task or masked tool output by ArchiveRef",
    promptGuidelines: [
      "Only use cairn_restore when exact verbatim details from a closed task or masked tool output are NOT already answered by Zone 3 Active Pins, Lessons, or Task Stubs.",
    ],
    parameters: Type.Object({
      archiveRef: Type.String({
        description:
          "The ArchiveRef URI to restore (e.g. cairn://<session>/<task>).",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawRef = params.archiveRef.trim();
      const ref = rawRef as ArchiveRef;
      parseArchiveRef(ref);
      const model = toModelInfo(ctx);
      manager.updateContext(() => ctx.sessionManager, undefined, model);
      const { restoreId, content } = await manager.runExclusive(async () => {
        if (!manager.hasActiveState()) {
          throw new Error(
            "cairn_restore: no active cairn state on this Pi branch.",
          );
        }
        const session = await manager.getOrOpen(model);
        const id = await session.restore(ref);
        const span = session.state.restoredSpans.find(
          (s) => s.restoreId === id,
        );
        return { restoreId: id, content: span?.content ?? "(empty)" };
      });
      await refreshStatus(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Restored ${rawRef} (restoreId=${restoreId}):\n${content}`,
          },
        ],
        details: { archiveRef: rawRef, restoreId },
      };
    },
  });
}
