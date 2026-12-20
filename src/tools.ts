import { StringEnum } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type ArchiveRef,
  parseArchiveRef,
  type RestoreOptions,
} from "@sayedhfatimi/cairn/core";
import { Type } from "typebox";
import type { PiModelInfo } from "./provider-bridge.js";
import { formatInspection, type PiCairnManager } from "./session-manager.js";

const DEFAULT_RESTORE_MAX_CHARS = 24_000;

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
}
