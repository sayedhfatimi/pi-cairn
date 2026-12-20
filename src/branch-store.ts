import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  isValidStateSnapshot,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "@sayedhfatimi/cairn/core";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  CAIRN_EVENT_ENTRY_TYPE,
  CAIRN_RESET_ENTRY_TYPE,
  type CairnCursorEntryData,
  type CairnEventEntryData,
  type CairnResetEntryData,
  DEFAULT_PI_CURSOR,
  type PiSessionCursor,
} from "./types.js";

export type PiSessionManagerLike = ExtensionContext["sessionManager"];

export type AppendCustomEntryFn = <T = unknown>(
  customType: string,
  data?: T,
) => void;

/** Sanitizes host IDs so they never contain `/` (reserved by cairn ArchiveRef URI grammar). */
export function sanitizeCairnIdSegment(raw: string, fallback = "id"): string {
  const cleaned = raw.trim().replaceAll("/", "_");
  return cleaned.length > 0 ? cleaned : fallback;
}

interface BranchFoldResult {
  readonly cairnSessionId?: SessionId;
  readonly events: CanonicalEvent[];
  readonly cursor: PiSessionCursor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCustomEntry(
  entry: SessionEntry,
): entry is Extract<SessionEntry, { readonly type: "custom" }> {
  return entry.type === "custom";
}

function sanitizeCursor(raw: unknown): PiSessionCursor {
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_PI_CURSOR };
  }
  const activeTaskStartIndex =
    typeof raw.activeTaskStartIndex === "number" &&
    Number.isInteger(raw.activeTaskStartIndex) &&
    raw.activeTaskStartIndex >= 0
      ? raw.activeTaskStartIndex
      : 0;
  const syncedMessageCount =
    typeof raw.syncedMessageCount === "number" &&
    Number.isInteger(raw.syncedMessageCount) &&
    raw.syncedMessageCount >= 0
      ? raw.syncedMessageCount
      : 0;
  const lastObservedMessageCount =
    typeof raw.lastObservedMessageCount === "number" &&
    Number.isInteger(raw.lastObservedMessageCount) &&
    raw.lastObservedMessageCount >= 0
      ? raw.lastObservedMessageCount
      : 0;
  const hasValidNudgeAnchor =
    typeof raw.nudgedTaskId === "string" &&
    raw.nudgedTaskId.trim().length > 0 &&
    typeof raw.nudgedMsgIndex === "number" &&
    Number.isInteger(raw.nudgedMsgIndex) &&
    raw.nudgedMsgIndex >= 0 &&
    typeof raw.nudgedMessage === "string" &&
    raw.nudgedMessage.trim().length > 0;
  return {
    activeTaskStartIndex,
    syncedMessageCount,
    lastObservedMessageCount,
    pendingBoundaryAdvance: raw.pendingBoundaryAdvance === true,
    acknowledgeNextColdCache: raw.acknowledgeNextColdCache === true,
    ...(typeof raw.lastModelId === "string"
      ? { lastModelId: raw.lastModelId }
      : {}),
    ...(hasValidNudgeAnchor
      ? {
          nudgedTaskId: raw.nudgedTaskId as string,
          nudgedMsgIndex: raw.nudgedMsgIndex as number,
          nudgedMessage: raw.nudgedMessage as string,
        }
      : {}),
  };
}

function isValidStoredEvent(value: unknown): value is CanonicalEvent {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.seq === "number" &&
    Number.isInteger(value.seq) &&
    value.seq >= 1 &&
    typeof value.type === "string" &&
    value.type.length > 0 &&
    typeof value.eventId === "string" &&
    value.eventId.length > 0
  );
}

function foldBranchEntries(entries: readonly SessionEntry[]): BranchFoldResult {
  let cairnSessionId: SessionId | undefined;
  let events: CanonicalEvent[] = [];
  let cursor: PiSessionCursor = { ...DEFAULT_PI_CURSOR };

  for (const entry of entries) {
    if (!isCustomEntry(entry)) continue;
    if (entry.customType === CAIRN_RESET_ENTRY_TYPE) {
      cairnSessionId = undefined;
      events = [];
      cursor = { ...DEFAULT_PI_CURSOR };
      continue;
    }
    if (entry.customType === CAIRN_EVENT_ENTRY_TYPE) {
      if (!isPlainObject(entry.data)) continue;
      const data = entry.data as Partial<CairnEventEntryData>;
      if (
        typeof data.sessionId !== "string" ||
        data.sessionId.trim().length === 0 ||
        !isValidStoredEvent(data.event)
      ) {
        continue;
      }
      const entrySessionId = asSessionId(
        sanitizeCairnIdSegment(data.sessionId, "pi-session"),
      );
      if (cairnSessionId === undefined) {
        cairnSessionId = entrySessionId;
      } else if (entrySessionId !== cairnSessionId) {
        continue;
      }
      events.push(data.event);
      continue;
    }
    if (entry.customType === CAIRN_CURSOR_ENTRY_TYPE) {
      if (!isPlainObject(entry.data)) continue;
      const data = entry.data as Partial<CairnCursorEntryData>;
      if (data.cursor !== undefined) {
        cursor = sanitizeCursor(data.cursor);
      }
    }
  }

  return { cairnSessionId, events, cursor };
}

const MAX_IN_MEMORY_SNAPSHOTS = 32;

/**
 * Branch-native cairn SessionStore backed by Pi's append-only JSONL session tree
 * (`pi.appendEntry` + `ctx.sessionManager.getBranch()`), enhanced with a zero-disk-bloat
 * in-memory anchor-keyed snapshot cache for O(1 + delta) `ContextSession.resume()`.
 *
 * Because all durable cairn state lives on the active Pi session branch:
 * - `/resume`, `/reload`, `/fork`, `/clone`, and `/tree` inherit exact branch-local cairn state.
 * - Ephemeral (`--no-session`) sessions work seamlessly in memory without sidecar files.
 * - `/cairn reset` appends a `cairn:reset` marker while keeping Pi's transcript intact.
 */
export class PiBranchSessionStore implements SessionStore {
  private readonly getSessionManager: () => PiSessionManagerLike;
  private readonly appendEntry: AppendCustomEntryFn;
  private readonly snapshots = new Map<string, SessionStateSnapshot>();

  constructor(
    getSessionManager: () => PiSessionManagerLike,
    appendEntry: AppendCustomEntryFn,
  ) {
    this.getSessionManager = getSessionManager;
    this.appendEntry = appendEntry;
  }

  private snapshotKey(sessionId: SessionId, anchorEventId: string): string {
    return `${sessionId}::${anchorEventId}`;
  }

  private foldCurrentBranch(): BranchFoldResult {
    return foldBranchEntries(this.getSessionManager().getBranch());
  }

  /**
   * Resolves the canonical cairn SessionId for the active Pi branch.
   * On a forked branch that already has cairn events, preserves the inherited cairn SessionId
   * so existing `cairn://<session>/<task>` ArchiveRefs remain valid across `/fork` and `/clone`.
   */
  resolveActiveCairnSessionId(): SessionId {
    const folded = this.foldCurrentBranch();
    if (folded.cairnSessionId !== undefined) {
      return folded.cairnSessionId;
    }
    const rawId = this.getSessionManager().getSessionId() || "pi-session";
    return asSessionId(sanitizeCairnIdSegment(rawId, "pi-session"));
  }

  hasActiveEvents(): boolean {
    return this.foldCurrentBranch().events.length > 0;
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    const folded = this.foldCurrentBranch();
    if (folded.events.length === 0) return false;
    return (
      folded.cairnSessionId === undefined || folded.cairnSessionId === sessionId
    );
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    const folded = this.foldCurrentBranch();
    if (
      folded.cairnSessionId !== undefined &&
      folded.cairnSessionId !== sessionId
    ) {
      return [];
    }
    const afterSeq = options?.afterSeq;
    if (afterSeq !== undefined) {
      return folded.events.filter((e) => e.seq > afterSeq);
    }
    return folded.events.slice();
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    if (this.snapshots.size === 0) return null;
    const folded = this.foldCurrentBranch();
    if (
      folded.events.length === 0 ||
      (folded.cairnSessionId !== undefined &&
        folded.cairnSessionId !== sessionId)
    ) {
      return null;
    }
    // Scan from the latest branch event backward so we always find the most recent
    // cached snapshot whose anchorEventId actually lies on the active Pi branch.
    for (let i = folded.events.length - 1; i >= 0; i--) {
      const ev = folded.events[i];
      if (ev === undefined) continue;
      const key = this.snapshotKey(sessionId, ev.eventId);
      const snap = this.snapshots.get(key);
      if (snap === undefined) continue;
      if (isValidStateSnapshot(snap, sessionId) && snap.seq === ev.seq) {
        // Refresh LRU order
        this.snapshots.delete(key);
        this.snapshots.set(key, snap);
        return snap;
      }
      this.snapshots.delete(key);
    }
    return null;
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    if (!isValidStateSnapshot(snapshot, snapshot.sessionId)) {
      return;
    }
    const key = this.snapshotKey(snapshot.sessionId, snapshot.anchorEventId);
    const existing = this.snapshots.get(key);
    if (existing !== undefined && existing.seq > snapshot.seq) {
      return;
    }
    if (this.snapshots.has(key)) {
      this.snapshots.delete(key);
    } else if (this.snapshots.size >= MAX_IN_MEMORY_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) {
        this.snapshots.delete(oldest);
      }
    }
    this.snapshots.set(key, snapshot);
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const folded = this.foldCurrentBranch();
    const existing =
      folded.cairnSessionId === undefined || folded.cairnSessionId === sessionId
        ? folded.events
        : [];
    const actualSeq =
      existing.length === 0 ? 0 : (existing[existing.length - 1]?.seq ?? 0);
    if (actualSeq !== expectedSeq) {
      throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
    }
    for (const event of events) {
      const payload: CairnEventEntryData = { sessionId, event };
      this.appendEntry(CAIRN_EVENT_ENTRY_TYPE, payload);
    }
  }

  async loadCursor(): Promise<PiSessionCursor> {
    return this.foldCurrentBranch().cursor;
  }

  async saveCursor(
    sessionId: SessionId,
    cursor: PiSessionCursor,
  ): Promise<void> {
    const payload: CairnCursorEntryData = { sessionId, cursor };
    this.appendEntry(CAIRN_CURSOR_ENTRY_TYPE, payload);
  }

  async reset(nowMs = Date.now()): Promise<void> {
    this.snapshots.clear();
    const payload: CairnResetEntryData = { resetAt: nowMs };
    this.appendEntry(CAIRN_RESET_ENTRY_TYPE, payload);
  }
}
