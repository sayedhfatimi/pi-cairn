import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import {
  createPiCairnExtension,
  getCairnArgumentCompletions,
} from "../../src/index.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  execTool,
  type MockPiHost,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import { expectGolden, stableJson, useDeterministicRuntime } from "./golden.js";

const FROZEN_NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

let restoreRuntime: (() => void) | undefined;

afterEach(() => {
  restoreRuntime?.();
  restoreRuntime = undefined;
});

/** A mock host whose Pi session id is fixed, under a deterministic runtime. */
function goldenHost(options: Parameters<typeof createMockPiHost>[0]) {
  restoreRuntime = useDeterministicRuntime(FROZEN_NOW);
  const host = createMockPiHost(options);
  host.sm.getSessionId = () => "golden-session";
  return host;
}

/** Records every user/model-visible output of a scripted session, in order. */
class Transcript {
  readonly lines: string[] = [];
  private seenNotifications = 0;

  constructor(private readonly host: MockPiHost) {}

  section(title: string): void {
    this.lines.push(`=== ${title}`);
  }

  record(label: string, value: unknown): void {
    this.lines.push(
      `--- ${label}`,
      typeof value === "string" ? value : stableJson(value),
    );
  }

  /** Appends notifications emitted since the last flush plus the current status bar. */
  flushHost(label: string): void {
    const fresh = this.host.notifications.slice(this.seenNotifications);
    this.seenNotifications = this.host.notifications.length;
    this.record(`${label} :: notifications`, fresh);
    this.record(`${label} :: status`, {
      cairn: this.host.statuses.get("cairn"),
    });
  }

  text(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

async function runCommand(
  host: MockPiHost,
  t: Transcript,
  args: string,
): Promise<void> {
  const cmd = host.commands.get("cairn");
  if (cmd === undefined) throw new Error("/cairn not registered");
  await cmd.handler(args, host.ctx);
  t.flushHost(`/cairn ${args}`);
}

async function runTool(
  host: MockPiHost,
  t: Transcript,
  name: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  try {
    const result = await execTool(host.tools, name, params, host.ctx);
    t.record(`${name} ${JSON.stringify(params)}`, result);
    t.flushHost(name);
    return result;
  } catch (err) {
    t.record(
      `${name} ${JSON.stringify(params)} :: THROWS`,
      err instanceof Error ? err.message : String(err),
    );
    t.flushHost(name);
    return undefined;
  }
}

function proposalIdOf(result: unknown): string {
  const details = (result as { details: { proposalId: string } }).details;
  return details.proposalId;
}

function pinIdOf(result: unknown): string {
  return (result as { details: { pinId: string } }).details.pinId;
}

function archiveRefOf(result: unknown): string {
  return (result as { details: { archiveRef: string } }).details.archiveRef;
}

describe("golden: /cairn completions", () => {
  test("argument completions (values, labels, descriptions, order) are byte-identical", () => {
    const prefixes = [
      "",
      " ",
      "c",
      "cl",
      "co",
      "Cont",
      "m",
      "r",
      "x",
      "  in",
      "mode ",
      "mode p",
      "mode s",
      "MODE P",
      "mode z",
      "controller ",
      "controller a",
      "controller r",
      "cold-cache ",
      "cold-cache c",
      "unpin x",
      "help me",
    ];
    const out = prefixes.map((prefix) => ({
      prefix,
      completions: getCairnArgumentCompletions(prefix),
    }));
    expectGolden("cairn-completions", stableJson(out));
  });
});

describe("golden: /cairn command, tool and hook outputs", () => {
  test("a scripted session produces byte-identical outputs", async () => {
    const host = goldenHost({
      cwd: "/tmp/pi-cairn-golden-commands",
      activeTools: ["read", "bash"],
    });
    createPiCairnExtension()(host.pi);
    const t = new Transcript(host);

    t.section("inactive branch");
    t.record(
      "session_start",
      await host.emit("session_start", {
        type: "session_start",
        reason: "startup",
      }),
    );
    t.record("active tools", host.getActiveTools());
    for (const args of [
      "",
      "help",
      "HELP",
      "status",
      "inspect",
      "bogus arg",
      "unpin",
      "unpin pin-x",
      "approve",
      "approve prop-x",
      "reject",
      "reject prop-x",
      "restore",
      "restore not-a-ref",
      "restore cairn://s/t",
      "mask",
      "ack",
      "mode",
      "mode bogus",
      "controller",
      "controller bogus",
      "cold-cache",
      "cold-cache bogus",
      "close",
      "abandon",
      "plan",
      "pin",
      "lesson",
    ]) {
      await runCommand(host, t, args);
    }
    await runTool(host, t, "cairn_inspect", {});
    await runTool(host, t, "cairn_restore", { archiveRef: "cairn://s/t" });
    await runTool(host, t, "cairn_restore", { archiveRef: "  bad ref " });
    await runTool(host, t, "cairn_unpin", { pinId: "pin-x" });
    await runTool(host, t, "cairn_supersede_pin", {
      oldPinId: "pin-x",
      content: "x",
    });
    for (const [name, params] of [
      ["cairn_propose_pin", { content: "   " }],
      ["cairn_propose_lesson", { content: "" }],
      ["cairn_propose_plan_update", { content: "", reason: "r" }],
      ["cairn_propose_plan_update", { content: "c", reason: "  " }],
      ["cairn_close_task", { stubLine: " " }],
      ["cairn_abandon_task", { stubLine: "" }],
      ["cairn_pin", { content: "" }],
      ["cairn_unpin", { pinId: " " }],
      ["cairn_supersede_pin", { oldPinId: "", content: "x" }],
      ["cairn_supersede_pin", { oldPinId: "p", content: " " }],
    ] as const) {
      await runTool(host, t, name, params);
    }

    t.section("human commands");
    t.record(
      "before_agent_start",
      await host.emit("before_agent_start", {
        type: "before_agent_start",
        systemPrompt: "You are Pi (golden).",
      }),
    );
    await runCommand(
      host,
      t,
      "plan Build checkout: (1) validator, (2) pricing",
    );
    await runCommand(
      host,
      t,
      "pin validateToken enforces aud === 'checkout-api'",
    );
    await runCommand(host, t, "lesson Always run bun test before closing.");
    await runCommand(host, t, "pin Temporary human pin");
    const tempPinId = /Pinned (\S+) in-place/.exec(
      host.notifications.at(-1)?.msg ?? "",
    )?.[1];
    await runCommand(host, t, `unpin ${tempPinId}`);
    await runCommand(
      host,
      t,
      "plan Long   plan:\n  - first step with plenty of words to pass the preview\n  - second step, also long enough to exceed one hundred characters",
    );
    await runCommand(host, t, "inspect");
    await runCommand(host, t, "plan   Revised plan:\n  - step A\n  - step B  ");

    t.section("proposals");
    const pinProp = await runTool(host, t, "cairn_propose_pin", {
      content: "  Pricing uses integer cents  ",
    });
    const pinProp2 = await runTool(host, t, "cairn_propose_pin", {
      content: "Verbatim contract",
      kind: "verbatim",
    });
    const lessonProp = await runTool(host, t, "cairn_propose_lesson", {
      content: "Prefer pure functions.",
    });
    await runTool(host, t, "cairn_propose_plan_update", {
      content: "Plan v3",
      reason: "scope grew",
    });
    await runCommand(host, t, `approve ${proposalIdOf(pinProp)}`);
    await runCommand(host, t, `reject ${proposalIdOf(pinProp2)}`);
    await runCommand(host, t, `approve ${proposalIdOf(lessonProp)}`);
    await runCommand(host, t, "inspect");

    t.section("task 1 transcript and context hook");
    const task1: Message[] = [
      userMsg("Fix validator.ts"),
      assistantToolMsg("call_1", "read", { path: "validator.ts" }),
      toolResultMsg(
        "call_1",
        "read",
        "export function validateToken() {}\n".repeat(40),
      ),
      assistantTextMsg("Validator fixed."),
    ];
    for (const m of task1) host.sm.appendMessage(m);
    t.record(
      "context (task 1)",
      await host.emit("context", { type: "context", messages: task1 }),
    );
    t.flushHost("context (task 1)");

    t.section("autonomous tools");
    const modelPins: string[] = [];
    for (const content of [
      "Finding A: tokens expire after 15 minutes",
      "Finding B:   status rolling\n  progress   pin with a long body that goes well past the seventy-two character preview limit",
      "Finding C",
    ]) {
      const res = await runTool(host, t, "cairn_pin", { content });
      if (res !== undefined) modelPins.push(pinIdOf(res));
    }
    await runTool(host, t, "cairn_pin", {
      content: "Verbatim finding",
      kind: "verbatim",
    });
    for (let i = 1; i <= 9; i += 1) {
      await runTool(host, t, "cairn_pin", { content: `Bulk finding ${i}` });
    }
    await runTool(host, t, "cairn_supersede_pin", {
      oldPinId: modelPins[2],
      content: "Finding C v2",
      reason: "updated",
    });
    await runTool(host, t, "cairn_unpin", {
      pinId: modelPins[0],
      reason: "obsolete",
    });
    await runTool(host, t, "cairn_inspect", {});

    t.section("close task 1 (model)");
    const closed1 = await runTool(host, t, "cairn_close_task", {
      stubLine: "  Task 1: validator fixed  ",
    });
    const archiveRef1 = archiveRefOf(closed1);

    t.section("task 2");
    const task2: Message[] = [
      ...task1,
      userMsg("Now fix pricing.ts", 2000),
      assistantToolMsg("call_2", "bash", { command: "bun test" }),
      toolResultMsg("call_2", "bash", "12 pass", 2002),
    ];
    for (const m of task2.slice(task1.length)) host.sm.appendMessage(m);
    t.record(
      "context (task 2)",
      await host.emit("context", { type: "context", messages: task2 }),
    );
    t.flushHost("context (task 2)");
    await runTool(host, t, "cairn_restore", { archiveRef: archiveRef1 });
    await runTool(host, t, "cairn_restore", {
      archiveRef: ` ${archiveRef1} `,
      query: "validator|fixed",
      contextLines: 0,
      includeToolOutputs: false,
      maxChars: 500,
    });
    await runTool(host, t, "cairn_restore", {
      archiveRef: archiveRef1,
      query: "   ",
      contextLines: Number.NaN,
      maxChars: -5,
    });
    await runCommand(host, t, `restore ${archiveRef1}`);
    await runCommand(host, t, "mask");
    await runCommand(host, t, "close Task 2: pricing fixed");

    t.section("task 3 abandon paths");
    host.sm.appendMessage(userMsg("Try approach X", 3000));
    await runCommand(host, t, "abandon Task 3: approach X dead end");
    host.sm.appendMessage(userMsg("Try approach Y", 3001));
    await runTool(host, t, "cairn_abandon_task", {
      stubLine: "Task 4: approach Y dead end",
    });

    t.section("modes and controller gates");
    await runCommand(host, t, "mode provisional");
    await runTool(host, t, "cairn_propose_pin", {
      content: "Provisional idea",
    });
    await runCommand(host, t, "cold-cache confirm");
    await runCommand(host, t, "ack");
    await runCommand(host, t, "controller reversible");
    t.record("active tools (reversible)", host.getActiveTools());
    host.sm.appendMessage(userMsg("Reversible task", 3002));
    await runTool(host, t, "cairn_close_task", {
      stubLine: "Task 5: closed in reversible mode",
    });
    await runTool(host, t, "cairn_pin", { content: "blocked" });
    await runTool(host, t, "cairn_unpin", { pinId: "pin-x" });
    await runTool(host, t, "cairn_supersede_pin", {
      oldPinId: "pin-x",
      content: "x",
    });
    await runCommand(host, t, "controller human");
    t.record("active tools (human)", host.getActiveTools());
    await runCommand(host, t, "inspect");
    await runTool(host, t, "cairn_close_task", { stubLine: "blocked" });
    await runTool(host, t, "cairn_abandon_task", { stubLine: "blocked" });
    await runCommand(host, t, "controller autonomous");
    await runCommand(host, t, "");

    t.section("pi compaction hooks");
    t.record(
      "session_before_compact (threshold)",
      await host.emit("session_before_compact", {
        type: "session_before_compact",
        reason: "threshold",
      }),
    );
    t.record(
      "session_before_compact (overflow)",
      await host.emit("session_before_compact", {
        type: "session_before_compact",
        reason: "overflow",
      }),
    );
    t.flushHost("session_before_compact");
    t.record(
      "session_compact",
      await host.emit("session_compact", { type: "session_compact" }),
    );
    t.flushHost("session_compact");
    await runCommand(host, t, "inspect");

    t.section("reset");
    await runCommand(host, t, "reset");
    await runCommand(host, t, "inspect");
    t.record(
      "session_shutdown",
      await host.emit("session_shutdown", { type: "session_shutdown" }),
    );
    t.flushHost("session_shutdown");

    t.section("persisted cairn:* entries");
    t.record(
      "custom entries on the branch",
      host.sm
        .getBranch()
        .flatMap((e) =>
          e.type === "custom"
            ? [{ customType: e.customType, data: e.data }]
            : [],
        ),
    );

    expect(t.lines.length).toBeGreaterThan(100);
    expectGolden("cairn-session-transcript", t.text());
  });
});

describe("golden: hosts without UI and fail-open hook", () => {
  test("command output and errors go to stdout/stderr; the context hook fails open", async () => {
    const host = goldenHost({
      cwd: "/tmp/pi-cairn-golden-noui",
      hasUI: false,
    });
    createPiCairnExtension()(host.pi);
    const written: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      (chunk: string | Uint8Array) => {
        written.push(`stdout:${String(chunk)}`);
        return true;
      },
    );
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      (chunk: string | Uint8Array) => {
        written.push(`stderr:${String(chunk)}`);
        return true;
      },
    );
    const warn = spyOn(console, "warn").mockImplementation((...args) => {
      written.push(`warn:${args.map(String).join(" ")}`);
    });
    try {
      await host.emit("session_start", {
        type: "session_start",
        reason: "startup",
      });
      const cmd = host.commands.get("cairn");
      await cmd?.handler("plan No-UI plan", host.ctx);
      await cmd?.handler("restore not-a-ref", host.ctx);
      (host.ctx as { getSystemPrompt: () => string }).getSystemPrompt = () => {
        throw new Error("system prompt unavailable");
      };
      const hookResult = await host.emit("context", {
        type: "context",
        messages: [userMsg("hi")],
      });
      written.push(`context:${stableJson(hookResult)}`);
      written.push(`notifications:${stableJson(host.notifications)}`);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      warn.mockRestore();
    }
    expectGolden("no-ui-and-fail-open", `${written.join("\n")}\n`);
  });
});
