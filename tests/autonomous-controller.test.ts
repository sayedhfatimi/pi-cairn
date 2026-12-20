import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getCairnArgumentCompletions } from "../src/commands.js";
import { createPiCairnExtension } from "../src/extension.js";
import {
  formatCompactionPreservation,
  PiCairnManager,
} from "../src/session-manager.js";
import type { PiCairnOptions } from "../src/types.js";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function createMockPiHostWithActiveTools(
  initialBaseTools: string[] = ["read", "bash"],
) {
  const sm = SessionManager.inMemory("/tmp/pi-cairn-autonomous");
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<
    string,
    {
      readonly description?: string;
      readonly handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition>();
  let activeTools = [...initialBaseTools];
  let setActiveToolsCalls = 0;
  const notifications: { readonly msg: string; readonly type?: string }[] = [];
  const statuses = new Map<string, string | undefined>();

  const pi = {
    on(event: string, handler: EventHandler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(
      name: string,
      opts: {
        readonly description?: string;
        readonly handler: (
          args: string,
          ctx: ExtensionContext,
        ) => Promise<void>;
      },
    ) {
      commands.set(name, opts);
    },
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
      if (def.defaultActive !== false && !activeTools.includes(def.name)) {
        activeTools.push(def.name);
      }
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      setActiveToolsCalls += 1;
      activeTools = [...next];
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/tmp/pi-cairn-autonomous",
    mode: "tui",
    hasUI: true,
    sessionManager: sm,
    model: {
      provider: "anthropic",
      id: "claude-sonnet-5-5",
      contextWindow: 200_000,
    },
    isProjectTrusted: () => false,
    getSystemPrompt: () => "Pi system prompt",
    ui: {
      notify(msg: string, type?: string) {
        notifications.push({ msg, type });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
    },
  } as unknown as ExtensionContext;

  async function emit(eventName: string, payload: unknown): Promise<unknown> {
    let lastResult: unknown;
    for (const h of handlers.get(eventName) ?? []) {
      const res = await h(payload, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  }

  return {
    sm,
    pi,
    ctx,
    commands,
    tools,
    notifications,
    statuses,
    emit,
    getActiveTools: () => [...activeTools],
    getSetActiveToolsCalls: () => setActiveToolsCalls,
  };
}

function execTool(
  tools: Map<string, ToolDefinition>,
  name: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
) {
  const def = tools.get(name);
  if (!def) throw new Error(`Missing tool ${name}`);
  return def.execute(
    "tc-1",
    params as never,
    undefined,
    undefined,
    ctx as never,
  );
}

describe("pi-cairn v0.4.0 controllerMode tiers & autonomous window management", () => {
  test("human default hides all 5 controller tools (zero Zone 1 schema overhead) and blocks execution", async () => {
    const host = createMockPiHostWithActiveTools();
    createPiCairnExtension()(host.pi);

    // Tab completion includes controller subcommand & modes
    expect(getCairnArgumentCompletions("contr")?.map((i) => i.value)).toEqual([
      "controller",
    ]);
    expect(
      getCairnArgumentCompletions("controller a")?.map((i) => i.value),
    ).toEqual(["controller autonomous"]);

    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    // setActiveTools was not even called on human default (zero churn)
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
    const host = createMockPiHostWithActiveTools(["read", "edit"]);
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
    const host = createMockPiHostWithActiveTools();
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
    const host = createMockPiHostWithActiveTools();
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
    const host = createMockPiHostWithActiveTools();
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
});
