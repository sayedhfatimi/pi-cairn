import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TaskId } from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  createPiCairnExtension,
  DEFAULT_PI_CURSOR,
  PiCairnManager,
  type PiSessionCursor,
  projectPiContext,
} from "../src/index.js";
import { assistantTextMsg, createMockPiHost, userMsg } from "./helpers.js";

// History sync (vault decision plugin-history-sync, phase-2 Tasks 3, 4 and 6): the log
// is the truth, the cursor a hint. Lost cursor writes, Pi compactions, context edits and
// closes that keep messages for the next task never record a turn twice.

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" };

function setup(path = "/tmp/pi-cairn-history-sync") {
  const sm = SessionManager.inMemory(path);
  let loseCursorWrites = false;
  const manager = new PiCairnManager({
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

async function start(path?: string) {
  const t = setup(path);
  await (await t.session()).updatePlan("Plan", "init");
  return t;
}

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
