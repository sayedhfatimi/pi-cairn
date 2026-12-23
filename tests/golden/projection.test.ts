import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import {
  type ApprovalMode,
  type ArchiveRef,
  asSessionId,
  type BudgetConfig,
  type ColdCacheMode,
  ContextSession,
  type ControllerMode,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type RequestProjection,
} from "@sayedhfatimi/cairn/core";
import {
  DEFAULT_PI_CURSOR,
  PiBranchSessionStore,
  type PiCairnOptions,
  type PiProjectionResult,
  PiProviderAdapter,
  type PiSessionCursor,
  PiSummarizer,
  projectPiContext,
  renderZones23,
} from "../../src/index.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  toolResultMsg,
  userMsg,
} from "../helpers.js";
import { expectGolden, stableJson } from "./golden.js";

const T0 = 1_766_318_400_000;
const MODEL_KEY = "anthropic/claude-sonnet-5-5";

async function openGoldenSession(params: {
  readonly budget?: Partial<BudgetConfig>;
  readonly approvalMode?: ApprovalMode;
  readonly controllerMode?: ControllerMode;
  readonly coldCacheMode?: ColdCacheMode;
  readonly maxContextWindow?: number;
}) {
  const sm = SessionManager.inMemory("/tmp/pi-cairn-golden-projection");
  const store = new PiBranchSessionStore(
    () => sm,
    (customType, data) => {
      sm.appendCustomEntry(customType, data);
    },
  );
  const clock = new ManualClock(T0);
  const session = await ContextSession.open({
    sessionId: asSessionId("golden"),
    store,
    provider: new PiProviderAdapter({
      modelId: MODEL_KEY,
      ...(params.maxContextWindow !== undefined
        ? { maxContextWindow: params.maxContextWindow }
        : {}),
    }),
    summarizer: new PiSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    budget: { ...DEFAULT_BUDGET_CONFIG, ...(params.budget ?? {}) },
    approvalMode: params.approvalMode ?? "strict",
    controllerMode: params.controllerMode ?? "autonomous",
    coldCacheMode: params.coldCacheMode ?? "advisory",
    snapshotIntervalEvents: 10,
  });
  return { sm, store, clock, session };
}

async function project(
  session: ContextSession<RequestProjection>,
  cursor: PiSessionCursor,
  messages: readonly AgentMessage[],
  nowMs: number,
  options: PiCairnOptions = {},
): Promise<PiProjectionResult> {
  return projectPiContext({
    session,
    cursor,
    messages,
    systemPromptText: "You are Pi (golden).",
    modelKey: MODEL_KEY,
    options,
    nowMs,
  });
}

const BIG = "export function validateToken() { return check(aud); }\n";

describe("golden: renderZones23", () => {
  test("hand-built projections render byte-identical Zones 2–3", () => {
    const full = {
      zone2LivingPlan: { revision: 3, content: "1. Validator\n2. Pricing" },
      zone3Survivors: {
        activePins: [
          {
            pinId: "pin-1",
            kind: "verbatim",
            epistemicStatus: "authoritative",
            authority: "human",
            content: "aud === 'checkout-api'",
          },
          {
            pinId: "pin-2",
            kind: "distilled",
            epistemicStatus: "provisional",
            authority: "model_autonomous",
            content: "Finding: tokens expire",
          },
        ],
        activeLessons: [{ lessonId: "lesson-1", content: "Run tests" }],
        taskStubs: [
          {
            outcome: "completed",
            authority: "human",
            summaryLine: "Task 1 done",
            archiveRefs: ["cairn://s/task-1"],
          },
          {
            outcome: "abandoned",
            authority: "model_autonomous",
            summaryLine: "Task 2 dead end",
            archiveRefs: ["cairn://s/task-2", "cairn://s/task-2/turn-3"],
          },
        ],
      },
    } as unknown as RequestProjection;
    const planOnly = {
      zone2LivingPlan: { revision: 1, content: "Plan" },
      zone3Survivors: null,
    } as unknown as RequestProjection;
    const emptyZone3 = {
      zone2LivingPlan: null,
      zone3Survivors: { activePins: [], activeLessons: [], taskStubs: [] },
    } as unknown as RequestProjection;
    const stubsOnly = {
      zone2LivingPlan: null,
      zone3Survivors: {
        activePins: [],
        activeLessons: [],
        taskStubs: [
          {
            outcome: "completed",
            authority: "human",
            summaryLine: "Only stub",
            archiveRefs: ["cairn://s/t"],
          },
        ],
      },
    } as unknown as RequestProjection;
    expectGolden(
      "render-zones23",
      stableJson({
        full: renderZones23(full),
        planOnly: renderZones23(planOnly),
        emptyZone3: renderZones23(emptyZone3),
        stubsOnly: renderZones23(stubsOnly),
      }),
    );
  });
});

describe("golden: projectPiContext", () => {
  test("ready path: Zones 2–3 prepend, Zone 4 envelope, masking, restored spans and legacy suppression", async () => {
    const { session, clock } = await openGoldenSession({
      approvalMode: "provisional",
      budget: {
        compactionThreshold: 600,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 50,
        minReclaimTokens: 50,
        zone4NudgeThreshold: 0,
      },
    });
    await session.updatePlan("1. Validator\n2. Pricing", "init");
    await session.pin({ kind: "verbatim", content: "Human pin T1" });
    await session.pin({
      kind: "distilled",
      content: "Model pin T1",
      actor: "model_autonomous",
    });
    await session.addLesson("Lesson one");
    await session.proposePin({ kind: "distilled", content: "Provisional pin" });
    await session.proposePlanUpdate("Plan v2", "scope");

    const task1: AgentMessage[] = [
      userMsg("Fix validator.ts"),
      assistantToolMsg("call_1", "read", { path: "validator.ts" }),
      toolResultMsg("call_1", "read", BIG.repeat(40)),
      assistantToolMsg("call/2", "read", { path: "b.ts" }),
      toolResultMsg("call/2", "read", BIG.repeat(40)),
      assistantTextMsg("Validator fixed."),
      userMsg("Double-check edge cases"),
    ];
    const r1 = await project(session, DEFAULT_PI_CURSOR, task1, T0);
    expect(r1.maskedCount).toBeGreaterThan(0);
    expectGolden("project-ready-task1", stableJson(r1));

    clock.advance(1_000);
    const closed = await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1: validator fixed",
      actor: "model_autonomous",
    });
    await session.startTask("Task 2");
    await session.pin({ kind: "verbatim", content: "Human pin T2" });
    await session.pin({
      kind: "distilled",
      content: "Model pin T2",
      actor: "model_autonomous",
    });
    const stub = session.state.stubs.get(closed.stubId);
    const taskRef = stub?.archiveRefs[0] as ArchiveRef;
    const firstTurn = [...session.state.turns.keys()][0];
    const turnRef = `${taskRef}/${firstTurn}` as ArchiveRef;
    // The legacy tool output below suppresses the FIRST (query-filtered) span, so the
    // envelope shows the second (unfiltered) span of the same ref.
    const legacyRestoreId = await session.restore(taskRef, {
      query: "Validator",
    });
    await session.restore(taskRef);
    await session.restore(turnRef);

    const task2: AgentMessage[] = [
      ...task1,
      userMsg("Now pricing", 2000),
      assistantToolMsg("call_r", "cairn_restore", { archiveRef: taskRef }),
      toolResultMsg(
        "call_r",
        "cairn_restore",
        `Restored ${taskRef} (restoreId=${legacyRestoreId}):\nold`,
        2002,
      ),
      userMsg("continue", 2003),
    ];
    const r2 = await project(
      session,
      { ...r1.cursor, activeTaskStartIndex: task1.length },
      task2,
      T0 + 2_000,
    );
    expectGolden("project-ready-task2-restores", stableJson(r2));
  });

  test("nudge anchoring: user tail, single-turn toolResult fallback, carried anchor", async () => {
    const { session } = await openGoldenSession({
      budget: { compactionThreshold: 100_000, zone4NudgeThreshold: 300 },
    });
    const userTail: AgentMessage[] = [
      userMsg("Investigate logs"),
      assistantToolMsg("c1", "read", { path: "app.log" }),
      toolResultMsg("c1", "read", BIG.repeat(30)),
      userMsg("Keep going"),
    ];
    const r1 = await project(session, DEFAULT_PI_CURSOR, userTail, T0);
    expect(r1.cursor.nudgedMessage).toBeDefined();
    expectGolden("project-nudge-user-tail", stableJson(r1));

    const { session: s2 } = await openGoldenSession({
      budget: { compactionThreshold: 100_000, zone4NudgeThreshold: 300 },
    });
    const loop: AgentMessage[] = [userMsg("Run the long investigation")];
    for (let i = 0; i < 3; i += 1) {
      loop.push(
        assistantToolMsg(`t${i}`, "bash", { command: `step ${i}` }),
        toolResultMsg(`t${i}`, "bash", BIG.repeat(12)),
      );
    }
    const r2 = await project(s2, DEFAULT_PI_CURSOR, loop, T0);
    expect(r2.cursor.nudgedMessage).toBeDefined();
    expectGolden("project-nudge-single-turn-fallback", stableJson(r2));

    const extended: AgentMessage[] = [
      ...loop,
      assistantToolMsg("t9", "bash", { command: "step 9" }),
      toolResultMsg("t9", "bash", "ok"),
    ];
    const r3 = await project(s2, r2.cursor, extended, T0 + 1_000);
    expectGolden("project-nudge-carried", stableJson(r3));
  });

  test("cold-cache confirmation: the sent blocked request counts as acknowledged, then a pre-acknowledged one", async () => {
    const { session, clock } = await openGoldenSession({
      approvalMode: "provisional",
      coldCacheMode: "confirm",
      budget: {
        coldCacheThresholdTokens: 1,
        zone4NudgeThreshold: 0,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 50,
        minReclaimTokens: 50,
      },
    });
    await session.updatePlan("Cold plan", "init");
    await session.addLesson("Cold lesson");
    await session.pin({ kind: "verbatim", content: "Human promoted" });
    await session.pin({
      kind: "distilled",
      content: "Model promoted",
      actor: "model_autonomous",
    });
    const msgs: AgentMessage[] = [
      userMsg("Task A"),
      assistantToolMsg("a1", "read", { path: "x.ts" }),
      toolResultMsg("a1", "read", "contents of x"),
      assistantTextMsg("Done A."),
    ];
    const r0 = await project(session, DEFAULT_PI_CURSOR, msgs, T0);
    const closed = await session.closeTask({
      outcome: "abandoned",
      stubLine: "Task A abandoned",
      actor: "model_autonomous",
    });
    await session.startTask("Task B");
    await session.pin({ kind: "verbatim", content: "Human in-place" });
    await session.pin({
      kind: "distilled",
      content: "Model in-place",
      actor: "model_autonomous",
    });
    await session.proposePin({ kind: "verbatim", content: "Pending pin" });
    await session.proposePlanUpdate("Pending plan", "pending reason");
    await session.proposeLesson("Pending lesson");
    const ref = session.state.stubs.get(closed.stubId)
      ?.archiveRefs[0] as ArchiveRef;
    const firstTurn = [...session.state.turns.keys()][0];
    await session.restore(ref);
    await session.restore(`${ref}/${firstTurn}` as ArchiveRef);
    await session.restore(ref);

    const next: AgentMessage[] = [
      ...msgs,
      userMsg("Task B go", 2000),
      assistantToolMsg("b1", "read", { path: "big.ts" }),
      toolResultMsg("b1", "read", BIG.repeat(20), 2002),
      assistantTextMsg("B read.", { timestamp: 2003 }),
      userMsg("more", 2004),
    ];
    const r1 = await project(
      session,
      { ...r0.cursor, activeTaskStartIndex: msgs.length },
      next,
      T0 + 1_000,
    );
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    expect(masked.stage1MaskedCount).toBeGreaterThan(0);
    clock.advance(10 * 60 * 1_000);
    const r2 = await project(session, r1.cursor, next, T0 + 601_000);
    expect(r2.messages).toBeDefined();
    expect(r2.maskedCount).toBeGreaterThan(0);
    expectGolden("project-blocked-cold-cache", stableJson(r2));

    const r3 = await project(
      session,
      { ...r2.cursor, acknowledgeNextColdCache: true },
      next,
      T0 + 602_000,
    );
    expectGolden("project-cold-cache-acknowledged", stableJson(r3));
  });

  test("blocked path: working-material overflow with and without auto-masking", async () => {
    const huge: AgentMessage[] = [
      userMsg("Read everything"),
      assistantToolMsg("h1", "read", { path: "a" }),
      toolResultMsg("h1", "read", BIG.repeat(600)),
      assistantToolMsg("h2", "read", { path: "b" }),
      toolResultMsg("h2", "read", BIG.repeat(600)),
      assistantTextMsg("Read both."),
      userMsg("Summarise"),
    ];
    const results: Record<string, PiProjectionResult> = {};
    for (const autoMask of [false, true]) {
      const { session } = await openGoldenSession({
        maxContextWindow: 12_000,
        budget: {
          outputReserve: 1_000,
          minWorkingHeadroom: 1_000,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 50,
          minReclaimTokens: 50,
          zone4NudgeThreshold: 0,
        },
      });
      await session.updatePlan("Overflow plan", "init");
      results[`autoMask=${autoMask}`] = await project(
        session,
        DEFAULT_PI_CURSOR,
        huge,
        T0,
        { autoMask },
      );
    }
    expectGolden("project-overflow", stableJson(results));
  });

  test("task-boundary marker and zero-feature passthrough", async () => {
    const { session } = await openGoldenSession({
      budget: { zone4NudgeThreshold: 0 },
    });
    const msgs: AgentMessage[] = [
      userMsg("Old question"),
      assistantTextMsg("Old answer"),
      userMsg("New question"),
    ];
    const boundary = await project(
      session,
      { ...DEFAULT_PI_CURSOR, activeTaskStartIndex: 1 },
      msgs,
      T0,
    );
    const { session: idle } = await openGoldenSession({
      budget: { zone4NudgeThreshold: 0 },
      controllerMode: "human",
    });
    const passthrough = await project(idle, DEFAULT_PI_CURSOR, msgs, T0, {
      autoMask: false,
    });
    expectGolden(
      "project-boundary-and-passthrough",
      stableJson({ boundary, passthrough }),
    );
  });
});

describe("golden: projectPiContext cursor and message-shape paths", () => {
  test("string-content user messages, header fallback, history shrink, pending boundary, empty slice", async () => {
    const out: Record<string, PiProjectionResult> = {};
    const { session } = await openGoldenSession({
      budget: { compactionThreshold: 100_000, zone4NudgeThreshold: 200 },
    });
    await session.updatePlan("String plan", "init");
    await session.pin({ kind: "verbatim", content: "In-place for strings" });
    const stringMsgs = [
      { role: "user", content: "first string user", timestamp: 1 },
      assistantToolMsg("s1", "read", { path: "s.ts" }),
      toolResultMsg("s1", "read", BIG.repeat(20)),
      { role: "user", content: "last string user", timestamp: 4 },
    ] as unknown as AgentMessage[];
    const strings = await projectPiContext({
      session,
      cursor: DEFAULT_PI_CURSOR,
      messages: stringMsgs,
      systemPromptText: "",
      modelKey: MODEL_KEY,
      options: {},
      nowMs: T0,
    });
    expect(strings.cursor.nudgedMessage).toBeDefined();
    out.stringContentAndHeaderFallback = strings;
    out.historyShrank = await project(
      session,
      { ...strings.cursor, syncedMessageCount: 99, activeTaskStartIndex: 3 },
      stringMsgs.slice(0, 2),
      T0 + 1_000,
    );
    out.pendingBoundaryUserTail = await project(
      session,
      { ...strings.cursor, pendingBoundaryAdvance: true },
      [...stringMsgs, assistantTextMsg("reply"), userMsg("new task")],
      T0 + 2_000,
    );
    out.pendingBoundaryAssistantTail = await project(
      session,
      { ...strings.cursor, pendingBoundaryAdvance: true },
      [...stringMsgs, assistantTextMsg("reply")],
      T0 + 3_000,
    );
    out.emptySliceSyntheticTrailingUser = await project(
      session,
      { ...DEFAULT_PI_CURSOR, activeTaskStartIndex: 2, syncedMessageCount: 2 },
      [userMsg("u0"), assistantTextMsg("a1")],
      T0 + 4_000,
    );
    expectGolden("project-cursor-paths", stableJson(out));
  });

  test("a carried autonomous nudge naming cairn_pin is dropped in reversible mode", async () => {
    const { session } = await openGoldenSession({
      budget: { compactionThreshold: 100_000, zone4NudgeThreshold: 300 },
    });
    const msgs: AgentMessage[] = [
      userMsg("Investigate logs"),
      assistantToolMsg("c1", "read", { path: "app.log" }),
      toolResultMsg("c1", "read", BIG.repeat(30)),
      userMsg("Keep going"),
    ];
    const autonomous = await project(session, DEFAULT_PI_CURSOR, msgs, T0);
    expect(autonomous.cursor.nudgedMessage).toContain("cairn_pin");
    await session.setControllerMode("reversible");
    const reversible = await project(
      session,
      autonomous.cursor,
      [...msgs, assistantTextMsg("ok"), userMsg("next")],
      T0 + 1_000,
    );
    expectGolden(
      "project-reversible-drops-pin-nudge",
      stableJson({ autonomous: autonomous.cursor, reversible }),
    );
  });
});
