import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface SessionTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export function emptyTokens(): SessionTokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function cloneTokens(t: SessionTokens): SessionTokens {
  return {
    input: t.input,
    output: t.output,
    reasoning: t.reasoning,
    cache: { read: t.cache.read, write: t.cache.write },
  };
}

export function totalInput(t: SessionTokens): number {
  return t.input + t.cache.read + t.cache.write;
}

export function pctReduction(baseline: number, current: number): number {
  if (baseline <= 0) return 0;
  return Number((((baseline - current) / baseline) * 100).toFixed(1));
}

export interface PiRpcRunResult {
  readonly replyText: string;
  readonly notifications: readonly string[];
  readonly totalTokens: SessionTokens;
  readonly totalCost: number;
  readonly durationMs: number;
  readonly toolCallsObserved: readonly string[];
}

interface PendingRequest {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Hermetic RPC client driving the local `pi` binary (`pi --mode rpc`) in an isolated
 * HOME, `--agent-dir`, and `--session-dir` with zero host config contamination.
 */
export class PiRpcHarness {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly pendingResponses = new Map<string, PendingRequest>();
  private readonly stderrWarnings: string[] = [];
  private readonly tokens: SessionTokens = emptyTokens();
  private cost = 0;
  private reqCounter = 0;

  private activeTurnNotifications: string[] = [];
  private activeTurnAssistantTexts: string[] = [];
  private activeTurnToolCalls: string[] = [];
  private settledResolver: (() => void) | undefined;
  private readerPromise: Promise<void>;

  private constructor(proc: ReturnType<typeof Bun.spawn>) {
    this.proc = proc;
    this.readerPromise = this.pumpStdout();
    void this.pumpStderr();
  }

  static start(params: {
    readonly root: string;
    readonly cwd: string;
    readonly modelSpec: string;
    readonly extensionEntry?: string | undefined;
    readonly cairnConfig?: Record<string, unknown> | undefined;
  }): PiRpcHarness {
    const homeDir = path.join(params.root, "home");
    const agentDir = path.join(params.root, "agent");
    const sessionDir = path.join(params.root, "sessions");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });

    if (params.cairnConfig !== undefined) {
      writeFileSync(
        path.join(agentDir, "cairn.json"),
        JSON.stringify(params.cairnConfig, null, 2),
      );
    }

    const slashIdx = params.modelSpec.indexOf("/");
    const provider =
      slashIdx === -1 ? undefined : params.modelSpec.slice(0, slashIdx);
    const modelId =
      slashIdx === -1 ? params.modelSpec : params.modelSpec.slice(slashIdx + 1);

    const args = [
      "pi",
      "--mode",
      "rpc",
      "--agent-dir",
      agentDir,
      "--session-dir",
      sessionDir,
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
      ...(provider ? ["--provider", provider] : []),
      "--model",
      modelId,
      ...(params.extensionEntry ? ["-e", params.extensionEntry] : []),
    ];

    const proc = Bun.spawn(args, {
      cwd: params.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: homeDir,
        PI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_SESSION_DIR: sessionDir,
        ...(process.env.GOOGLE_GENERATIVE_AI_API_KEY &&
        !process.env.GEMINI_API_KEY
          ? { GEMINI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY }
          : {}),
      },
    });

    return new PiRpcHarness(proc);
  }

  getStderrWarnings(): readonly string[] {
    return this.stderrWarnings.slice();
  }

  getTotals(): { readonly tokens: SessionTokens; readonly cost: number } {
    return { tokens: cloneTokens(this.tokens), cost: this.cost };
  }

  private async pumpStderr(): Promise<void> {
    const stderr = this.proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0 && this.stderrWarnings.length < 25) {
            this.stderrWarnings.push(line);
          }
          nl = buf.indexOf("\n");
        }
      }
    } catch {
      // ignore stream close
    }
  }

  private async pumpStdout(): Promise<void> {
    const stdout = this.proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const rawLine = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (rawLine.length > 0) {
            this.handleLine(rawLine);
          }
          nl = buf.indexOf("\n");
        }
      }
    } finally {
      for (const pending of this.pendingResponses.values()) {
        pending.reject(new Error("Pi RPC process closed stdout unexpectedly."));
      }
      this.pendingResponses.clear();
      this.settledResolver?.();
    }
  }

  private handleLine(rawLine: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = record.type;
    if (type === "response" && typeof record.id === "string") {
      const pending = this.pendingResponses.get(record.id);
      if (pending !== undefined) {
        this.pendingResponses.delete(record.id);
        if (record.success === false) {
          pending.reject(
            new Error(String(record.error ?? "RPC command failed")),
          );
        } else {
          pending.resolve(record);
        }
      }
      return;
    }

    if (
      type === "extension_ui_request" &&
      record.method === "notify" &&
      typeof record.message === "string"
    ) {
      this.activeTurnNotifications.push(record.message);
      return;
    }

    if (
      type === "tool_execution_start" &&
      typeof record.toolName === "string"
    ) {
      this.activeTurnToolCalls.push(record.toolName);
      return;
    }

    if (type === "message_end") {
      const msg = record.message as Record<string, unknown> | undefined;
      if (msg?.role === "assistant") {
        const usage = msg.usage as
          | {
              input?: number;
              output?: number;
              reasoning?: number;
              cacheRead?: number;
              cacheWrite?: number;
              cost?: { total?: number };
            }
          | undefined;
        if (usage !== undefined) {
          this.tokens.input += usage.input ?? 0;
          this.tokens.output += usage.output ?? 0;
          this.tokens.reasoning += usage.reasoning ?? 0;
          this.tokens.cache.read += usage.cacheRead ?? 0;
          this.tokens.cache.write += usage.cacheWrite ?? 0;
          this.cost += usage.cost?.total ?? 0;
          if (process.env.PI_CAIRN_DEBUG === "1") {
            const tools = Array.isArray(msg.content)
              ? (msg.content as { type?: string; name?: string }[])
                  .filter((b) => b.type === "toolCall")
                  .map((b) => b.name ?? "?")
              : [];
            console.error(
              `  [turn] in=${usage.input ?? 0} cr=${usage.cacheRead ?? 0} cw=${usage.cacheWrite ?? 0} out=${usage.output ?? 0} cost=$${(usage.cost?.total ?? 0).toFixed(5)} tools=[${tools.join(",")}]`,
            );
          }
        }
        if (Array.isArray(msg.content)) {
          const texts: string[] = [];
          for (const block of msg.content as {
            type?: string;
            text?: string;
          }[]) {
            if (block.type === "text" && typeof block.text === "string") {
              texts.push(block.text);
            }
          }
          if (texts.length > 0) {
            this.activeTurnAssistantTexts.push(texts.join("\n"));
          }
        }
        if (
          msg.stopReason === "error" &&
          typeof msg.errorMessage === "string"
        ) {
          this.stderrWarnings.push(`assistant error: ${msg.errorMessage}`);
        }
      }
      return;
    }

    if (type === "agent_settled") {
      const resolve = this.settledResolver;
      this.settledResolver = undefined;
      resolve?.();
    }
  }

  private sendRaw(
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = `req-${++this.reqCounter}`;
    const full = { id, ...payload };
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") {
      return Promise.reject(new Error("Pi RPC stdin unavailable"));
    }
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pendingResponses.set(id, { resolve, reject });
    });
    stdin.write(`${JSON.stringify(full)}\n`);
    void stdin.flush();
    return promise;
  }

  /**
   * Sends a `/cairn ...` slash command (disposition="handled", zero LLM call)
   * and returns the extension notification message(s).
   */
  async command(cmd: string): Promise<string> {
    this.activeTurnNotifications = [];
    const res = await this.sendRaw({ type: "prompt", message: cmd });
    const data = res.data as { disposition?: string } | undefined;
    if (data?.disposition !== "handled") {
      throw new Error(
        `Expected slash command "${cmd}" to be handled locally, got disposition=${String(data?.disposition)}`,
      );
    }
    return this.activeTurnNotifications.join("\n");
  }

  /** Sends a user prompt and awaits `agent_settled`. */
  async prompt(message: string, timeoutMs = 180_000): Promise<PiRpcRunResult> {
    const startedAt = Date.now();
    this.activeTurnNotifications = [];
    this.activeTurnAssistantTexts = [];
    this.activeTurnToolCalls = [];

    const settledPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settledResolver = undefined;
        reject(new Error(`Pi prompt timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.settledResolver = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    const res = await this.sendRaw({ type: "prompt", message });
    const data = res.data as { disposition?: string } | undefined;
    if (data?.disposition !== "handled") {
      await settledPromise;
    }

    return {
      replyText: this.activeTurnAssistantTexts.at(-1) ?? "",
      notifications: this.activeTurnNotifications.slice(),
      totalTokens: cloneTokens(this.tokens),
      totalCost: this.cost,
      durationMs: Date.now() - startedAt,
      toolCallsObserved: this.activeTurnToolCalls.slice(),
    };
  }

  async close(): Promise<void> {
    const stdin = this.proc.stdin;
    if (stdin && typeof stdin !== "number") {
      try {
        await stdin.end();
      } catch {
        // ignore
      }
    }
    await Promise.race([
      this.proc.exited,
      new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
    ]);
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    await this.readerPromise.catch(() => {});
  }
}
