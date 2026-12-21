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
  type CanonicalSessionState,
  type ContextSession,
  type HarnessHeader,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionSnapshot,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@sayedhfatimi/cairn/core";
import { sanitizeCairnIdSegment } from "./branch-store.js";
import { inferCacheWriteToReadRatio } from "./provider-bridge.js";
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

      // Skip aborted/errored assistant messages (matching Pi's transform-messages.js)
      // and advance past any partial toolResults so syncedMessageCount never wedges.
      if (
        assistantMsg.stopReason === "error" ||
        assistantMsg.stopReason === "aborted"
      ) {
        let j = i + 1;
        while (j < messages.length && messages[j]?.role === "toolResult") {
          j += 1;
        }
        i = j;
        continue;
      }

      const toolCalls: ToolCall[] = [];
      const seenCallIds = new Set<string>();
      const textParts: TextBlock[] = [];
      for (const block of assistantMsg.content) {
        if (
          block.type === "toolCall" &&
          typeof block.name === "string" &&
          block.name.trim().length > 0 &&
          typeof block.id === "string" &&
          block.id.trim().length > 0
        ) {
          const sanitized = sanitizeCairnIdSegment(block.id, "tool");
          if (!seenCallIds.has(sanitized)) {
            seenCallIds.add(sanitized);
            toolCalls.push(block);
          }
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
        const sanitized = sanitizeCairnIdSegment(tr.toolCallId, "tool");
        toolResultsById.set(tr.toolCallId, {
          kind: "tool_result",
          toolCallId: asToolCallId(sanitized),
          content: text.length > 0 ? text : "(empty tool output)",
          ...(tr.isError ? { isError: true } : {}),
        });
        j += 1;
      }

      const allPaired = toolCalls.every((tc) => toolResultsById.has(tc.id));
      if (!allPaired) {
        // Only wait when at the tail of messages (tool execution still in flight).
        // If subsequent messages already exist, synthesize error placeholders for missing
        // tool results (matching Pi's transform-messages.js) so sync never stalls.
        if (j >= messages.length) {
          break;
        }
      }

      const toolUses: ToolUseBlock[] = [];
      const toolResults: ToolResultBlock[] = [];
      for (const tc of toolCalls) {
        const sanitizedId = asToolCallId(sanitizeCairnIdSegment(tc.id, "tool"));
        const resultBlock =
          toolResultsById.get(tc.id) ??
          ({
            kind: "tool_result",
            toolCallId: sanitizedId,
            content: "Tool execution was aborted or skipped.",
            isError: true,
          } satisfies ToolResultBlock);
        toolUses.push({
          kind: "tool_use",
          toolCallId: resultBlock.toolCallId,
          name: tc.name,
          input: tc.arguments,
          ...(tc.thoughtSignature !== undefined
            ? { providerMetadata: { thoughtSignature: tc.thoughtSignature } }
            : {}),
        });
        toolResults.push(resultBlock);
      }

      if (toolUses.length > 0) {
        turns.push({
          kind: "tool_exchange",
          turnId: allocTurnId(i),
          ...(textParts.length > 0 ? { assistantPreamble: textParts } : {}),
          toolUses,
          toolResults,
          timestamp: assistantMsg.timestamp ?? ts,
        });
        ts += 1;
      }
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
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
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
            `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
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

/** Fallback renderer for Zones 2–3 when `prepareRequest` returns blocked (never strips authoritative state). */
function renderZones23FromSnapshot(snapshot: SessionSnapshot): string {
  const sections: string[] = [];
  if (snapshot.livingPlan !== null) {
    sections.push(
      [
        `## Living Plan (rev ${snapshot.livingPlan.revision})`,
        snapshot.livingPlan.content,
      ].join("\n"),
    );
  }
  const z3Lines: string[] = [];
  if (snapshot.consolidatedPins.length > 0) {
    z3Lines.push(
      "### Active Pins (Authoritative Decisions — do not contradict)",
      ...snapshot.consolidatedPins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (snapshot.activeLessons.length > 0) {
    z3Lines.push(
      "### Lessons Learned",
      ...snapshot.activeLessons.map(
        (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
      ),
    );
  }
  if (snapshot.activeStubs.length > 0) {
    z3Lines.push(
      "### Completed / Archived Tasks (Restorable via cairn_restore)",
      ...snapshot.activeStubs.map(
        (stub) =>
          `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
      ),
    );
  }
  if (z3Lines.length > 0) {
    sections.push(["## Consolidated Survivors (cairn)", ...z3Lines].join("\n"));
  }
  if (sections.length === 0) return "";
  return [
    "<cairn_session_context>",
    ...sections,
    "</cairn_session_context>",
  ].join("\n\n");
}

function collectActiveTaskMaskMap(
  state: CanonicalSessionState,
): Map<string, string> {
  const map = new Map<string, string>();
  if (state.activeTaskId === null) return map;
  for (const batch of state.maskBatches) {
    if (batch.taskId !== state.activeTaskId) continue;
    for (const target of batch.targets) {
      if (
        target.targetKind !== "user_turn" &&
        target.toolCallId !== undefined
      ) {
        map.set(target.toolCallId, target.placeholder);
      }
    }
  }
  return map;
}

function buildZone4Envelope(
  projection: RequestProjection | null,
  state: CanonicalSessionState,
  advisories: readonly string[],
  suppressedRestoreIds: ReadonlySet<string>,
): string {
  const lines: string[] = [];
  const emittedRestoreRefs = new Set<string>();

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        const authTag = entry.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind}${authTag})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
        );
      }
    }
  } else if (state.activeTaskId !== null) {
    // Fallback when prepareRequest returned blocked: preserve active in-place pins,
    // restored spans, and provisional proposals (when in provisional mode).
    for (const pin of state.pins.values()) {
      if (
        pin.status === "active" &&
        pin.placement === "in-place" &&
        pin.createdTaskId === state.activeTaskId
      ) {
        const authTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${pin.pinId}, ${pin.kind}${authTag})]: ${pin.content}`,
        );
      }
    }
    for (let i = state.restoredSpans.length - 1; i >= 0; i--) {
      const span = state.restoredSpans[i];
      if (
        span !== undefined &&
        span.taskId === state.activeTaskId &&
        !suppressedRestoreIds.has(span.restoreId) &&
        !emittedRestoreRefs.has(span.archiveRef)
      ) {
        emittedRestoreRefs.add(span.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${span.archiveRef}]:`, span.content);
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            `[PROVISIONAL — UNAPPROVED] (${prop.proposalId}, ${prop.kind}): ${prop.payload.content}`,
          );
        }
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
 * Attaches Zone 4 in-place working context (mid-task Pins, manual restored spans,
 * provisional proposals, cold-cache notice) to the most recent `user` message in the active
 * task without mutating Zones 1–3, avoiding consecutive `role: "user"` messages after
 * `toolResult` turns AND keeping the Zone 4 prefix cache-warm across multi-tool loops.
 */
function appendTrailingContext(
  messages: readonly AgentMessage[],
  text: string,
  nowMs: number,
): AgentMessage[] {
  const next = [...messages];
  // Prefer the most recent `user` message so tool loops ([..., U, A1, TR1, A2, TR2]) keep U
  // byte-identical across every tool step and never emit consecutive `user` turns after `toolResult`.
  let targetIdx = -1;
  for (let idx = next.length - 1; idx >= 0; idx -= 1) {
    if (next[idx]?.role === "user") {
      targetIdx = idx;
      break;
    }
  }
  if (targetIdx >= 0) {
    const existing = next[targetIdx] as UserMessage;
    const suffixBlock: TextContent = { type: "text", text };
    const updatedContent: UserMessage["content"] =
      typeof existing.content === "string"
        ? [{ type: "text", text: existing.content }, suffixBlock]
        : [...existing.content, suffixBlock];
    next[targetIdx] = {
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
    const sanitized = sanitizeCairnIdSegment(msg.toolCallId, "tool");
    const placeholder =
      maskedByCallId.get(sanitized) ?? maskedByCallId.get(msg.toolCallId);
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
    snap.coldCacheMode === "confirm" ||
    snap.livingPlan !== null ||
    snap.consolidatedPins.length > 0 ||
    snap.inPlacePins.length > 0 ||
    snap.activeLessons.length > 0 ||
    snap.activeStubs.length > 0 ||
    snap.pendingProposals.length > 0 ||
    snap.restoredSpanCount > 0 ||
    snap.maskBatchCount > 0 ||
    snap.compactionCount > 0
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

/** Cheap in-memory token estimator for idle-session threshold checks (zero storage writes). */
export function estimatePiMessagesTokens(
  messages: readonly AgentMessage[],
): number {
  let chars = 0;
  for (const msg of messages) {
    if (msg.role === "user") {
      chars += extractContentText((msg as UserMessage).content).length;
    } else if (msg.role === "toolResult") {
      chars += extractContentText((msg as ToolResultMessage).content).length;
    } else if (msg.role === "assistant") {
      for (const block of (msg as AssistantMessage).content) {
        if (block.type === "text") {
          chars += block.text.length;
        } else if (block.type === "toolCall") {
          chars += block.name.length;
          try {
            chars += JSON.stringify(block.arguments ?? {}).length;
          } catch {
            // ignore non-serializable args
          }
        }
      }
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Minimum number of post-user messages (assistant + toolResult turns) within a single
 * user turn before falling back to anchoring a Zone 4 pressure nudge on a `toolResult`
 * message. Preferring `role === "user"` boundaries avoids models treating advisories
 * appended to tool outputs as untrusted data, while still nudging long single-prompt loops.
 */
const SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS = 6;

const SINGLE_TURN_SUBPHASE_HINT =
  " (In a long single-turn investigation or subagent run, you can call cairn_close_task after completing an evidence-gathering or research sub-phase — you stay in the same turn with a clean window while pinned findings remain in Zone 3.)";

/** Returns true when the tail message of `messages` (within `[safeStart, length)`) can carry an anchored Zone 4 nudge. */
export function isNudgeablePiTail(
  messages: readonly AgentMessage[],
  safeStart = 0,
): boolean {
  if (messages.length <= safeStart) return false;
  const tailIdx = messages.length - 1;
  const tailMsg = messages[tailIdx];
  if (tailMsg === undefined) return false;
  if (tailMsg.role === "user") return true;
  if (tailMsg.role !== "toolResult") return false;
  let lastUserIdx = -1;
  for (let i = tailIdx - 1; i >= safeStart; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const msgsSinceUser =
    lastUserIdx >= 0 ? tailIdx - lastUserIdx : tailIdx - safeStart + 1;
  return msgsSinceUser >= SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS;
}

/**
 * Anchors a deterministic once-per-task Zone 4 pressure advisory onto a single immutable
 * `user` or `toolResult` message so prior cached turns are never mutated and subsequent
 * turns in the same task stay 100% byte-identical for provider KV caches.
 */
function attachAnchoredNudgeToPiMessage(
  msg: AgentMessage,
  nudgeMessage: string,
): AgentMessage | null {
  const advisoryBlock: TextContent = {
    type: "text",
    text: `<cairn_advisory>\n${nudgeMessage}\n</cairn_advisory>`,
  };
  if (msg.role === "user") {
    const existing = msg as UserMessage;
    const updatedContent: UserMessage["content"] =
      typeof existing.content === "string"
        ? [{ type: "text", text: existing.content }, advisoryBlock]
        : [...existing.content, advisoryBlock];
    return {
      ...existing,
      content: updatedContent,
    };
  }
  if (msg.role === "toolResult") {
    const existing = msg as ToolResultMessage;
    return {
      ...existing,
      content: [...existing.content, advisoryBlock],
    };
  }
  return null;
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

  const historyShrank = messages.length < params.cursor.syncedMessageCount;
  let activeTaskStartIndex = historyShrank
    ? 0
    : Math.min(params.cursor.activeTaskStartIndex, messages.length);
  let syncedMessageCount = historyShrank
    ? 0
    : Math.min(params.cursor.syncedMessageCount, messages.length);

  // Advance pending boundary if /cairn close ran without branch message visibility.
  if (params.cursor.pendingBoundaryAdvance === true && !historyShrank) {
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

  const safeStart = snapToAtomicBoundary(messages, activeTaskStartIndex);
  const activeTaskId = session.state.activeTaskId;
  const autoMask = options.autoMask ?? true;
  const activeFeatures = hasAnyCairnFeatures(session, params.cursor);
  const nudgeEnabled =
    session.state.controllerMode !== "human" &&
    resolveZone4NudgeThreshold(session.state.budget) > 0;

  const carriedNudgeValid =
    nudgeEnabled &&
    !historyShrank &&
    params.cursor.pendingBoundaryAdvance !== true &&
    activeTaskId !== null &&
    params.cursor.nudgedTaskId === activeTaskId &&
    params.cursor.nudgedMsgIndex !== undefined &&
    params.cursor.nudgedMessage !== undefined &&
    params.cursor.nudgedMsgIndex >= safeStart &&
    params.cursor.nudgedMsgIndex < messages.length &&
    !(
      session.state.controllerMode === "reversible" &&
      params.cursor.nudgedMessage.includes("cairn_pin")
    );

  let nudgedTaskId: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedTaskId
    : undefined;
  let nudgedMsgIndex: number | undefined = carriedNudgeValid
    ? params.cursor.nudgedMsgIndex
    : undefined;
  let nudgedMessage: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedMessage
    : undefined;

  const buildUpdatedCursor = (): PiSessionCursor => ({
    activeTaskStartIndex: safeStart,
    syncedMessageCount,
    lastObservedMessageCount: messages.length,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: params.modelKey,
    ...(nudgedTaskId !== undefined &&
    nudgedMsgIndex !== undefined &&
    nudgedMessage !== undefined
      ? { nudgedTaskId, nudgedMsgIndex, nudgedMessage }
      : {}),
  });

  const header: HarnessHeader = {
    systemPrompt: params.systemPromptText || "Pi coding assistant",
  };

  if (!activeFeatures && !autoMask && !nudgeEnabled) {
    return {
      modified: false,
      cursor: buildUpdatedCursor(),
      prunedCount: 0,
      maskedCount: 0,
      zone23Injected: false,
      prefixFingerprint: null,
    };
  }

  // Avoid double-counting trailing user message when already ingested into activeTask.
  const lastMsg = messages[messages.length - 1];
  const trailingUserAlreadySynced =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    syncedMessageCount >= messages.length;
  const pendingInput: TextBlock[] =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    !trailingUserAlreadySynced
      ? extractTextBlocks(lastMsg.content)
      : [];

  // Run Stage-1 deterministic masking explicitly (never silently committing unprojected
  // Stage-2 compaction inside prepareRequest).
  let prepared = await session.prepareRequest(header, pendingInput, {
    autoCompact: false,
    acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
  });

  const zone4TotalTokens =
    prepared.telemetry.zoneTokens.zone4WorkingMaterial +
    prepared.telemetry.zoneTokens.pendingInput;
  const shouldRunStage1 =
    autoMask &&
    ((prepared.status === "ready" &&
      zone4TotalTokens > session.state.budget.compactionThreshold) ||
      (prepared.status === "blocked" &&
        prepared.reason.kind === "BudgetConflict" &&
        prepared.reason.cause === "working_material_overflow"));

  const initialAdvisories = prepared.advisories;
  if (shouldRunStage1) {
    const isHardOverflow =
      prepared.status === "blocked" &&
      prepared.reason.kind === "BudgetConflict" &&
      prepared.reason.cause === "working_material_overflow";
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
      cacheEconomics: {
        cacheWriteToReadRatio: inferCacheWriteToReadRatio(params.modelKey),
        expectedRemainingTurns: 4,
        forceForOverflow: isHardOverflow,
      },
    });
    if (masked.stage1MaskedCount > 0) {
      prepared = await session.prepareRequest(header, pendingInput, {
        autoCompact: false,
        acknowledgeColdCache: params.cursor.acknowledgeNextColdCache === true,
      });
    }
  }

  // Anchor Zone4PressureAdvisory at most once per task onto the brand-new tail message
  // (user or toolResult) so earlier cached turns stay untouched and subsequent turns stay
  // byte-identical without repeating the nudge.
  // Also verify the live active slice is actually near the threshold (e.g. not right after
  // Pi compacted the live transcript while canonical turns remain archived in cairn).
  const pressureAdvisory = prepared.advisories.find(
    (a) => a.kind === "Zone4PressureAdvisory",
  );
  let newlyAnchored = false;
  if (
    nudgedTaskId === undefined &&
    activeTaskId !== null &&
    pressureAdvisory !== undefined &&
    messages.length > safeStart &&
    estimatePiMessagesTokens(messages.slice(safeStart)) >=
      Math.floor(pressureAdvisory.nudgeThreshold * 0.85)
  ) {
    const tailIdx = messages.length - 1;
    const isFreshTail =
      historyShrank ||
      params.cursor.lastObservedMessageCount === 0 ||
      tailIdx >= params.cursor.lastObservedMessageCount;
    if (isFreshTail && isNudgeablePiTail(messages, safeStart)) {
      const tailMsg = messages[tailIdx];
      const isSingleTurnFallback = tailMsg?.role !== "user";
      nudgedTaskId = activeTaskId;
      nudgedMsgIndex = tailIdx;
      nudgedMessage = isSingleTurnFallback
        ? `${pressureAdvisory.message}${SINGLE_TURN_SUBPHASE_HINT}`
        : pressureAdvisory.message;
      newlyAnchored = true;
    }
  }

  const hasAnchoredNudge =
    nudgedMsgIndex !== undefined && nudgedMessage !== undefined;
  if (
    !activeFeatures &&
    session.state.maskBatches.length === 0 &&
    !hasAnchoredNudge
  ) {
    return {
      modified: false,
      cursor: buildUpdatedCursor(),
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
  const seenAdvisoryKinds = new Set<string>();
  for (const adv of [...prepared.advisories, ...initialAdvisories]) {
    if (adv.kind === "Zone4PressureAdvisory") continue;
    const key = `${adv.kind}:${adv.message}`;
    if (seenAdvisoryKinds.has(key)) continue;
    seenAdvisoryKinds.add(key);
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

  const prunedCount = safeStart;

  const maskedMap =
    projection !== null
      ? (() => {
          const m = new Map<string, string>();
          for (const entry of projection.zone4WorkingMaterial) {
            if (
              entry.kind === "turn_group" &&
              entry.maskedToolOutputs !== undefined
            ) {
              for (const mask of entry.maskedToolOutputs) {
                m.set(mask.toolCallId, mask.placeholder);
              }
            }
          }
          return m;
        })()
      : collectActiveTaskMaskMap(session.state);

  const sliced = messages.slice(safeStart);

  // Legacy dedup: suppress ONLY specific `restoreId`s that were already emitted (or masked)
  // as tool-results by pre-readArchive versions of `cairn_restore`. Read-only `cairn_restore`
  // tool results never append SpanRestored events and MUST NEVER suppress a subsequent human
  // `/cairn restore <sameRef>` in the same task.
  const extractLegacyRestoreIds = (rawText: string): string[] => {
    const ids: string[] = [];
    const re = /Restored cairn:\/\/[^\s"'\\,})\]]+ \(restoreId=([^\s)]+)\)/g;
    let m: RegExpExecArray | null = re.exec(rawText);
    while (m !== null) {
      if (m[1] !== undefined) ids.push(m[1]);
      m = re.exec(rawText);
    }
    return ids;
  };

  const suppressedRestoreIds = new Set<string>();
  for (const msg of sliced) {
    if (msg.role !== "toolResult") continue;
    const tr = msg as ToolResultMessage;
    if (tr.toolName !== "cairn_restore" || tr.isError) continue;
    const rawText = extractContentText(tr.content);
    for (const restoreId of extractLegacyRestoreIds(rawText)) {
      suppressedRestoreIds.add(restoreId);
    }
  }

  const { messages: maskedMessages, maskedCount } =
    applyStage1MasksToPiMessages(sliced, maskedMap);

  let nudgeApplied = false;
  if (nudgedMsgIndex !== undefined && nudgedMessage !== undefined) {
    const relIdx = nudgedMsgIndex - safeStart;
    const targetMsg = maskedMessages[relIdx];
    // Only apply onto an unmasked target message at its exact active-slice index.
    if (
      relIdx >= 0 &&
      relIdx < maskedMessages.length &&
      targetMsg !== undefined &&
      targetMsg === sliced[relIdx]
    ) {
      const annotated = attachAnchoredNudgeToPiMessage(
        targetMsg,
        nudgedMessage,
      );
      if (annotated !== null) {
        maskedMessages[relIdx] = annotated;
        nudgeApplied = true;
      }
    }
  }
  // If a brand-new nudge could not be delivered (e.g. maskRecencyTurns === 0 masked the
  // tail message on the same turn), clear the anchor so the task can still nudge later.
  if (newlyAnchored && !nudgeApplied) {
    nudgedTaskId = undefined;
    nudgedMsgIndex = undefined;
    nudgedMessage = undefined;
  }

  // Never drop Zones 2–3 even when prepareRequest returned blocked!
  const zone23Text =
    projection !== null
      ? renderZones23(projection)
      : renderZones23FromSnapshot(session.inspect());
  const zone4Text = buildZone4Envelope(
    projection,
    session.state,
    advisories,
    suppressedRestoreIds,
  );

  const hasAnyMutation =
    prunedCount > 0 ||
    maskedCount > 0 ||
    nudgeApplied ||
    zone23Text.length > 0 ||
    zone4Text.length > 0;

  if (!hasAnyMutation) {
    return {
      modified: false,
      cursor: buildUpdatedCursor(),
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
  } else if (
    projectedMessages.length > 0 &&
    projectedMessages[0]?.role === "assistant"
  ) {
    projectedMessages = prependLeadingContext(
      projectedMessages,
      "[Task boundary — previous task archived to Zone 3]",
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
    cursor: buildUpdatedCursor(),
    prunedCount,
    maskedCount,
    zone23Injected: zone23Text.length > 0,
    prefixFingerprint: projection?.prefixFingerprint ?? null,
  };
}
