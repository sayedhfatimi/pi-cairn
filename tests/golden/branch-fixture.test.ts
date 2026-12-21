import { afterEach, describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ManualClock } from "@sayedhfatimi/cairn/adapters/memory";
import { createStateSnapshot } from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  formatInspection,
  formatStatusBar,
  PiBranchSessionStore,
  PiCairnManager,
  type PiSessionManagerLike,
} from "../../src/index.js";
import {
  expectGolden,
  readFixture,
  stableJson,
  useDeterministicRuntime,
} from "./golden.js";

/**
 * A Pi session branch written by pi-cairn 0.6.0 (`pi-branch-v0.6.0.json`): an earlier cairn
 * session ended by `cairn:reset`, the main session's `cairn:event` / `cairn:cursor` entries
 * (with a Zone 4 nudge anchor), Pi transcript messages, and foreign/malformed entries that
 * must be skipped. It must fold, resume, inspect and project exactly as it did in 0.6.0.
 */
interface BranchFixture {
  readonly sessionId: string;
  readonly entries: SessionEntry[];
}

const FIXED_NOW = 1_797_900_000_000;
const MODEL = {
  provider: "anthropic",
  id: "claude-sonnet-5-5",
  contextWindow: 200_000,
};

let restoreRuntime: (() => void) | undefined;

afterEach(() => {
  restoreRuntime?.();
  restoreRuntime = undefined;
});

function loadBranchFixture(): BranchFixture {
  return JSON.parse(readFixture("pi-branch-v0.6.0.json")) as BranchFixture;
}

/** Minimal Pi SessionManager over a fixed entry list; appended entries join the branch. */
function fakeSessionManager(
  sessionId: string,
  entries: SessionEntry[],
): PiSessionManagerLike {
  return {
    getBranch: () => entries,
    getSessionId: () => sessionId,
    buildSessionProjection: () => ({
      messages: entries.flatMap((e) =>
        e.type === "message" ? [e.message as AgentMessage] : [],
      ),
    }),
  } as unknown as PiSessionManagerLike;
}

function appendTo(entries: SessionEntry[], appended: unknown[]) {
  return (customType: string, data?: unknown) => {
    appended.push({ customType, data });
    entries.push({
      type: "custom",
      customType,
      data,
      id: `appended-${appended.length}`,
      parentId: null,
      timestamp: "2026-12-21T00:00:00.000Z",
    } as unknown as SessionEntry);
  };
}

describe("golden: Pi branch written by pi-cairn 0.6.0", () => {
  test("folds, resumes, inspects and projects byte-identically", async () => {
    restoreRuntime = useDeterministicRuntime(FIXED_NOW);
    const fixture = loadBranchFixture();
    const entries = [...fixture.entries];
    const appended: unknown[] = [];
    const sm = fakeSessionManager(fixture.sessionId, entries);
    const append = appendTo(entries, appended);

    const store = new PiBranchSessionStore(() => sm, append);
    const sessionId = store.resolveActiveCairnSessionId();
    const events = await store.loadEvents(sessionId);
    const fold = {
      sessionId,
      hasActiveEvents: store.hasActiveEvents(),
      exists: await store.exists(sessionId),
      eventCount: events.length,
      eventTypes: events.map((e) => `${e.seq}:${e.type}`),
      afterSeq10: (await store.loadEvents(sessionId, { afterSeq: 10 })).length,
      cursor: await store.loadCursor(),
    };

    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: append,
      clock: new ManualClock(FIXED_NOW),
    });
    const { snapshot, cursor } = await manager.inspect(MODEL);
    expect(appended).toEqual([]);
    const session = await manager.getOrOpen(MODEL);
    const state = createStateSnapshot(session.state, 0);
    expect(appended).toEqual([]);

    const messages = sm
      .buildSessionProjection()
      .messages.filter((m) => m.role !== "system");
    const projected = await manager.projectContext({
      messages,
      systemPromptText: "Pi (golden)",
      model: MODEL,
      nowMs: FIXED_NOW,
    });

    expectGolden(
      "pi-branch-v0.6.0-loaded",
      stableJson({
        fold,
        snapshot,
        cursor,
        inspection: formatInspection(snapshot, cursor, { nowMs: FIXED_NOW }),
        statusBar: formatStatusBar(snapshot, cursor),
        effectiveControllerMode:
          await manager.getEffectiveControllerMode(MODEL),
        shouldCancelThresholdCompaction:
          await manager.shouldCancelThresholdCompaction(MODEL),
        state,
        projected,
        appendedByProjection: appended,
      }),
    );
  });

  test("stored cursors are sanitised exactly as in 0.6.0", async () => {
    const raws: unknown[] = [
      undefined,
      null,
      "string",
      [],
      {},
      {
        activeTaskStartIndex: 3,
        syncedMessageCount: 5,
        lastObservedMessageCount: 6,
        pendingBoundaryAdvance: true,
        acknowledgeNextColdCache: true,
        lastModelId: "openai/gpt-5",
        nudgedTaskId: "task-1",
        nudgedMsgIndex: 4,
        nudgedMessage: "nudge",
        extra: "dropped",
      },
      {
        activeTaskStartIndex: -1,
        syncedMessageCount: 2.5,
        lastObservedMessageCount: "7",
        pendingBoundaryAdvance: "true",
        acknowledgeNextColdCache: 1,
        lastModelId: 42,
        nudgedTaskId: "task-1",
        nudgedMsgIndex: 4,
      },
      { nudgedTaskId: "  ", nudgedMsgIndex: 0, nudgedMessage: "m" },
      { nudgedTaskId: "t", nudgedMsgIndex: 1.5, nudgedMessage: "m" },
      { nudgedTaskId: "t", nudgedMsgIndex: -1, nudgedMessage: "m" },
      { nudgedTaskId: "t", nudgedMsgIndex: 0, nudgedMessage: " \n " },
      {
        nudgedTaskId: "t",
        nudgedMsgIndex: 0,
        nudgedMessage: "m",
        lastModelId: "",
      },
      {
        activeTaskStartIndex: Number.NaN,
        syncedMessageCount: Number.POSITIVE_INFINITY,
        lastObservedMessageCount: 0,
      },
    ];
    const out: unknown[] = [];
    for (const raw of raws) {
      const entries = [
        {
          type: "custom",
          customType: CAIRN_CURSOR_ENTRY_TYPE,
          data: { sessionId: "s", cursor: raw },
          id: "c1",
          parentId: null,
          timestamp: "2026-12-21T00:00:00.000Z",
        } as unknown as SessionEntry,
      ];
      const store = new PiBranchSessionStore(
        () => fakeSessionManager("s", entries),
        () => undefined,
      );
      out.push({
        raw: raw === undefined ? "<undefined>" : raw,
        cursor: await store.loadCursor(),
      });
    }
    expectGolden("cursor-sanitise", stableJson(out));
  });

  test("host session ids are sanitised into cairn SessionIds exactly as in 0.6.0", async () => {
    const out: unknown[] = [];
    for (const rawId of ["plain-id", "  a/b/c  ", "", "   ", "/"]) {
      const entries: SessionEntry[] = [];
      const store = new PiBranchSessionStore(
        () => fakeSessionManager(rawId, entries),
        () => undefined,
      );
      out.push({ rawId, resolved: store.resolveActiveCairnSessionId() });
    }
    for (const storedId of ["x/y", " spaced ", "ok"]) {
      const entries = [
        {
          type: "custom",
          customType: "cairn:event",
          data: {
            sessionId: storedId,
            event: { seq: 1, type: "SessionOpened", eventId: "ev-1" },
          },
          id: "e1",
          parentId: null,
          timestamp: "2026-12-21T00:00:00.000Z",
        } as unknown as SessionEntry,
      ];
      const store = new PiBranchSessionStore(
        () => fakeSessionManager("host-id", entries),
        () => undefined,
      );
      out.push({ storedId, resolved: store.resolveActiveCairnSessionId() });
    }
    expectGolden("session-id-sanitise", stableJson(out));
  });
});
