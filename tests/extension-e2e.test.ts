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

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function createMockPiHost() {
  const sm = SessionManager.inMemory("/tmp/pi-cairn-e2e");
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<
    string,
    {
      readonly description?: string;
      readonly handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition>();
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
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/tmp/pi-cairn-e2e",
    mode: "tui",
    hasUI: true,
    sessionManager: sm,
    model: {
      provider: "openai",
      id: "gpt-5.4-mini",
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

  return { sm, pi, ctx, commands, tools, notifications, statuses, emit };
}

describe("pi-cairn end-to-end extension host", () => {
  test("drives /cairn commands, tab completions, epistemic tools, context pruning, restore, status bar, and compaction", async () => {
    const host = createMockPiHost();
    createPiCairnExtension()(host.pi);

    expect(host.commands.has("cairn")).toBe(true);
    expect([...host.tools.keys()].sort()).toEqual([
      "cairn_abandon_task",
      "cairn_close_task",
      "cairn_inspect",
      "cairn_pin",
      "cairn_propose_lesson",
      "cairn_propose_pin",
      "cairn_propose_plan_update",
      "cairn_restore",
      "cairn_supersede_pin",
      "cairn_unpin",
    ]);
    // Zero-harm default: only the 5 base tools are default-active in "human" mode
    const defaultActiveTools = [...host.tools.values()]
      .filter((t) => t.defaultActive !== false)
      .map((t) => t.name)
      .sort();
    expect(defaultActiveTools).toEqual([
      "cairn_inspect",
      "cairn_propose_lesson",
      "cairn_propose_pin",
      "cairn_propose_plan_update",
      "cairn_restore",
    ]);

    // Tab completions
    const closeMatches = getCairnArgumentCompletions("cl");
    expect(closeMatches?.map((m) => m.value)).toEqual(["close"]);
    const modeMatches = getCairnArgumentCompletions("mode p");
    expect(modeMatches?.map((m) => m.value)).toEqual(["mode provisional"]);

    // session_start -> inactive status bar (zero-harm)
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    expect(host.statuses.get("cairn")).toBeUndefined();

    // Run /cairn plan
    const cairnCmd = host.commands.get("cairn");
    expect(cairnCmd).toBeDefined();
    await cairnCmd?.handler(
      "plan Build checkout service: (1) validator, (2) pricing",
      host.ctx,
    );
    expect(host.notifications.at(-1)?.msg).toContain(
      "Living Plan updated to rev 1",
    );
    expect(host.statuses.get("cairn")).toContain("cairn[auto]:");

    // Simulate Task 1 messages
    const u1: AgentMessage = {
      role: "user",
      content: [
        { type: "text", text: "Implement validator with code V_EXPIRED_401" },
      ],
      timestamp: 1000,
    };
    const a1: AgentMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Done: exported validateToken returning V_EXPIRED_401.",
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.4-mini",
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1001,
    };
    host.sm.appendMessage(u1);
    host.sm.appendMessage(a1);

    // Model proposes a Pin via cairn_propose_pin -> must remain derived until /cairn approve
    const proposePin = host.tools.get("cairn_propose_pin");
    const propRes = await proposePin?.execute(
      "tc_prop_1",
      { content: "validateToken returns V_EXPIRED_401 for expired tokens" },
      undefined,
      undefined,
      host.ctx as never,
    );
    const propText =
      (propRes?.content[0] as { text?: string } | undefined)?.text ?? "";
    const propIdMatch = propText.match(/Proposed Pin \(([^,]+),/);
    expect(propIdMatch).not.toBeNull();
    const proposalId = propIdMatch?.[1] as string;
    expect(host.statuses.get("cairn")).toContain("1prop");

    // Approve proposal via /cairn approve
    await cairnCmd?.handler(`approve ${proposalId}`, host.ctx);
    expect(host.notifications.at(-1)?.msg).toContain(
      `Approved proposal ${proposalId}`,
    );
    expect(host.statuses.get("cairn")).toContain("1pin");

    // Close Task 1 -> archives u1 + a1 and promotes pin to Zone 3
    await cairnCmd?.handler("close Task 1: validator complete", host.ctx);
    const closeMsg = host.notifications.at(-1)?.msg ?? "";
    expect(closeMsg).toContain("promoted 1 pin(s)");
    expect(closeMsg).toContain("pruned 2 message(s)");
    expect(host.statuses.get("cairn")).toContain("2pruned");

    const refMatch = closeMsg.match(/ref: (cairn:\/\/[^,)]+)/);
    expect(refMatch).not.toBeNull();
    const archiveRef = refMatch?.[1] as string;

    // Context hook on Task 2 prunes Task 1 and injects promoted Pin + Stub
    const u2: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "Now implement pricing" }],
      timestamp: 2000,
    };
    host.sm.appendMessage(u2);
    const ctxResult = (await host.emit("context", {
      type: "context",
      messages: [u1, a1, u2],
    })) as { messages: AgentMessage[] } | undefined;

    expect(ctxResult).toBeDefined();
    expect(ctxResult?.messages).toHaveLength(1);
    const rendered = JSON.stringify(ctxResult?.messages[0]);
    expect(rendered).toContain("validateToken returns V_EXPIRED_401");
    expect(rendered).toContain(archiveRef);
    expect(rendered).not.toContain("Implement validator");

    // Model restores archived Task 1 verbatim via cairn_restore
    const restoreTool = host.tools.get("cairn_restore");
    const restoreRes = await restoreTool?.execute(
      "tc_restore_1",
      { archiveRef },
      undefined,
      undefined,
      host.ctx as never,
    );
    const restoreText =
      (restoreRes?.content[0] as { text?: string } | undefined)?.text ?? "";
    expect(restoreText).toContain("V_EXPIRED_401");

    // Pi compaction resets cursor gracefully while keeping cairn Zone 2–3 state intact
    await host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    await cairnCmd?.handler("inspect", host.ctx);
    expect(host.notifications.at(-1)?.msg).toContain("pruned prefix=0 Pi msgs");
    expect(host.notifications.at(-1)?.msg).toContain("1 consolidated (Zone 3)");

    // Subsequent turns after Pi compaction must not collide on TurnId
    const u3: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "Post-compaction prompt" }],
      timestamp: 3000,
    };
    const postCompactCtx = (await host.emit("context", {
      type: "context",
      messages: [u3],
    })) as { messages: AgentMessage[] } | undefined;
    expect(postCompactCtx?.messages).toHaveLength(1);
    expect(JSON.stringify(postCompactCtx?.messages[0])).toContain(
      "Post-compaction prompt",
    );

    // /cairn reset clears state and footer status
    await cairnCmd?.handler("reset", host.ctx);
    expect(host.statuses.get("cairn")).toBeUndefined();

    // session_shutdown cleans up
    await host.emit("session_shutdown", {
      type: "session_shutdown",
      reason: "quit",
    });
  });
});
