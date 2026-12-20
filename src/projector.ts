import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  type AtomicTurnGroup,
  asToolCallId,
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type RequestProjection,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@sayedhfatimi/cairn/core";
import type { PiCairnOptions, PiSessionCursor } from "./types.js";

function extractContentText(
  content:
    | string
    | readonly { readonly type: string; readonly text?: string }[],
): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractTextBlocks(
  content:
    | string
    | readonly { readonly type: string; readonly text?: string }[],
): TextBlock[] {
  const text = extractContentText(content).trim();
  return text.length > 0 ? [{ kind: "text", text }] : [];
}

/**
 * Snaps a slice start index forward so we NEVER slice in the middle of an
 * assistant(toolCall) + toolResult exchange.
 */
export function snapToAtomicBoundary(
  messages: readonly AgentMessage[],
  rawStartIndex: number,
): number {
  let start = Math.max(0, Math.min(rawStartIndex, messages.length));
  while (start < messages.length && messages[start]?.role === "toolResult") {
    start += 1;
  }
  return start;
}

/**
 * Converts a slice of Pi AgentMessages into cairn AtomicTurnGroups,
 * pairing assistant ToolCalls with their immediately following ToolResultMessages 1-to-1.
 */
export function convertPiMessagesToTurns(
  messages: readonly AgentMessage[],
  startOffset: number,
  nowMs: number,
  nextTurnSeq = 0,
): {
  readonly turns: readonly AtomicTurnGroup[];
  readonly nextSyncedCount: number;
} {
  const turns: AtomicTurnGroup[] = [];
  let i = Math.max(0, startOffset);
  let ts = nowMs;
  let turnSeq = nextTurnSeq;

  const allocTurnId = (msgIndex: number) => {
    const id = asTurnId(`pi-t${turnSeq}-m${msgIndex}`);
    turnSeq += 1;
    return id;
  };

  while (i < messages.length) {
    const msg = messages[i];
    if (msg === undefined) break;

    if (msg.role === "user") {
      const content = extractTextBlocks(msg.content);
      if (content.length > 0) {
        turns.push({
          kind: "user_turn",
          turnId: allocTurnId(i),
          content,
          timestamp: msg.timestamp ?? ts,
        });
        ts += 1;
      }
      i += 1;
      continue;
    }

    if (msg.role === "bashExecution") {
      if (!msg.excludeFromContext) {
        const text = `$ ${msg.command}\n${msg.output}`.trim();
        if (text.length > 0) {
          turns.push({
            kind: "user_turn",
            turnId: allocTurnId(i),
            content: [{ kind: "text", text }],
            timestamp: msg.timestamp ?? ts,
          });
          ts += 1;
        }
      }
      i += 1;
      continue;
    }

    if (msg.role === "custom") {
      const content = extractTextBlocks(msg.content);
      if (content.length > 0) {
        turns.push({
          kind: "user_turn",
          turnId: allocTurnId(i),
          content,
          timestamp: msg.timestamp ?? ts,
        });
        ts += 1;
      }
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const assistantMsg = msg as AssistantMessage;
      const toolCalls: ToolCall[] = [];
      const textParts: TextBlock[] = [];
      for (const block of assistantMsg.content) {
        if (block.type === "toolCall") {
          toolCalls.push(block);
        } else if (block.type === "text" && block.text.trim().length > 0) {
          textParts.push({ kind: "text", text: block.text });
        }
      }

      if (toolCalls.length === 0) {
        if (textParts.length > 0) {
          turns.push({
            kind: "assistant_turn",
            turnId: allocTurnId(i),
            content: textParts,
            timestamp: assistantMsg.timestamp ?? ts,
          });
          ts += 1;
        }
        i += 1;
        continue;
      }

      const toolResultsById = new Map<string, ToolResultBlock>();
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === "toolResult") {
        const tr = messages[j] as ToolResultMessage;
        const text = extractContentText(tr.content);
        toolResultsById.set(tr.toolCallId, {
          kind: "tool_result",
          toolCallId: asToolCallId(tr.toolCallId),
          content: text.length > 0 ? text : "(empty tool output)",
          ...(tr.isError ? { isError: true } : {}),
        });
        j += 1;
      }

      const allPaired = toolCalls.every((tc) => toolResultsById.has(tc.id));
      if (!allPaired) {
        // Wait until all tool results land so we never emit an orphaned toolCall.
        break;
      }

      const toolUses: ToolUseBlock[] = [];
      const toolResults: ToolResultBlock[] = [];
      for (const tc of toolCalls) {
        const resultBlock = toolResultsById.get(tc.id);
        if (resultBlock === undefined) continue;
        toolUses.push({
          kind: "tool_use",
          toolCallId: asToolCallId(tc.id),
          name: tc.name,
          input: tc.arguments,
          ...(tc.thoughtSignature !== undefined
            ? { providerMetadata: { thoughtSignature: tc.thoughtSignature } }
            : {}),
        });
        toolResults.push(resultBlock);
      }

      turns.push({
        kind: "tool_exchange",
        turnId: allocTurnId(i),
        ...(textParts.length > 0 ? { assistantPreamble: textParts } : {}),
        toolUses,
        toolResults,
        timestamp: assistantMsg.timestamp ?? ts,
      });
      ts += 1;
      i = j;
      continue;
    }

    // Stray toolResult or summary messages advance safely.
    i += 1;
  }

  return { turns, nextSyncedCount: i };
}

/** Formats cairn Zones 2–3 (Living Plan + Consolidated Survivors) cleanly for model injection. */
export function renderZones23(projection: RequestProjection): string {
  const sections: string[] = [];

  if (projection.zone2LivingPlan !== null) {
    sections.push(
      [
        `## Living Plan (rev ${projection.zone2LivingPlan.revision})`,
        projection.zone2LivingPlan.content,
      ].join("\n"),
    );
  }

  const z3 = projection.zone3Survivors;
  if (z3 !== null) {
    const z3Lines: string[] = [];
    if (z3.activePins.length > 0) {
      z3Lines.push(
        "### Active Pins (Authoritative Decisions — do not contradict)",
        ...z3.activePins.map(
          (pin) =>
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}) ${pin.content}`,
        ),
      );
    }
    if (z3.activeLessons.length > 0) {
      z3Lines.push(
        "### Lessons Learned",
        ...z3.activeLessons.map(
          (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
        ),
      );
    }
    if (z3.taskStubs.length > 0) {
      z3Lines.push(
        "### Completed / Archived Tasks (Restorable via cairn_restore)",
        ...z3.taskStubs.map(
          (stub) =>
            `- [${stub.outcome}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
        ),
      );
    }
    if (z3Lines.length > 0) {
      sections.push(
        ["## Consolidated Survivors (cairn)", ...z3Lines].join("\n"),
      );
    }
  }

  if (sections.length === 0) return "";
  return [
    "<cairn_session_context>",
    ...sections,
    "</cairn_session_context>",
  ].join("\n\n");
}

function buildZone4Envelope(
  projection: RequestProjection | null,
  advisories: readonly string[],
  restoredRefsInToolResults: ReadonlySet<string>,
): string {
  const lines: string[] = [];

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        // When restored via the cairn_restore tool, the verbatim content is already present
        // at its immutable turn position inside the toolResult; skip duplicating it at the tail.
        if (restoredRefsInToolResults.has(entry.archiveRef)) {
          continue;
        }
        lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
        );
      }
    }
  }

  for (const note of advisories) {
    lines.push(`[cairn advisory]: ${note}`);
  }

  if (lines.length === 0) return "";
  return ["<cairn_working_context>", ...lines, "</cairn_working_context>"].join(
    "\n",
  );
}

/**
 * Prepends a text block to the leading user message (or inserts a leading user message)
 * so Pi's Zone 1 SystemMessage stays 100% immutable across Anthropic, OpenAI, and Gemini.
 */
function prependLeadingContext(
  messages: readonly AgentMessage[],
  text: string,
  nowMs: number,
): AgentMessage[] {
  const next = [...messages];
  const first = next[0];
  if (first !== undefined && first.role === "user") {
    const existing = first as UserMessage;
    const prefixBlock: TextContent = { type: "text", text };
    const updatedContent: UserMessage["content"] =
      typeof existing.content === "string"
        ? [prefixBlock, { type: "text", text: existing.content }]
        : [prefixBlock, ...existing.content];
    next[0] = {
      ...existing,
      content: updatedContent,
    };
    return next;
  }

  const synthetic: UserMessage = {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: nowMs,
  };
  return [synthetic, ...next];
}

/**
 * Appends Zone 4 in-place working context (mid-task Pins, restored archive spans,
 * provisional proposals, cold-cache notice) at the tail without mutating Zones 1–3.
 */
function appendTrailingContext(
  messages: readonly AgentMessage[],
  text: string,
  nowMs: number,
): AgentMessage[] {
  const next = [...messages];
  const lastIdx = next.length - 1;
  const last = lastIdx >= 0 ? next[lastIdx] : undefined;
  if (last !== undefined && last.role === "user") {
    const existing = last as UserMessage;
    const suffixBlock: TextContent = { type: "text", text };
    const updatedContent: UserMessage["content"] =
      typeof existing.content === "string"
        ? [{ type: "text", text: existing.content }, suffixBlock]
        : [...existing.content, suffixBlock];
    next[lastIdx] = {
      ...existing,
      content: updatedContent,
    };
    return next;
  }

  const synthetic: UserMessage = {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: nowMs,
  };
  next.push(synthetic);
  return next;
}

/**
 * Applies cairn Stage-1 observation masking in place to Pi ToolResultMessages
 * while preserving toolCallId, toolName, isError, and 1-to-1 tool pairing.
 */
function applyStage1MasksToPiMessages(
  messages: readonly AgentMessage[],
  maskedByCallId: ReadonlyMap<string, string>,
): { readonly messages: AgentMessage[]; readonly maskedCount: number } {
  if (maskedByCallId.size === 0) {
    return { messages: [...messages], maskedCount: 0 };
  }

  let maskedCount = 0;
  const updated = messages.map((msg) => {
    if (msg.role !== "toolResult") return msg;
    const placeholder = maskedByCallId.get(msg.toolCallId);
    if (placeholder === undefined) return msg;
    maskedCount += 1;
    return {
      ...msg,
      content: [{ type: "text" as const, text: placeholder }],
    };
  });

  return { messages: updated, maskedCount };
}

function hasAnyCairnFeatures(
  session: ContextSession<RequestProjection>,
  cursor: PiSessionCursor,
): boolean {
  const snap = session.inspect();
  return (
    cursor.activeTaskStartIndex > 0 ||
    cursor.pendingBoundaryAdvance === true ||
    snap.livingPlan !== null ||
    snap.consolidatedPins.length > 0 ||
    snap.inPlacePins.length > 0 ||
    snap.activeLessons.length > 0 ||
    snap.activeStubs.length > 0 ||
    snap.pendingProposals.length > 0 ||
    snap.restoredSpanCount > 0 ||
    snap.maskBatchCount > 0
  );
}

export interface PiProjectionResult {
  readonly modified: boolean;
  readonly messages?: AgentMessage[];
  readonly cursor: PiSessionCursor;
  readonly prunedCount: number;
  readonly maskedCount: number;
  readonly zone23Injected: boolean;
  readonly prefixFingerprint: string | null;
}

/**
 * Projects Pi's `context` event messages through a cairn ContextSession.
 *
 * Guarantees:
 * - Zero-harm baseline: returns `{ modified: false }` when no cairn features are active.
 * - Universal Zone 1 cache-warmth: Pi's leading SystemMessage is never mutated;
 *   Zones 2–3 are placed cleanly at the top of the projected conversation.
 * - Atomic tool-call pairing: never orphans a ToolCall or ToolResultMessage.
 */
export async function projectPiContext(params: {
  readonly session: ContextSession<RequestProjection>;
  readonly cursor: PiSessionCursor;
  readonly messages: readonly AgentMessage[];
  readonly systemPromptText: string;
  readonly modelKey: string;
  readonly options: PiCairnOptions;
  readonly nowMs?: number;
}): Promise<PiProjectionResult> {
  const nowMs = params.nowMs ?? Date.now();
  const { session, messages, options } = params;

  let activeTaskStartIndex = Math.min(
    params.cursor.activeTaskStartIndex,
    messages.length,
  );
  let syncedMessageCount = Math.min(
    params.cursor.syncedMessageCount,
    messages.length,
  );

  // Advance pending boundary if /cairn close ran without branch message visibility.
  if (params.cursor.pendingBoundaryAdvance === true) {
    const trailingIsUser =
      messages.length > 0 && messages[messages.length - 1]?.role === "user";
    const boundary = trailingIsUser ? messages.length - 1 : messages.length;
    activeTaskStartIndex = snapToAtomicBoundary(messages, boundary);
    syncedMessageCount = Math.max(syncedMessageCount, activeTaskStartIndex);
  }

  // Sync newly completed Pi turns into cairn's canonical event stream.
  const { turns, nextSyncedCount } = convertPiMessagesToTurns(
    messages,
    syncedMessageCount,
    nowMs,
    session.state.turns.size,
  );
  for (const turn of turns) {
    if (turn.kind === "assistant_turn") {
      await session.recordResponse(turn);
    } else {
      await session.recordTurn(turn);
    }
  }
  syncedMessageCount = nextSyncedCount;

  const updatedCursor: PiSessionCursor = {
    activeTaskStartIndex,
    syncedMessageCount,
    lastObservedMessageCount: messages.length,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: params.modelKey,
  };

  const header: HarnessHeader = {
    systemPrompt: params.systemPromptText || "Pi coding assistant",
  };

  const autoMask = options.autoMask ?? true;
  const activeFeatures = hasAnyCairnFeatures(session, params.cursor);

  if (!activeFeatures && !autoMask) {
    return {
      modified: false,
      cursor: updatedCursor,
      prunedCount: 0,
      maskedCount: 0,
      zone23Injected: false,
      prefixFingerprint: null,
    };
  }

  const lastMsg = messages[messages.length - 1];
  const pendingInput: TextBlock[] =
    lastMsg !== undefined && lastMsg.role === "user"
      ? extractTextBlocks(lastMsg.content)
      : [];

  const prepared = await session.prepareRequest(header, pendingInput, {
    autoCompact: autoMask,
    acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
  });

  if (!activeFeatures && session.state.maskBatches.length === 0) {
    return {
      modified: false,
      cursor: updatedCursor,
      prunedCount: 0,
      maskedCount: 0,
      zone23Injected: false,
      prefixFingerprint:
        prepared.status === "ready"
          ? prepared.projection.prefixFingerprint
          : null,
    };
  }

  const advisories: string[] = [];
  for (const adv of prepared.advisories) {
    advisories.push(adv.message);
  }

  let projection: RequestProjection | null = null;
  if (prepared.status === "ready") {
    projection = prepared.projection;
  } else if (prepared.reason.kind === "ColdCacheConfirmation") {
    advisories.push(
      `${prepared.reason.message} Run "/cairn ack" or "/cairn close <stub>" to trim context.`,
    );
  } else if (prepared.reason.kind === "BudgetConflict") {
    advisories.push(
      `${prepared.reason.message} Unpin stale pins or run "/cairn close <stub>".`,
    );
  }

  const safeStart = snapToAtomicBoundary(messages, activeTaskStartIndex);
  const prunedCount = safeStart;

  const maskedMap = new Map<string, string>();
  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (
        entry.kind === "turn_group" &&
        entry.maskedToolOutputs !== undefined
      ) {
        for (const mask of entry.maskedToolOutputs) {
          maskedMap.set(mask.toolCallId, mask.placeholder);
        }
      }
    }
  }

  const sliced = messages.slice(safeStart);
  const { messages: maskedMessages, maskedCount } =
    applyStage1MasksToPiMessages(sliced, maskedMap);

  // Detect archiveRefs already returned verbatim by a cairn_restore toolResult in the active task.
  const restoredRefsInToolResults = new Set<string>();
  for (const msg of sliced) {
    if (msg.role !== "toolResult") continue;
    const tr = msg as ToolResultMessage;
    if (tr.toolName !== "cairn_restore") continue;
    const text = extractContentText(tr.content);
    const match = text.match(/^Restored (cairn:\/\/[^\s]+)/);
    if (match?.[1]) {
      restoredRefsInToolResults.add(match[1]);
    }
  }

  const zone23Text = projection !== null ? renderZones23(projection) : "";
  const zone4Text = buildZone4Envelope(
    projection,
    advisories,
    restoredRefsInToolResults,
  );

  const hasAnyMutation =
    prunedCount > 0 ||
    maskedCount > 0 ||
    zone23Text.length > 0 ||
    zone4Text.length > 0;

  if (!hasAnyMutation) {
    return {
      modified: false,
      cursor: { ...updatedCursor, activeTaskStartIndex: safeStart },
      prunedCount: 0,
      maskedCount: 0,
      zone23Injected: false,
      prefixFingerprint: projection?.prefixFingerprint ?? null,
    };
  }

  let projectedMessages: AgentMessage[] = maskedMessages;
  if (zone23Text.length > 0) {
    projectedMessages = prependLeadingContext(
      projectedMessages,
      zone23Text,
      nowMs,
    );
  }
  if (zone4Text.length > 0) {
    projectedMessages = appendTrailingContext(
      projectedMessages,
      zone4Text,
      nowMs,
    );
  }

  return {
    modified: true,
    messages: projectedMessages,
    cursor: { ...updatedCursor, activeTaskStartIndex: safeStart },
    prunedCount,
    maskedCount,
    zone23Injected: zone23Text.length > 0,
    prefixFingerprint: projection?.prefixFingerprint ?? null,
  };
}
