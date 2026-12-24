import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TaskId } from "@sayedhfatimi/cairn/core";
import { PiCairnManager, type PiCairnOptions } from "../src/index.js";
import { assistantTextMsg, userMsg } from "./helpers.js";

// History sync across a compaction span (review 2026-12-24 RX-01): a log whose active
// task holds a CompactionRecorded span (pi-cairn 0.1.0 ran Stage 2).

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" };

async function start(path: string, options?: PiCairnOptions) {
  const sm = SessionManager.inMemory(path);
  const manager = new PiCairnManager({
    ...(options !== undefined ? { options } : {}),
    getSessionManager: () => sm,
    appendEntry: (customType, data) => {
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
  const count = async (marker: string) =>
    [...(await session()).state.turns.values()].filter(
      (t) =>
        t.withdrawn !== true && JSON.stringify(t.turnGroup).includes(marker),
    ).length;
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
  await (await session()).updatePlan("Plan", "init");
  return { sm, manager, hook, session, count, taskText, withdrawnCount };
}

describe("history sync: an edit across a compaction span (RX-01)", () => {
  test("a context edit at a compacted turn: the hook records the edit, later hooks withdraw nothing more", async () => {
    const t = await start("/tmp/pi-cairn-rx01", {
      budget: { compactionThreshold: 1, compactionKeepRecentTurns: 1 },
    });
    t.sm.appendMessage(userMsg("U1"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A1"));
    const u2 = t.sm.appendMessage(userMsg("U2"));
    await t.hook();
    t.sm.appendMessage(assistantTextMsg("A2"));
    t.sm.appendMessage(userMsg("U3"));
    await t.hook();
    // A log written by a release that ran Stage 2 (pi-cairn 0.1.0): a summary replaces
    // the active task's early turns.
    const s = await t.session();
    await s.compactWorkingMaterial({ runStage1: false, runStage2: true });
    const compacted = s.state.compactions.flatMap((c) => c.replacedTurnIds);
    expect(compacted.length).toBeGreaterThan(0);

    t.sm.appendContextEdit(u2, {
      content: [{ type: "text", text: "U2 RETYPED" }],
    });
    await t.hook();
    expect(await t.count("U2 RETYPED")).toBe(1);
    const withdrawnAfterEdit = await t.withdrawnCount();
    expect(withdrawnAfterEdit).toBeGreaterThan(0);
    for (const n of [1, 2, 3]) {
      t.sm.appendMessage(assistantTextMsg(`REPLY-${n}`));
      t.sm.appendMessage(userMsg(`PROMPT-${n}`));
      await t.hook();
    }
    // One withdrawal in all: the turns after the edit that no summary replaced.
    expect(await t.withdrawnCount()).toBe(withdrawnAfterEdit);
    for (const marker of [
      "U2 RETYPED",
      "U3",
      "REPLY-1",
      "PROMPT-1",
      "REPLY-2",
      "PROMPT-2",
      "REPLY-3",
      "PROMPT-3",
    ]) {
      expect(await t.count(marker)).toBe(1);
    }
    const closed = await t.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "Task 1",
      model: MODEL,
      agentIdle: true,
    });
    expect(
      await t.taskText(
        (await t.session()).state.stubs.get(closed.stubId)?.taskId as TaskId,
      ),
    ).toContain("U2 RETYPED");
    expect(await t.withdrawnCount()).toBe(withdrawnAfterEdit);
  });
});
