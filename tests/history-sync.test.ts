import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  type CanonicalSessionState,
  ContextSession,
  type TaskId,
} from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  createPiCairnExtension,
  DEFAULT_PI_CURSOR,
  PiCairnManager,
  type PiCairnOptions,
  type PiSessionCursor,
  projectPiContext,
} from "../src/index.js";
import { convertPiMessagesToTurns, recordPiTurns } from "../src/pi-messages.js";
import { collectActiveTaskMaskMap } from "../src/projector.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// History sync (vault decision plugin-history-sync, phase-2 Tasks 3, 4 and 6): the log
// is the truth, the cursor a hint. Lost cursor writes, Pi compactions, context edits and
// closes that keep messages for the next task never record a turn twice.

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" };

function setup(path = "/tmp/pi-cairn-history-sync", options?: PiCairnOptions) {
  const sm = SessionManager.inMemory(path);
  let loseCursorWrites = false;
  const manager = new PiCairnManager({
    ...(options !== undefined ? { options } : {}),
    getSessionManager: () => sm,
    appendEntry: (customType, data) => {
      if (loseCursorWrites && customType === CAIRN_CURSOR_ENTRY_TYPE) {
        throw new Error("EIO: cursor write lost");
      }
      sm.appendCustomEntry(customType, data);
    },
  });
  const branch = (): AgentMessage[] =>
    sm.buildSessionProjection().messages.filter((m) => m.role !== "system");
  const hook = () =>
    manager.projectContext({
      messages: branch(),
      systemPromptText: "Pi",
      model: MODEL,
    });
  const session = () => manager.getOrOpen(MODEL);
  /** Live (not withdrawn) turns whose content holds `marker`, with their task ids. */
  const liveTurns = async (marker: string) => {
    const s = await session();
    return [...s.state.turns.values()].filter(
      (t) =>
        t.withdrawn !== true && JSON.stringify(t.turnGroup).includes(marker),
    );
  };
  const count = async (marker: string) => (await liveTurns(marker)).length;
  /** The texts of a task's turns (what its archive holds). */
  const taskText = async (taskId: TaskId) => {
    const s = await session();
    const task = s.state.tasks.get(taskId);
    return JSON.stringify(
      (task?.turnIds ?? []).map((id) => s.state.turns.get(id)?.turnGroup),
    );
  };
  const withdrawnCount = async () =>
    [...(await session()).state.turns.values()].filter(
      (t) => t.withdrawn === true,
    ).length;
  return {
    sm,
    manager,
    branch,
    hook,
    session,
    liveTurns,
    count,
    taskText,
    withdrawnCount,
    loseCursorWrites: (on: boolean) => {
      loseCursorWrites = on;
    },
  };
}

async function start(path?: string, options?: PiCairnOptions) {
  const t = setup(path, options);
  await (await t.session()).updatePlan("Plan", "init");
  return t;
}

afterEach(() => {
  // Restores any spy a test installed.
  for (const restore of restores.splice(0)) restore();
});
const restores: (() => void)[] = [];

describe("history sync: lost cursor writes (RX-03)", () => {
  test("a lost cursor write on the context hook records nothing twice", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("Q2"));
    t.loseCursorWrites(true);
    await expect(t.hook()).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    for (const marker of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("a lost cursor write during /cairn close: the log keeps the boundary", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    t.loseCursorWrites(true);
    await expect(
      t.manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 1 done",
        model: MODEL,
        agentIdle: true,
      }),
    ).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(userMsg("Q2"));
    const res = await t.hook();
    // The closed task's messages stay pruned and are not recorded into the next task.
    expect(res.prunedCount).toBe(2);
    expect(res.cursor.activeTaskStartIndex).toBe(2);
    for (const marker of ["Q1", "A1", "Q2"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.taskText(closedTaskId)).toContain("A1");
    const [q2] = await t.liveTurns("Q2");
    expect(q2?.taskId).not.toBe(closedTaskId);
  });
});

/** Q1 A1 Q2 A2 recorded, then a Pi compaction that keeps Q2 A2 (cursor write lost). */
async function compactedWithLostCursor() {
  const t = await start("/tmp/pi-cairn-history-sync-compact");
  t.sm.appendMessage(userMsg("Q1"));
  await t.hook();
  t.sm.appendMessage(assistantTextMsg("A1"));
  const keptId = t.sm.appendMessage(userMsg("Q2"));
  await t.hook();
  t.sm.appendMessage(assistantTextMsg("A2"));
  await t.manager.syncUnsyncedBranchMessages(MODEL);
  expect((await t.manager.loadCursor()).syncedMessageCount).toBe(4);
  const compactionId = t.sm.appendCompaction("SUMMARY of Q1", keptId, 1_000);
  t.loseCursorWrites(true);
  await expect(t.manager.onPiCompacted({ id: compactionId })).rejects.toThrow(
    "EIO",
  );
  t.loseCursorWrites(false);
  return t;
}

describe("history sync: more lost writes and compactions", () => {
  test("a lost cursor write on the pre-compaction sync records nothing twice", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1_FINAL"));
    t.loseCursorWrites(true);
    await expect(t.manager.syncUnsyncedBranchMessages(MODEL)).rejects.toThrow(
      "EIO",
    );
    t.loseCursorWrites(false);
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    for (const marker of ["Q1", "A1_FINAL", "Q2"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("two successive Pi compactions record every message once", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-two-compactions");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const kept1 = t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    await t.manager.onPiCompacted({
      id: t.sm.appendCompaction("SUMMARY_1", kept1, 1),
    });
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    const kept2 = t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A4"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    await t.manager.onPiCompacted({
      id: t.sm.appendCompaction("SUMMARY_2", kept2, 1),
    });
    t.sm.appendMessage(userMsg("Q5"));
    await t.hook();
    for (const marker of [
      "Q1",
      "A1",
      "Q2",
      "A2",
      "Q3",
      "A3",
      "Q4",
      "A4",
      "Q5",
    ]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a /cairn reset after a compaction records the visible list from its start", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-reset");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const kept = t.sm.appendMessage(assistantTextMsg("A1_KEPT"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    await t.manager.onPiCompacted({
      id: t.sm.appendCompaction("SUMMARY", kept, 1),
    });
    await t.manager.resetSession();
    await (await t.session()).updatePlan("Plan after reset", "init");
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    expect(await t.count("A1_KEPT")).toBe(1);
    expect(await t.count("Q2")).toBe(1);
    expect(await t.count("Q1")).toBe(0);
  });

  test("a pending boundary advance skips the closed task's unsynced tail on every later hook", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-pending");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("G_UNSYNCED_TAIL"));
    // The close cannot read the branch: it leaves the boundary to the next hook.
    let projectionFails = true;
    const blind = new PiCairnManager({
      getSessionManager: () =>
        new Proxy(t.sm, {
          get(target, prop, receiver) {
            if (prop === "buildSessionProjection" && projectionFails) {
              return () => {
                throw new Error("projection failed");
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
      appendEntry: (customType, data) => {
        t.sm.appendCustomEntry(customType, data);
      },
    });
    await blind.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    projectionFails = false;
    expect((await t.manager.loadCursor()).pendingBoundaryAdvance).toBe(true);
    t.sm.appendMessage(userMsg("NEXT_PROMPT"));
    const first = await t.hook();
    expect(first.prunedCount).toBe(2);
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    const second = await t.hook();
    expect(second.prunedCount).toBe(2);
    expect(await t.count("G_UNSYNCED_TAIL")).toBe(0);
    for (const marker of ["Q1", "NEXT_PROMPT", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });
});

describe("history sync: Pi's stale cursor after a compaction", () => {
  test("a shorter list records nothing again", async () => {
    const t = await compactedWithLostCursor();
    expect(t.branch()).toHaveLength(3);
    // The cursor older than the compaction reads as the one onPiCompacted would save.
    const cursor = await t.manager.loadCursor();
    expect(cursor.syncedMessageCount).toBe(3);
    expect(cursor.activeTaskStartIndex).toBe(0);
    const res = await t.hook();
    expect(res.prunedCount).toBe(0);
    expect(await t.count("Q2")).toBe(1);
    expect(await t.count("A2")).toBe(1);
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    expect(await t.count("Q3")).toBe(1);
    expect(await t.count("Q2")).toBe(1);
  });

  test("a longer list records every new message once", async () => {
    const t = await compactedWithLostCursor();
    t.sm.appendMessage(userMsg("Q3"));
    t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    expect(t.branch().length).toBeGreaterThan(4);
    await t.hook();
    for (const marker of ["Q1", "A1", "Q2", "A2", "Q3", "A3", "Q4"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("onPiCompacted counts the summary and kept messages, and writes nothing when Pi cannot project", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-kept");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const keptId = t.sm.appendMessage(userMsg("Q2"));
    t.sm.appendMessage(assistantTextMsg("A2"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    const compactionId = t.sm.appendCompaction("SUMMARY", keptId, 1_000);
    await t.manager.onPiCompacted({ id: compactionId });
    const cursor = await t.manager.loadCursor();
    expect(cursor.syncedMessageCount).toBe(3);
    expect(cursor.lastObservedMessageCount).toBe(3);

    const broken = setup("/tmp/pi-cairn-history-sync-broken");
    await (await broken.session()).updatePlan("Plan", "init");
    broken.sm.appendMessage(userMsg("Q1"));
    await broken.hook();
    const brokenCompaction = broken.sm.appendCompaction("S", null, 1);
    const throwing = new PiCairnManager({
      getSessionManager: () =>
        new Proxy(broken.sm, {
          get(target, prop, receiver) {
            if (prop === "buildSessionProjection") {
              return () => {
                throw new Error("projection failed");
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
      appendEntry: (customType, data) => {
        broken.sm.appendCustomEntry(customType, data);
      },
    });
    const cursorEntries = () =>
      broken.sm
        .getBranch()
        .filter(
          (e) =>
            e.type === "custom" && e.customType === CAIRN_CURSOR_ENTRY_TYPE,
        ).length;
    const before = cursorEntries();
    await throwing.onPiCompacted({ id: brokenCompaction });
    expect(cursorEntries()).toBe(before);
  });

  test("a failed compaction (session_compact_failed) leaves sync idempotent", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-compact-failed" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    await host.commands.get("cairn")?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Q1"));
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(assistantTextMsg("A1_FINAL"));
    await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "manual",
    });
    await host.emit("session_compact_failed", {
      type: "session_compact_failed",
      reason: "manual",
      aborted: false,
      willRetry: false,
      fromExtension: false,
      errorMessage: "summariser failed",
    });
    host.sm.appendMessage(userMsg("Q2"));
    await host.emit("context", { type: "context", messages: branch() });
    const session = await new PiCairnManager({
      getSessionManager: () => host.sm,
      appendEntry: (t, d) => {
        host.sm.appendCustomEntry(t, d);
      },
    }).getOrOpen();
    const text = JSON.stringify([...session.state.turns.values()]);
    expect(text.split("A1_FINAL")).toHaveLength(2);
    expect(text.split("Q1")).toHaveLength(2);
    expect(text.split("Q2")).toHaveLength(2);
  });
});

describe("history sync: Pi context edits (R4-01 / R4-02 shapes)", () => {
  test("a null context_edit on a synced message withdraws it once new messages follow", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    const failedId = t.sm.appendMessage(assistantTextMsg("A2_FAILED_ATTEMPT"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    expect(await t.count("A2_FAILED_ATTEMPT")).toBe(1);

    t.sm.appendContextEdit(failedId, null);
    await t.hook();
    expect(await t.count("A2_FAILED_ATTEMPT")).toBe(0);
    expect(await t.withdrawnCount()).toBe(2);
    for (const marker of ["Q1", "A1", "Q2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    // The withdrawn turn leaves the task's archive.
    const activeTaskId = (await t.session()).state.activeTaskId as TaskId;
    expect(await t.taskText(activeTaskId)).not.toContain("A2_FAILED_ATTEMPT");
  });

  test("a content context_edit (same length) records the new content", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const editedId = t.sm.appendMessage(assistantTextMsg("A1_ORIGINAL"));
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    t.sm.appendContextEdit(editedId, {
      content: [{ type: "text", text: "A1_EDITED" }],
    });
    const lengthBefore = t.branch().length;
    await t.hook();
    expect(t.branch()).toHaveLength(lengthBefore);
    expect(await t.count("A1_ORIGINAL")).toBe(0);
    expect(await t.count("A1_EDITED")).toBe(1);
    expect(await t.count("Q2")).toBe(1);
    expect(await t.count("Q1")).toBe(1);
    // Reconciling again changes nothing.
    await t.hook();
    expect(await t.withdrawnCount()).toBe(2);
  });

  test("a nudge anchored at or after the reverted point is dropped", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const editedId = t.sm.appendMessage(assistantTextMsg("A1_ORIGINAL"));
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    const anchored = await t.manager.loadCursor();
    await t.manager.saveCursor({
      ...anchored,
      nudgedTaskId: (await t.session()).state.activeTaskId as string,
      nudgedMsgIndex: 2,
      nudgedMessage: "NUDGE",
    });
    t.sm.appendContextEdit(editedId, {
      content: [{ type: "text", text: "A1_EDITED" }],
    });
    const res = await t.hook();
    expect(res.cursor.nudgedMsgIndex).toBeUndefined();
  });
});

describe("history sync: edits Pi cannot revert", () => {
  test("an edit on a closed task's message changes nothing, hook after hook", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1_ORIGINAL"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    t.sm.appendContextEdit(a1, {
      content: [{ type: "text", text: "A1_EDITED" }],
    });
    const turnsBefore = (await t.session()).state.turns.size;
    const first = await t.hook();
    const second = await t.hook();
    expect((await t.session()).state.turns.size).toBe(turnsBefore);
    expect(first.prunedCount).toBe(2);
    expect(second.prunedCount).toBe(2);
    expect(await t.count("A1_ORIGINAL")).toBe(1);
    expect(await t.count("A1_EDITED")).toBe(0);
    expect(await t.count("Q2")).toBe(1);
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    expect(await t.count("A2")).toBe(1);
    expect(await t.count("Q3")).toBe(1);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("an edit on the active task's first message reverts from it (divergence at 0)", async () => {
    const t = await start();
    const q1 = t.sm.appendMessage(userMsg("Q1_ORIGINAL"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    t.sm.appendContextEdit(q1, {
      content: [{ type: "text", text: "Q1_EDITED" }],
    });
    await t.hook();
    await t.hook();
    expect(await t.count("Q1_ORIGINAL")).toBe(0);
    for (const marker of ["Q1_EDITED", "A1", "Q2"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(3);
  });

  test("the blocked-request mask collector skips masks on withdrawn turns", () => {
    const target = (turnId: string, toolCallId: string) => ({
      turnId,
      toolCallId,
      targetKind: "tool_result",
      placeholder: `MASK_${toolCallId}`,
    });
    const state = {
      activeTaskId: "task-a",
      maskBatches: [
        {
          taskId: "task-a",
          targets: [target("pi-t1-m1", "c1"), target("pi-t2-m3", "c2")],
        },
      ],
      turns: new Map([
        ["pi-t1-m1", { taskId: "task-a", withdrawn: true }],
        ["pi-t2-m3", { taskId: "task-a" }],
      ]),
    } as unknown as CanonicalSessionState;
    expect([...collectActiveTaskMaskMap(state)]).toEqual([["c2", "MASK_c2"]]);
  });
});

describe("history sync: guards (Pi branch moves roll the log back)", () => {
  test("revert after a close, same-length retype and a cleared revert record nothing twice", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    const leafAfterQ2 = t.sm.getLeafId() as string;

    // Revert across the close: the close rolls back with the branch.
    t.sm.branch(a1);
    t.sm.appendMessage(userMsg("Q2_RETYPED"));
    await t.hook();
    expect((await t.session()).state.stubs.size).toBe(0);
    expect(await t.count("Q2_RETYPED")).toBe(1);
    expect(await t.count("Q1")).toBe(1);
    expect(await t.count("A1")).toBe(1);

    // A cleared revert (back to the later leaf) matches its own log again.
    t.sm.branch(leafAfterQ2);
    await t.hook();
    expect(await t.count("Q2")).toBe(1);
    expect(await t.count("Q2_RETYPED")).toBe(0);
    expect(await t.withdrawnCount()).toBe(0);
  });
});

describe("history sync: converter version", () => {
  test("a cursor written by another converter adopts the log and records the new version", async () => {
    const t = await start();
    const session = await t.session();
    const first = await projectPiContext({
      session,
      cursor: DEFAULT_PI_CURSOR,
      messages: [userMsg("Q1"), assistantTextMsg("A1_OLD_CONVERTER")],
      systemPromptText: "Pi",
      modelKey: "anthropic/claude-sonnet-5-5",
      options: {},
      nowMs: 1_000,
    });
    expect(first.cursor.converterVersion).toBeUndefined();
    const second = await projectPiContext({
      session,
      cursor: first.cursor,
      // The new converter reads the reply differently: adopted, not withdrawn.
      messages: [
        userMsg("Q1"),
        assistantTextMsg("A1_NEW_CONVERTER"),
        userMsg("Q2"),
      ],
      systemPromptText: "Pi",
      modelKey: "anthropic/claude-sonnet-5-5",
      options: {},
      nowMs: 2_000,
      converterVersion: 1,
    });
    expect(second.cursor.converterVersion).toBe(1);
    const turns = [...session.state.turns.values()];
    expect(turns.some((x) => x.withdrawn === true)).toBe(false);
    const text = JSON.stringify(turns);
    expect(text).toContain("A1_OLD_CONVERTER");
    expect(text).not.toContain("A1_NEW_CONVERTER");
    expect(text.split("Q2")).toHaveLength(2);

    // The version is persisted on Pi's branch and read back.
    await t.manager.saveCursor(second.cursor);
    const loaded: PiSessionCursor = await t.manager.loadCursor();
    expect(loaded.converterVersion).toBe(1);
  });
});

describe("history sync: a close keeps messages for the next task once (Task 4)", () => {
  test("a mid-run human close: the run is archived once, in the next task", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("RUN_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("t1", "read", { path: "a.ts" }));
    t.sm.appendMessage(toolResultMsg("t1", "read", "T1_OUT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("t2", "bash", { cmd: "ls" }));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: false,
    });
    expect(closed.prunedMessageCount).toBe(2);
    const archive = await t.taskText(closedTaskId);
    expect(archive).toContain("A1");
    expect(archive).not.toContain("RUN_PROMPT");
    expect(archive).not.toContain("T1_OUT");

    t.sm.appendMessage(toolResultMsg("t2", "bash", "T2_OUT"));
    await t.hook();
    for (const marker of ["Q1", "A1", "RUN_PROMPT", "T1_OUT", "T2_OUT"]) {
      expect(await t.count(marker)).toBe(1);
    }
    const next = await t.taskText(closed.nextTaskId);
    expect(next).toContain("RUN_PROMPT");
    expect(next).toContain("T1_OUT");
  });

  test("a model close: the kept prompt is archived once, in the next task", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("KEPT_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(await t.taskText(closedTaskId)).not.toContain("KEPT_PROMPT");
    t.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "closed"));
    await t.hook();
    expect(await t.count("KEPT_PROMPT")).toBe(1);
    expect(await t.taskText(closed.nextTaskId)).toContain("KEPT_PROMPT");
  });

  test("a mid-run close after a mid-task Pi compaction matches the run's old-era turns by content", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-midrun-compact");
    t.sm.appendMessage(userMsg("EARLIER_PROMPT"));
    await t.hook();
    const keptId = t.sm.appendMessage(assistantTextMsg("EARLIER_REPLY"));
    t.sm.appendMessage(userMsg("RUN_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("t1", "read", { path: "a.ts" }));
    t.sm.appendMessage(toolResultMsg("t1", "read", "T1_OUT"));
    await t.hook();
    // Pi compacts mid-run, keeping the earlier reply, the prompt and the first call.
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    const compactionId = t.sm.appendCompaction("SUMMARY", keptId, 1_000);
    await t.manager.onPiCompacted({ id: compactionId });
    t.sm.appendMessage(assistantToolMsg("t2", "bash", { cmd: "ls" }));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: false,
    });
    const archive = await t.taskText(closedTaskId);
    expect(archive).toContain("EARLIER_REPLY");
    expect(archive).not.toContain("RUN_PROMPT");
    expect(archive).not.toContain("T1_OUT");

    t.sm.appendMessage(toolResultMsg("t2", "bash", "T2_OUT"));
    await t.hook();
    for (const marker of [
      "EARLIER_PROMPT",
      "EARLIER_REPLY",
      "RUN_PROMPT",
      "T1_OUT",
      "T2_OUT",
    ]) {
      expect(await t.count(marker)).toBe(1);
    }
    const next = await t.taskText(closed.nextTaskId);
    expect(next).toContain("RUN_PROMPT");
    expect(next).toContain("T2_OUT");
  });

  test("a model close right after a mid-task Pi compaction keeps the old-era prompt once", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-model-compact");
    const keptId = t.sm.appendMessage(userMsg("KEPT_PROMPT"));
    await t.hook();
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    const compactionId = t.sm.appendCompaction("SUMMARY", keptId, 1_000);
    await t.manager.onPiCompacted({ id: compactionId });
    t.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(await t.taskText(closedTaskId)).not.toContain("KEPT_PROMPT");
    t.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "closed"));
    await t.hook();
    expect(await t.count("KEPT_PROMPT")).toBe(1);
    expect(await t.taskText(closed.nextTaskId)).toContain("KEPT_PROMPT");
  });

  test("a withdrawal that throws lets the close go ahead and logs the duplicate", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("KEPT_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    const withdraw = spyOn(
      ContextSession.prototype,
      "withdrawTurns",
    ).mockImplementation(async () => {
      throw new Error("withdraw refused");
    });
    restores.push(() => withdraw.mockRestore());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restores.push(() => warn.mockRestore());
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(closed.nextTaskId).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("withdraw");
    expect(await t.taskText(closedTaskId)).toContain("KEPT_PROMPT");
    withdraw.mockRestore();
    // The kept prompt stays in view for the next task (owner default 5 accepts the
    // archive copy, not losing it from view), hook after hook.
    t.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "closed"));
    for (let hook = 0; hook < 2; hook += 1) {
      const res = await t.hook();
      expect(res.prunedCount).toBe(2);
      expect(JSON.stringify(res.messages)).toContain("KEPT_PROMPT");
    }
    expect(await t.count("KEPT_PROMPT")).toBe(1);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a withdrawal that throws during a mid-run human close keeps the run in view", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("RUN_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("t1", "read", { path: "a.ts" }));
    t.sm.appendMessage(toolResultMsg("t1", "read", "T1_OUT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("t2", "bash", { cmd: "ls" }));
    const withdraw = spyOn(
      ContextSession.prototype,
      "withdrawTurns",
    ).mockImplementation(async () => {
      throw new Error("withdraw refused");
    });
    restores.push(() => withdraw.mockRestore());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restores.push(() => warn.mockRestore());
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: false,
    });
    withdraw.mockRestore();
    t.sm.appendMessage(toolResultMsg("t2", "bash", "T2_OUT"));
    for (let hook = 0; hook < 2; hook += 1) {
      const res = await t.hook();
      expect(res.prunedCount).toBe(2);
      const view = JSON.stringify(res.messages);
      for (const marker of ["RUN_PROMPT", "T1_OUT", "T2_OUT"]) {
        expect(view).toContain(marker);
      }
    }
    for (const marker of ["RUN_PROMPT", "T1_OUT", "T2_OUT"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });
});

/** A manager over `t`'s branch whose Pi projection fails while `fails()` is true. */
function blindManager(t: ReturnType<typeof setup>, fails: () => boolean) {
  return new PiCairnManager({
    getSessionManager: () =>
      new Proxy(t.sm, {
        get(target, prop, receiver) {
          if (prop === "buildSessionProjection" && fails()) {
            return () => {
              throw new Error("projection failed");
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    appendEntry: (customType, data) => {
      t.sm.appendCustomEntry(customType, data);
    },
  });
}

describe("history sync: review round 2", () => {
  test("a null context_edit on a closed task's message keeps the active task in view, unrecorded again", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    t.sm.appendMessage(userMsg("Q2_ACTIVE"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    t.sm.appendContextEdit(a1, null);
    const res = await t.hook();
    expect(res.prunedCount).toBe(1);
    expect(JSON.stringify(res.messages)).toContain("Q2_ACTIVE");
    for (const marker of ["Q1", "A1", "Q2_ACTIVE", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
    await t.hook();
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a lost close-cursor write and a content edit on the closed task record nothing of it into the active task", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1"));
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    t.loseCursorWrites(true);
    await expect(
      t.manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 1",
        model: MODEL,
        agentIdle: true,
      }),
    ).rejects.toThrow("EIO");
    // The next hook's cursor write is lost too: the cursor still says the old boundary.
    t.sm.appendMessage(userMsg("Q2"));
    await expect(t.hook()).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendContextEdit(a1, {
      content: [{ type: "text", text: "A1_EDITED" }],
    });
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    const res = await t.hook();
    expect(res.prunedCount).toBe(2);
    expect(await t.count("A1_EDITED")).toBe(0);
    for (const marker of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.taskText(closedTaskId)).toContain("A1");
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("an earlier extension that rewrites messages per request causes no withdrawal", async () => {
    const t = await start();
    let request = 0;
    // An extension loaded before cairn stamps every user message on every request.
    const hookThroughRewriter = () => {
      request += 1;
      const rewritten = t.branch().map((m) =>
        m.role === "user"
          ? {
              ...m,
              content: [
                ...(typeof m.content === "string"
                  ? [{ type: "text" as const, text: m.content }]
                  : m.content),
                { type: "text" as const, text: `[request ${request}]` },
              ],
            }
          : m,
      );
      return t.manager.projectContext({
        messages: rewritten,
        systemPromptText: "Pi",
        model: MODEL,
      });
    };
    t.sm.appendMessage(userMsg("Q1"));
    await hookThroughRewriter();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("Q2"));
    await hookThroughRewriter();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await hookThroughRewriter();
    const last = await hookThroughRewriter();
    expect(await t.withdrawnCount()).toBe(0);
    for (const marker of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.count("[request")).toBe(0);
    // The rendered request is still the rewritten one.
    expect(JSON.stringify(last.messages ?? [])).toContain("[request 4]");
  });

  test("a closed task that started at a kept message keeps its boundary after a lost close-cursor write", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-kept-closed");
    const keptId = t.sm.appendMessage(userMsg("KEPT_PROMPT"));
    await t.hook();
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    await t.manager.onPiCompacted({
      id: t.sm.appendCompaction("SUMMARY", keptId, 1_000),
    });
    t.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      actor: "model_autonomous",
      model: MODEL,
    });
    t.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "T2_OUT"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("FINAL2"));
    t.loseCursorWrites(true);
    await expect(
      t.manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 2",
        model: MODEL,
        agentIdle: true,
      }),
    ).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(userMsg("Q3"));
    const res = await t.hook();
    expect(res.prunedCount).toBe(t.branch().length - 1);
    for (const marker of ["KEPT_PROMPT", "T2_OUT", "FINAL2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("a pending boundary advance and a lost hook-cursor write: the advance is not applied twice", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-pending-lost");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("G_UNSYNCED_TAIL"));
    let projectionFails = true;
    await blindManager(t, () => projectionFails).closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    projectionFails = false;
    t.sm.appendMessage(userMsg("NEXT_PROMPT"));
    t.loseCursorWrites(true);
    await expect(t.hook()).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    expect((await t.manager.loadCursor()).pendingBoundaryAdvance).toBe(true);
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    const res = await t.hook();
    expect(res.prunedCount).toBe(2);
    for (const marker of ["Q1", "NEXT_PROMPT", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.count("G_UNSYNCED_TAIL")).toBe(0);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a stale cursor keeps its synced count when Pi cannot project the compaction", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-stale-blind");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    const synced = (await t.manager.loadCursor()).syncedMessageCount;
    expect(synced).toBe(2);
    t.sm.appendCompaction("SUMMARY", null, 1);
    const cursor = await blindManager(t, () => true).loadCursor();
    expect(cursor.syncedMessageCount).toBe(synced);
    expect(cursor.activeTaskStartIndex).toBe(0);
  });
});

describe("history sync: review round 3", () => {
  test("repeated short prompts: a null edit on the active task's first prompt does not jump to its repeat", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    const firstContinue = t.sm.appendMessage(userMsg("continue"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2_LEGIT"));
    t.sm.appendMessage(userMsg("continue"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    await t.hook();
    t.sm.appendContextEdit(firstContinue, null);
    const res = await t.hook();
    expect(res.prunedCount).toBe(2);
    expect(JSON.stringify(res.messages)).toContain("A2_LEGIT");
    for (const marker of ["A2_LEGIT", "A3", "Q4", "continue"]) {
      expect(await t.count(marker)).toBe(1);
    }
    const withdrawn = await t.withdrawnCount();
    await t.hook();
    expect(await t.withdrawnCount()).toBe(withdrawn);
  });

  test("repeated short prompts: an edit on a closed task does not pull its repeat into the active task", async () => {
    const t = await start();
    const x = t.sm.appendMessage(userMsg("X"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("ok"));
    t.sm.appendMessage(userMsg("go"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    t.sm.appendMessage(userMsg("go"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    t.sm.appendContextEdit(x, {
      content: [{ type: "text", text: "X_EDITED" }],
    });
    const res = await t.hook();
    expect(res.prunedCount).toBe(4);
    expect(await t.count("A1")).toBe(1);
    expect(await t.count("A2")).toBe(1);
    expect(await t.count("Q3")).toBe(1);
    expect(await t.count('"go"')).toBe(2);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a lost close-cursor write after a compaction does not record the kept messages again", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-r3-compact-close");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const keptId = t.sm.appendMessage(userMsg("Q2_KEPT"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2_KEPT"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    await t.manager.onPiCompacted({
      id: t.sm.appendCompaction("SUMMARY", keptId, 1),
    });
    t.loseCursorWrites(true);
    await expect(
      t.manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 1",
        model: MODEL,
        agentIdle: true,
      }),
    ).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(userMsg("Q3"));
    const res = await t.hook();
    expect(res.prunedCount).toBe(3);
    for (const marker of ["Q2_KEPT", "A2_KEPT", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("an earlier extension appending a message per request records nothing it appended", async () => {
    const t = await start();
    let request = 0;
    const hookThroughAppender = () => {
      request += 1;
      return t.manager.projectContext({
        messages: [...t.branch(), userMsg(`[reminder ${request}]`)],
        systemPromptText: "Pi",
        model: MODEL,
      });
    };
    t.sm.appendMessage(userMsg("Q1"));
    await hookThroughAppender();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("Q2"));
    await hookThroughAppender();
    await hookThroughAppender();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await hookThroughAppender();
    await hookThroughAppender();
    expect(await t.withdrawnCount()).toBe(0);
    expect(await t.count("[reminder")).toBe(0);
    for (const marker of ["Q1", "A1", "Q2", "A2", "Q3"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("a stale cursor while Pi cannot project still records new messages after the compaction", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-r3-blind");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const keptId = t.sm.appendMessage(userMsg("Q2_KEPT"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2_KEPT"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    // Pi compacts; the post-compaction cursor write is lost, and Pi cannot project.
    t.sm.appendCompaction("SUMMARY", keptId, 1);
    t.sm.appendMessage(userMsg("Q3_NEW"));
    const visible = t.branch();
    const blind = blindManager(t, () => true);
    await blind.projectContext({
      messages: visible,
      systemPromptText: "Pi",
      model: MODEL,
    });
    for (const marker of ["Q2_KEPT", "A2_KEPT", "Q3_NEW"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });
});

describe("history sync: review round 4", () => {
  test("a v0.8.0 log with the kept prompt in both tasks withdraws nothing and keeps masks", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-v080");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.sm.appendMessage(userMsg("KEPT_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    // v0.8.0 withdrew nothing: the kept prompt stays in the closed task...
    const noWithdraw = spyOn(
      ContextSession.prototype,
      "withdrawTurns",
    ).mockImplementation(async () => {});
    restores.push(() => noWithdraw.mockRestore());
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      actor: "model_autonomous",
      model: MODEL,
    });
    noWithdraw.mockRestore();
    // ...and v0.8.0's next hooks recorded it again, with the run, into the next task.
    t.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "closed"));
    t.sm.appendMessage(assistantToolMsg("r1", "read", { path: "big.ts" }));
    t.sm.appendMessage(toolResultMsg("r1", "read", "BIG_OUTPUT ".repeat(800)));
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    const session = await t.session();
    const v080 = convertPiMessagesToTurns(
      t.branch(),
      2,
      1_000,
      session.state.turns.size,
    );
    await recordPiTurns(session, v080.turns);
    await t.manager.saveCursor({
      ...(await t.manager.loadCursor()),
      syncedMessageCount: t.branch().length,
    });
    await session.updateBudget({
      maskRecencyTurns: 1,
      minMaskTargetTokens: 10,
      minReclaimTokens: 10,
    });
    await session.compactWorkingMaterial({ runStage1: true, runStage2: false });
    const masked = (await t.session()).state.maskBatches.length;
    expect(masked).toBeGreaterThan(0);
    expect(await t.count("KEPT_PROMPT")).toBe(2);

    await t.hook();
    expect(await t.withdrawnCount()).toBe(0);
    const after = await t.session();
    expect(after.state.maskBatches.length).toBe(masked);
    expect(after.inspect().maskBatchCount).toBeGreaterThan(0);
    expect(await t.count("BIG_OUTPUT")).toBe(1);
    expect(await t.count("Q4")).toBe(1);
  });

  test("a blind close, then a prompt that makes no turn: the closed task's tail never enters the next task", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-r4-image");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("G_UNSYNCED_TAIL"));
    let projectionFails = true;
    await blindManager(t, () => projectionFails).closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    projectionFails = false;
    t.sm.appendMessage({
      role: "user",
      content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      timestamp: 2000,
    });
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("Q3"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    const res = await t.hook();
    expect(res.prunedCount).toBe(2);
    expect(await t.count("G_UNSYNCED_TAIL")).toBe(0);
    for (const marker of ["Q1", "A2", "Q3", "A3", "Q4"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("closed tasks around an unsynced tail: a task with no turns yet records from its boundary", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-r4-gap");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("G_UNSYNCED_TAIL"));
    let projectionFails = true;
    await blindManager(t, () => projectionFails).closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    projectionFails = false;
    t.sm.appendMessage(userMsg("NEXT_PROMPT"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 2",
      model: MODEL,
      agentIdle: true,
    });
    t.sm.appendMessage(userMsg("Q3"));
    // The closed tasks' turns skip the unsynced tail: they do not line up with the list.
    const res = await t.hook();
    expect(res.prunedCount).toBe(4);
    t.sm.appendMessage(assistantTextMsg("A3"));
    t.sm.appendMessage(userMsg("Q4"));
    const next = await t.hook();
    expect(next.prunedCount).toBe(4);
    expect(await t.count("G_UNSYNCED_TAIL")).toBe(0);
    for (const marker of ["Q1", "NEXT_PROMPT", "A2", "Q3", "A3", "Q4"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a list that ends inside the closed task's turns records nothing until it lines up again", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    const u = t.sm.appendMessage(userMsg("U_ACTIVE"));
    await t.hook();
    // An extension hides the closed reply and the new prompt from the model.
    t.sm.appendContextEdit(a1, null);
    t.sm.appendContextEdit(u, null);
    const turnsBefore = (await t.session()).state.turns.size;
    await t.hook();
    expect((await t.session()).state.turns.size).toBe(turnsBefore);
    expect(await t.withdrawnCount()).toBe(0);
    // The prompt shows again: it is matched, not recorded again.
    t.sm.appendContextEdit(u, {
      content: [{ type: "text", text: "U_ACTIVE" }],
    });
    await t.hook();
    expect(await t.count("U_ACTIVE")).toBe(1);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a stale cursor while Pi cannot project, after a compaction that kept nothing, records the new message", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-r4-blind-none");
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    await t.manager.syncUnsyncedBranchMessages(MODEL);
    t.sm.appendCompaction("SUMMARY", null, 1);
    t.sm.appendMessage(userMsg("Q2_NEW"));
    await blindManager(t, () => true).projectContext({
      messages: t.branch(),
      systemPromptText: "Pi",
      model: MODEL,
    });
    expect(await t.count("Q2_NEW")).toBe(1);
    expect(await t.count("A1")).toBe(1);
  });

  test("a withdrawal that throws inside the close sync lets the close go ahead", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    const a1 = t.sm.appendMessage(assistantTextMsg("A1_ORIGINAL"));
    t.sm.appendMessage(userMsg("Q2"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendContextEdit(a1, {
      content: [{ type: "text", text: "A1_EDITED" }],
    });
    const withdraw = spyOn(
      ContextSession.prototype,
      "withdrawTurns",
    ).mockImplementation(async () => {
      throw new Error("withdraw refused");
    });
    restores.push(() => withdraw.mockRestore());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restores.push(() => warn.mockRestore());
    const closedTaskId = (await t.session()).state.activeTaskId as TaskId;
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    expect(closed.nextTaskId).toBeDefined();
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain("withdraw");
    // The archive keeps what was recorded before the edit.
    expect(await t.taskText(closedTaskId)).toContain("A1_ORIGINAL");
  });

  test("an earlier extension prepending a message: the view starts where the branch's active task sits in the hook's list", async () => {
    const t = await start();
    t.sm.appendMessage(userMsg("Q1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    t.loseCursorWrites(true);
    await expect(
      t.manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 1",
        model: MODEL,
        agentIdle: true,
      }),
    ).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(userMsg("Q2"));
    const res = await t.manager.projectContext({
      messages: [userMsg("PREPENDED"), ...t.branch()],
      systemPromptText: "Pi",
      model: MODEL,
    });
    // The log's boundary (after Q1 A1, the cursor's write was lost) is located in the
    // hook's list: the closed task is pruned, never at an index shifted by the prepended
    // message (R5-06).
    // Owner decision (2026-12-24, one view rule): the hook's messages before the active
    // task's first message, an extension's included, are pruned.
    expect(res.prunedCount).toBe(3);
    const view = JSON.stringify(res.messages);
    expect(view).toContain("Q2");
    for (const marker of ["PREPENDED", '"Q1"', '"A1"']) {
      expect(view).not.toContain(marker);
    }
    expect(await t.count("Q2")).toBe(1);
  });
});

describe("history sync: drift on the hook-list fallback", () => {
  test("Pi's branch unavailable: an extension's per-request prompt rewrite and cleared tool outputs withdraw nothing", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-drift");
    // Pi cannot project the branch, so the hook's own messages are reconciled.
    const blind = blindManager(t, () => true);
    const base: AgentMessage[] = [
      userMsg("Q1"),
      assistantTextMsg("A1"),
      userMsg("Q2"),
      assistantToolMsg("t1", "read", { path: "a.ts" }),
      toolResultMsg("t1", "read", "T1_OUT"),
    ];
    let request = 0;
    // An earlier extension stamps the first prompt on every request and clears every
    // tool output but the newest in place.
    const hook = (list: AgentMessage[]) => {
      request += 1;
      let lastResult = -1;
      list.forEach((m, i) => {
        if (m.role === "toolResult") lastResult = i;
      });
      const rewritten = list.map((m, i) => {
        if (i === 0 && m.role === "user") {
          return {
            ...m,
            content: [
              { type: "text" as const, text: `Q1 [request ${request}]` },
            ],
          };
        }
        if (m.role === "toolResult" && i !== lastResult) {
          return {
            ...m,
            content: [{ type: "text" as const, text: "[cleared]" }],
          };
        }
        return m;
      });
      return blind.projectContext({
        messages: rewritten,
        systemPromptText: "Pi",
        model: MODEL,
      });
    };
    let list = base;
    await hook(list);
    list = [
      ...list,
      assistantToolMsg("t2", "bash", { cmd: "ls" }),
      toolResultMsg("t2", "bash", "T2_OUT"),
    ];
    await hook(list);
    list = [...list, assistantTextMsg("A3"), userMsg("Q3")];
    await hook(list);
    list = [...list, assistantTextMsg("A4"), userMsg("Q4")];
    await hook(list);
    expect(await t.withdrawnCount()).toBe(0);
    for (const marker of ["A1", "Q2", "T1_OUT", "T2_OUT", "A3", "Q3", "Q4"]) {
      expect(await t.count(marker)).toBe(1);
    }
    // The first recorded text is kept.
    expect(await t.count("[request 1]")).toBe(1);
    expect(await t.count("[request 2]")).toBe(0);
    expect(await t.count("[cleared]")).toBe(0);
  });

  test("Pi's branch unavailable: the newest prompt, rewritten before anything follows it, is withdrawn and recorded again once", async () => {
    const t = await start("/tmp/pi-cairn-history-sync-drift-newest");
    const blind = blindManager(t, () => true);
    let request = 0;
    // An earlier extension stamps the newest prompt on every request.
    const hook = (list: AgentMessage[]) => {
      request += 1;
      let newest = -1;
      list.forEach((m, i) => {
        if (m.role === "user") newest = i;
      });
      const rewritten = list.map((m, i) =>
        i === newest && m.role === "user"
          ? {
              ...m,
              content: [
                ...(typeof m.content === "string"
                  ? [{ type: "text" as const, text: m.content }]
                  : m.content),
                { type: "text" as const, text: `[request ${request}]` },
              ],
            }
          : m,
      );
      return blind.projectContext({
        messages: rewritten,
        systemPromptText: "Pi",
        model: MODEL,
      });
    };
    let list: AgentMessage[] = [userMsg("Q1_TEXT")];
    await hook(list);
    // Q1 is rewritten before any turn follows it: withdrawn and recorded again (1).
    list = [
      ...list,
      assistantToolMsg("t1", "read", { path: "a.ts" }),
      toolResultMsg("t1", "read", "T1_OUT"),
    ];
    await hook(list);
    // Q1 changes again, but a recorded turn now follows it: drift, nothing withdrawn.
    list = [...list, assistantTextMsg("A1_TEXT"), userMsg("Q2_TEXT")];
    await hook(list);
    // Q2 is rewritten before any turn follows it (2).
    list = [...list, assistantTextMsg("A2_TEXT"), userMsg("Q3_TEXT")];
    await hook(list);
    expect(await t.withdrawnCount()).toBe(2);
    for (const marker of [
      "Q1_TEXT",
      "T1_OUT",
      "A1_TEXT",
      "Q2_TEXT",
      "A2_TEXT",
      "Q3_TEXT",
    ]) {
      expect(await t.count(marker)).toBe(1);
    }
  });
});

describe("history sync: earlier extensions that insert or drop messages (R5-06, R5-07)", () => {
  // Pi messages carry no id but every role has a `timestamp`: real messages differ in it.
  let clock = 2_000_000;
  const tick = () => {
    clock += 10;
    return clock;
  };
  const U = (text: string) => userMsg(text, tick());
  const A = (text: string) => assistantTextMsg(text, { timestamp: tick() });
  const reminder = (request: number): AgentMessage =>
    userMsg(`EXT-REMINDER ${request}`, 1);

  type Reshape = (messages: AgentMessage[], request: number) => AgentMessage[];
  /** The context hook behind an earlier extension that reshapes Pi's list. */
  const through = (t: ReturnType<typeof setup>, reshape: Reshape) => {
    let request = 0;
    return () => {
      request += 1;
      return t.manager.projectContext({
        messages: reshape(t.branch(), request),
        systemPromptText: "Pi",
        model: MODEL,
      });
    };
  };
  const dropOldest =
    (n: number): Reshape =>
    (messages) =>
      messages.length > n ? messages.slice(n) : messages;
  const prepend: Reshape = (messages, request) => [
    reminder(request),
    ...messages,
  ];
  const idleClose = (t: ReturnType<typeof setup>) =>
    t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });

  test("a sliding window that drops the oldest messages keeps the new prompt after a close and records it", async () => {
    const t = await start("/tmp/pi-cairn-align-drop");
    const hook = through(t, dropOldest(4));
    for (let i = 1; i <= 4; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    await idleClose(t);
    t.sm.appendMessage(U("NEW_TASK_PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).toContain("NEW_TASK_PROMPT");
    // The closed task stays pruned: none of its messages the window kept is sent.
    for (const marker of ["PROMPT-3", "REPLY-3", "PROMPT-4", "REPLY-4"]) {
      expect(view).not.toContain(marker);
    }
    expect(res.prunedCount).toBe(4);
    t.sm.appendMessage(A("NEW_TASK_REPLY"));
    t.sm.appendMessage(U("FOLLOW_UP"));
    const next = await hook();
    expect(JSON.stringify(next.messages)).not.toContain("REPLY-4");
    const s = await t.session();
    const activeText = await t.taskText(s.state.activeTaskId as TaskId);
    for (const marker of ["NEW_TASK_PROMPT", "NEW_TASK_REPLY", "FOLLOW_UP"]) {
      expect(await t.count(marker)).toBe(1);
      expect(activeText).toContain(marker);
    }
    for (let i = 1; i <= 4; i += 1) {
      expect(await t.count(`PROMPT-${i}`)).toBe(1);
      expect(await t.count(`REPLY-${i}`)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a window whose dropped front holds the boundary shows the whole list", async () => {
    const t = await start("/tmp/pi-cairn-align-drop-front");
    const hook = through(t, dropOldest(3));
    t.sm.appendMessage(U("PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("PROMPT-2"));
    await hook();
    t.sm.appendMessage(A("REPLY-2"));
    t.sm.appendMessage(U("PROMPT-3"));
    const res = await hook();
    // Branch: P1 R1 | P2 R2 P3, boundary 2; the window drops P1 R1 P2.
    expect(res.prunedCount).toBe(0);
    const view = JSON.stringify(res.messages);
    for (const marker of ["REPLY-2", "PROMPT-3"]) {
      expect(view).toContain(marker);
    }
    for (const marker of ["PROMPT-2", "REPLY-2", "PROMPT-3"]) {
      expect(await t.count(marker)).toBe(1);
    }
  });

  test("a prepended reminder on every request: every message is recorded once", async () => {
    const t = await start("/tmp/pi-cairn-align-prepend");
    const hook = through(t, prepend);
    for (let i = 1; i <= 3; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    t.sm.appendMessage(U("PROMPT-4"));
    await hook();
    for (let i = 1; i <= 3; i += 1) {
      expect(await t.count(`PROMPT-${i}`)).toBe(1);
      expect(await t.count(`REPLY-${i}`)).toBe(1);
    }
    expect(await t.count("PROMPT-4")).toBe(1);
    expect(await t.count("EXT-REMINDER")).toBe(0);
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("a prepended reminder and a close: the new prompt is kept, the reminder pruned before it, no closed reply leaks", async () => {
    const t = await start("/tmp/pi-cairn-align-prepend-close");
    const hook = through(t, prepend);
    for (let i = 1; i <= 2; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    await idleClose(t);
    t.sm.appendMessage(U("NEW_TASK_PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    // Owner decision (2026-12-24, one view rule): the hook's messages before the active
    // task's first message, an extension's included, are pruned.
    expect(view).not.toContain("EXT-REMINDER");
    expect(view).toContain("NEW_TASK_PROMPT");
    for (const marker of ["PROMPT-1", "REPLY-1", "PROMPT-2", "REPLY-2"]) {
      expect(view).not.toContain(marker);
    }
    expect(res.prunedCount).toBe(5);
    expect(res.cursor.activeTaskStartIndex).toBe(4);
    expect(await t.count("NEW_TASK_PROMPT")).toBe(1);
  });

  test("an extension that prepends one message and drops the two oldest still aligns; its message is pruned after a close", async () => {
    const t = await start("/tmp/pi-cairn-align-prepend-drop");
    const hook = through(t, (messages, request) =>
      prepend(dropOldest(2)(messages, request), request),
    );
    for (let i = 1; i <= 2; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    await idleClose(t);
    t.sm.appendMessage(U("NEW_TASK_PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    // Owner decision (2026-12-24, one view rule): the hook's messages before the active
    // task's first message, an extension's included, are pruned.
    expect(view).not.toContain("EXT-REMINDER");
    expect(view).toContain("NEW_TASK_PROMPT");
    expect(view).not.toContain("REPLY-2");
    for (const marker of ["PROMPT-1", "REPLY-1", "PROMPT-2", "REPLY-2"]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.count("NEW_TASK_PROMPT")).toBe(1);
  });

  test("same length: prepending two messages and dropping the two oldest prunes them after a close, as in 0.9.1", async () => {
    // Owner decision (2026-12-24, one view rule): the hook's messages before the active
    // task's first message are pruned, an extension's included. Accepted cost: these
    // prepended messages are pruned after a close.
    const t = await start("/tmp/pi-cairn-align-prepend-drop-same");
    const hook = through(t, (messages, request) => [
      reminder(request),
      userMsg(`EXT-NOTE ${request}`, 2),
      ...(messages.length > 2 ? messages.slice(2) : messages),
    ]);
    for (let i = 1; i <= 2; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    await idleClose(t);
    t.sm.appendMessage(U("NEW_TASK_PROMPT"));
    // Branch P1 R1 P2 R2 | NEW (5); the hook's list REM NOTE P2 R2 NEW (5).
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("EXT-REMINDER");
    expect(view).not.toContain("EXT-NOTE");
    expect(view).toContain("NEW_TASK_PROMPT");
    for (const marker of ["PROMPT-1", "REPLY-1", "PROMPT-2", "REPLY-2"]) {
      expect(view).not.toContain(marker);
    }
    expect(res.prunedCount).toBe(4);
    expect(res.cursor.activeTaskStartIndex).toBe(4);
    t.sm.appendMessage(A("NEW_TASK_REPLY"));
    t.sm.appendMessage(U("FOLLOW_UP"));
    const next = await hook();
    expect(JSON.stringify(next.messages)).not.toContain("REPLY-2");
    for (const marker of [
      "PROMPT-1",
      "REPLY-1",
      "PROMPT-2",
      "REPLY-2",
      "NEW_TASK_PROMPT",
      "NEW_TASK_REPLY",
      "FOLLOW_UP",
    ]) {
      expect(await t.count(marker)).toBe(1);
    }
    expect(await t.count("EXT-")).toBe(0);
    expect(await t.withdrawnCount()).toBe(0);
  });

  /** Closes a two-exchange task behind `reshape` and sends the next task's prompt. */
  const closedThenNew = async (path: string, reshape: Reshape) => {
    const t = await start(path);
    const hook = through(t, reshape);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    t.sm.appendMessage(U("CLOSED-PROMPT-2"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-2"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    return { t, res, view: JSON.stringify(res.messages) };
  };
  /** An extension that rebuilds the first message under a fresh timestamp. */
  const rebuildFirst =
    (appendReminder: boolean): Reshape =>
    (messages, request) => {
      const [first, ...rest] = messages;
      const rebuilt =
        first?.role === "user"
          ? userMsg(
              `[header ${request}] ${JSON.stringify(first.content)}`,
              9_000_000 + request,
            )
          : first;
      const out = [...(rebuilt !== undefined ? [rebuilt] : []), ...rest];
      return appendReminder ? [...out, reminder(request)] : out;
    };

  test("same length: the first message rebuilt under a new timestamp is pruned with its closed task (F1)", async () => {
    const { t, res, view } = await closedThenNew(
      "/tmp/pi-cairn-align-rebuild-first",
      rebuildFirst(false),
    );
    expect(res.prunedCount).toBe(4);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(await t.count("NEW-PROMPT")).toBe(1);
    expect(await t.count("[header")).toBe(0);
  });

  test("a longer list: the first message rebuilt and a reminder appended, pruned with its closed task (F1)", async () => {
    const { t, res, view } = await closedThenNew(
      "/tmp/pi-cairn-align-rebuild-first-append",
      rebuildFirst(true),
    );
    expect(res.prunedCount).toBe(4);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(view).toContain("EXT-REMINDER");
    expect(await t.count("NEW-PROMPT")).toBe(1);
  });

  test("same length: Pi's custom message at index 0 under a run timestamp is pruned with its closed task (F1)", async () => {
    const t = await start("/tmp/pi-cairn-align-custom-first");
    const hook = through(t, (messages) =>
      messages.map((m) =>
        m.role === "custom" ? { ...m, timestamp: m.timestamp - 3 } : m,
      ),
    );
    t.sm.appendCustomMessageEntry(
      "kickoff",
      "CLOSED-CUSTOM-KICKOFF",
      true,
      undefined,
    );
    t.sm.appendMessage(A("CLOSED-REPLY-0"));
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(res.prunedCount).toBe(res.cursor.activeTaskStartIndex);
    expect(res.prunedCount).toBeGreaterThan(0);
    expect(await t.count("NEW-PROMPT")).toBe(1);
  });

  test("same length: a message rewritten under a new timestamp fails identity alignment, so the lists align index for index", async () => {
    const t = await start("/tmp/pi-cairn-align-rewrite-same");
    // An extension re-creates the newest reply under a new timestamp (identity lost);
    // by identity it is missing after the first message found, so index for index holds.
    const hook = through(t, (messages, request) =>
      messages.map((m) =>
        m.role === "assistant" && JSON.stringify(m).includes("REPLY-2")
          ? assistantTextMsg(`REPLY-2 [rewritten ${request}]`, {
              timestamp: 9_000_000 + request,
            })
          : m,
      ),
    );
    for (let i = 1; i <= 3; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      await hook();
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    await idleClose(t);
    t.sm.appendMessage(U("NEW_TASK_PROMPT"));
    const res = await hook();
    expect(res.prunedCount).toBe(6);
    const view = JSON.stringify(res.messages);
    expect(view).toContain("NEW_TASK_PROMPT");
    expect(view).not.toContain("REPLY-");
    expect(await t.count("NEW_TASK_PROMPT")).toBe(1);
    expect(await t.count("[rewritten")).toBe(0);
    for (let i = 1; i <= 3; i += 1) {
      expect(await t.count(`PROMPT-${i}`)).toBe(1);
      expect(await t.count(`REPLY-${i}`)).toBe(1);
    }
    expect(await t.withdrawnCount()).toBe(0);
  });

  test("Pi's custom messages in the active task under a run timestamp, behind an appending extension: aligned, recorded once, masking and the nudge as without it", async () => {
    const script = async (path: string, extension: boolean) => {
      const t = await start(path, {
        budget: { compactionThreshold: 6_000, zone4NudgeThreshold: 4_000 },
      });
      const hook = extension
        ? through(t, (m, r) => [...m.map(shiftCustom), reminder(r)])
        : t.hook;
      let nudged = false;
      const big = Array.from({ length: 1_000 }, (_, i) => `word${i}`).join(" ");
      for (let i = 1; i <= 6; i += 1) {
        t.sm.appendCustomMessageEntry(
          "ctx",
          `CUSTOM-CTX-${i}`,
          true,
          undefined,
        );
        t.sm.appendMessage(U(`PROMPT-${i}`));
        if ((await hook()).cursor.nudgedMsgIndex !== undefined) nudged = true;
        t.sm.appendMessage(
          assistantToolMsg(
            `call-${i}`,
            "read",
            { path: `f${i}` },
            { timestamp: tick() },
          ),
        );
        t.sm.appendMessage(
          toolResultMsg(`call-${i}`, "read", `OUT-${i} ${big}`, tick()),
        );
        if ((await hook()).cursor.nudgedMsgIndex !== undefined) nudged = true;
        t.sm.appendMessage(A(`REPLY-${i}`));
      }
      const s = await t.session();
      const live = [...s.state.turns.values()].filter(
        (turn) => turn.withdrawn !== true,
      ).length;
      const masked = s.state.maskBatches.reduce(
        (n, batch) => n + batch.targets.length,
        0,
      );
      const once: number[] = [];
      for (let i = 1; i <= 6; i += 1) once.push(await t.count(`PROMPT-${i}`));
      return {
        live,
        masked,
        maskBatches: s.state.maskBatches.length,
        nudged,
        once,
        reminders: await t.count("EXT-REMINDER"),
      };
    };
    const plain = await script("/tmp/pi-cairn-custom-plain", false);
    const extended = await script("/tmp/pi-cairn-custom-ext", true);
    expect(plain.live).toBeGreaterThan(0);
    expect(plain.masked).toBeGreaterThan(0);
    expect(plain.nudged).toBe(true);
    expect(plain.once).toEqual([1, 1, 1, 1, 1, 1]);
    expect(extended).toEqual(plain);
  });

  test("fourth review N1: an appending extension; the nudge anchors on a branch message and is sent there once on each request", async () => {
    const t = await start("/tmp/pi-cairn-r4-n1", {
      budget: { compactionThreshold: 60_000, zone4NudgeThreshold: 4_000 },
    });
    const hook = through(t, (m, r) => [...m, reminder(r)]);
    const big = Array.from({ length: 1_000 }, (_, i) => `w${i}`).join(" ");
    let anchored: { index: number; message: string } | undefined;
    let carrier: string | undefined;
    for (let i = 1; i <= 6; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      for (const step of [0, 1]) {
        const branchLength = t.branch().length;
        const res = await hook();
        const nudge = res.cursor.nudgedMessage;
        if (anchored === undefined && res.cursor.nudgedMsgIndex !== undefined) {
          anchored = { index: res.cursor.nudgedMsgIndex, message: nudge ?? "" };
          expect(anchored.index).toBeLessThan(branchLength);
        }
        if (anchored !== undefined) {
          expect(res.cursor.nudgedMsgIndex).toBe(anchored.index);
          const needle = JSON.stringify(anchored.message).slice(1, -1);
          const carriers = (res.messages ?? [])
            .map((m) => JSON.stringify(m))
            .filter((m) => m.includes(needle));
          expect(carriers.length).toBe(1);
          expect(carriers[0]).not.toContain("EXT-REMINDER");
          carrier ??= carriers[0];
          expect(carriers[0]).toBe(carrier);
        }
        if (step === 0) {
          t.sm.appendMessage(
            assistantToolMsg(
              `c${i}`,
              "read",
              { path: "f" },
              { timestamp: tick() },
            ),
          );
          t.sm.appendMessage(
            toolResultMsg(`c${i}`, "read", `OUT ${big}`, tick()),
          );
        }
      }
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    expect(anchored).toBeDefined();
  });

  test("Pi's custom message under a run timestamp and an appended reminder: aligned, the new prompt recorded, the closed task pruned", async () => {
    const t = await start("/tmp/pi-cairn-align-custom-shift");
    // Pi's custom message on the branch and in the run carry different timestamps, and an
    // extension appends a reminder; a custom message's identity ignores its timestamp.
    const reshape: Reshape = (messages, request) => [
      ...messages.map((m) =>
        m.role === "custom" ? { ...m, timestamp: m.timestamp - 3 } : m,
      ),
      reminder(request),
    ];
    const hook = through(t, reshape);
    t.sm.appendMessage(U("CLOSED-Q1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    t.sm.appendCustomMessageEntry("plan-mode", "CUSTOM-CTX", true, undefined);
    const before = await t.manager.loadCursor();
    const res = await hook();
    expect(res.prunedCount).toBe(2);
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(view).toContain("EXT-REMINDER");
    expect(await t.count("NEW-PROMPT")).toBe(1);
    expect(res.cursor.activeTaskStartIndex).toBe(before.activeTaskStartIndex);
  });

  test("unalignable, messages in place up to a carried nudge: the nudge is still sent at its message", async () => {
    const t = await start("/tmp/pi-cairn-align-nudge-in-place", {
      budget: { compactionThreshold: 60_000, zone4NudgeThreshold: 4_000 },
    });
    const big = Array.from({ length: 1_000 }, (_, i) => `word${i}`).join(" ");
    let cursor: PiSessionCursor | undefined;
    for (let i = 1; i <= 6; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      cursor = (await t.hook()).cursor;
      if (cursor.nudgedMsgIndex !== undefined) break;
      t.sm.appendMessage(
        assistantToolMsg(
          `call-${i}`,
          "read",
          { path: "f" },
          { timestamp: tick() },
        ),
      );
      t.sm.appendMessage(
        toolResultMsg(`call-${i}`, "read", `OUT-${i} ${big}`, tick()),
      );
      cursor = (await t.hook()).cursor;
      if (cursor.nudgedMsgIndex !== undefined) break;
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    const nudge = cursor?.nudgedMessage;
    expect(nudge).toBeDefined();
    t.sm.appendMessage(A("LATER"));
    t.sm.appendMessage(U("NEWEST"));
    // The hook's list misses the newest message: unalignable, identities in place.
    const unaligned = await t.manager.projectContext({
      messages: t.branch().slice(0, -1),
      systemPromptText: "Pi",
      model: MODEL,
    });
    expect(unaligned.cursor.nudgedMsgIndex).toBe(cursor?.nudgedMsgIndex);
    const aligned = await t.hook();
    // On the same message, exactly once, in both requests (S5).
    const carrying = (messages: AgentMessage[] | undefined) =>
      (messages ?? [])
        .map((m) => JSON.stringify(m))
        .filter((m) => m.includes(JSON.stringify(nudge).slice(1, -1)));
    const inUnaligned = carrying(unaligned.messages);
    const inAligned = carrying(aligned.messages);
    expect(inUnaligned.length).toBe(1);
    expect(inUnaligned).toEqual(inAligned);
    expect(
      inUnaligned[0]?.split(JSON.stringify(nudge).slice(1, -1)).length,
    ).toBe(2);
  });

  test("unalignable, the hook's list a prefix of the branch: pruned before the active task's first message", async () => {
    const t = await start("/tmp/pi-cairn-align-hook-prefix");
    t.sm.appendMessage(U("CLOSED-Q1"));
    await t.hook();
    t.sm.appendMessage(A("CLOSED-A1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    await t.hook();
    t.sm.appendMessage(A("NEW-REPLY"));
    t.sm.appendMessage(U("FOLLOW"));
    const res = await through(t, (messages) => messages.slice(0, -1))();
    expect(res.prunedCount).toBe(2);
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-REPLY");
    expect(await t.count("FOLLOW")).toBe(0);
  });

  test("unalignable, a closed task's message changed before the boundary: pruned before the active task's first message", async () => {
    const t = await start("/tmp/pi-cairn-align-closed-changed");
    t.sm.appendMessage(U("CLOSED-Q1"));
    await t.hook();
    t.sm.appendMessage(A("CLOSED-A1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    // The closed reply re-created under a new timestamp, and a reminder appended.
    const res = await through(t, (messages, request) => [
      ...messages.map((m) =>
        JSON.stringify(m).includes("CLOSED-A1")
          ? assistantTextMsg("CLOSED-A1 (edited)", { timestamp: 1 })
          : m,
      ),
      reminder(request),
    ])();
    // Owner decision (2026-12-24, one view rule): the hook's messages before the active
    // task's first message, an extension's included, are pruned.
    expect(res.prunedCount).toBe(2);
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(view).toContain("EXT-REMINDER");
    expect(await t.count("NEW-PROMPT")).toBe(0);
  });

  const shiftCustom = (m: AgentMessage): AgentMessage =>
    m.role === "custom" ? { ...m, timestamp: m.timestamp - 3 } : m;

  test("one view rule (S1): Pi's custom message at 0 and a prepended reminder; nothing closed leaks", async () => {
    const t = await start("/tmp/pi-cairn-view-s1");
    const hook = through(t, (m, r) => [reminder(r), ...m.map(shiftCustom)]);
    t.sm.appendCustomMessageEntry(
      "kickoff",
      "CLOSED-CUSTOM-KICKOFF",
      true,
      undefined,
    );
    t.sm.appendMessage(A("CLOSED-REPLY-0"));
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
  });

  test("one view rule (S2): the first message rebuilt and the newest missing (unalignable); nothing closed leaks", async () => {
    const t = await start("/tmp/pi-cairn-view-s2");
    const rebuild: Reshape = (m, r) => {
      const [first, ...rest] = m;
      return first?.role === "user"
        ? [
            userMsg(
              `[hdr ${r}] ${JSON.stringify(first.content)}`,
              9_000_000 + r,
            ),
            ...rest,
          ]
        : m;
    };
    const hook = through(t, rebuild);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    await hook();
    t.sm.appendMessage(A("NEW-REPLY"));
    t.sm.appendMessage(U("NEWEST"));
    const res = await t.manager.projectContext({
      messages: rebuild(t.branch(), 99).slice(0, -1),
      systemPromptText: "Pi",
      model: MODEL,
    });
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
  });

  test("one view rule (S3): Pi's custom message inside the closed task and an appending extension, pruned as 0.9.1 did", async () => {
    const t = await start("/tmp/pi-cairn-view-s3");
    const hook = through(t, (m, r) => [...m.map(shiftCustom), reminder(r)]);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendCustomMessageEntry("plan", "CLOSED-CUSTOM-MID", true, undefined);
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(res.prunedCount).toBe(3);
  });

  test("one view rule: the active task opening on Pi's custom message under a run timestamp is found by content", async () => {
    const t = await start("/tmp/pi-cairn-view-custom-start");
    const hook = through(t, (m, r) => [...m.map(shiftCustom), reminder(r)]);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendCustomMessageEntry("plan", "ACTIVE-CUSTOM", true, undefined);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("ACTIVE-CUSTOM");
    expect(view).toContain("NEW-PROMPT");
    expect(res.prunedCount).toBe(2);
  });

  test("one view rule: an extension message appended after the active task's start stays in view", async () => {
    const t = await start("/tmp/pi-cairn-view-appended");
    const hook = through(t, (m, r) => [...m, reminder(r)]);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
    expect(view).toContain("EXT-REMINDER");
    expect(res.prunedCount).toBe(2);
  });

  test("one view rule: a boundary at the branch's end shows only what follows the closed task's last message", async () => {
    const t = await start("/tmp/pi-cairn-view-boundary-end");
    // Unalignable (Pi's custom message under a run timestamp) and an appended reminder.
    const hook = through(t, (m, r) => [...m.map(shiftCustom), reminder(r)]);
    t.sm.appendMessage(U("CLOSED-PROMPT-1"));
    await hook();
    t.sm.appendCustomMessageEntry(
      "plan",
      "CLOSED-CUSTOM-LAST",
      true,
      undefined,
    );
    await idleClose(t);
    const branchLength = t.branch().length;
    expect((await t.manager.loadCursor()).activeTaskStartIndex).toBe(
      branchLength,
    );
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("EXT-REMINDER");
    expect(res.prunedCount).toBe(branchLength);
  });

  test("fourth review F1: the active prompt rebuilt under a new timestamp stays in view on the task's next request", async () => {
    const t = await start("/tmp/pi-cairn-r4-f1");
    // A prompt-expanding extension rebuilds the prompt and appends a reminder.
    const hook = through(t, (m, r) => [
      ...m.map((x) =>
        x.role === "user" && JSON.stringify(x).includes("NEW-PROMPT")
          ? userMsg("NEW-PROMPT (expanded with @file contents)", 9_000_000 + r)
          : x,
      ),
      reminder(r),
    ]);
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    expect(JSON.stringify((await hook()).messages)).toContain("NEW-PROMPT");
    t.sm.appendMessage(
      assistantToolMsg("c1", "read", { path: "x" }, { timestamp: tick() }),
    );
    t.sm.appendMessage(toolResultMsg("c1", "read", "OUT", tick()));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
  });

  test("fourth review F2: a lost close-cursor write and an unalignable list prune at the log's boundary", async () => {
    const t = await start("/tmp/pi-cairn-r4-f2");
    // Unalignable: a message the extension re-creates in the closed task, and a reminder.
    const hook = through(t, (m, r) => [
      ...m.map((x) =>
        JSON.stringify(x).includes("CLOSED-REBUILT")
          ? userMsg("CLOSED-REBUILT (expanded)", 9_100_000 + r)
          : x,
      ),
      reminder(r),
    ]);
    t.sm.appendMessage(U("CLOSED-Q"));
    t.sm.appendMessage(U("CLOSED-REBUILT"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A"));
    t.loseCursorWrites(true);
    await expect(idleClose(t)).rejects.toThrow("EIO");
    t.loseCursorWrites(false);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
  });

  test("fourth review F3: an empty active task after a closed task ending on a repeated status message", async () => {
    const t = await start("/tmp/pi-cairn-r4-f3");
    const hook = through(t, (m, r) => [...m.map(shiftCustom), reminder(r)]);
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    t.sm.appendMessage(A("CLOSED-A"));
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    await idleClose(t);
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).not.toContain("tests: green");
    expect(view).toContain("EXT-REMINDER");
  });

  test("fourth review F4: a rebuilt prompt after a closed task ending on a repeated status message", async () => {
    const t = await start("/tmp/pi-cairn-r4-f4");
    const hook = through(t, (m, r) => [
      ...m.map((x) =>
        x.role === "custom"
          ? shiftCustom(x)
          : x.role === "user" && JSON.stringify(x).includes("NEW-PROMPT")
            ? userMsg("NEW-PROMPT expanded", 9_000_000 + r)
            : x,
      ),
      reminder(r),
    ]);
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    t.sm.appendMessage(A("CLOSED-A"));
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).toContain("NEW-PROMPT");
    expect(view).not.toContain("CLOSED-");
    expect(view).not.toContain("tests: green");
  });

  test("fourth review F5: a window that dropped the closed task, whose last status message repeats in the active task", async () => {
    const t = await start("/tmp/pi-cairn-r4-f5");
    const hook = through(t, (m) =>
      (m.length > 6 ? m.slice(m.length - 6) : m).map(shiftCustom),
    );
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A"));
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    await idleClose(t);
    t.sm.appendMessage(U("ACTIVE-PROMPT"));
    await hook();
    t.sm.appendMessage(
      assistantToolMsg(
        "c1",
        "bash",
        { cmd: "bun test" },
        { timestamp: tick() },
      ),
    );
    t.sm.appendMessage(toolResultMsg("c1", "bash", "ok", tick()));
    await hook();
    t.sm.appendMessage(A("ACTIVE-REPLY"));
    t.sm.appendCustomMessageEntry("status", "tests: green", true, undefined);
    t.sm.appendMessage(U("ACTIVE-FOLLOW-UP"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("ACTIVE-PROMPT");
    expect(view).toContain("ACTIVE-REPLY");
  });

  test("fourth review F6: a window that dropped the closed task, whose repeated short prompt recurs in the active task", async () => {
    const t = await start("/tmp/pi-cairn-r4-f6");
    const hook = through(t, (m) =>
      (m.length > 6 ? m.slice(m.length - 6) : m).map(shiftCustom),
    );
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A1"));
    t.sm.appendMessage(U("yes"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A2"));
    await idleClose(t);
    t.sm.appendMessage(U("ACTIVE-PROMPT"));
    t.sm.appendCustomMessageEntry("memory", "project rules", true, undefined);
    await hook();
    t.sm.appendMessage(A("ACTIVE-REPLY Shall I proceed?"));
    t.sm.appendMessage(U("yes"));
    await hook();
    t.sm.appendMessage(A("ACTIVE-REPLY-2"));
    t.sm.appendMessage(U("ACTIVE-FOLLOW-UP"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("ACTIVE-PROMPT");
    expect(view).toContain("ACTIVE-REPLY Shall");
  });

  test("fourth review E1: an equal-length list that only the index fallback aligns is pruned by the search", async () => {
    const t = await start("/tmp/pi-cairn-r4-e1");
    // A window of 3 plus an appended reminder: the list happens to match the branch's length.
    const hook = through(t, (m, r) => [
      ...(m.length > 3 ? m.slice(m.length - 3) : m).map((x) =>
        JSON.stringify(x).includes("CLOSED-REBUILT")
          ? userMsg("CLOSED-REBUILT (expanded)", 9_200_000 + r)
          : x,
      ),
      reminder(r),
    ]);
    t.sm.appendMessage(U("CLOSED-Q"));
    await hook();
    t.sm.appendMessage(A("CLOSED-A"));
    t.sm.appendMessage(U("CLOSED-REBUILT"));
    await idleClose(t);
    t.sm.appendMessage(U("NEW-PROMPT"));
    expect(t.branch().length).toBe(4);
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("NEW-PROMPT");
  });

  test("gate review A: a 4-message window and a repeated plan-mode message on every prompt keep the current prompt", async () => {
    const t = await start("/tmp/pi-cairn-gate-a");
    const hook = through(t, (m) => m.slice(-4).map(shiftCustom));
    // Pi's plan-mode example returns the same context message on every prompt.
    const prompt = (text: string) => {
      t.sm.appendMessage(U(text));
      t.sm.appendCustomMessageEntry(
        "plan-mode-context",
        "[PLAN MODE ACTIVE] read-only exploration",
        false,
        undefined,
      );
    };
    const toolStep = (id: string) => {
      t.sm.appendMessage(
        assistantToolMsg(id, "read", { path: id }, { timestamp: tick() }),
      );
      t.sm.appendMessage(toolResultMsg(id, "read", `OUT-${id}`, tick()));
    };
    prompt("CLOSED-PROMPT");
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY"));
    await idleClose(t);
    prompt("ACTIVE-1 explore the parser");
    await hook();
    toolStep("c1");
    await hook();
    t.sm.appendMessage(A("ACTIVE-REPLY-1"));
    prompt("ACTIVE-2 now look at the lexer");
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-");
    expect(view).toContain("ACTIVE-2");
    toolStep("c2");
    expect(JSON.stringify((await hook()).messages)).toContain("ACTIVE-2");
  });

  test("gate review B: a keep-first window and a repeated short prompt keep the reply it answers", async () => {
    const t = await start("/tmp/pi-cairn-gate-b");
    // Keeps the session's first message (the original brief) and the last 4.
    const hook = through(t, (m) =>
      m.length > 5 ? [m[0] as AgentMessage, ...m.slice(-4)] : m,
    );
    t.sm.appendMessage(U("CLOSED-BRIEF"));
    await hook();
    t.sm.appendMessage(A("CLOSED-REPLY Shall I proceed?"));
    t.sm.appendMessage(U("yes"));
    await hook();
    t.sm.appendMessage(A("CLOSED-DONE"));
    await idleClose(t);
    t.sm.appendMessage(U("yes"));
    await hook();
    t.sm.appendMessage(
      assistantToolMsg("c1", "read", { path: "c1" }, { timestamp: tick() }),
    );
    t.sm.appendMessage(toolResultMsg("c1", "read", "OUT-c1", tick()));
    await hook();
    t.sm.appendMessage(A("ACTIVE-QUESTION Shall I also update the tests?"));
    t.sm.appendMessage(U("yes"));
    const res = await hook();
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("CLOSED-REPLY");
    expect(view).toContain("ACTIVE-QUESTION");
  });

  test("a list that cannot be aligned records nothing and is pruned before the active task's first message", async () => {
    const t = await start("/tmp/pi-cairn-align-unalignable");
    t.sm.appendMessage(U("PROMPT-1"));
    await t.hook();
    t.sm.appendMessage(A("REPLY-1"));
    await idleClose(t);
    t.sm.appendMessage(U("PROMPT-2"));
    const before = await t.manager.loadCursor();
    // An extension removes a message after the first one it kept: not alignable.
    const res = await through(t, (messages) =>
      messages.filter((m) => !JSON.stringify(m).includes("REPLY-1")),
    )();
    // Owner decision (2026-12-24, one view rule): pruned at PROMPT-2 even unaligned.
    expect(res.prunedCount).toBe(1);
    const view = JSON.stringify(res.messages);
    expect(view).not.toContain("PROMPT-1");
    expect(view).toContain("PROMPT-2");
    expect(await t.count("PROMPT-2")).toBe(0);
    // The boundary the cursor holds is kept for the next hook that aligns.
    expect(res.cursor.activeTaskStartIndex).toBe(before.activeTaskStartIndex);
    const aligned = await t.hook();
    expect(aligned.prunedCount).toBe(2);
    expect(await t.count("PROMPT-2")).toBe(1);
  });

  /** R5-07's pressure script: masking and nudge state, with or without an extension. */
  const run = async (path: string, reshape: Reshape | null) => {
    const t = await start(path, {
      budget: { compactionThreshold: 6_000, zone4NudgeThreshold: 4_000 },
    });
    const hook = reshape === null ? t.hook : through(t, reshape);
    let nudged = false;
    const big = Array.from({ length: 1_000 }, (_, i) => `word${i}`).join(" ");
    for (let i = 1; i <= 6; i += 1) {
      t.sm.appendMessage(U(`PROMPT-${i}`));
      if ((await hook()).cursor.nudgedMsgIndex !== undefined) nudged = true;
      t.sm.appendMessage(
        assistantToolMsg(
          `call-${i}`,
          "read",
          { path: `f${i}` },
          {
            timestamp: tick(),
          },
        ),
      );
      t.sm.appendMessage(
        toolResultMsg(`call-${i}`, "read", `OUT-${i} ${big}`, tick()),
      );
      if ((await hook()).cursor.nudgedMsgIndex !== undefined) nudged = true;
      t.sm.appendMessage(A(`REPLY-${i}`));
    }
    const s = await t.session();
    const live = [...s.state.turns.values()].filter(
      (turn) => turn.withdrawn !== true,
    ).length;
    const masked = s.state.maskBatches.reduce(
      (n, batch) => n + batch.targets.length,
      0,
    );
    return { live, masked, maskBatches: s.state.maskBatches.length, nudged };
  };

  test("a prepending extension: auto-masking and the Zone 4 nudge fire as without it", async () => {
    const plain = await run("/tmp/pi-cairn-align-r507-plain", null);
    const prepended = await run("/tmp/pi-cairn-align-r507-ext", prepend);
    expect(plain.live).toBeGreaterThan(0);
    expect(plain.masked).toBeGreaterThan(0);
    expect(plain.nudged).toBe(true);
    expect(prepended).toEqual(plain);
  });

  test("a sliding window that drops the oldest messages: auto-masking and the Zone 4 nudge fire as without it", async () => {
    const plain = await run("/tmp/pi-cairn-align-r507-plain-drop", null);
    const windowed = await run("/tmp/pi-cairn-align-r507-drop", dropOldest(4));
    expect(plain.masked).toBeGreaterThan(0);
    expect(plain.nudged).toBe(true);
    expect(windowed).toEqual(plain);
  });
});
