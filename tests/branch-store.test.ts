import { describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  asEventId,
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  DEFAULT_BUDGET_CONFIG,
} from "@sayedhfatimi/cairn/core";
import { PiBranchSessionStore } from "../src/branch-store.js";

function makeSessionOpened(sessionId: string): CanonicalEvent {
  return {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    eventId: asEventId("ev-1"),
    type: "SessionOpened",
    seq: 1,
    timestamp: 1_000,
    sessionId: asSessionId(sessionId),
    approvalMode: "strict",
    coldCacheMode: "advisory",
    budget: DEFAULT_BUDGET_CONFIG,
  };
}

describe("PiBranchSessionStore", () => {
  test("appends, loads, enforces optimistic concurrency, persists cursors, and resets append-only", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-test");
    const store = new PiBranchSessionStore(
      () => sm,
      (customType, data) => {
        sm.appendCustomEntry(customType, data);
      },
    );

    const sessionId = store.resolveActiveCairnSessionId();
    expect(await store.exists(sessionId)).toBe(false);
    expect(await store.loadEvents(sessionId)).toEqual([]);

    const e1 = makeSessionOpened(sessionId);
    await store.appendEvents(sessionId, 0, [e1]);

    expect(await store.exists(sessionId)).toBe(true);
    expect(await store.loadEvents(sessionId)).toHaveLength(1);

    await expect(store.appendEvents(sessionId, 0, [e1])).rejects.toThrow(
      ConcurrencyConflictError,
    );

    await store.saveCursor(sessionId, {
      activeTaskStartIndex: 4,
      syncedMessageCount: 4,
      lastObservedMessageCount: 4,
      pendingBoundaryAdvance: false,
      acknowledgeNextColdCache: false,
      lastModelId: "anthropic/claude-sonnet-5-5",
    });
    const cursor = await store.loadCursor();
    expect(cursor.activeTaskStartIndex).toBe(4);
    expect(cursor.lastModelId).toBe("anthropic/claude-sonnet-5-5");

    await store.reset(2_000);
    expect(await store.exists(sessionId)).toBe(false);
    expect(await store.loadEvents(sessionId)).toEqual([]);
    expect((await store.loadCursor()).activeTaskStartIndex).toBe(0);
  });

  test("isolates cairn state across Pi /tree branches cleanly", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-branch-test");
    const store = new PiBranchSessionStore(
      () => sm,
      (customType, data) => {
        sm.appendCustomEntry(customType, data);
      },
    );

    const sessionId = store.resolveActiveCairnSessionId();
    await store.appendEvents(sessionId, 0, [makeSessionOpened(sessionId)]);
    const commonLeaf = sm.getLeafId();
    expect(commonLeaf).not.toBeNull();

    // Branch A adds a cursor advance to index 6
    await store.saveCursor(sessionId, {
      activeTaskStartIndex: 6,
      syncedMessageCount: 6,
      lastObservedMessageCount: 6,
      pendingBoundaryAdvance: false,
      acknowledgeNextColdCache: false,
    });
    expect((await store.loadCursor()).activeTaskStartIndex).toBe(6);

    // Navigate back to the common ancestor (Branch B)
    sm.branch(commonLeaf as string);
    expect((await store.loadCursor()).activeTaskStartIndex).toBe(0);
    expect(await store.loadEvents(sessionId)).toHaveLength(1);
  });
});
