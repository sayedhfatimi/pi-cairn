import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ContextSession,
  makeArchiveRef,
  parseArchiveRef,
  type StubId,
} from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  createPiCairnExtension,
  PiCairnManager,
  type PiSessionCursor,
} from "../src/index.js";
import { findRunPromptIndex } from "../src/pi-messages.js";
import { locateObservedRunStart } from "../src/run-start.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  execTool,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// Manager paths the goldens do not reach (cursor persistence, in-flight close boundary,
// anchor stripping, compaction-cancel inputs). Pass on 0.6.0.

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" };

function setup(sm = SessionManager.inMemory("/tmp/pi-cairn-manager-paths")) {
  const manager = new PiCairnManager({
    getSessionManager: () => sm,
    appendEntry: (customType, data) => {
      sm.appendCustomEntry(customType, data);
    },
  });
  const cursorEntries = () =>
    sm
      .getBranch()
      .filter(
        (e) => e.type === "custom" && e.customType === CAIRN_CURSOR_ENTRY_TYPE,
      ).length;
  return { sm, manager, cursorEntries };
}

const ANCHOR = {
  nudgedTaskId: "task-x",
  nudgedMsgIndex: 0,
  nudgedMessage: "nudge",
} as const;

describe("PiCairnManager paths", () => {
  test("a context hook persists a cursor only when a persisted key changes", async () => {
    const { manager, cursorEntries } = setup();
    await (await manager.getOrOpen(MODEL)).updatePlan("Plan", "init");
    const msgs: AgentMessage[] = [userMsg("hi")];
    await manager.projectContext({
      messages: msgs,
      systemPromptText: "Pi",
      model: MODEL,
    });
    const afterFirst = cursorEntries();
    const synced = await manager.loadCursor();

    // Only lastObservedMessageCount / lastModelId differ: no new entry.
    await manager.saveCursor({
      ...synced,
      lastObservedMessageCount: 99,
      lastModelId: "other/model",
    });
    const base = cursorEntries();
    await manager.projectContext({
      messages: msgs,
      systemPromptText: "Pi",
      model: MODEL,
    });
    expect(cursorEntries()).toBe(base);
    expect(afterFirst).toBeGreaterThan(0);

    // Each of these differing from the hook's result forces a write.
    const variants: Partial<PiSessionCursor>[] = [
      { acknowledgeNextColdCache: true },
      { pendingBoundaryAdvance: true },
      { nudgedTaskId: "t", nudgedMsgIndex: 0, nudgedMessage: "m" },
      { nudgedTaskId: "t", nudgedMsgIndex: 5, nudgedMessage: "m" },
    ];
    for (const variant of variants) {
      await manager.saveCursor({ ...(await manager.loadCursor()), ...variant });
      const before = cursorEntries();
      await manager.projectContext({
        messages: msgs,
        systemPromptText: "Pi",
        model: MODEL,
      });
      expect(cursorEntries()).toBe(before + 1);
    }
  });

  test("a model close mid-turn archives the prompting user message only inside the task", async () => {
    const first = setup();
    first.sm.appendMessage(userMsg("only prompt"));
    first.sm.appendMessage(assistantToolMsg("c1", "cairn_close_task", {}));
    const atStart = await first.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "s",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(atStart.prunedMessageCount).toBe(1);

    const later = setup();
    later.sm.appendMessage(userMsg("first"));
    later.sm.appendMessage(assistantTextMsg("ok"));
    later.sm.appendMessage(userMsg("second"));
    later.sm.appendMessage(assistantToolMsg("c2", "cairn_close_task", {}));
    const inside = await later.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "s",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(inside.prunedMessageCount).toBe(2);
  });

  test("close and Pi compaction drop the nudge anchor from the saved cursor", async () => {
    const { sm, manager } = setup();
    sm.appendMessage(userMsg("u"));
    await manager.getOrOpen(MODEL);
    await manager.saveCursor({ ...(await manager.loadCursor()), ...ANCHOR });
    await manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "s",
      model: MODEL,
    });
    const afterClose = await manager.loadCursor();
    expect("nudgedTaskId" in afterClose).toBe(false);
    expect("nudgedMessage" in afterClose).toBe(false);

    await manager.saveCursor({ ...afterClose, ...ANCHOR });
    await manager.onPiCompacted({
      id: sm.appendCompaction("Summary", null, 1),
    });
    const afterCompact = await manager.loadCursor();
    expect("nudgedTaskId" in afterCompact).toBe(false);
    expect("nudgedMsgIndex" in afterCompact).toBe(false);
  });

  test("threshold-compaction cancel uses the model's window and fails closed", async () => {
    const { sm, manager } = setup();
    for (let i = 0; i < 4; i += 1) {
      sm.appendMessage(userMsg(`u${i}`));
      sm.appendMessage(assistantToolMsg(`c${i}`, "read", { path: "x" }));
      sm.appendMessage(toolResultMsg(`c${i}`, "read", "y".repeat(400)));
    }
    await manager.getOrOpen(MODEL);
    await manager.saveCursor({
      ...(await manager.loadCursor()),
      activeTaskStartIndex: 3,
    });
    expect(await manager.shouldCancelThresholdCompaction(MODEL)).toBe(true);
    expect(
      await manager.shouldCancelThresholdCompaction({
        ...MODEL,
        contextWindow: 500,
      }),
    ).toBe(false);

    const throwing = setup(sm);
    (
      sm as unknown as { buildSessionProjection: () => never }
    ).buildSessionProjection = () => {
      throw new Error("no projection");
    };
    expect(await throwing.manager.shouldCancelThresholdCompaction(MODEL)).toBe(
      false,
    );
  });

  test("a close whose stub is missing from state still returns the closed task's archive ref", async () => {
    const { sm, manager } = setup();
    sm.appendMessage(userMsg("archived prompt"));
    sm.appendMessage(assistantTextMsg("archived reply"));
    const before = await manager.getOrOpen(MODEL);
    const sessionId = before.state.sessionId;
    const closedTaskId = before.state.activeTaskId;
    if (sessionId === null || closedTaskId === null) {
      throw new Error("expected an open session with an active task");
    }

    // Force the fallback path: core closes the task, but the stub id the manager
    // looks up is not in state.
    const original = ContextSession.prototype.closeTask;
    ContextSession.prototype.closeTask = async function (
      this: ContextSession,
      ...args: Parameters<typeof original>
    ) {
      const result = await original.apply(this, args);
      return { ...result, stubId: "stub-not-in-state" as StubId };
    };
    let result: Awaited<ReturnType<typeof manager.closeAndAdvanceTask>>;
    try {
      result = await manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "s",
        model: MODEL,
      });
    } finally {
      ContextSession.prototype.closeTask = original;
    }

    expect(result.stubId).toBe("stub-not-in-state" as StubId);
    expect(result.archiveRef).toBe(makeArchiveRef(sessionId, closedTaskId));
    expect(parseArchiveRef(result.archiveRef)).toEqual({
      sessionId,
      taskId: closedTaskId,
    });
    const after = await manager.getOrOpen(MODEL);
    const archived = after.readArchive(result.archiveRef);
    expect(archived.content).toContain("archived prompt");
    expect(archived.content).toContain("archived reply");
  });

  test("R5-03: a /cairn close typed during a running tool call keeps the instruction, the call and its result", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-inflight" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");

    host.sm.appendMessage(userMsg("Earlier work"));
    host.sm.appendMessage(assistantTextMsg("Earlier answer"));
    host.sm.appendMessage(userMsg("Read the config file", 2000));
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(
      assistantToolMsg(
        "tc_cfg",
        "read",
        { path: "config.json" },
        {
          timestamp: 2001,
        },
      ),
    );
    // Pi runs extension commands at once, even while the tool call executes.
    host.setIdle(false);
    await cairnCmd?.handler("close Earlier work done", host.ctx);
    host.setIdle(true);
    host.sm.appendMessage(
      toolResultMsg("tc_cfg", "read", "CONFIG_FILE_CONTENTS", 2002),
    );

    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sent = JSON.stringify(res?.messages);
    expect(sent).toContain("Read the config file");
    expect(sent).toContain('"id":"tc_cfg"');
    expect(sent).toContain("CONFIG_FILE_CONTENTS");
    expect(sent).not.toContain("Earlier answer");
  });

  test("an idle human close after an aborted tool-call message prunes the whole closed task", async () => {
    const { sm, manager } = setup();
    sm.appendMessage(userMsg("Run it"));
    sm.appendMessage(
      assistantToolMsg(
        "tc_abort",
        "bash",
        { cmd: "sleep" },
        {
          stopReason: "aborted",
        },
      ),
    );
    const closed = await manager.closeAndAdvanceTask({
      outcome: "abandoned",
      stubLine: "aborted run",
      model: MODEL,
    });
    expect(closed.prunedMessageCount).toBe(2);
  });

  test("an idle human close prunes an unpaired tool call a crash left at the tail", async () => {
    const { sm, manager } = setup();
    sm.appendMessage(userMsg("Run it"));
    sm.appendMessage(assistantToolMsg("tc_orphan", "bash", { cmd: "sleep" }));
    const closed = await manager.closeAndAdvanceTask({
      outcome: "abandoned",
      stubLine: "crashed run",
      model: MODEL,
      agentIdle: true,
    });
    expect(closed.prunedMessageCount).toBe(2);
  });

  test("R5-05: a model close is rejected only when its own message opened the active task", async () => {
    const modelClose = (manager: PiCairnManager, stubLine: string) =>
      manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine,
        actor: "model_autonomous",
        model: MODEL,
      });
    const closeMsg = (ids: readonly string[]) => {
      const base = assistantToolMsg(ids[0] ?? "c", "cairn_close_task", {});
      return {
        ...base,
        content: ids.map((id) => ({
          type: "toolCall" as const,
          id,
          name: "cairn_close_task",
          arguments: {},
        })),
      };
    };

    // The closing message's prompt is the task start, so the first close starts the next
    // task at the message itself; a second close in it is rejected.
    const atMessage = setup();
    atMessage.sm.appendMessage(userMsg("first"));
    atMessage.sm.appendMessage(closeMsg(["c1", "c2"]));
    await modelClose(atMessage.manager, "s1");
    atMessage.sm.appendMessage(toolResultMsg("c1", "cairn_close_task", "ok"));
    await expect(modelClose(atMessage.manager, "s2")).rejects.toThrow(
      "opened the active task",
    );

    // A task opened by an idle human close and synced by a context hook is not "opened by"
    // the model's first message in it.
    const afterHuman = setup();
    afterHuman.sm.appendMessage(userMsg("first"));
    afterHuman.sm.appendMessage(assistantTextMsg("ok"));
    await afterHuman.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "human",
      model: MODEL,
      agentIdle: true,
    });
    afterHuman.sm.appendMessage(userMsg("second", 2000));
    await afterHuman.manager.projectContext({
      messages: afterHuman.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system"),
      systemPromptText: "Pi",
      model: MODEL,
    });
    afterHuman.sm.appendMessage(closeMsg(["c3"]));
    await expect(modelClose(afterHuman.manager, "s3")).resolves.toBeDefined();
  });

  describe("R5-03: a command close while the agent runs keeps the run's prompt", () => {
    /**
     * Earlier task work, then the run's prompt and `during`; `/cairn close` while the agent
     * runs; then `after`. Returns the next request's text.
     */
    type RunMessage =
      ReturnType<typeof assistantToolMsg> | ReturnType<typeof toolResultMsg>;
    async function closeMidRun(
      during: readonly RunMessage[],
      after: readonly RunMessage[],
    ): Promise<string> {
      const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-midrun" });
      createPiCairnExtension()(host.pi);
      await host.emit("session_start", {
        type: "session_start",
        reason: "startup",
      });
      const cairnCmd = host.commands.get("cairn");
      await cairnCmd?.handler("plan Sprint plan", host.ctx);
      const branch = () =>
        host.sm
          .buildSessionProjection()
          .messages.filter((m) => m.role !== "system");
      host.sm.appendMessage(userMsg("Earlier work"));
      host.sm.appendMessage(assistantTextMsg("Earlier answer"));
      host.sm.appendMessage(userMsg("RUN_PROMPT fix the build", 2000));
      await host.emit("context", { type: "context", messages: branch() });
      for (const m of during) {
        host.sm.appendMessage(m);
        if (m.role === "toolResult") {
          await host.emit("context", { type: "context", messages: branch() });
        }
      }
      host.setIdle(false);
      await cairnCmd?.handler("close Earlier work done", host.ctx);
      for (const m of after) host.sm.appendMessage(m);
      const res = (await host.emit("context", {
        type: "context",
        messages: branch(),
      })) as { messages?: AgentMessage[] } | undefined;
      host.setIdle(true);
      const sent = JSON.stringify(res?.messages);
      expect(sent).toContain("] Earlier work done (ref:");
      expect(sent).not.toContain("Earlier answer");
      return sent;
    }

    test("while the model streams its first reply", async () => {
      const sent = await closeMidRun(
        [],
        [
          assistantToolMsg(
            "tc_r1",
            "read",
            { path: "a.ts" },
            { timestamp: 2001 },
          ),
          toolResultMsg("tc_r1", "read", "A_CONTENTS", 2002),
        ],
      );
      expect(sent).toContain("RUN_PROMPT");
      expect(sent).toContain("A_CONTENTS");
    });

    test("between a tool result and the next reply", async () => {
      const sent = await closeMidRun(
        [
          assistantToolMsg(
            "tc_r1",
            "read",
            { path: "a.ts" },
            { timestamp: 2001 },
          ),
          toolResultMsg("tc_r1", "read", "A_CONTENTS", 2002),
        ],
        [
          assistantToolMsg(
            "tc_r2",
            "bash",
            { cmd: "make" },
            { timestamp: 2003 },
          ),
          toolResultMsg("tc_r2", "bash", "B_CONTENTS", 2004),
        ],
      );
      expect(sent).toContain("RUN_PROMPT");
      expect(sent).toContain("A_CONTENTS");
      expect(sent).toContain("B_CONTENTS");
    });

    test("mid multi-step chain, during a later tool call", async () => {
      const sent = await closeMidRun(
        [
          assistantToolMsg(
            "tc_r1",
            "read",
            { path: "a.ts" },
            { timestamp: 2001 },
          ),
          toolResultMsg("tc_r1", "read", "A_CONTENTS", 2002),
          assistantToolMsg(
            "tc_r2",
            "bash",
            { cmd: "make" },
            { timestamp: 2003 },
          ),
        ],
        [toolResultMsg("tc_r2", "bash", "B_CONTENTS", 2004)],
      );
      expect(sent).toContain("RUN_PROMPT");
      expect(sent).toContain("A_CONTENTS");
      expect(sent).toContain("B_CONTENTS");
    });
  });

  test("the run's prompt skips steering messages and stays inside the closing task", () => {
    const run: AgentMessage[] = [
      userMsg("old"),
      assistantTextMsg("old answer"),
      userMsg("RUN_PROMPT"),
      assistantToolMsg("s1", "read", { path: "a.ts" }),
      toolResultMsg("s1", "read", "a"),
      userMsg("steering note"),
      assistantToolMsg("s2", "read", { path: "b.ts" }),
    ];
    expect(findRunPromptIndex(run, 0)).toBe(2);
    expect(findRunPromptIndex(run, 2)).toBe(2);
    // With the prompt before the task start, a skipped block is kept in view, in doubt.
    expect(findRunPromptIndex(run, 3)).toBe(5);
    // Two steering messages delivered together are both skipped.
    const twoSteers = [
      ...run.slice(0, 6),
      userMsg("second steering note"),
      assistantToolMsg("s3", "read", { path: "c.ts" }),
    ];
    expect(findRunPromptIndex(twoSteers, 0)).toBe(2);
    const custom = (content: string) =>
      ({
        role: "custom",
        customType: "x",
        content,
        display: false,
        timestamp: 1,
      }) as AgentMessage;
    // A note injected after the prompt belongs to the prompt's block.
    expect(findRunPromptIndex([...run.slice(0, 3), custom("note")], 0)).toBe(2);
    // A custom message can start a run: it counts when no user block lies in the task,
    // else the latest user block wins (more stays in view, nothing is dropped).
    expect(
      findRunPromptIndex(
        [...run.slice(0, 2), custom("RUN"), run[3] as AgentMessage],
        2,
      ),
    ).toBe(2);
    expect(
      findRunPromptIndex(
        [...run.slice(0, 2), custom("RUN"), run[3] as AgentMessage],
        0,
      ),
    ).toBe(0);
    // A custom message inside a steering block is steering too.
    expect(
      findRunPromptIndex(
        [
          ...run.slice(0, 5),
          custom("steer"),
          userMsg("steer 2"),
          run[6] as AgentMessage,
        ],
        0,
      ),
    ).toBe(2);
    // An extension's follow-up after an assistant reply does not replace the user prompt.
    expect(
      findRunPromptIndex(
        [
          ...run.slice(0, 5),
          assistantTextMsg("partial answer"),
          custom("reminder"),
          run[6] as AgentMessage,
        ],
        0,
      ),
    ).toBe(2);
    // Bash output the user ran just before the prompt stays with it.
    const bash = {
      role: "bashExecution",
      command: "bun test",
      output: "3 failing",
      exitCode: 1,
      cancelled: false,
      truncated: false,
      timestamp: 1,
    } as AgentMessage;
    expect(
      findRunPromptIndex(
        [
          ...run.slice(0, 2),
          bash,
          userMsg("fix those"),
          run[3] as AgentMessage,
        ],
        0,
      ),
    ).toBe(2);
    // ...also after a run that ended on a tool result (aborted mid-tool).
    expect(
      findRunPromptIndex(
        [
          run[3] as AgentMessage,
          run[4] as AgentMessage,
          bash,
          userMsg("fix those"),
          run[6] as AgentMessage,
        ],
        0,
      ),
    ).toBe(2);
  });

  test("R5-03: while the run that opened the task runs, closes are refused; once idle a close prunes it", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-onlyrun" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("ONLY_PROMPT do the thing"));
    host.sm.appendMessage({
      role: "custom",
      customType: "other-extension",
      content: "INJECTED_NOTE",
      display: false,
      timestamp: 1500,
    });
    await host.emit("context", { type: "context", messages: branch() });
    host.setIdle(false);
    const refusal =
      "cairn error: A run that may have started the current task is still in progress; close or abandon it once the run finishes (Esc, or the RPC `abort` command, stops the run).";
    await cairnCmd?.handler("close too early", host.ctx);
    expect(host.notifications.at(-1)).toEqual({ msg: refusal, type: "error" });
    // Three closes during the same run (after real work) archive nothing.
    for (const n of [1, 2, 3]) {
      host.sm.appendMessage(
        assistantToolMsg(
          `tc_o${n}`,
          "read",
          { path: `${n}.ts` },
          { timestamp: 2000 + n },
        ),
      );
      host.sm.appendMessage(
        toolResultMsg(`tc_o${n}`, "read", `CONTENTS_${n}`, 2000 + n),
      );
      await host.emit("context", { type: "context", messages: branch() });
      await cairnCmd?.handler(`abandon look ${n}`, host.ctx);
      expect(host.notifications.at(-1)).toEqual({
        msg: refusal,
        type: "error",
      });
    }
    const running = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sentRunning = JSON.stringify(running?.messages);
    expect(sentRunning).not.toContain("(ref:");
    expect(sentRunning).toContain("ONLY_PROMPT");
    expect(sentRunning).toContain("CONTENTS_3");

    // The run finishes; an idle close archives and prunes it as before.
    host.sm.appendMessage(assistantTextMsg("All done", { timestamp: 2100 }));
    host.setIdle(true);
    await cairnCmd?.handler("close the thing done", host.ctx);
    host.sm.appendMessage(userMsg("Next", 3000));
    const after = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sentAfter = JSON.stringify(after?.messages);
    expect(sentAfter).toContain("] the thing done (ref:");
    expect(sentAfter).not.toContain("ONLY_PROMPT");
  });

  test("R5-03: an RPC close pipelined after a new prompt, before its context hook, keeps the prompt", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-pipelined" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Earlier work"));
    host.sm.appendMessage(assistantTextMsg("Earlier answer"));
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(userMsg("New task NEWTASK_INSTR", 3000));
    host.setIdle(false);
    await cairnCmd?.handler("close Earlier work done", host.ctx);
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    host.setIdle(true);
    const sent = JSON.stringify(res?.messages);
    expect(sent).toContain("] Earlier work done (ref:");
    expect(sent).toContain("NEWTASK_INSTR");
    expect(sent).not.toContain("Earlier answer");
  });

  test("R5-03: the extension passes ctx.isIdle(), so an idle close prunes a crash-orphaned tool call", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-idle" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Earlier work"));
    host.sm.appendMessage(assistantTextMsg("Earlier answer"));
    host.sm.appendMessage(userMsg("CRASHED_PROMPT", 2000));
    await host.emit("context", { type: "context", messages: branch() });
    // Pi was killed during this call; after resume the agent is idle.
    host.sm.appendMessage(
      assistantToolMsg(
        "tc_orphan",
        "bash",
        { cmd: "sleep" },
        { timestamp: 2001 },
      ),
    );
    await cairnCmd?.handler("close crashed run", host.ctx);
    host.sm.appendMessage(userMsg("Fresh prompt", 3000));
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sent = JSON.stringify(res?.messages);
    expect(sent).toContain("Fresh prompt");
    expect(sent).not.toContain("CRASHED_PROMPT");
    expect(sent).not.toContain("tc_orphan");
  });

  test("R5-03: a mid-run close of a task holding only an unsynced prompt is refused", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-empty" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Earlier work"));
    host.sm.appendMessage(assistantTextMsg("Earlier answer"));
    await cairnCmd?.handler("close Earlier work done", host.ctx);
    host.sm.appendMessage(userMsg("New task NEWTASK_INSTR", 3000));
    host.setIdle(false);
    await cairnCmd?.handler("close nothing yet", host.ctx);
    expect(host.notifications.at(-1)?.type).toBe("error");
    expect(host.notifications.at(-1)?.msg).toContain(
      "may have started the current task",
    );
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    host.setIdle(true);
    const sent = JSON.stringify(res?.messages);
    expect(sent).toContain("NEWTASK_INSTR");
    expect(sent).not.toContain("nothing yet");
  });

  test("R5-03: a prompt after a run that ended on a tool result is not taken for steering", async () => {
    expect(
      findRunPromptIndex(
        [
          userMsg("old"),
          assistantToolMsg("t1", "deploy", {}),
          toolResultMsg("t1", "deploy", "done (terminate)"),
          userMsg("NEW"),
        ],
        3,
      ),
    ).toBe(3);

    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-terminate" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Deploy it"));
    await host.emit("context", { type: "context", messages: branch() });
    // A tool returning `terminate: true` ends the run on its tool result.
    host.sm.appendMessage(
      assistantToolMsg("t1", "deploy", {}, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "deploy", "deployed", 1002));
    await cairnCmd?.handler("close Deployed", host.ctx);
    host.sm.appendMessage(userMsg("NEW_PROMPT check the logs", 3000));
    host.setIdle(false);
    await cairnCmd?.handler("close again", host.ctx);
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    host.setIdle(true);
    expect(JSON.stringify(res?.messages)).toContain("NEW_PROMPT");
  });

  test("R5-03: a close during a run whose prompt was compacted away keeps the summary", async () => {
    const summary = {
      role: "compactionSummary",
      summary: "user asked",
      tokensBefore: 1,
      timestamp: 1,
    } as AgentMessage;
    expect(
      findRunPromptIndex(
        [
          summary,
          assistantToolMsg("t1", "read", {}),
          toolResultMsg("t1", "read", "x"),
        ],
        0,
      ),
    ).toBe(0);

    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-summary" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Refactor the parser"));
    await host.emit("context", { type: "context", messages: branch() });
    const keptId = host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "p.ts" }, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "read", "P_CONTENTS", 1002));
    await host.emit("context", { type: "context", messages: branch() });
    // Pi compacts mid-run; the prompt survives only in the summary.
    await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
    });
    host.sm.appendCompaction(
      "SUMMARY_INSTR refactor the parser",
      keptId,
      1_000,
    );
    await host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    host.sm.appendMessage(
      assistantToolMsg("t2", "bash", { cmd: "bun test" }, { timestamp: 1003 }),
    );
    host.setIdle(false);
    await cairnCmd?.handler("close mid-run", host.ctx);
    host.sm.appendMessage(toolResultMsg("t2", "bash", "T2_OUT", 1004));
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    host.setIdle(true);
    expect(JSON.stringify(res?.messages ?? branch())).toContain(
      "SUMMARY_INSTR",
    );
  });

  test("R5-03: a misread run prompt falls back to the earliest candidate block", () => {
    const custom = (content: string) =>
      ({
        role: "custom",
        customType: "x",
        content,
        display: false,
        timestamp: 1,
      }) as AgentMessage;
    const summary = (role: "compactionSummary" | "branchSummary") =>
      ({
        role,
        summary: "SUMMARY",
        ...(role === "compactionSummary"
          ? { tokensBefore: 1 }
          : { fromId: "x" }),
        timestamp: 1,
      }) as AgentMessage;
    const a = (id: string) => assistantToolMsg(id, "read", {});
    const tr = (id: string) => toolResultMsg(id, "read", "x");
    // A prompt after a terminated run, then a custom follow-up: the prompt wins.
    expect(
      findRunPromptIndex(
        [
          userMsg("old"),
          a("t0"),
          tr("t0"),
          userMsg("P"),
          a("t1"),
          assistantTextMsg("partial"),
          custom("C"),
          a("t2"),
        ],
        3,
      ),
    ).toBe(3);
    // A compacted prompt's summary, then steering, then a custom follow-up: the summary.
    expect(
      findRunPromptIndex(
        [
          summary("compactionSummary"),
          a("t1"),
          tr("t1"),
          userMsg("steer"),
          a("t2"),
          assistantTextMsg("partial"),
          custom("C"),
          a("t3"),
        ],
        0,
      ),
    ).toBe(0);
    // A branch summary after a tool result, then the prompt: not steering.
    expect(
      findRunPromptIndex(
        [
          userMsg("old"),
          a("t0"),
          tr("t0"),
          summary("branchSummary"),
          userMsg("P"),
          a("t1"),
          assistantTextMsg("partial"),
          custom("C"),
          a("t2"),
        ],
        3,
      ),
    ).toBe(3);
  });

  test("R5-03: a close after the run finished but before Pi settles closes as idle", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-command-settling" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("SUBTASK_1"));
    host.setIdle(false);
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(
      assistantTextMsg("Subtask 1 done", { timestamp: 1001 }),
    );
    // `agent_end` has fired; Pi stays non-idle until `agent_settled` (and again from the
    // next `_startRun` before its prompt is appended). An RPC orchestrator closes here.
    await cairnCmd?.handler("close Task 1", host.ctx);
    expect(host.notifications.at(-1)?.type).toBe("info");
    host.setIdle(true);
    host.sm.appendMessage(userMsg("SUBTASK_2", 2000));
    const res = (await host.emit("context", {
      type: "context",
      messages: branch(),
    })) as { messages?: AgentMessage[] } | undefined;
    const sent = JSON.stringify(res?.messages);
    expect(sent).toContain("] Task 1 (ref:");
    expect(sent).toContain("SUBTASK_2");
    expect(sent).not.toContain("SUBTASK_1");
  });

  test("R5-03: a reply carrying tool calls is never a finished run, whatever its stop reason", async () => {
    const { sm, manager } = setup();
    sm.appendMessage(userMsg("earlier"));
    sm.appendMessage(assistantTextMsg("earlier answer"));
    sm.appendMessage(userMsg("RUN_PROMPT", 2000));
    // An OpenAI-compatible server can send `stop` (or Anthropic `length`) with tool calls.
    sm.appendMessage(
      assistantToolMsg(
        "tc_len",
        "read",
        { path: "a.ts" },
        { stopReason: "length" },
      ),
    );
    const closed = await manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "earlier",
      model: MODEL,
      agentIdle: false,
    });
    // The next task starts at the run's prompt, keeping the call with its coming result.
    expect(closed.prunedMessageCount).toBe(2);

    const model = setup();
    model.sm.appendMessage(userMsg("first"));
    model.sm.appendMessage(assistantTextMsg("ok"));
    model.sm.appendMessage(userMsg("second"));
    model.sm.appendMessage(
      assistantToolMsg("c1", "cairn_close_task", {}, { stopReason: "stop" }),
    );
    const inside = await model.manager.closeAndAdvanceTask({
      outcome: "completed",
      stubLine: "s",
      actor: "model_autonomous",
      model: MODEL,
    });
    expect(inside.prunedMessageCount).toBe(2);
  });

  test("R5-03: a reply Pi will retry (length, silent overflow) is not a finished run", async () => {
    const close = async (reply: ReturnType<typeof assistantTextMsg>) => {
      const { sm, manager } = setup();
      sm.appendMessage(userMsg("earlier"));
      sm.appendMessage(assistantTextMsg("earlier answer"));
      sm.appendMessage(userMsg("RUN_PROMPT", 2000));
      sm.appendMessage(reply);
      return manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "earlier",
        model: { ...MODEL, contextWindow: 1_000 },
        agentIdle: false,
      });
    };
    // A truncated reply Pi may retry keeps the run's prompt in view.
    const truncated = await close(
      assistantTextMsg("partial", { stopReason: "length" }),
    );
    expect(truncated.prunedMessageCount).toBe(2);
    // A `stop` reply whose input exceeded the window (silent overflow) as well.
    const overflowed = assistantTextMsg("answer", { stopReason: "stop" });
    const silent = await close({
      ...overflowed,
      usage: { ...overflowed.usage, input: 1_200 },
    });
    expect(silent.prunedMessageCount).toBe(2);
    // A plain final reply closes as idle: everything is archived.
    const done = await close(
      assistantTextMsg("answer", { stopReason: "stop" }),
    );
    expect(done.prunedMessageCount).toBe(4);
  });
});

// Pi's run start as the extension observes it (`before_agent_start` .. `agent_settled`)
// decides whether a mid-run `/cairn close` is refused (decision K), instead of reading the
// run's prompt off the branch.
describe("mid-run close with an observed run start", () => {
  const REFUSAL =
    "cairn error: A run that may have started the current task is still in progress; close or abandon it once the run finishes (Esc, or the RPC `abort` command, stops the run).";

  async function startHost(cwd: string) {
    const host = createMockPiHost({ cwd });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairn = async (args: string) => {
      await host.commands.get("cairn")?.handler(args, host.ctx);
      return host.notifications.at(-1);
    };
    await cairn("plan Sprint plan");
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    const context = async () => {
      const res = (await host.emit("context", {
        type: "context",
        messages: branch(),
      })) as { messages?: AgentMessage[] } | undefined;
      return JSON.stringify(res?.messages ?? branch());
    };
    // Pi emits `before_agent_start` before it appends the run's starting messages, and
    // reports the agent busy until `agent_settled`.
    const startRun = async (
      trigger:
        | { readonly messageType: "user"; readonly prompt: string }
        | { readonly messageType: "custom"; readonly message: AgentMessage },
    ) => {
      await host.emit("before_agent_start", {
        type: "before_agent_start",
        systemPrompt: "Pi system prompt",
        systemPromptOptions: {},
        ...trigger,
      });
      host.setIdle(false);
    };
    const settleRun = async () => {
      host.setIdle(true);
      await host.emit("agent_settled", {
        type: "agent_settled",
        aborted: false,
      });
    };
    return { host, cairn, context, startRun, settleRun };
  }

  test("a run started after a `terminate: true` tool result is not taken for the task's opening run", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-terminate",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT deploy it" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
    await context();
    // A tool returning `terminate: true` ends the run on its tool result; the task stays open.
    host.sm.appendMessage(
      assistantToolMsg("t1", "deploy", {}, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "deploy", "DEPLOY_OUTPUT", 1002));
    await settleRun();

    await startRun({
      messageType: "user",
      prompt: "SECOND_PROMPT check the logs",
    });
    host.sm.appendMessage(userMsg("SECOND_PROMPT check the logs", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t2", "read", { path: "log" }, { timestamp: 3001 }),
    );
    // The open task began with the first run, so a close during the second one goes ahead.
    expect(await cairn("close Deployed")).toMatchObject({ type: "info" });
    // The second run now opened the active task: closing again during it is refused.
    expect(await cairn("close again")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t2", "read", "LOG_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Deployed (ref:");
    expect(sent).toContain("SECOND_PROMPT");
    expect(sent).toContain("LOG_CONTENTS");
    expect(sent).not.toContain("FIRST_PROMPT");
    expect(sent).not.toContain("DEPLOY_OUTPUT");
    expect(sent).not.toContain("] again (ref:");
  });

  test("a run started by an extension's custom message is not taken for the task's opening run", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-custom",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT build it" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT build it"));
    await context();
    host.sm.appendMessage(
      assistantTextMsg("FIRST_ANSWER", { timestamp: 1001 }),
    );
    await settleRun();

    // `pi.sendMessage(..., { triggerTurn: true })` while idle starts a run.
    const trigger = {
      role: "custom",
      customType: "reminder-extension",
      content: "CUSTOM_TRIGGER run the linter",
      display: true,
      timestamp: 3000,
    } as AgentMessage;
    await startRun({ messageType: "custom", message: trigger });
    // Pi stores it as a `custom_message` entry when the run appends it.
    host.sm.appendCustomMessageEntry(
      "reminder-extension",
      "CUSTOM_TRIGGER run the linter",
      true,
    );
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t2", "bash", { cmd: "lint" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Built")).toMatchObject({ type: "info" });
    expect(await cairn("abandon again")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t2", "bash", "LINT_OUTPUT", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Built (ref:");
    expect(sent).toContain("CUSTOM_TRIGGER");
    expect(sent).toContain("LINT_OUTPUT");
    expect(sent).not.toContain("FIRST_PROMPT");
    expect(sent).not.toContain("FIRST_ANSWER");
  });

  test("closes are still refused while the observed run that opened the task runs", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-opening",
    );
    await startRun({ messageType: "user", prompt: "EARLIER" });
    host.sm.appendMessage(userMsg("EARLIER"));
    host.sm.appendMessage(assistantTextMsg("EARLIER_ANSWER"));
    await settleRun();
    expect((await cairn("close Earlier done"))?.type).toBe("info");

    // The next run's prompt opens the active task (the idle close put its start here).
    await startRun({ messageType: "user", prompt: "OPENING_PROMPT" });
    host.sm.appendMessage(userMsg("OPENING_PROMPT", 3000));
    expect(await cairn("close too early")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "a.ts" }, { timestamp: 3001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "read", "A_CONTENTS", 3002));
    // After a tool result, a run that opened the task with its prompt is refused too.
    host.sm.appendMessage(userMsg("steering note", 3003));
    host.sm.appendMessage(
      assistantToolMsg("t2", "read", { path: "b.ts" }, { timestamp: 3004 }),
    );
    expect(await cairn("abandon too early")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    const running = await context();
    expect(running).toContain("OPENING_PROMPT");
    expect(running).not.toContain("too early (ref:");

    // Once idle, a close archives the run as before.
    host.sm.appendMessage(toolResultMsg("t2", "read", "B_CONTENTS", 3005));
    host.sm.appendMessage(assistantTextMsg("All done", { timestamp: 3006 }));
    await settleRun();
    expect((await cairn("close Opening done"))?.type).toBe("info");
    host.sm.appendMessage(userMsg("Next", 4000));
    const after = await context();
    expect(after).toContain("] Opening done (ref:");
    expect(after).not.toContain("OPENING_PROMPT");
  });

  test("a follow-up delivered in the run that opened the task can be closed into the next task", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-followup",
    );
    await startRun({ messageType: "user", prompt: "EARLIER" });
    host.sm.appendMessage(userMsg("EARLIER"));
    host.sm.appendMessage(assistantTextMsg("EARLIER_ANSWER"));
    await settleRun();
    expect(await cairn("close Earlier done")).toMatchObject({ type: "info" });

    // The run's prompt opens the active task; its reply ends a turn, and Pi then delivers
    // a queued follow-up inside the same run (no new `before_agent_start`).
    await startRun({ messageType: "user", prompt: "OPENING_PROMPT" });
    host.sm.appendMessage(userMsg("OPENING_PROMPT", 3000));
    await context();
    host.sm.appendMessage(
      assistantTextMsg("OPENING_ANSWER", { timestamp: 3001 }),
    );
    host.sm.appendMessage(userMsg("FOLLOW_UP now lint it", 3002));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "bash", { cmd: "lint" }, { timestamp: 3003 }),
    );
    expect(await cairn("close Opening")).toMatchObject({
      type: "info",
    });
    // The follow-up now opened the active task: closing again in this run is refused.
    expect(await cairn("close again")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t1", "bash", "LINT_OUTPUT", 3004));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Opening (ref:");
    expect(sent).toContain("FOLLOW_UP");
    expect(sent).toContain("LINT_OUTPUT");
    expect(sent).not.toContain("OPENING_PROMPT");
    expect(sent).not.toContain("OPENING_ANSWER");
  });

  test("a human close after a model close in the same run reads the run as before", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-model-close",
    );
    await startRun({ messageType: "user", prompt: "RUN_PROMPT" });
    host.sm.appendMessage(userMsg("RUN_PROMPT fix the bug"));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "a.ts" }, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "read", "A_CONTENTS", 1002));
    await context();
    // The model closes the task mid-run; the next task starts at its in-flight call.
    host.sm.appendMessage(
      assistantToolMsg(
        "tc-1",
        "cairn_close_task",
        { stubLine: "Bug found" },
        { timestamp: 1003 },
      ),
    );
    await execTool(
      host.tools,
      "cairn_close_task",
      { stubLine: "Bug found" },
      host.ctx,
    );
    host.sm.appendMessage(
      toolResultMsg("tc-1", "cairn_close_task", "closed", 1004),
    );
    host.sm.appendMessage(
      assistantTextMsg("MODEL_CLOSED_REPLY", { timestamp: 1005 }),
    );
    host.sm.appendMessage(userMsg("FOLLOW_UP now add a test", 1006));
    await context();
    host.sm.appendMessage(
      assistantToolMsg(
        "t2",
        "edit",
        { path: "a.test.ts" },
        { timestamp: 1007 },
      ),
    );
    expect(await cairn("close Bug fixed")).toMatchObject({ type: "info" });
    host.sm.appendMessage(toolResultMsg("t2", "edit", "EDITED", 1008));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Bug found (ref:");
    expect(sent).toContain("] Bug fixed (ref:");
    expect(sent).toContain("FOLLOW_UP");
    expect(sent).not.toContain("MODEL_CLOSED_REPLY");
    expect(sent).not.toContain("A_CONTENTS");
  });

  test("a human abandon later in a run in which the model closed a task goes ahead", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-model-close-abandon",
    );
    await startRun({
      messageType: "user",
      prompt: "PROMPT audit auth then db",
    });
    host.sm.appendMessage(userMsg("PROMPT audit auth then db", 1000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("r1", "read", { path: "auth.ts" }, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("r1", "read", "AUTH", 1002));
    await context();
    host.sm.appendMessage(
      assistantToolMsg(
        "c1",
        "cairn_close_task",
        { stubLine: "auth audited" },
        { timestamp: 1003 },
      ),
    );
    await execTool(
      host.tools,
      "cairn_close_task",
      { stubLine: "auth audited" },
      host.ctx,
    );
    host.sm.appendMessage(
      toolResultMsg("c1", "cairn_close_task", "closed", 1004),
    );
    await context();
    host.sm.appendMessage(
      assistantToolMsg("r2", "read", { path: "db.ts" }, { timestamp: 1005 }),
    );
    host.sm.appendMessage(toolResultMsg("r2", "read", "DB_CONTENTS", 1006));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("r3", "bash", { cmd: "bun test" }, { timestamp: 1007 }),
    );
    // The model's close opened the active task mid-run; the human abandons it, keeping
    // the in-flight call for the next task, as before run starts were observed.
    const abandoned = await cairn("abandon wrong approach");
    expect(abandoned).toMatchObject({ type: "info" });
    expect(abandoned?.msg).toContain("Task abandoned");
    host.sm.appendMessage(toolResultMsg("r3", "bash", "TEST_OUTPUT", 1008));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] auth audited (ref:");
    expect(sent).toContain("] wrong approach (ref:");
    expect(sent).toContain("TEST_OUTPUT");
    expect(sent).not.toContain("DB_CONTENTS");
  });

  test("a close after Pi starts a run but before it appends the prompt", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-unappended",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT deploy it" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "deploy", {}, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "deploy", "DEPLOY_OUTPUT", 1002));
    await settleRun();

    // The task began before this run: the close goes ahead, the next task starts at the run.
    await startRun({ messageType: "user", prompt: "SECOND_PROMPT" });
    expect(await cairn("close Deployed")).toMatchObject({ type: "info" });
    // The run now starts the (still empty) active task: closing again is refused.
    expect(await cairn("close nothing yet")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(userMsg("SECOND_PROMPT check the logs", 3000));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Deployed (ref:");
    expect(sent).toContain("SECOND_PROMPT");
    expect(sent).not.toContain("DEPLOY_OUTPUT");
    expect(sent).not.toContain("] nothing yet (ref:");
  });

  // Pi appends `!cmd` output and a custom message sent without `triggerTurn` at once while
  // idle, before the next run's `before_agent_start`: they stay with the prompt they precede.
  const idleBash = (output: string, excludeFromContext = false) =>
    ({
      role: "bashExecution",
      command: "git diff",
      output,
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 2500,
      ...(excludeFromContext ? { excludeFromContext } : {}),
    }) as Parameters<SessionManager["appendMessage"]>[0];

  test("idle `!cmd` output before a later run's prompt stays in view with it", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-idle-bash",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    host.sm.appendMessage(idleBash("BASHOUT diff --git a/x"));
    await startRun({ messageType: "user", prompt: "REVIEW_PROMPT" });
    host.sm.appendMessage(userMsg("REVIEW_PROMPT review this diff", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "x" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Written")).toMatchObject({ type: "info" });
    host.sm.appendMessage(toolResultMsg("t1", "read", "X_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Written (ref:");
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("REVIEW_PROMPT");
    expect(sent).not.toContain("FIRST_ANSWER");
  });

  test("a run opening the task with idle `!cmd` output before its prompt is refused", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-idle-bash-opening",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    expect(await cairn("close Written")).toMatchObject({ type: "info" });
    host.sm.appendMessage(idleBash("BASHOUT diff --git a/x"));
    await startRun({ messageType: "user", prompt: "REVIEW_PROMPT" });
    // Before the prompt is appended, and after.
    expect(await cairn("close only the diff")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(userMsg("REVIEW_PROMPT review this diff", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "x" }, { timestamp: 3001 }),
    );
    expect(await cairn("close only the diff")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t1", "read", "X_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("REVIEW_PROMPT");
    expect(sent).not.toContain("] only the diff (ref:");
  });

  test("a run opening the task with an idle custom message before its prompt is refused", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-idle-custom-opening",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    expect(await cairn("close Written")).toMatchObject({ type: "info" });
    // `pi.sendMessage(...)` without `triggerTurn` while idle is appended at once.
    host.sm.appendCustomMessageEntry(
      "context-extension",
      "CUSTOM_NOTE the CI is red",
      true,
    );
    await startRun({ messageType: "user", prompt: "FIX_PROMPT" });
    host.sm.appendMessage(userMsg("FIX_PROMPT fix the CI", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "ci.yml" }, { timestamp: 3001 }),
    );
    expect(await cairn("close only the note")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t1", "read", "CI_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("CUSTOM_NOTE");
    expect(sent).toContain("FIX_PROMPT");
    expect(sent).not.toContain("] only the note (ref:");
  });

  test("idle `!cmd` output after a `terminate: true` tool result stays with the next run", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-terminate-bash",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT deploy it" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "deploy", {}, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "deploy", "DEPLOY_OUTPUT", 1002));
    await settleRun();
    host.sm.appendMessage(idleBash("BASHOUT tail of the log"));
    await startRun({ messageType: "user", prompt: "SECOND_PROMPT" });
    host.sm.appendMessage(userMsg("SECOND_PROMPT check the logs", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t2", "read", { path: "log" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Deployed")).toMatchObject({ type: "info" });
    host.sm.appendMessage(toolResultMsg("t2", "read", "LOG_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Deployed (ref:");
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("SECOND_PROMPT");
    expect(sent).not.toContain("DEPLOY_OUTPUT");
  });

  test("idle `!cmd` output before a `!!cmd` stays with the later run's prompt", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-excluded-bash",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    // `!cmd` output in context, then `!!cmd` output kept out of it.
    host.sm.appendMessage(idleBash("BASHOUT diff --git a/x"));
    host.sm.appendMessage(idleBash("EXCLUDED_OUT", true));
    await startRun({ messageType: "user", prompt: "REVIEW_PROMPT" });
    host.sm.appendMessage(userMsg("REVIEW_PROMPT review this diff", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "x" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Written")).toMatchObject({ type: "info" });
    host.sm.appendMessage(toolResultMsg("t1", "read", "X_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Written (ref:");
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("REVIEW_PROMPT");
    expect(sent).not.toContain("FIRST_ANSWER");
  });

  test("a run opening the task with `!cmd` and `!!cmd` output before its prompt is refused", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-excluded-bash-opening",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    expect(await cairn("close Written")).toMatchObject({ type: "info" });
    host.sm.appendMessage(idleBash("BASHOUT diff --git a/x"));
    host.sm.appendMessage(idleBash("EXCLUDED_OUT", true));
    await startRun({ messageType: "user", prompt: "REVIEW_PROMPT" });
    host.sm.appendMessage(userMsg("REVIEW_PROMPT review this diff", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "x" }, { timestamp: 3001 }),
    );
    expect(await cairn("close only the diff")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t1", "read", "X_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("REVIEW_PROMPT");
    expect(sent).not.toContain("] only the diff (ref:");
  });

  test("a run after a `/compact` that kept only idle `!cmd` output is taken to open the task, as before", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-compact-bash",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    await context();
    host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await settleRun();
    const bashId = host.sm.appendMessage(idleBash("BASHOUT huge log"));
    // `/compact` cuts at the big `!cmd` output: the summary and that output stay.
    await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "manual",
    });
    host.sm.appendCompaction("SUMMARY_TEXT of the task so far", bashId, 1_000);
    await host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
    await startRun({ messageType: "user", prompt: "NEXT_PROMPT" });
    host.sm.appendMessage(userMsg("NEXT_PROMPT read the log", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "log" }, { timestamp: 3001 }),
    );
    // After the compaction the task starts at its summary, and the branch cannot tell a
    // task that began before this run from one this run opens (`/cairn close` just before
    // the `/compact`), so the close is refused, as before run starts were observed.
    expect(await cairn("close Written")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t1", "read", "LOG_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("SUMMARY_TEXT");
    expect(sent).toContain("BASHOUT");
    expect(sent).toContain("NEXT_PROMPT");
    expect(sent).not.toContain("] Written (ref:");
  });

  test("a user message just before a later run's start is not pulled into it", async () => {
    // A steer left after the last tool result of a run (not reachable in Pi 1.10, which
    // delivers steering inside the run) belongs to that run, not to the next one.
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-trailing-steer",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t0", "read", { path: "a" }, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t0", "read", "A_CONTENTS", 1002));
    host.sm.appendMessage(userMsg("STEER_NOTE also b", 1003));
    await settleRun();
    await startRun({ messageType: "user", prompt: "SECOND_PROMPT" });
    host.sm.appendMessage(userMsg("SECOND_PROMPT next", 3000));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "b" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Deployed")).toMatchObject({ type: "info" });
    host.sm.appendMessage(toolResultMsg("t1", "read", "B_CONTENTS", 3002));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("] Deployed (ref:");
    expect(sent).toContain("SECOND_PROMPT");
    expect(sent).not.toContain("STEER_NOTE");
    expect(sent).not.toContain("A_CONTENTS");
  });

  // A `/compact` right after an idle close leaves the task starting at the summary.
  const idleCloseThenCompact = async (
    h: Awaited<ReturnType<typeof startHost>>,
    keepBash: boolean,
  ) => {
    await h.startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
    h.host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
    await h.context();
    h.host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
    await h.settleRun();
    expect(await h.cairn("close Written")).toMatchObject({ type: "info" });
    const bashId = keepBash
      ? h.host.sm.appendMessage(idleBash("BASHOUT build log"))
      : null;
    await h.host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "manual",
    });
    h.host.sm.appendCompaction("SUMMARY_TEXT", bashId, 1_000);
    await h.host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
  };

  for (const keepBash of [false, true]) {
    test(`a run opening the task after an idle close and a \`/compact\`${keepBash ? " keeping idle `!cmd` output" : ""} is refused`, async () => {
      const h = await startHost(
        `/tmp/pi-cairn-runstart-close-compact-${keepBash}`,
      );
      await idleCloseThenCompact(h, keepBash);
      await h.startRun({ messageType: "user", prompt: "NEXT_PROMPT" });
      h.host.sm.appendMessage(userMsg("NEXT_PROMPT start over", 3000));
      await h.context();
      h.host.sm.appendMessage(
        assistantToolMsg("t1", "read", { path: "a" }, { timestamp: 3001 }),
      );
      expect(await h.cairn("close too early")).toEqual({
        msg: REFUSAL,
        type: "error",
      });
      h.host.sm.appendMessage(toolResultMsg("t1", "read", "A_CONTENTS", 3002));
      const sent = await h.context();
      await h.settleRun();
      expect(sent).toContain("NEXT_PROMPT");
      expect(sent).not.toContain("] too early (ref:");
    });
  }

  for (const withCustom of [false, true]) {
    test(`a run opening the task with ${withCustom ? "a custom message and " : ""}\`!!cmd\` output held while it starts is refused`, async () => {
      const { host, cairn, context, startRun, settleRun } = await startHost(
        `/tmp/pi-cairn-runstart-held-excluded-${withCustom}`,
      );
      await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
      host.sm.appendMessage(userMsg("FIRST_PROMPT write it"));
      host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
      await settleRun();
      expect(await cairn("close Written")).toMatchObject({ type: "info" });
      await startRun({ messageType: "user", prompt: "NEXT_PROMPT" });
      // Pi flushes what it held while the run started before the prompt.
      if (withCustom) {
        host.sm.appendCustomMessageEntry("x", "CUSTOM_NOTE held", true);
      }
      host.sm.appendMessage(idleBash("EXCLUDED_OUT", true));
      host.sm.appendMessage(userMsg("NEXT_PROMPT start over", 3000));
      await context();
      host.sm.appendMessage(
        assistantToolMsg("t1", "read", { path: "a" }, { timestamp: 3001 }),
      );
      expect(await cairn("close too early")).toEqual({
        msg: REFUSAL,
        type: "error",
      });
      host.sm.appendMessage(toolResultMsg("t1", "read", "A_CONTENTS", 3002));
      const sent = await context();
      await settleRun();
      expect(sent).toContain("NEXT_PROMPT");
      expect(sent).not.toContain("] too early (ref:");
    });
  }

  // After a compaction the task starts at its summary, so the branch cannot tell whether a
  // run with no fresh prompt opened the task: such a close is refused, as before.
  for (const kind of ["custom", "terminate"] as const) {
    test(`a ${kind === "custom" ? "custom-triggered run" : "run after a `terminate: true` result"} following an idle close and a \`/compact\` that kept the closed run is refused`, async () => {
      const { host, cairn, context, startRun, settleRun } = await startHost(
        `/tmp/pi-cairn-runstart-compact-kept-${kind}`,
      );
      await startRun({ messageType: "user", prompt: "FIRST_PROMPT" });
      const keptId = host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
      await context();
      if (kind === "custom") {
        host.sm.appendMessage(assistantTextMsg("FIRST_ANSWER"));
      } else {
        host.sm.appendMessage(
          assistantToolMsg("t0", "deploy", {}, { timestamp: 1001 }),
        );
        host.sm.appendMessage(
          toolResultMsg("t0", "deploy", "DEPLOY_OUTPUT", 1002),
        );
      }
      await settleRun();
      expect(await cairn("close Deployed")).toMatchObject({ type: "info" });
      await host.emit("session_before_compact", {
        type: "session_before_compact",
        reason: "manual",
      });
      host.sm.appendCompaction("SUMMARY_TEXT", keptId, 1_000);
      await host.emit("session_compact", {
        type: "session_compact",
        fromExtension: false,
        reason: "manual",
        willRetry: false,
      });
      if (kind === "custom") {
        const trigger = {
          role: "custom",
          customType: "x",
          content: "CUSTOM_TRIGGER run the linter",
          display: true,
          timestamp: 3000,
        } as AgentMessage;
        await startRun({ messageType: "custom", message: trigger });
        host.sm.appendCustomMessageEntry(
          "x",
          "CUSTOM_TRIGGER run the linter",
          true,
        );
      } else {
        await startRun({ messageType: "user", prompt: "NEXT_PROMPT" });
        host.sm.appendMessage(userMsg("NEXT_PROMPT check the logs", 3000));
      }
      await context();
      host.sm.appendMessage(
        assistantToolMsg("t1", "read", { path: "a" }, { timestamp: 3001 }),
      );
      expect(await cairn("close too early")).toEqual({
        msg: REFUSAL,
        type: "error",
      });
      host.sm.appendMessage(toolResultMsg("t1", "read", "A_CONTENTS", 3002));
      const sent = await context();
      await settleRun();
      expect(sent).toContain("SUMMARY_TEXT");
      expect(sent).toContain("FIRST_PROMPT");
      expect(sent).not.toContain("] too early (ref:");
    });
  }

  test("without an observed run start the branch is read as before", async () => {
    // Unobserved (e.g. the extension loaded mid-run): the terminate case is still refused.
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-fallback",
    );
    await startRun({ messageType: "user", prompt: "FIRST_PROMPT deploy it" });
    host.sm.appendMessage(userMsg("FIRST_PROMPT deploy it"));
    await context();
    host.sm.appendMessage(
      assistantToolMsg("t1", "deploy", {}, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "deploy", "DEPLOY_OUTPUT", 1002));
    await settleRun();
    host.setIdle(false);
    host.sm.appendMessage(userMsg("SECOND_PROMPT check the logs", 3000));
    host.sm.appendMessage(
      assistantToolMsg("t2", "read", { path: "log" }, { timestamp: 3001 }),
    );
    expect(await cairn("close Deployed")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.setIdle(true);
  });

  test("a compaction during the observed run falls back to reading the branch", async () => {
    const { host, cairn, context, startRun, settleRun } = await startHost(
      "/tmp/pi-cairn-runstart-compacted",
    );
    await startRun({ messageType: "user", prompt: "Refactor the parser" });
    host.sm.appendMessage(userMsg("Refactor the parser"));
    await context();
    const keptId = host.sm.appendMessage(
      assistantToolMsg("t1", "read", { path: "p.ts" }, { timestamp: 1001 }),
    );
    host.sm.appendMessage(toolResultMsg("t1", "read", "P_CONTENTS", 1002));
    await context();
    // Pi compacts mid-run; the prompt survives only in the summary.
    await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
    });
    host.sm.appendCompaction(
      "SUMMARY_INSTR refactor the parser",
      keptId,
      1_000,
    );
    await host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "threshold",
      willRetry: false,
    });
    host.sm.appendMessage(
      assistantToolMsg("t2", "bash", { cmd: "bun test" }, { timestamp: 1003 }),
    );
    expect(await cairn("close mid-run")).toEqual({
      msg: REFUSAL,
      type: "error",
    });
    host.sm.appendMessage(toolResultMsg("t2", "bash", "T2_OUT", 1004));
    const sent = await context();
    await settleRun();
    expect(sent).toContain("SUMMARY_INSTR");
  });
});

describe("locateObservedRunStart", () => {
  const bash = {
    role: "bashExecution",
    command: "bun test",
    output: "3 failing",
    exitCode: 1,
    cancelled: false,
    truncated: false,
    timestamp: 1,
  } as Parameters<SessionManager["appendMessage"]>[0];
  // Pi's prompt-and-loadout update message; the `context` hook never sees it.
  const systemUpdate = {
    role: "system",
    content: "",
    timestamp: 1,
  } as unknown as Parameters<SessionManager["appendMessage"]>[0];
  const visible = (sm: SessionManager) =>
    sm.buildSessionProjection().messages.filter((m) => m.role !== "system");

  test("places the run after its start entry, counting only messages the context hook sees", () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-locate-run");
    expect(locateObservedRunStart(sm, { afterEntryId: null })).toBe(0);
    sm.appendMessage(userMsg("old"));
    const edited = sm.appendMessage(assistantTextMsg("old answer"));
    sm.appendContextEdit(edited, null);
    const leaf = sm.getLeafId();
    // Nothing appended by the run yet: the run starts at the end.
    expect(locateObservedRunStart(sm, { afterEntryId: leaf })).toBe(
      visible(sm).length,
    );
    sm.appendCustomEntry("cairn:cursor", {});
    sm.appendMessage(systemUpdate);
    // `!cmd` output Pi held while the run started lands before the prompt, in the run.
    sm.appendMessage(bash);
    sm.appendMessage(userMsg("RUN_PROMPT"));
    const messages = visible(sm);
    const at = locateObservedRunStart(sm, { afterEntryId: leaf });
    expect(at).toBe(1);
    expect(messages[at ?? -1]?.role).toBe("bashExecution");
    expect(messages[(at ?? -1) + 1]).toMatchObject({ role: "user" });
    expect(locateObservedRunStart(sm, { afterEntryId: null })).toBe(0);
  });

  test("cannot place a run whose entry left the branch or that a compaction rewrote", () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-locate-run-gone");
    expect(locateObservedRunStart(sm, { afterEntryId: "missing" })).toBe(
      undefined,
    );
    const kept = sm.appendMessage(userMsg("PRE_RUN"));
    sm.appendMessage(assistantTextMsg("pre-run answer"));
    const leaf = sm.getLeafId();
    sm.appendMessage(userMsg("RUN_PROMPT"));
    expect(locateObservedRunStart(sm, { afterEntryId: leaf })).toBe(2);
    // A compaction during the run keeping pre-run messages: its summary leads the list
    // ahead of them, so no index marks where the run began.
    sm.appendCompaction("SUMMARY", kept, 1_000);
    expect(visible(sm).map((m) => m.role)).toEqual([
      "compactionSummary",
      "user",
      "assistant",
      "user",
    ]);
    expect(locateObservedRunStart(sm, { afterEntryId: leaf })).toBe(undefined);
    // A run that started after the compaction is placed as usual.
    const afterCompaction = sm.getLeafId();
    sm.appendMessage(userMsg("NEXT_PROMPT"));
    expect(locateObservedRunStart(sm, { afterEntryId: afterCompaction })).toBe(
      4,
    );
  });
});
