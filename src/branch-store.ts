import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  type HarnessCursorBase,
  hasValidNudgeAnchor,
  isNonNegativeInt,
  isValidStateSnapshot,
  type LoadEventsOptions,
  readNonNegativeInt,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
  sanitizeIdSegment,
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

interface BranchFoldResult {
  readonly cairnSessionId?: SessionId | undefined;
  readonly events: CanonicalEvent[];
  readonly cursor: PiSessionCursor;
  /**
   * The latest Pi `compaction` entry after the latest `cairn:reset` (`undefined`: none),
   * and the seq of the last cairn event before it: turns recorded after it (a higher seq)
   * belong to the current era, whose message indices restart at the compaction summary.
   */
  readonly compaction?: { readonly entryId: string; readonly eventSeq: number };
  /** A Pi `compaction` entry follows the newest `cairn:cursor` entry (the cursor is stale). */
  readonly cursorPredatesCompaction: boolean;
  /** Seq of the last cairn event before the newest `cairn:cursor` entry (0: none). */
  readonly cursorEventSeq: number;
}

/**
 * The current era of Pi's message list (see `BranchFoldResult.compaction`): turns with an
 * event seq above `startSeq` were recorded in it, and its own messages start at `baseline`
 * (after the compaction summary and the messages the compaction kept, which were recorded
 * in the earlier era). `baseline` is `undefined` when Pi cannot build the projection.
 */
export interface PiHistoryEra {
  readonly startSeq: number;
  readonly baseline: number | undefined;
}

/** No compaction on the branch: one era from the first message. */
export const WHOLE_BRANCH_ERA: PiHistoryEra = { startSeq: 0, baseline: 0 };

/** `loadHistoryState` result: the cursor (corrected when stale) and the current era. */
export interface PiHistoryState {
  readonly cursor: PiSessionCursor;
  readonly era: PiHistoryEra;
  /**
   * Seq of the last cairn event written before the cursor: turns with a higher seq were
   * recorded after it (by a hook whose own cursor write was lost). `undefined` when the
   * cursor is derived from a later compaction.
   */
  readonly cursorEventSeq?: number;
}

/** The cursor without its Zone 4 nudge anchor (a closed or compacted task drops it). */
export function withoutNudgeAnchor(
  cursor: PiSessionCursor,
): Omit<PiSessionCursor, "nudgedTaskId" | "nudgedMsgIndex" | "nudgedMessage"> {
  const {
    nudgedTaskId: _nt,
    nudgedMsgIndex: _ni,
    nudgedMessage: _nm,
    ...cursorBase
  } = cursor;
  return cursorBase;
}

/**
 * The cursor `onPiCompacted` saves after a Pi compaction that kept `keptCount` messages
 * (the summary included): the active task's view starts at the summary and the kept
 * messages count as synced.
 */
export function cursorAfterPiCompaction(
  cursor: PiSessionCursor,
  keptCount: number,
): PiSessionCursor {
  return {
    ...withoutNudgeAnchor(cursor),
    activeTaskStartIndex: 0,
    syncedMessageCount: keptCount,
    lastObservedMessageCount: keptCount,
    pendingBoundaryAdvance: false,
  };
}

/**
 * Messages of Pi's current model context that the compaction entry `compactionEntryId`
 * accounts for: its summary plus the kept messages (projected entries that sit before the
 * compaction entry on the branch), system messages left out as the context hook does.
 * `undefined` when the entry is not the projection's compaction or Pi cannot project.
 */
export function computeKeptBaseline(
  sessionManager: PiSessionManagerLike,
  compactionEntryId: string,
): number | undefined {
  try {
    const branchOrder = new Map<string, number>();
    sessionManager.getBranch().forEach((entry, position) => {
      branchOrder.set(entry.id, position);
    });
    const compactionPosition = branchOrder.get(compactionEntryId);
    if (compactionPosition === undefined) return undefined;
    const { entries } = sessionManager.buildSessionProjection();
    if (entries[0]?.sourceEntry.id !== compactionEntryId) return undefined;
    let kept = 0;
    for (const projected of entries) {
      const position = branchOrder.get(projected.sourceEntry.id);
      const isSummary = projected.sourceEntry.id === compactionEntryId;
      if (
        !isSummary &&
        (position === undefined || position > compactionPosition)
      )
        continue;
      kept += projected.messages.filter((m) => m.role !== "system").length;
    }
    return kept;
  } catch {
    return undefined;
  }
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
  // Pi's own cursor literal (key order and presence are the persisted shape).
  return {
    activeTaskStartIndex: readNonNegativeInt(raw.activeTaskStartIndex, 0),
    syncedMessageCount: readNonNegativeInt(raw.syncedMessageCount, 0),
    lastObservedMessageCount: readNonNegativeInt(
      raw.lastObservedMessageCount,
      0,
    ),
    pendingBoundaryAdvance: raw.pendingBoundaryAdvance === true,
    acknowledgeNextColdCache: raw.acknowledgeNextColdCache === true,
    ...(typeof raw.lastModelId === "string"
      ? { lastModelId: raw.lastModelId }
      : {}),
    ...(hasValidNudgeAnchor(raw as Partial<HarnessCursorBase>)
      ? {
          nudgedTaskId: raw.nudgedTaskId as string,
          nudgedMsgIndex: raw.nudgedMsgIndex as number,
          nudgedMessage: raw.nudgedMessage as string,
        }
      : {}),
    ...(isNonNegativeInt(raw.converterVersion)
      ? { converterVersion: raw.converterVersion }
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
  let compaction: BranchFoldResult["compaction"];
  let cursorPredatesCompaction = false;
  let cursorEventSeq = 0;

  for (const entry of entries) {
    if (entry.type === "compaction") {
      compaction = {
        entryId: entry.id,
        eventSeq: events[events.length - 1]?.seq ?? 0,
      };
      cursorPredatesCompaction = true;
      continue;
    }
    if (!isCustomEntry(entry)) continue;
    if (entry.customType === CAIRN_RESET_ENTRY_TYPE) {
      cairnSessionId = undefined;
      events = [];
      cursor = { ...DEFAULT_PI_CURSOR };
      // A reset session records the visible list from its first message again.
      compaction = undefined;
      cursorPredatesCompaction = false;
      cursorEventSeq = 0;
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
        sanitizeIdSegment(data.sessionId, "pi-session"),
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
        cursorPredatesCompaction = false;
        cursorEventSeq = events[events.length - 1]?.seq ?? 0;
      }
    }
  }

  return {
    cairnSessionId,
    events,
    cursor,
    ...(compaction !== undefined ? { compaction } : {}),
    cursorPredatesCompaction,
    cursorEventSeq,
  };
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
    return asSessionId(sanitizeIdSegment(rawId, "pi-session"));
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
      const event = folded.events[i];
      if (event === undefined) continue;
      const key = this.snapshotKey(sessionId, event.eventId);
      const snapshot = this.snapshots.get(key);
      if (snapshot === undefined) continue;
      if (
        isValidStateSnapshot(snapshot, sessionId) &&
        snapshot.seq === event.seq
      ) {
        // Refresh LRU order
        this.snapshots.delete(key);
        this.snapshots.set(key, snapshot);
        return snapshot;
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

  /**
   * The branch's cursor. When a Pi compaction follows the newest cursor (the cursor
   * `onPiCompacted` saves was lost), the cursor it would have saved instead.
   */
  async loadCursor(): Promise<PiSessionCursor> {
    return this.loadHistoryState().cursor;
  }

  /** The cursor (as `loadCursor`) and the current era of Pi's message list. */
  loadHistoryState(): PiHistoryState {
    const folded = this.foldCurrentBranch();
    if (folded.compaction === undefined) {
      return {
        cursor: folded.cursor,
        era: WHOLE_BRANCH_ERA,
        cursorEventSeq: folded.cursorEventSeq,
      };
    }
    const baseline = computeKeptBaseline(
      this.getSessionManager(),
      folded.compaction.entryId,
    );
    const era: PiHistoryEra = {
      startSeq: folded.compaction.eventSeq,
      baseline,
    };
    return {
      cursor: folded.cursorPredatesCompaction
        ? cursorAfterPiCompaction(
            folded.cursor,
            // Unknown kept count: keep the cursor's (recording adopts from it).
            baseline ?? folded.cursor.syncedMessageCount,
          )
        : folded.cursor,
      era,
      // A cursor derived from the compaction is the post-compaction one: taken as is.
      ...(folded.cursorPredatesCompaction
        ? {}
        : { cursorEventSeq: folded.cursorEventSeq }),
    };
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
