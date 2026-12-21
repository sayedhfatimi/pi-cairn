import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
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
 * Converts a slice of Pi AgentMessages into cairn AtomicTurnGroups,
 * pairing assistant ToolCalls with their immediately following ToolResultMessages 1-to-1.
 */
export function convertPiMessagesToTurns(
  messages: readonly AgentMessage[],
  startOffset: number,
  nowMs: number,
  nextTurnSeq = 0,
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
          const sanitized = sanitizeIdSegment(block.id, "tool");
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
    const existing = msg;
    return {
      ...existing,
      content: [...existing.content, advisoryBlock],
    };
  }
  return null;
}
