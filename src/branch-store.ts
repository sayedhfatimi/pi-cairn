import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  type SessionId,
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

interface BranchFoldResult {
  readonly cairnSessionId?: SessionId;
  readonly events: CanonicalEvent[];
  readonly cursor: PiSessionCursor;
}

function isCustomEntry(
  entry: SessionEntry,
): entry is Extract<SessionEntry, { readonly type: "custom" }> {
  return entry.type === "custom";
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
      const data = entry.data as CairnEventEntryData | undefined;
      if (data?.event !== undefined && data.sessionId !== undefined) {
        if (cairnSessionId === undefined) {
          cairnSessionId = data.sessionId;
        }
        events.push(data.event);
      }
      continue;
    }
    if (entry.customType === CAIRN_CURSOR_ENTRY_TYPE) {
      const data = entry.data as CairnCursorEntryData | undefined;
      if (data?.cursor !== undefined) {
        cursor = data.cursor;
      }
    }
  }

  return { cairnSessionId, events, cursor };
}

/**
 * Branch-native cairn SessionStore backed by Pi's append-only JSONL session tree
 * (`pi.appendEntry` + `ctx.sessionManager.getBranch()`).
 *
 * Because all cairn state lives on the active Pi session branch:
 * - `/resume`, `/reload`, `/fork`, `/clone`, and `/tree` inherit exact branch-local cairn state.
 * - Ephemeral (`--no-session`) sessions work seamlessly in memory without sidecar files.
 * - `/cairn reset` appends a `cairn:reset` marker while keeping Pi's transcript intact.
 */
export class PiBranchSessionStore implements SessionStore {
  private readonly getSessionManager: () => PiSessionManagerLike;
  private readonly appendEntry: AppendCustomEntryFn;

  constructor(
    getSessionManager: () => PiSessionManagerLike,
    appendEntry: AppendCustomEntryFn,
  ) {
    this.getSessionManager = getSessionManager;
    this.appendEntry = appendEntry;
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
    return asSessionId(rawId);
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

  async loadEvents(sessionId: SessionId): Promise<readonly CanonicalEvent[]> {
    const folded = this.foldCurrentBranch();
    if (
      folded.cairnSessionId !== undefined &&
      folded.cairnSessionId !== sessionId
    ) {
      return [];
    }
    return folded.events.slice();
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
    const payload: CairnResetEntryData = { resetAt: nowMs };
    this.appendEntry(CAIRN_RESET_ENTRY_TYPE, payload);
  }
}
