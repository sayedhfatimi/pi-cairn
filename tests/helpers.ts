import type {
  AssistantMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface MockPiHostOptions {
  /** `ctx.cwd`; also the in-memory SessionManager path when `sessionManager` is omitted. */
  readonly cwd?: string;
  readonly sessionManager?: SessionManager;
  readonly model?: {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
  };
  /**
   * When set, the host implements `getActiveTools` / `setActiveTools`, seeded with these
   * base tools; registering a default-active tool adds it. When omitted, the host has no
   * active-tool API at all (as older Pi hosts).
   */
  readonly activeTools?: readonly string[];
  /** `ctx.hasUI` (default true). */
  readonly hasUI?: boolean;
}

/** One mock Pi extension host: captures handlers, commands, tools, notifications and statuses. */
export function createMockPiHost(options: MockPiHostOptions = {}) {
  const cwd = options.cwd ?? "/tmp/pi-cairn-test-host";
  const sm = options.sessionManager ?? SessionManager.inMemory(cwd);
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
  const hasActiveToolsApi = options.activeTools !== undefined;
  let activeTools = [...(options.activeTools ?? [])];
  let setActiveToolsCalls = 0;
  let idle = true;

  const piBase = {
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
      if (
        hasActiveToolsApi &&
        def.defaultActive !== false &&
        !activeTools.includes(def.name)
      ) {
        activeTools.push(def.name);
      }
    },
    appendEntry(customType: string, data?: unknown) {
      sm.appendCustomEntry(customType, data);
    },
  };
  const pi = (hasActiveToolsApi
    ? {
        ...piBase,
        getActiveTools() {
          return [...activeTools];
        },
        setActiveTools(next: string[]) {
          setActiveToolsCalls += 1;
          activeTools = [...next];
        },
      }
    : piBase) as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    mode: "tui",
    hasUI: options.hasUI ?? true,
    sessionManager: sm,
    model: options.model ?? {
      provider: "anthropic",
      id: "claude-sonnet-5-5",
      contextWindow: 200_000,
    },
    isProjectTrusted: () => false,
    getSystemPrompt: () => "Pi system prompt",
    isIdle: () => idle,
    ui: {
      notify(msg: string, type?: string) {
        notifications.push(type === undefined ? { msg } : { msg, type });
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
    /** `ctx.isIdle()` (default true: no agent run in progress). */
    setIdle: (next: boolean) => {
      idle = next;
    },
  };
}

export type MockPiHost = ReturnType<typeof createMockPiHost>;

/** Executes a registered tool the way Pi does (no signal, no update callback). */
export function execTool(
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

function fixedUsage(): AssistantMessage["usage"] {
  return {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Provider identity stamped on a built assistant message. */
export interface AssistantMeta {
  readonly api: AssistantMessage["api"];
  readonly provider: AssistantMessage["provider"];
  readonly model: string;
}

export const ANTHROPIC_META: AssistantMeta = {
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
};

export const GEMINI_META: AssistantMeta = {
  api: "google-generative-ai",
  provider: "google",
  model: "gemini-3.5-flash-lite",
};

export function userMsg(text: string, ts = 1000): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
  };
}

export function assistantTextMsg(
  text: string,
  opts: {
    readonly stopReason?: AssistantMessage["stopReason"];
    readonly timestamp?: number;
  } = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    ...ANTHROPIC_META,
    usage: fixedUsage(),
    stopReason: opts.stopReason ?? "stop",
    timestamp: opts.timestamp ?? 1001,
  };
}

export function assistantToolMsg(
  toolCallId: string,
  name: string,
  args: Record<string, string>,
  opts: {
    readonly stopReason?: AssistantMessage["stopReason"];
    readonly timestamp?: number;
    readonly thoughtSignature?: string;
    readonly meta?: AssistantMeta;
  } = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: toolCallId,
        name,
        arguments: args,
        ...(opts.thoughtSignature !== undefined
          ? { thoughtSignature: opts.thoughtSignature }
          : {}),
      },
    ],
    ...(opts.meta ?? ANTHROPIC_META),
    usage: fixedUsage(),
    stopReason: opts.stopReason ?? "toolUse",
    timestamp: opts.timestamp ?? 1002,
  };
}

export function toolResultMsg(
  toolCallId: string,
  toolName: string,
  text: string,
  ts = 1003,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: ts,
  };
}
