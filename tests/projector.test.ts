import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  convertPiMessagesToTurns,
  snapToAtomicBoundary,
} from "../src/projector.js";
import { PiCairnManager } from "../src/session-manager.js";

function userMsg(text: string, ts = 1000): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

function assistantTextMsg(text: string, ts = 1001): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: ts,
  };
}

function assistantToolMsg(
  toolCallId: string,
  name: string,
  args: Record<string, string>,
  thoughtSignature?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: toolCallId,
        name,
        arguments: args,
        ...(thoughtSignature ? { thoughtSignature } : {}),
      },
    ],
    api: "google-generative-ai",
    provider: "google",
    model: "gemini-3.5-flash-lite",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1002,
  };
}

function toolResultMsg(
  toolCallId: string,
  toolName: string,
  text: string,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1003,
  };
}

describe("projectPiContext", () => {
  test("zero-harm baseline: passes through completely untouched when no cairn features are active", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-zero-harm");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (customType, data) => {
        sm.appendCustomEntry(customType, data);
      },
    });

    const msgs: AgentMessage[] = [userMsg("Hello Pi")];
    const res = await manager.projectContext({
      messages: msgs,
      systemPromptText: "You are Pi.",
      model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    });

    expect(res.modified).toBe(false);
    expect(res.prunedCount).toBe(0);
    expect(res.zone23Injected).toBe(false);
    expect(manager.hasActiveState()).toBe(false);
  });

  test("projects Zones 2–3 in leading message (Zone 1 untouched), prunes closed tasks, and masks oversized tool results", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-proj");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (customType, data) => {
        sm.appendCustomEntry(customType, data);
      },
      options: {
        autoMask: true,
        budget: {
          compactionThreshold: 900,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 200,
          minReclaimTokens: 200,
        },
      },
    });

    const session = await manager.getOrOpen({
      provider: "anthropic",
      id: "claude-sonnet-5-5",
    });
    await session.updatePlan("1. Validator\n2. Pricing", "Initial plan");
    await session.pin({
      kind: "verbatim",
      content: "validateToken enforces aud === 'checkout-api'",
    });

    // Record a leading Pi SystemMessage plus Task 1 messages into Pi's SessionManager
    // (real Pi stores SystemMessage entries that `context` strips before calling extensions).
    sm.appendMessage({
      role: "system",
      content: "Pi base system prompt",
      timestamp: 999,
    });
    const u1 = userMsg("Fix validator.ts");
    const a1 = assistantToolMsg("call_1", "read", { path: "validator.ts" });
    const tr1 = toolResultMsg(
      "call_1",
      "read",
      "export function validateToken() {}\n".repeat(120),
    );
    const a2 = assistantTextMsg("Validator fixed and tests green.");

    sm.appendMessage(u1);
    sm.appendMessage(a1);
    sm.appendMessage(tr1);
    sm.appendMessage(a2);

    // Mid-task projection: Zones 2–3 prepended to first user message; in-place pin in Zone 4
    const midRes = await manager.projectContext({
      messages: [u1, a1, tr1, a2, userMsg("Double check edge cases")],
      systemPromptText: "Pi base prompt",
      model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    });
    expect(midRes.modified).toBe(true);
    expect(midRes.zone23Injected).toBe(true);
    expect(midRes.prunedCount).toBe(0);
    expect(midRes.maskedCount).toBeGreaterThan(0);
    expect(midRes.messages).toBeDefined();
    const firstText = JSON.stringify(midRes.messages?.[0]);
    expect(firstText).toContain("<cairn_session_context>");
    expect(firstText).toContain("Living Plan");
    const maskedToolText = JSON.stringify(midRes.messages?.[2]);
    expect(maskedToolText).toContain("cairn://");
    expect(maskedToolText).not.toContain(
      "export function validateToken() {}\n".repeat(120),
    );
    const lastText = JSON.stringify(
      midRes.messages?.[midRes.messages.length - 1],
    );
    expect(lastText).toContain("validateToken enforces aud === 'checkout-api'");

    // Close Task 1 -> promotes pin to Zone 3 and advances activeTaskStartIndex past Task 1
    const closed = await manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1: validator fixed",
      model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    });
    expect(closed.promotedCount).toBe(1);
    expect(closed.prunedMessageCount).toBe(4);

    // Task 2 starts with ONLY Task 2's user message plus Zone 2–3 survivors (promoted Pin + Task 1 Stub)
    const u2 = userMsg("Now fix pricing.ts");
    sm.appendMessage(u2);
    const task2Res = await manager.projectContext({
      messages: [u1, a1, tr1, a2, u2],
      systemPromptText: "Pi base prompt",
      model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    });

    expect(task2Res.modified).toBe(true);
    expect(task2Res.prunedCount).toBe(4);
    expect(task2Res.messages).toHaveLength(1);
    const task2Text = JSON.stringify(task2Res.messages?.[0]);
    expect(task2Text).toContain(
      "validateToken enforces aud === 'checkout-api'",
    );
    expect(task2Text).toContain("Task 1: validator fixed");
    expect(task2Text).toContain("Now fix pricing.ts");
    expect(task2Text).not.toContain("Fix validator.ts");

    // Restoring via cairn_restore tool must NOT duplicate restored content at the moving tail
    const session2 = await manager.getOrOpen({
      provider: "anthropic",
      id: "claude-sonnet-5-5",
    });
    const restoreId = await session2.restore(closed.archiveRef as never);
    const aRestore = assistantToolMsg("call_restore_1", "cairn_restore", {
      archiveRef: closed.archiveRef,
    });
    const trRestore = toolResultMsg(
      "call_restore_1",
      "cairn_restore",
      `Restored ${closed.archiveRef} (restoreId=${restoreId}):\narchived contents`,
    );
    const afterRestore = await manager.projectContext({
      messages: [u1, a1, tr1, a2, u2, aRestore, trRestore],
      systemPromptText: "Pi base prompt",
      model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    });
    expect(afterRestore.messages).toHaveLength(3);
    expect(JSON.stringify(afterRestore.messages)).not.toContain(
      "[RESTORED ARCHIVE",
    );
  });

  test("snapToAtomicBoundary never orphans a toolResult message and preserves thoughtSignature", () => {
    const msgs: AgentMessage[] = [
      userMsg("Read file"),
      assistantToolMsg("tc_1", "read", { path: "a.ts" }, "sig_abc123"),
      toolResultMsg("tc_1", "read", "contents"),
      userMsg("Next step"),
    ];

    // Index 2 lands on toolResult -> must snap forward to 3
    expect(snapToAtomicBoundary(msgs, 2)).toBe(3);
    expect(snapToAtomicBoundary(msgs, 3)).toBe(3);

    const { turns, nextSyncedCount } = convertPiMessagesToTurns(msgs, 0, 1000);
    expect(nextSyncedCount).toBe(4);
    expect(turns).toHaveLength(3);
    const exchange = turns[1];
    expect(exchange?.kind).toBe("tool_exchange");
    if (exchange?.kind === "tool_exchange") {
      expect(exchange.toolUses[0]?.providerMetadata).toEqual({
        thoughtSignature: "sig_abc123",
      });
    }
  });
});
