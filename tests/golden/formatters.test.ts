import { describe, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import {
  asPinId,
  asSessionId,
  asTurnId,
  ContextSession,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type SessionSnapshot,
} from "@sayedhfatimi/cairn/core";
import {
  convertPiMessagesToTurns,
  DEFAULT_PI_CURSOR,
  formatCompactionPreservation,
  formatInspection,
  formatStatusBar,
  inferCacheWriteToReadRatio,
  PiBranchSessionStore,
  PiProviderAdapter,
  PiSummarizer,
  snapToAtomicBoundary,
} from "../../src/index.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import { expectGolden, stableJson } from "./golden.js";

const T0 = 1_766_318_400_000;

describe("golden: Pi message conversion", () => {
  test("convertPiMessagesToTurns and snapToAtomicBoundary over every message shape", () => {
    const messages = [
      { role: "user", content: "string content user", timestamp: 10 },
      userMsg("   "),
      {
        role: "bashExecution",
        command: "ls -la",
        output: "a.ts\nb.ts\n",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        timestamp: 11,
      },
      {
        role: "bashExecution",
        command: "secret",
        output: "hidden",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: true,
        timestamp: 12,
      },
      {
        role: "custom",
        customType: "note",
        content: [
          { type: "text", text: "custom part 1" },
          { type: "image", data: "x", mimeType: "image/png" },
          { type: "text", text: "custom part 2" },
        ],
        display: true,
        timestamp: 13,
      },
      assistantTextMsg("errored reply", { stopReason: "error" }),
      toolResultMsg("orphan", "read", "orphan result"),
      {
        ...assistantToolMsg("tc/1", "read", { path: "a.ts" }),
        content: [
          { type: "text", text: "Let me read both files." },
          { type: "text", text: "   " },
          {
            type: "toolCall",
            id: "tc/1",
            name: "read",
            arguments: { path: "a.ts" },
            thoughtSignature: "sig-1",
          },
          {
            type: "toolCall",
            id: "tc/1",
            name: "read",
            arguments: { path: "dup.ts" },
          },
          { type: "toolCall", id: "tc_2", name: "write", arguments: {} },
          { type: "toolCall", id: "  ", name: "bad", arguments: {} },
          { type: "toolCall", id: "tc_3", name: " ", arguments: {} },
        ],
      },
      {
        ...toolResultMsg("tc/1", "read", ""),
        content: [],
      },
      { ...toolResultMsg("tc_2", "write", "denied"), isError: true },
      assistantToolMsg("tc_missing", "bash", { command: "x" }),
      userMsg("after missing result", 20),
      assistantTextMsg("aborted", { stopReason: "aborted" }),
      toolResultMsg("late", "bash", "late"),
      assistantTextMsg("plain reply", { timestamp: 30 }),
      assistantToolMsg("tail_call", "bash", { command: "pending" }),
    ] as unknown as AgentMessage[];
    expectGolden(
      "convert-pi-messages",
      stableJson({
        fromStart: convertPiMessagesToTurns(messages, 0, 1_000, 5),
        fromOffset: convertPiMessagesToTurns(messages, 9, 2_000),
        negativeOffset: convertPiMessagesToTurns(messages, -3, 3_000),
        snaps: [-1, 0, 6, 8, 9, 10, 99].map((i) => [
          i,
          snapToAtomicBoundary(messages, i),
        ]),
      }),
    );
  });
});

describe("golden: provider bridge", () => {
  test("PiProviderAdapter, cache ratios and PiSummarizer texts", async () => {
    const adapters = [
      new PiProviderAdapter({ modelId: "anthropic/claude-sonnet-5-5" }),
      new PiProviderAdapter({
        modelId: "openai/gpt-4o",
        maxContextWindow: 128_000,
        cacheTTLMs: 60_000,
        supportsExplicitCacheBreakpoints: false,
        cacheWriteToReadRatio: 3,
      }),
    ].map((a) => ({
      id: a.id,
      modelId: a.modelId,
      capabilities: a.capabilities,
      tokens: ["", "a", "abcd", "abcde", "x".repeat(401)].map((s) =>
        a.countTokens(s),
      ),
      keys: Object.keys(a),
    }));
    const ratios = [
      "claude-sonnet-5-5",
      "anthropic/claude-opus-5",
      "claude-5-1-haiku@20261201",
      "anthropic/claude-3-7-sonnet",
      "claude-sonnet-4",
      "openai/gpt-5",
      "o3-mini",
      "gpt-5.4-mini",
      "gemini-2.5-flash",
      "gpt-4o",
      "openai/gpt-4o-mini",
      "gemini-2.5-pro",
      "pi/default",
    ].map((m) => [m, inferCacheWriteToReadRatio(m)]);
    const summarizer = new PiSummarizer();
    const summaries = {
      compactEmpty: await summarizer.compactSpan({
        turnIds: [],
      } as unknown as Parameters<PiSummarizer["compactSpan"]>[0]),
      compact: await summarizer.compactSpan({
        turnIds: [asTurnId("t1"), asTurnId("t2"), asTurnId("t3")],
      } as unknown as Parameters<PiSummarizer["compactSpan"]>[0]),
      distillShort: await summarizer.distillPin({
        sourceText: "  short  ",
      } as unknown as Parameters<PiSummarizer["distillPin"]>[0]),
      distill240: await summarizer.distillPin({
        sourceText: "y".repeat(240),
      } as unknown as Parameters<PiSummarizer["distillPin"]>[0]),
      distillLong: await summarizer.distillPin({
        sourceText: `${"z".repeat(300)}  `,
      } as unknown as Parameters<PiSummarizer["distillPin"]>[0]),
      consolidation: await summarizer.draftConsolidation({
        activePins: [
          { pinId: asPinId("pin-1"), content: "A" },
          { pinId: asPinId("pin-2"), content: "B" },
        ],
      } as unknown as Parameters<PiSummarizer["draftConsolidation"]>[0]),
    };
    expectGolden(
      "provider-bridge",
      stableJson({ adapters, ratios, summaries }),
    );
  });
});

describe("golden: inspection, status bar and compaction preservation", () => {
  test("formatters over snapshot variants", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-golden-formatters");
    const store = new PiBranchSessionStore(
      () => sm,
      (customType, data) => {
        sm.appendCustomEntry(customType, data);
      },
    );
    const session = await ContextSession.open({
      sessionId: asSessionId("golden"),
      store,
      provider: new PiProviderAdapter({
        modelId: "anthropic/claude-sonnet-5-5",
      }),
      summarizer: new PiSummarizer(),
      clock: new ManualClock(T0),
      idGenerator: createSequentialIdGenerator(),
      budget: DEFAULT_BUDGET_CONFIG,
      approvalMode: "strict",
      controllerMode: "autonomous",
      coldCacheMode: "advisory",
    });
    const empty = session.inspect();
    await session.updatePlan(
      `Plan   with\twhitespace\n${"word ".repeat(30)}`,
      "init",
    );
    await session.pin({ kind: "verbatim", content: "Human pin" });
    await session.pin({
      kind: "distilled",
      content: "Model pin",
      actor: "model_autonomous",
    });
    await session.addLesson("Lesson A");
    await session.proposePlanUpdate("Plan v2", "why");
    await session.proposeLesson("Lesson proposal");
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 stub",
      actor: "model_autonomous",
    });
    await session.startTask("Task 2");
    await session.pin({ kind: "distilled", content: "In-place human" });
    await session.pin({
      kind: "verbatim",
      content: "In-place model",
      actor: "model_autonomous",
    });
    await session.closeTask({ outcome: "abandoned", stubLine: "Task 2 stub" });
    await session.startTask("Task 3");
    await session.pin({ kind: "distilled", content: "Fresh in-place" });
    const full = session.inspect();
    const variants: Record<string, SessionSnapshot> = {
      empty,
      full,
      human: { ...full, controllerMode: "human" },
      reversible: { ...full, controllerMode: "reversible" },
      nudgeOff: {
        ...full,
        budget: { ...full.budget, zone4NudgeThreshold: 0 },
      },
      shortPlan: {
        ...full,
        livingPlan:
          full.livingPlan === null
            ? null
            : { ...full.livingPlan, content: "Short\n  plan" },
      },
      noTask: { ...full, activeTask: null },
      longTaskId: {
        ...full,
        activeTask:
          full.activeTask === null
            ? null
            : {
                ...full.activeTask,
                taskId: "task-with-a-long-id" as never,
              },
      },
      warm: { ...full, lastRequestAt: T0 - 1_000, lastModelId: "m/x" },
      cold: { ...full, lastRequestAt: T0 - 400_000 },
      idleHuman: { ...empty, controllerMode: "human" },
    };
    const cursors = {
      default: DEFAULT_PI_CURSOR,
      pruned: {
        ...DEFAULT_PI_CURSOR,
        activeTaskStartIndex: 7,
        lastModelId: "cursor/model",
      },
    };
    const out: Record<string, unknown> = {
      nullInspection: formatInspection(null, DEFAULT_PI_CURSOR),
      nullStatus: formatStatusBar(null, DEFAULT_PI_CURSOR) ?? "<undefined>",
    };
    for (const [name, snap] of Object.entries(variants)) {
      for (const [cursorName, cursor] of Object.entries(cursors)) {
        out[`${name}/${cursorName}`] = {
          inspection: formatInspection(snap, cursor, {
            nowMs: T0,
            cacheTTLMs: 300_000,
          }),
          inspectionDefaultTtl: formatInspection(snap, cursor, { nowMs: T0 }),
          status: formatStatusBar(snap, cursor) ?? "<undefined>",
        };
      }
      out[`${name}/preservation`] =
        formatCompactionPreservation(snap) ?? "<undefined>";
    }
    expectGolden("formatters", stableJson(out));
  });
});
