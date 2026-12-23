import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { PiCairnManager } from "../src/cairn-manager.js";
import { getCairnArgumentCompletions } from "../src/commands.js";
import { createPiCairnExtension } from "../src/extension.js";
import { formatCompactionPreservation } from "../src/format.js";
import type { PiCairnOptions } from "../src/types.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  execTool,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

const CAIRN_CLOSE = "cairn_close_task";

describe("pi-cairn v0.4.0 controllerMode tiers & autonomous window management", () => {
  test("autonomous default activates all 5 controller tools while explicit human mode hides them (zero Zone 1 schema overhead) and blocks execution", async () => {
    // 1. Default ("autonomous"): activates all 5 controller tools on startup with zero storage writes
    const defaultHost = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension()(defaultHost.pi);

    // Tab completion includes controller subcommand & modes
    expect(getCairnArgumentCompletions("contr")?.map((i) => i.value)).toEqual([
      "controller",
    ]);
    expect(
      getCairnArgumentCompletions("controller a")?.map((i) => i.value),
    ).toEqual(["controller autonomous"]);

    await defaultHost.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    expect(defaultHost.getActiveTools()).toContain("cairn_close_task");
    expect(defaultHost.getActiveTools()).toContain("cairn_abandon_task");
    expect(defaultHost.getActiveTools()).toContain("cairn_pin");
    expect(defaultHost.getActiveTools()).toContain("cairn_unpin");
    expect(defaultHost.getActiveTools()).toContain("cairn_supersede_pin");
    expect(
      defaultHost.sm
        .getBranch()
        .filter(
          (e) => e.type === "custom" && e.customType.startsWith("cairn:"),
        ),
    ).toHaveLength(0);

    // 2. Explicit "human" mode: zero setActiveTools churn, hides all 5 controller tools, blocks execution
    const host = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({ controllerMode: "human" })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    expect(host.getSetActiveToolsCalls()).toBe(0);
    expect(host.getActiveTools()).not.toContain("cairn_close_task");
    expect(host.getActiveTools()).not.toContain("cairn_abandon_task");
    expect(host.getActiveTools()).not.toContain("cairn_pin");
    expect(host.getActiveTools()).not.toContain("cairn_unpin");
    expect(host.getActiveTools()).not.toContain("cairn_supersede_pin");

    await expect(
      execTool(host.tools, "cairn_close_task", { stubLine: "done" }, host.ctx),
    ).rejects.toThrow(/controllerMode "human"/);
    await expect(
      execTool(host.tools, "cairn_pin", { content: "x" }, host.ctx),
    ).rejects.toThrow(/controllerMode "autonomous"/);
  });

  test("reversible tier exposes only cairn_close_task & cairn_abandon_task, and switching modes updates activeTools dynamically", async () => {
    const host = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "edit"],
    });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    const cairnCmd = host.commands.get("cairn");
    expect(cairnCmd).toBeDefined();

    await cairnCmd?.handler("controller reversible", host.ctx);
    expect(host.getActiveTools()).toContain("read");
    expect(host.getActiveTools()).toContain("edit");
    expect(host.getActiveTools()).toContain("cairn_close_task");
    expect(host.getActiveTools()).toContain("cairn_abandon_task");
    expect(host.getActiveTools()).not.toContain("cairn_pin");
    expect(host.getActiveTools()).not.toContain("cairn_unpin");
    expect(host.getActiveTools()).not.toContain("cairn_supersede_pin");
    expect(host.statuses.get("cairn")).toContain("cairn[rev]:");

    await expect(
      execTool(host.tools, "cairn_pin", { content: "blocked" }, host.ctx),
    ).rejects.toThrow(/controllerMode "autonomous"/);

    // Upgrade to autonomous
    await cairnCmd?.handler("controller autonomous", host.ctx);
    expect(host.getActiveTools()).toContain("cairn_pin");
    expect(host.getActiveTools()).toContain("cairn_unpin");
    expect(host.getActiveTools()).toContain("cairn_supersede_pin");
    expect(host.statuses.get("cairn")).toContain("cairn[auto]:");

    // Downgrade back to human
    await cairnCmd?.handler("controller human", host.ctx);
    expect(host.getActiveTools()).not.toContain("cairn_close_task");
    expect(host.getActiveTools()).not.toContain("cairn_pin");
    expect(host.getActiveTools()).toContain("read");
    expect(host.getActiveTools()).toContain("edit");
  });

  test("autonomous mode: MODEL pins work, human pins are strictly protected, and MODEL tags render cleanly", async () => {
    const opts: PiCairnOptions = { controllerMode: "autonomous" };
    const host = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension(opts)(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    // Options activated all 5 autonomous tools on startup without touching storage
    expect(host.getActiveTools()).toContain("cairn_close_task");
    expect(host.getActiveTools()).toContain("cairn_pin");

    // Human creates an authoritative pin via /cairn pin
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("pin Human rule: never drop audit logs", host.ctx);
    const humanPinMatch =
      host.notifications[host.notifications.length - 1]?.msg.match(
        /pin[_-][a-z0-9_-]+/i,
      );
    expect(humanPinMatch).toBeTruthy();
    const humanPinId = humanPinMatch?.[0] ?? "";

    // Model creates its own [MODEL] pin
    const modelPinRes = await execTool(
      host.tools,
      "cairn_pin",
      { content: "Found retry bug in billing.ts:42", kind: "distilled" },
      host.ctx,
    );
    const modelPinId = (modelPinRes.details as { pinId: string }).pinId;
    expect(modelPinId).toBeTruthy();

    // Model CANNOT unpin or supersede the human pin!
    await expect(
      execTool(host.tools, "cairn_unpin", { pinId: humanPinId }, host.ctx),
    ).rejects.toThrow();
    await expect(
      execTool(
        host.tools,
        "cairn_supersede_pin",
        { oldPinId: humanPinId, content: "Overwrite human" },
        host.ctx,
      ),
    ).rejects.toThrow();

    // Model CAN supersede and unpin its own [MODEL] pin
    const supersededRes = await execTool(
      host.tools,
      "cairn_supersede_pin",
      {
        oldPinId: modelPinId,
        content: "Verified retry bug in billing.ts:42 (3 attempts max)",
      },
      host.ctx,
    );
    const newModelPinId = (supersededRes.details as { newPinId: string })
      .newPinId;
    expect(newModelPinId).not.toBe(modelPinId);

    // Inspect shows controller=autonomous and [MODEL] tag on model pin (not on human pin)
    const inspectRes = await execTool(
      host.tools,
      "cairn_inspect",
      {},
      host.ctx,
    );
    const inspectText = (inspectRes.content[0] as { text: string }).text;
    expect(inspectText).toContain("controller=autonomous");
    expect(inspectText).toContain(
      `${humanPinId}: Human rule: never drop audit logs`,
    );
    expect(inspectText).toContain(
      `${newModelPinId} [MODEL]: Verified retry bug in billing.ts:42 (3 attempts max)`,
    );

    // Project context renders , MODEL in Zone 4 in-place pin envelope
    const msg: AgentMessage = {
      role: "user",
      content: "Continue auditing.",
      timestamp: 1000,
    };
    const projected = (await host.emit("context", {
      type: "context",
      messages: [msg],
    })) as { messages: AgentMessage[] };
    const serialized = JSON.stringify(projected.messages);
    expect(serialized).toContain("MODEL");
    expect(serialized).toContain("Verified retry bug in billing.ts:42");

    // Model unpins its own pin cleanly
    await execTool(
      host.tools,
      "cairn_unpin",
      { pinId: newModelPinId },
      host.ctx,
    );

    // Verify formatCompactionPreservation also preserves [MODEL] tags using the live snapshot
    const modelPin2Res = await execTool(
      host.tools,
      "cairn_pin",
      { content: "MODEL pin for compaction check" },
      host.ctx,
    );
    const modelPin2Id = (modelPin2Res.details as { pinId: string }).pinId;
    expect(modelPin2Id).toBeTruthy();
    const inspector = new PiCairnManager({
      getSessionManager: () => host.sm,
      appendEntry: (customType, data) => {
        host.sm.appendCustomEntry(customType, data);
      },
    });
    const { snapshot: liveSnapshot } = await inspector.inspect();
    expect(liveSnapshot).not.toBeNull();
    const snapText =
      liveSnapshot !== null
        ? formatCompactionPreservation(liveSnapshot)
        : undefined;
    expect(snapText).toContain(`[${modelPin2Id}, MODEL]`);
  });

  test("mid-turn cairn_close_task preserves atomic tool pairing (end-of-task loop) and preserves fresh Task 2 user prompt", async () => {
    const host = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({ controllerMode: "autonomous" })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    // --- Case A: Model closes Task 1 at the end of a tool loop (before writing final text) ---
    host.sm.appendMessage({
      role: "user",
      content: "Audit auth.ts",
      timestamp: 1000,
    });
    host.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-read-1",
          name: "read",
          arguments: { path: "auth.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 1001,
    });
    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-read-1",
      toolName: "read",
      content: [{ type: "text", text: "export const TOKEN_TTL_SEC = 900;" }],
      isError: false,
      timestamp: 1002,
    });
    host.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-close-1",
          name: "cairn_close_task",
          arguments: { stubLine: "Audited auth.ts: TOKEN_TTL_SEC=900" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 1003,
    });

    // Pin a finding first, then close mid-turn!
    await execTool(
      host.tools,
      "cairn_pin",
      { content: "auth.ts TOKEN_TTL_SEC = 900" },
      host.ctx,
    );
    const close1 = await execTool(
      host.tools,
      "cairn_close_task",
      { stubLine: "Audited auth.ts: TOKEN_TTL_SEC=900" },
      host.ctx,
    );
    const details1 = close1.details as {
      archiveRef: string;
      promotedCount: number;
      prunedMessageCount: number;
    };
    expect(details1.promotedCount).toBe(1);
    expect(details1.prunedMessageCount).toBe(3); // pruned U0, A0_call, TR0; kept A1_call!

    // Now Pi appends TR(cairn_close_task) and invokes context hook
    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-close-1",
      toolName: "cairn_close_task",
      content: [
        { type: "text", text: (close1.content[0] as { text: string }).text },
      ],
      isError: false,
      timestamp: 1004,
    });
    const branchAfterClose1 = host.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projected1 = (await host.emit("context", {
      type: "context",
      messages: branchAfterClose1,
    })) as { messages: AgentMessage[] };

    // Must start with synthetic user message carrying Zone 2-3, followed by paired [A_call, TR_close]
    expect(projected1.messages.length).toBe(3);
    expect(projected1.messages[0]?.role).toBe("user");
    expect(projected1.messages[1]?.role).toBe("assistant");
    expect(projected1.messages[2]?.role).toBe("toolResult");
    const z23Text = JSON.stringify(projected1.messages[0]);
    expect(z23Text).toContain("auth.ts TOKEN_TTL_SEC = 900");
    expect(z23Text).toContain("MODEL");
    expect(z23Text).toContain("Audited auth.ts: TOKEN_TTL_SEC=900");

    // Archive is losslessly restorable!
    const restored = await execTool(
      host.tools,
      "cairn_restore",
      { archiveRef: details1.archiveRef, query: "TOKEN_TTL_SEC" },
      host.ctx,
    );
    expect((restored.content[0] as { text: string }).text).toContain(
      "export const TOKEN_TTL_SEC = 900;",
    );

    // --- Case B: Model finishes reply, then user sends Task 2 prompt, and model immediately calls cairn_close_task ---
    host.sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Done with auth.ts." }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1005,
    });
    host.sm.appendMessage({
      role: "user",
      content: "Now audit billing.ts for retry cap bugs!",
      timestamp: 1006,
    });
    // Context hook runs when user submits Task 2 prompt (syncs U1)
    const branchAtTask2Prompt = host.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    await host.emit("context", {
      type: "context",
      messages: branchAtTask2Prompt,
    });
    // Model starts Task 2 by calling cairn_close_task on the previous wrapper task
    host.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-close-2",
          name: "cairn_close_task",
          arguments: { stubLine: "Closed wrap-up before billing.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 1007,
    });
    const close2 = await execTool(
      host.tools,
      "cairn_close_task",
      { stubLine: "Closed wrap-up before billing.ts" },
      host.ctx,
    );
    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-close-2",
      toolName: "cairn_close_task",
      content: [
        { type: "text", text: (close2.content[0] as { text: string }).text },
      ],
      isError: false,
      timestamp: 1008,
    });
    const branchAfterClose2 = host.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projected2 = (await host.emit("context", {
      type: "context",
      messages: branchAfterClose2,
    })) as { messages: AgentMessage[] };

    // Fresh user prompt "Now audit billing.ts for retry cap bugs!" MUST be preserved!
    expect(projected2.messages.length).toBe(3);
    expect(projected2.messages[0]?.role).toBe("user");
    expect(JSON.stringify(projected2.messages[0])).toContain(
      "Now audit billing.ts for retry cap bugs!",
    );
    expect(JSON.stringify(projected2.messages[0])).toContain(
      "Closed wrap-up before billing.ts",
    );
    expect(projected2.messages[1]?.role).toBe("assistant");
    expect(projected2.messages[2]?.role).toBe("toolResult");
  });

  test("sequential multi-tool turn keeps A1 + earlier TR1(cairn_pin) + TR2(cairn_close_task) paired after close", async () => {
    const host = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({ controllerMode: "autonomous" })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    host.sm.appendMessage({
      role: "user",
      content: "Audit billing.ts",
      timestamp: 2000,
    });
    host.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-read-billing",
          name: "read",
          arguments: { path: "billing.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2001,
    });
    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-read-billing",
      toolName: "read",
      content: [{ type: "text", text: "export const MAX_RETRIES = 3;" }],
      isError: false,
      timestamp: 2002,
    });
    // Single assistant turn emits TWO sequential tool calls: cairn_pin then cairn_close_task
    host.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-pin-seq",
          name: "cairn_pin",
          arguments: { content: "billing.ts MAX_RETRIES = 3" },
        },
        {
          type: "toolCall",
          id: "tc-close-seq",
          name: "cairn_close_task",
          arguments: { stubLine: "Audited billing.ts: MAX_RETRIES=3" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2003,
    });

    // Sequential execution: Pi executes cairn_pin first and immediately appends TR1(tc-pin-seq)
    const pinRes = await execTool(
      host.tools,
      "cairn_pin",
      { content: "billing.ts MAX_RETRIES = 3" },
      host.ctx,
    );
    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-pin-seq",
      toolName: "cairn_pin",
      content: [
        { type: "text", text: (pinRes.content[0] as { text: string }).text },
      ],
      isError: false,
      timestamp: 2004,
    });

    // Now Pi executes cairn_close_task (branchMessages ends with [..., A1(tc-pin-seq, tc-close-seq), TR1(tc-pin-seq)])
    const closeRes = await execTool(
      host.tools,
      "cairn_close_task",
      { stubLine: "Audited billing.ts: MAX_RETRIES=3" },
      host.ctx,
    );
    const details = closeRes.details as {
      archiveRef: string;
      promotedCount: number;
      prunedMessageCount: number;
    };
    expect(details.promotedCount).toBe(1);
    expect(details.prunedMessageCount).toBe(3); // pruned U0, A0, TR0; kept A1 + TR1(tc-pin-seq)!

    host.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-close-seq",
      toolName: "cairn_close_task",
      content: [
        { type: "text", text: (closeRes.content[0] as { text: string }).text },
      ],
      isError: false,
      timestamp: 2005,
    });

    const branchAfterClose = host.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projected = (await host.emit("context", {
      type: "context",
      messages: branchAfterClose,
    })) as { messages: AgentMessage[] };

    // Must be [synthetic user(Zone 2-3), A1(tc-pin-seq, tc-close-seq), TR1(tc-pin-seq), TR2(tc-close-seq)]
    expect(projected.messages.length).toBe(4);
    expect(projected.messages[0]?.role).toBe("user");
    expect(projected.messages[1]?.role).toBe("assistant");
    expect(projected.messages[2]?.role).toBe("toolResult");
    expect(projected.messages[3]?.role).toBe("toolResult");
    expect((projected.messages[2] as { toolCallId?: string }).toolCallId).toBe(
      "tc-pin-seq",
    );
    expect((projected.messages[3] as { toolCallId?: string }).toolCallId).toBe(
      "tc-close-seq",
    );

    // Task 1 content is archived losslessly
    const restored = await execTool(
      host.tools,
      "cairn_restore",
      { archiveRef: details.archiveRef, query: "MAX_RETRIES" },
      host.ctx,
    );
    expect((restored.content[0] as { text: string }).text).toContain(
      "export const MAX_RETRIES = 3;",
    );
  });

  test("Zone 4 pressure nudge: zero in human mode, fires once per task mid-tool-loop without busting KV cache, wakes idle autonomous sessions, resets on close, and respects 0 opt-out", async () => {
    // 1. Human mode: zero nudge and zero storage writes even above threshold
    const humanHost = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({
      controllerMode: "human",
      autoMask: false,
      budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
    })(humanHost.pi);
    await humanHost.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const bigUserMsg: AgentMessage = {
      role: "user",
      content: `Audit this module:\n${"H".repeat(1_500)}`,
      timestamp: 1000,
    };
    const humanCtx = await humanHost.emit("context", {
      type: "context",
      messages: [bigUserMsg],
    });
    expect(humanCtx).toBeUndefined();
    expect(
      humanHost.sm
        .getBranch()
        .filter(
          (e) => e.type === "custom" && e.customType.startsWith("cairn:"),
        ),
    ).toHaveLength(0);

    // 2. Idle autonomous session with zero prior /cairn commands:
    //    - stays zero-storage below threshold
    //    - wakes up and anchors nudge onto brand-new toolResult mid-tool-loop
    //    - keeps prior turns untouched and anchored turn byte-identical across next turns (once per task!)
    //    - resets after cairn_close_task so Task 2 can nudge again
    const autoHost = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({
      controllerMode: "autonomous",
      autoMask: false,
      budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
    })(autoHost.pi);
    await autoHost.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    // Small turn 1: below 250 tokens -> ZERO storage writes!
    autoHost.sm.appendMessage({
      role: "user",
      content: "Start auditing billing.ts",
      timestamp: 2000,
    });
    const branchSmall = autoHost.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const smallRes = await autoHost.emit("context", {
      type: "context",
      messages: branchSmall,
    });
    expect(smallRes).toBeUndefined();
    expect(
      autoHost.sm
        .getBranch()
        .filter(
          (e) => e.type === "custom" && e.customType.startsWith("cairn:"),
        ),
    ).toHaveLength(0);

    // Mid-tool-loop turn 2: assistant calls read, big toolResult crosses 250-token threshold
    autoHost.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-nudge-1",
          name: "read",
          arguments: { path: "billing.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2001,
    });
    autoHost.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-nudge-1",
      toolName: "read",
      content: [{ type: "text", text: `LOG_DATA:\n${"L".repeat(1_400)}` }],
      isError: false,
      timestamp: 2002,
    });

    // Early toolResult (only 2 msgs after U0): defers nudge so models don't ignore
    // advisories inside tool_result outputs; stays zero-storage on idle session!
    const branchEarlyTool = autoHost.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const earlyToolRes = await autoHost.emit("context", {
      type: "context",
      messages: branchEarlyTool,
    });
    expect(earlyToolRes).toBeUndefined();

    // Long single-prompt tool loop (6+ post-user messages): falls back to anchoring onto
    // the brand-new toolResult tail without mutating any earlier cached turns!
    for (let step = 2; step <= 3; step += 1) {
      autoHost.sm.appendMessage({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: `tc-nudge-${step}`,
            name: "read",
            arguments: { path: `part${step}.ts` },
          },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2001 + step * 2,
      });
      autoHost.sm.appendMessage({
        role: "toolResult",
        toolCallId: `tc-nudge-${step}`,
        toolName: "read",
        content: [{ type: "text", text: `STEP_${step}_DATA` }],
        isError: false,
        timestamp: 2002 + step * 2,
      });
    }

    const branchCrossed = autoHost.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projCrossed = (await autoHost.emit("context", {
      type: "context",
      messages: branchCrossed,
    })) as { messages: AgentMessage[] };

    expect(projCrossed).toBeDefined();
    expect(projCrossed.messages).toHaveLength(7);
    // All prior messages [0..5] are completely untouched (100% KV-cache hit on prefix!)
    for (let i = 0; i < 6; i += 1) {
      expect(JSON.stringify(projCrossed.messages[i])).not.toContain(
        "<cairn_advisory>",
      );
    }
    // Brand-new TR3 (index 6) carries the autonomous nudge + single-turn subagent sub-phase hint
    const trTailFirst = JSON.stringify(projCrossed.messages[6]);
    expect(trTailFirst).toContain("<cairn_advisory>");
    expect(trTailFirst).toContain("cairn_pin");
    expect(trTailFirst).toContain("cairn_supersede_pin");
    expect(trTailFirst).toContain("cairn_close_task");
    expect(trTailFirst).toContain("single-turn investigation or subagent run");

    // Next step in the SAME task: model does another tool call without closing yet
    autoHost.sm.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-nudge-4",
          name: "read",
          arguments: { path: "pricing.ts" },
        },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2010,
    });
    autoHost.sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-nudge-4",
      toolName: "read",
      content: [{ type: "text", text: `MORE_DATA:\n${"M".repeat(800)}` }],
      isError: false,
      timestamp: 2011,
    });
    const branchNext = autoHost.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projNext = (await autoHost.emit("context", {
      type: "context",
      messages: branchNext,
    })) as { messages: AgentMessage[] };

    expect(projNext.messages).toHaveLength(9);
    // Prefix through TR3 is 100% BYTE-IDENTICAL to previous turn -> 100% KV-cache hit!
    expect(JSON.stringify(projNext.messages.slice(0, 7))).toBe(
      JSON.stringify(projCrossed.messages),
    );
    // TR4 does NOT get spammed with a second nudge!
    expect(JSON.stringify(projNext.messages[8])).not.toContain(
      "<cairn_advisory>",
    );

    // Close Task 1 -> Task 2 resets nudge state and can nudge again when crossing threshold
    await execTool(
      autoHost.tools,
      "cairn_close_task",
      { stubLine: "Finished billing.ts audit" },
      autoHost.ctx,
    );
    autoHost.sm.appendMessage({
      role: "user",
      content: `Task 2 huge prompt:\n${"T".repeat(1_400)}`,
      timestamp: 2005,
    });
    const branchTask2 = autoHost.sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projTask2 = (await autoHost.emit("context", {
      type: "context",
      messages: branchTask2,
    })) as { messages: AgentMessage[] };
    expect(projTask2.messages).toHaveLength(1);
    const task2Str = JSON.stringify(projTask2.messages[0]);
    expect(task2Str).toContain("Finished billing.ts audit");
    expect(task2Str).toContain("<cairn_advisory>");
    expect(task2Str).toContain("cairn_close_task");
    // User-boundary nudge stays concise (omits the single-turn tool-fallback subagent addendum)
    expect(task2Str).not.toContain("single-turn investigation or subagent run");

    // Rolling-progress [MODEL] pin hygiene: once >= 3 active [MODEL] pins exist,
    // cairn_pin and cairn_close_task surface exact [MODEL] pin IDs (excluding human pins)
    const autoCmd = autoHost.commands.get("cairn");
    await autoCmd?.handler(
      "pin Human pin excluded from MODEL list",
      autoHost.ctx,
    );
    const p1 = await execTool(
      autoHost.tools,
      "cairn_pin",
      { content: "Progress snapshot 1" },
      autoHost.ctx,
    );
    expect((p1.content[0] as { text: string }).text).not.toContain(
      "Active [MODEL] pins",
    );
    await execTool(
      autoHost.tools,
      "cairn_pin",
      { content: "Progress snapshot 2" },
      autoHost.ctx,
    );
    const p3 = await execTool(
      autoHost.tools,
      "cairn_pin",
      { content: "Progress snapshot 3" },
      autoHost.ctx,
    );
    const p3Text = (p3.content[0] as { text: string }).text;
    expect(p3Text).toContain("Active [MODEL] pins (3):");
    expect(p3Text).toContain("cairn_supersede_pin");
    expect(p3Text).not.toContain("Human pin excluded from MODEL list");
    const closeWithHint = await execTool(
      autoHost.tools,
      "cairn_close_task",
      { stubLine: "Closed task with 3 MODEL pins" },
      autoHost.ctx,
    );
    expect((closeWithHint.content[0] as { text: string }).text).toContain(
      "Active [MODEL] pins (3):",
    );

    // Downgrading to "reversible" omits the cairn_supersede_pin hygiene tip on cairn_close_task
    await autoCmd?.handler("controller reversible", autoHost.ctx);
    const closeInRev = await execTool(
      autoHost.tools,
      "cairn_close_task",
      { stubLine: "Closed in reversible mode" },
      autoHost.ctx,
    );
    expect((closeInRev.content[0] as { text: string }).text).not.toContain(
      "Active [MODEL] pins",
    );
    await autoCmd?.handler("controller autonomous", autoHost.ctx);

    // Host compaction clears anchored nudge and does NOT re-nudge a small post-compaction window
    const compactionId = autoHost.sm.appendCompaction("Summary", null, 1);
    await autoHost.emit("session_compact", {
      type: "session_compact",
      compactionEntry: autoHost.sm.getEntry(compactionId),
    });
    autoHost.sm.appendMessage({
      role: "user",
      content: "Short post-compaction follow-up",
      timestamp: 2006,
    });
    const postCompact = (await autoHost.emit("context", {
      type: "context",
      messages: autoHost.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system"),
    })) as { messages: AgentMessage[] } | undefined;
    expect(JSON.stringify(postCompact?.messages ?? [])).not.toContain(
      "<cairn_advisory>",
    );

    // 3. Explicit zone4NudgeThreshold: 0 disables nudge completely even in autonomous mode
    const optOutHost = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({
      controllerMode: "autonomous",
      autoMask: false,
      budget: { compactionThreshold: 400, zone4NudgeThreshold: 0 },
    })(optOutHost.pi);
    await optOutHost.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const optOutRes = await optOutHost.emit("context", {
      type: "context",
      messages: [bigUserMsg],
    });
    expect(optOutRes).toBeUndefined();

    // 4. Mid-task downgrade from autonomous -> human stops replaying anchored nudge AND clears cursor anchor
    const downgradeHost = createMockPiHost({
      cwd: "/tmp/pi-cairn-autonomous",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension({
      controllerMode: "autonomous",
      autoMask: false,
      budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
    })(downgradeHost.pi);
    await downgradeHost.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const dgMsgs: AgentMessage[] = [
      {
        role: "user",
        content: `Heavy autonomous task:\n${"D".repeat(1_400)}`,
        timestamp: 3000,
      },
    ];
    const dgFirst = (await downgradeHost.emit("context", {
      type: "context",
      messages: dgMsgs,
    })) as { messages: AgentMessage[] };
    expect(JSON.stringify(dgFirst.messages)).toContain("<cairn_advisory>");
    expect(JSON.stringify(dgFirst.messages)).toContain("cairn_pin");

    // Downgrade to human -> nudge stops immediately AND does not resurrect after /cairn pin
    const dgCmd = downgradeHost.commands.get("cairn");
    await dgCmd?.handler("controller human", downgradeHost.ctx);
    const dgAfterHuman = (await downgradeHost.emit("context", {
      type: "context",
      messages: [
        ...dgMsgs,
        { role: "user", content: "Next human turn", timestamp: 3001 },
      ],
    })) as { messages: AgentMessage[] } | undefined;
    expect(JSON.stringify(dgAfterHuman?.messages ?? [])).not.toContain(
      "<cairn_advisory>",
    );

    await dgCmd?.handler("pin Human pin after downgrade", downgradeHost.ctx);
    const dgAfterPin = (await downgradeHost.emit("context", {
      type: "context",
      messages: [
        ...dgMsgs,
        { role: "user", content: "Next human turn", timestamp: 3001 },
        { role: "user", content: "Turn after pin", timestamp: 3002 },
      ],
    })) as { messages: AgentMessage[] };
    expect(JSON.stringify(dgAfterPin.messages)).toContain(
      "Human pin after downgrade",
    );
    expect(JSON.stringify(dgAfterPin.messages)).not.toContain(
      "<cairn_advisory>",
    );
  });

  test("R5-05: a second model close in the assistant message that opened the active task is rejected", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-double-close" });
    createPiCairnExtension({ controllerMode: "autonomous" })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    await host.commands.get("cairn")?.handler("plan Two phases", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");

    host.sm.appendMessage(userMsg("Do phase 1"));
    host.sm.appendMessage(assistantTextMsg("Phase 1 work"));
    host.sm.appendMessage(
      userMsg("Close phase 1, then start phase 2: USER_INSTRUCTION", 2000),
    );
    await host.emit("context", { type: "context", messages: branch() });
    // The model emits two parallel close calls in one assistant message.
    const twoCloses = assistantToolMsg("c1", CAIRN_CLOSE, {
      stubLine: "phase 1 done",
    });
    host.sm.appendMessage({
      ...twoCloses,
      content: [
        ...twoCloses.content,
        {
          type: "toolCall",
          id: "c2",
          name: CAIRN_CLOSE,
          arguments: { stubLine: "phase 1 done (again)" },
        },
      ],
    });
    await execTool(
      host.tools,
      CAIRN_CLOSE,
      { stubLine: "phase 1 done" },
      host.ctx,
    );
    host.sm.appendMessage(toolResultMsg("c1", CAIRN_CLOSE, "closed", 2002));
    await expect(
      execTool(
        host.tools,
        CAIRN_CLOSE,
        { stubLine: "phase 1 done (again)" },
        host.ctx,
      ),
    ).rejects.toThrow("opened the active task");
    host.sm.appendMessage({
      ...toolResultMsg("c2", CAIRN_CLOSE, "rejected", 2003),
      isError: true,
    });

    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sent = JSON.stringify(res?.messages);
    // One stub in Zone 3 (the rejected close left none), and the instruction is still sent.
    expect(sent).toContain("] phase 1 done (ref:");
    expect(sent).not.toContain("] phase 1 done (again) (ref:");
    expect(sent).toContain("USER_INSTRUCTION");
  });
});
