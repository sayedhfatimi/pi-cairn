import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  ABORTED_TOOL_RESULT_TEXT,
  type AtomicTurnGroup,
  asToolCallId,
  asTurnId,
  type ContextSession,
  type RequestProjection,
  sanitizeIdSegment,
  type TextBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "@sayedhfatimi/cairn/core";
import { APPROX_CHARS_PER_TOKEN } from "./types.js";

export function extractContentText(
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

export function extractTextBlocks(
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

/** `convertPiMessagesToTurns` result: the turns and the message count now synced. */
export interface PiTurnConversion {
  readonly turns: readonly AtomicTurnGroup[];
  readonly nextSyncedCount: number;
}

/** A converted turn with its span in the Pi message list: `[msgIndex, end)`. */
export interface PiTurnSpan {
  readonly turnGroup: AtomicTurnGroup;
  /** Index of the message the turn starts at (the assistant message of a tool exchange). */
  readonly msgIndex: number;
  /** Index just past the turn's span (past a tool exchange's tool results). */
  readonly end: number;
}

/** `convertPiMessagesToSpans` result: each turn with its span, and where conversion stopped. */
export interface PiSpanConversion {
  readonly spans: readonly PiTurnSpan[];
  readonly nextSyncedCount: number;
}

/**
 * `convertPiMessagesToTurns` with each turn's span in `messages` (the same turns, ids and
 * timestamps). Recording resumes after a matched turn at its span's `end`.
 */
export function convertPiMessagesToSpans(
  messages: readonly AgentMessage[],
  startOffset: number,
  nowMs: number,
  nextTurnSeq = 0,
): PiSpanConversion {
  const ends: number[] = [];
  const { turns, nextSyncedCount } = convertWithSpanEnds(
    messages,
    startOffset,
    nowMs,
    nextTurnSeq,
    ends,
  );
  return {
    spans: turns.map((turnGroup, k) => ({
      turnGroup,
      msgIndex: parsePiTurnMsgIndex(turnGroup.turnId) ?? 0,
      end: ends[k] ?? nextSyncedCount,
    })),
    nextSyncedCount,
  };
}

const PI_TURN_ID_PATTERN = /^pi-t\d+-m(\d+)$/;

/** The host message index in a Pi turn id (`pi-t<seq>-m<msgIndex>`), or `undefined`. */
export function parsePiTurnMsgIndex(turnId: string): number | undefined {
  const match = PI_TURN_ID_PATTERN.exec(turnId);
  if (match === null) return undefined;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) ? index : undefined;
}

/** Records converted turns in order: assistant turns as responses, the rest as turns. */
export async function recordPiTurns(
  session: ContextSession<RequestProjection>,
  turns: readonly AtomicTurnGroup[],
): Promise<void> {
  for (const turn of turns) {
    if (turn.kind === "assistant_turn") {
      await session.recordResponse(turn);
    } else {
      await session.recordTurn(turn);
    }
  }
}

/**
 * An assistant message's valid tool calls (non-blank name and id, first of each sanitised
 * id) and non-blank text blocks, in order.
 */
function splitAssistantContent(content: AssistantMessage["content"]): {
  readonly toolCalls: ToolCall[];
  readonly textParts: TextBlock[];
} {
  const toolCalls: ToolCall[] = [];
  const seenCallIds = new Set<string>();
  const textParts: TextBlock[] = [];
  for (const block of content) {
    if (
      block.type === "toolCall" &&
      typeof block.name === "string" &&
      block.name.trim().length > 0 &&
      typeof block.id === "string" &&
      block.id.trim().length > 0
    ) {
      const sanitized = sanitizeIdSegment(block.id, "tool");
      if (!seenCallIds.has(sanitized)) {
        seenCallIds.add(sanitized);
        toolCalls.push(block);
      }
    } else if (block.type === "text" && block.text.trim().length > 0) {
      textParts.push({ kind: "text", text: block.text });
    }
  }
  return { toolCalls, textParts };
}

/**
 * The run of `toolResult` messages starting at `start`, keyed by Pi toolCallId, and the
 * index just past it.
 */
function readFollowingToolResults(
  messages: readonly AgentMessage[],
  start: number,
): {
  readonly toolResultsById: Map<string, ToolResultBlock>;
  readonly end: number;
} {
  const toolResultsById = new Map<string, ToolResultBlock>();
  let j = start;
  while (j < messages.length && messages[j]?.role === "toolResult") {
    const toolResult = messages[j] as ToolResultMessage;
    const text = extractContentText(toolResult.content);
    const sanitized = sanitizeIdSegment(toolResult.toolCallId, "tool");
    toolResultsById.set(toolResult.toolCallId, {
      kind: "tool_result",
      toolCallId: asToolCallId(sanitized),
      content: text.length > 0 ? text : "(empty tool output)",
      ...(toolResult.isError ? { isError: true } : {}),
    });
    j += 1;
  }
  return { toolResultsById, end: j };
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
): PiTurnConversion {
  return convertWithSpanEnds(messages, startOffset, nowMs, nextTurnSeq, []);
}

/** The converter; pushes each turn's span end onto `ends` (one per turn, in order). */
function convertWithSpanEnds(
  messages: readonly AgentMessage[],
  startOffset: number,
  nowMs: number,
  nextTurnSeq: number,
  ends: number[],
): PiTurnConversion {
  const turns: AtomicTurnGroup[] = [];
  let i = Math.max(0, startOffset);
  let ts = nowMs;
  let turnSeq = nextTurnSeq;

  const allocTurnId = (msgIndex: number) => {
    const id = asTurnId(`pi-t${turnSeq}-m${msgIndex}`);
    turnSeq += 1;
    return id;
  };

  /** Records a `user_turn` for the message at `msgIndex` unless it has no text. */
  const pushUserTurn = (
    msgIndex: number,
    content: TextBlock[],
    timestamp: number | undefined,
  ): void => {
    if (content.length === 0) return;
    turns.push({
      kind: "user_turn",
      turnId: allocTurnId(msgIndex),
      content,
      timestamp: timestamp ?? ts,
    });
    ts += 1;
  };

  while (i < messages.length) {
    // Each iteration adds at most one turn and the next starts where its span ends.
    if (turns.length > ends.length) ends.push(i);
    const msg = messages[i];
    if (msg === undefined) break;

    if (msg.role === "user" || msg.role === "custom") {
      pushUserTurn(i, extractTextBlocks(msg.content), msg.timestamp);
      i += 1;
      continue;
    }

    if (msg.role === "bashExecution") {
      if (!msg.excludeFromContext) {
        const text = `$ ${msg.command}\n${msg.output}`.trim();
        pushUserTurn(
          i,
          text.length > 0 ? [{ kind: "text", text }] : [],
          msg.timestamp,
        );
      }
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const assistantMsg = msg;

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

      const { toolCalls, textParts } = splitAssistantContent(
        assistantMsg.content,
      );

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

      const { toolResultsById, end: j } = readFollowingToolResults(
        messages,
        i + 1,
      );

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
        const sanitizedId = asToolCallId(sanitizeIdSegment(tc.id, "tool"));
        const resultBlock =
          toolResultsById.get(tc.id) ??
          ({
            kind: "tool_result",
            toolCallId: sanitizedId,
            content: ABORTED_TOOL_RESULT_TEXT,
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
  if (turns.length > ends.length) ends.push(i);

  return { turns, nextSyncedCount: i };
}

/**
 * A user message's content with `block` added first or last (string content becomes a
 * leading text block).
 */
function withTextBlock(
  content: UserMessage["content"],
  block: TextContent,
  at: "start" | "end",
): UserMessage["content"] {
  const blocks: UserMessage["content"] =
    typeof content === "string" ? [{ type: "text", text: content }] : content;
  return at === "start" ? [block, ...blocks] : [...blocks, block];
}

/**
 * Prepends a text block to the leading user message (or inserts a leading user message)
 * so Pi's Zone 1 SystemMessage stays 100% immutable across Anthropic, OpenAI, and Gemini.
 */
export function prependLeadingContext(
  messages: readonly AgentMessage[],
  text: string,
  nowMs: number,
): AgentMessage[] {
  const next = [...messages];
  const first = next[0];
  if (first !== undefined && first.role === "user") {
    const existing = first;
    const updatedContent = withTextBlock(
      existing.content,
      { type: "text", text },
      "start",
    );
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
export function appendTrailingContext(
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
    const updatedContent = withTextBlock(
      existing.content,
      { type: "text", text },
      "end",
    );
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
export function applyStage1MasksToPiMessages(
  messages: readonly AgentMessage[],
  maskedByCallId: ReadonlyMap<string, string>,
): { readonly messages: AgentMessage[]; readonly maskedCount: number } {
  if (maskedByCallId.size === 0) {
    return { messages: [...messages], maskedCount: 0 };
  }

  let maskedCount = 0;
  const updated = messages.map((msg) => {
    if (msg.role !== "toolResult") return msg;
    const sanitized = sanitizeIdSegment(msg.toolCallId, "tool");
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

/** Cheap in-memory token estimator for idle-session threshold checks (zero storage writes). */
export function estimatePiMessagesTokens(
  messages: readonly AgentMessage[],
): number {
  let chars = 0;
  for (const msg of messages) {
    if (msg.role === "user") {
      chars += extractContentText(msg.content).length;
    } else if (msg.role === "toolResult") {
      chars += extractContentText(msg.content).length;
    } else if (msg.role === "assistant") {
      for (const block of msg.content) {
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
  return Math.ceil(chars / APPROX_CHARS_PER_TOKEN);
}

/**
 * Minimum number of post-user messages (assistant + toolResult turns) within a single
 * user turn before falling back to anchoring a Zone 4 pressure nudge on a `toolResult`
 * message. Preferring `role === "user"` boundaries avoids models treating advisories
 * appended to tool outputs as untrusted data, while still nudging long single-prompt loops.
 */
const SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS = 6;

/** Returns true when the tail message of `messages` (within `[activeStart, length)`) can carry an anchored Zone 4 nudge. */
export function isNudgeablePiTail(
  messages: readonly AgentMessage[],
  activeStart = 0,
): boolean {
  if (messages.length <= activeStart) return false;
  const tailIdx = messages.length - 1;
  const tailMsg = messages[tailIdx];
  if (tailMsg === undefined) return false;
  if (tailMsg.role === "user") return true;
  if (tailMsg.role !== "toolResult") return false;
  let lastUserIdx = -1;
  for (let i = tailIdx - 1; i >= activeStart; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const msgsSinceUser =
    lastUserIdx >= 0 ? tailIdx - lastUserIdx : tailIdx - activeStart + 1;
  return msgsSinceUser >= SINGLE_TURN_TOOL_FALLBACK_MIN_MSGS;
}

/**
 * Anchors a deterministic once-per-task Zone 4 pressure advisory onto a single immutable
 * `user` or `toolResult` message so prior cached turns are never mutated and subsequent
 * turns in the same task stay 100% byte-identical for provider KV caches.
 */
export function attachAnchoredNudgeToPiMessage(
  msg: AgentMessage,
  nudgeMessage: string,
): AgentMessage | null {
  const advisoryBlock: TextContent = {
    type: "text",
    text: `<cairn_advisory>\n${nudgeMessage}\n</cairn_advisory>`,
  };
  if (msg.role === "user") {
    const existing = msg;
    const updatedContent = withTextBlock(
      existing.content,
      advisoryBlock,
      "end",
    );
    return {
      ...existing,
      content: updatedContent,
    };
  }
  if (msg.role === "toolResult") {
    const existing = msg;
    return {
      ...existing,
      content: [...existing.content, advisoryBlock],
    };
  }
  return null;
}

/**
 * Index of an in-flight assistant tool-call message at the tail (a close runs mid-turn
 * before the call's toolResult is appended), or `null`. When Pi executes several tool
 * calls of one assistant message sequentially, earlier calls' toolResults may already sit
 * after it, so this walks back past trailing toolResult messages before looking for an
 * unpaired toolCall. An aborted or errored assistant message is never executed, so its
 * unpaired calls are not in flight.
 */
export function findInFlightToolCallIndex(
  messages: readonly AgentMessage[],
): number | null {
  if (messages.length === 0) return null;
  let tailIdx = messages.length - 1;
  const trailingResultIds = new Set<string>();
  while (tailIdx >= 0 && messages[tailIdx]?.role === "toolResult") {
    const toolResult = messages[tailIdx] as ToolResultMessage;
    trailingResultIds.add(toolResult.toolCallId);
    tailIdx -= 1;
  }
  const tailMsg = tailIdx >= 0 ? messages[tailIdx] : undefined;
  if (
    tailMsg !== undefined &&
    tailMsg.role === "assistant" &&
    tailMsg.stopReason !== "aborted" &&
    tailMsg.stopReason !== "error"
  ) {
    const hasUnpairedCall = tailMsg.content.some(
      (b) => b.type === "toolCall" && !trailingResultIds.has(b.id),
    );
    if (hasUnpairedCall) {
      return tailIdx;
    }
  }
  return null;
}

/**
 * End (exclusive) of the messages to archive before closing: everything, or up to the
 * in-flight tool call, and also before the user message that prompted it when that message
 * lies inside the closing task (after `prevStart`).
 */
export function computeSyncEndIndex(
  messages: readonly AgentMessage[],
  inFlightCallIndex: number | null,
  prevStart: number,
): number {
  const preservePrecedingUser =
    inFlightCallIndex !== null &&
    inFlightCallIndex > 0 &&
    inFlightCallIndex - 1 > prevStart &&
    messages[inFlightCallIndex - 1]?.role === "user";
  return preservePrecedingUser && inFlightCallIndex !== null
    ? inFlightCallIndex - 1
    : (inFlightCallIndex ?? messages.length);
}

/**
 * A message that reaches the model as a user turn: those `convertPiMessagesToTurns`
 * records, plus Pi's compaction and branch summaries (which can hold a compacted prompt).
 */
function isUserLike(message: AgentMessage | undefined): boolean {
  if (message === undefined) return false;
  if (message.role === "bashExecution") return !message.excludeFromContext;
  return (
    message.role === "user" ||
    message.role === "custom" ||
    message.role === "compactionSummary" ||
    message.role === "branchSummary"
  );
}

/**
 * A message that can come just before a run's prompt and is kept with it: `!cmd` output
 * (`!!cmd` output too, which the model never sees), a custom message sent without
 * `triggerTurn`, a branch summary from tree navigation, and a compaction summary (a task
 * that starts at one cannot be told from one the run opens, so the run is taken to open
 * it, as `findRunPromptIndex` does). Not a user message, which is a prompt of its own.
 */
export function isRunPreface(message: AgentMessage | undefined): boolean {
  return (
    message?.role === "bashExecution" ||
    message?.role === "custom" ||
    message?.role === "branchSummary" ||
    message?.role === "compactionSummary"
  );
}

/**
 * Index of the message that prompted the agent's current run, when it lies at or after
 * `prevStart`, or `null`. User-like messages (`user`, `custom`, `bashExecution` in
 * context, compaction and branch summaries) arrive in blocks; a block right after a
 * `toolResult` reads as steering Pi delivered mid-run. The latest non-steering block with a
 * `user` message is the prompt (its first message from `prevStart` on); failing that, the
 * earliest other block in the task, since an extension's `custom` block may be a mid-run
 * follow-up.
 */
export function findRunPromptIndex(
  messages: readonly AgentMessage[],
  prevStart: number,
): number | null {
  // Blocks that may be the prompt but are not preferred: custom- or summary-only blocks,
  // and blocks read as steering (a run can also end on a tool result, e.g. a tool returning
  // `terminate: true`). When no user block is found, the earliest of them is the prompt,
  // so a misread keeps more in view rather than archiving the instruction.
  let earliestCandidate: number | null = null;
  let i = messages.length - 1;
  while (i >= prevStart) {
    if (!isUserLike(messages[i])) {
      i -= 1;
      continue;
    }
    let blockStart = i;
    while (blockStart > 0 && isUserLike(messages[blockStart - 1])) {
      blockStart -= 1;
    }
    const block = messages.slice(blockStart, i + 1);
    // Pi holds `!cmd` output while a run streams and adds it only at a run's start or end
    // (pi-coding-agent 1.10 `_flushPendingBashMessages`; never with a steer), and adds
    // summaries only on compaction or tree navigation, so a block carrying either is never
    // mid-run steering.
    const steering =
      messages[blockStart - 1]?.role === "toolResult" &&
      !block.some(
        (m) =>
          m.role === "bashExecution" ||
          m.role === "compactionSummary" ||
          m.role === "branchSummary",
      );
    const start = Math.max(blockStart, prevStart);
    if (
      !steering &&
      messages.slice(start, i + 1).some((m) => m.role === "user")
    ) {
      return start;
    }
    earliestCandidate = start;
    i = blockStart - 1;
  }
  return earliestCandidate;
}
