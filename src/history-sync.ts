import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ContextSession,
  type ReconcileResult,
  type RequestProjection,
  reconcileRecordedTurns,
  type TaskId,
  type TurnId,
  turnGroupsEquivalent,
} from "@sayedhfatimi/cairn/core";
import type { PiHistoryEra } from "./branch-store.js";
import {
  convertPiMessagesToSpans,
  convertPiMessagesToTurns,
  type PiTurnSpan,
  parsePiTurnMsgIndex,
  recordPiTurns,
} from "./pi-messages.js";

// History sync: the log is the truth, the cursor a hint (vault decision
// `plugin-history-sync`). Every path that records Pi messages as turns (the context hook,
// the close sync, the pre-compaction sync) reconciles the current era's recorded turns with
// the turns converted from the visible messages, by content and in order, and records
// only what follows the last matched turn, so a lost cursor write never records a turn
// twice.

/**
 * Version of Pi's message converter (`convertPiMessagesToTurns`). `undefined` is the
 * converter every release so far has used; a converter change sets a number here, and a
 * cursor written by another version makes the next recording path adopt the log as it
 * stands (no withdrawal) and write the new version.
 */
export const PI_CONVERTER_VERSION: number | undefined = undefined;

/** A recorded turn of the comparison set. */
interface EraTurn {
  readonly turnId: TurnId;
  readonly taskId: TaskId;
  readonly turnGroup: PiTurnSpan["turnGroup"];
  readonly msgIndex: number;
}

/**
 * The current era's recorded turns, in recording order: not withdrawn, recorded after the
 * era's compaction (event seq above `startSeq`), with a Pi turn id carrying a message index.
 */
function eraTurns(
  session: ContextSession<RequestProjection>,
  startSeq: number,
): EraTurn[] {
  const out: EraTurn[] = [];
  for (const [turnId, recorded] of session.state.turns) {
    if (recorded.withdrawn === true || recorded.seq <= startSeq) continue;
    const msgIndex = parsePiTurnMsgIndex(turnId);
    if (msgIndex === undefined) continue;
    out.push({
      turnId,
      taskId: recorded.taskId,
      turnGroup: recorded.turnGroup,
      msgIndex,
    });
  }
  return out;
}

/**
 * True when the active task has live turns recorded after event `seq` (the last event
 * before the cursor was written): a context hook recorded into it after the cursor, so a
 * pending boundary advance the cursor still carries was already applied (the hook's
 * cursor write, which cleared it, was lost).
 */
export function activeTaskRecordedSince(
  session: ContextSession<RequestProjection>,
  seq: number,
): boolean {
  const activeTaskId = session.state.activeTaskId;
  for (const recorded of session.state.turns.values()) {
    if (
      recorded.taskId === activeTaskId &&
      recorded.withdrawn !== true &&
      recorded.seq > seq
    ) {
      return true;
    }
  }
  return false;
}

/** Position of the first of `candidates` from `from` on equivalent to `turn`, or -1. */
function locate(
  candidates: readonly PiTurnSpan[],
  from: number,
  turn: EraTurn | undefined,
): number {
  if (turn === undefined) return -1;
  for (let k = Math.max(0, from); k < candidates.length; k += 1) {
    const candidate = candidates[k];
    if (
      candidate !== undefined &&
      turnGroupsEquivalent(candidate.turnGroup, turn.turnGroup)
    ) {
      return k;
    }
  }
  return -1;
}

export interface PlanPiHistorySyncParams {
  readonly session: ContextSession<RequestProjection>;
  /** The Pi messages to record from (the whole visible list, or a close's prefix of it). */
  readonly messages: readonly AgentMessage[];
  readonly cursor: {
    readonly syncedMessageCount: number;
    readonly converterVersion?: number;
  };
  readonly era: PiHistoryEra;
  /** The active task's start as the cursor says (a hint; the log can move it later). */
  readonly cursorBoundary: number;
  /**
   * Messages before this index are never recorded (a pending boundary advance skips the
   * closed task's tail that no hook synced). Default 0.
   */
  readonly skipBefore?: number;
  /** The running converter's version (default `PI_CONVERTER_VERSION`; tests set it). */
  readonly converterVersion?: number | undefined;
}

/** A recorded turn of the active task and the visible message it matched, if any. */
export interface PiActiveTurnMatch {
  readonly turnId: TurnId;
  /** Start of the matched message span; `null` when the turn matched nothing visible. */
  readonly msgIndex: number | null;
}

/** `planPiHistorySync` result: what the recording path withdraws and records. */
export interface PiHistorySyncPlan {
  /** The active task's start, reconciled with the log (not snapped). */
  readonly boundary: number;
  /** Active-task turns to withdraw (a revert: the visible list diverged from them). */
  readonly withdraw: readonly TurnId[];
  /** Message index of the divergence (the reverted point), or `null`. */
  readonly divergedMsgIndex: number | null;
  /** Record turns converted from this message index on, or `null` to record nothing. */
  readonly recordFrom: number | null;
  /** Where conversion of `messages` stopped (the end, or an unanswered tool call). */
  readonly stopIndex: number;
  /** The active task's recorded turns of this era, in order, with what they matched. */
  readonly activeMatches: readonly PiActiveTurnMatch[];
  /** The converter version to write into the cursor. */
  readonly converterVersion: number | undefined;
}

/**
 * Reconciles the era's recorded turns with `messages` (pure: nothing is written).
 *
 * - All recorded turns match: record what follows the last matched turn.
 * - The list is shorter (every visible turn matched, recorded turns left over): record
 *   nothing; a cleared change matches again later.
 * - The list diverges from an active-task turn at candidate `d` (a Pi `context_edit` on a
 *   synced message, R4-01/R4-02 in Pi): withdraw the active task's turns from `d` on and
 *   record from `d`. In Pi an era only changes at a compaction entry (read from the
 *   branch), so a divergence at 0 is a revert like any other.
 * - The list diverges from a closed task's turn: Pi cannot revert across a close (moving
 *   the branch back reopens the task), so the closed tasks' turns are left as they are
 *   and the active task is compared from its first live turn, found by content (that is
 *   its start), or from the cursor's boundary when it has none.
 * - The active task starts at the cursor's boundary or after the newest closed task's
 *   matched turn, whichever is later (a lost close-cursor write is harmless); a cursor
 *   boundary past the visible list is ignored.
 * - When Pi cannot say where the era's own messages start, or the cursor was written by
 *   another converter version, the log is adopted: recording continues from the cursor's
 *   count and nothing is withdrawn.
 */
export function planPiHistorySync(
  params: PlanPiHistorySyncParams,
): PiHistorySyncPlan {
  const { session, messages, era } = params;
  const length = messages.length;
  const cursorBoundary = Math.min(params.cursorBoundary, length);
  const skipBefore = Math.min(params.skipBefore ?? 0, length);
  const running = params.converterVersion ?? PI_CONVERTER_VERSION;
  const activeTaskId = session.state.activeTaskId;

  if (
    era.baseline === undefined ||
    params.cursor.converterVersion !== running
  ) {
    const recordFrom = Math.max(
      Math.min(params.cursor.syncedMessageCount, length),
      era.baseline ?? 0,
      skipBefore,
    );
    return {
      boundary: cursorBoundary,
      withdraw: [],
      divergedMsgIndex: null,
      recordFrom,
      stopIndex: Math.max(recordFrom, length),
      activeMatches: [],
      converterVersion: running,
    };
  }

  const recorded = eraTurns(session, era.startSeq);
  const firstActive = recorded.findIndex((t) => t.taskId === activeTaskId);
  const closedCount = firstActive < 0 ? recorded.length : firstActive;
  // The era's own messages start after the kept ones, which were recorded before the
  // compaction. A task that started after the compaction at a kept message (a close
  // that kept them for it withdrew them from the closing task) owns them from its start.
  const activeTask =
    activeTaskId === null ? undefined : session.state.tasks.get(activeTaskId);
  // Such turns sit below the era's baseline; candidates start at the lowest of them.
  const lowestEraIndex = recorded.reduce(
    (lowest, t) => Math.min(lowest, t.msgIndex),
    length,
  );
  const baseline = Math.min(
    era.baseline,
    length,
    lowestEraIndex,
    activeTask !== undefined &&
      activeTask.startedSeq > era.startSeq &&
      closedCount === 0
      ? cursorBoundary
      : length,
  );
  const { spans: candidates, nextSyncedCount: stopIndex } =
    convertPiMessagesToSpans(messages, baseline, 0);

  let result: ReconcileResult = reconcileRecordedTurns(recorded, candidates);
  let compared: readonly PiTurnSpan[] = candidates;
  const activeRecorded = recorded.slice(closedCount);
  let resumeBase = baseline;
  let boundary = cursorBoundary;

  if (
    result.outcome === "diverged" &&
    result.divergedAt !== null &&
    result.divergedAt < closedCount
  ) {
    // A closed task's message changed (a context edit): compare only the active task,
    // from its first live turn found by content (an edit that drops a message shifts
    // every later index), or from the cursor when it has none.
    const located = locate(candidates, result.divergedAt, activeRecorded[0]);
    if (located >= 0) {
      compared = candidates.slice(located);
      boundary = candidates[located]?.msgIndex ?? cursorBoundary;
      resumeBase = boundary;
    } else {
      compared = candidates.filter((c) => c.msgIndex >= cursorBoundary);
      resumeBase = Math.max(cursorBoundary, baseline);
    }
    result = reconcileRecordedTurns(activeRecorded, compared);
  } else {
    // The log's boundary: just after the newest closed task's matched turn.
    let closedEnd = 0;
    if (closedCount > 0) {
      const closedMatched = Math.min(result.matched, closedCount);
      closedEnd =
        closedMatched > 0
          ? (candidates[closedMatched - 1]?.end ?? baseline)
          : baseline;
    }
    // A cursor boundary past the visible list is a stale hint: the log alone decides.
    boundary = Math.min(
      params.cursorBoundary > length
        ? closedEnd
        : Math.max(cursorBoundary, closedEnd),
      length,
    );
    const closedVisible = result.matched >= closedCount;
    resumeBase =
      closedCount > 0
        ? (candidates[Math.min(closedCount, candidates.length) - 1]?.end ??
          baseline)
        : baseline;
    // Messages after the closed task's turns and before the active task's start that no
    // task recorded (a pending boundary advance skipped the closed task's tail) are
    // compared with nothing, on every later hook too. The active task starts at its
    // first live turn, found by content; with none yet, the cursor's count says how far
    // the skip went.
    let activeFrom = closedCount;
    if (closedCount > 0 && closedVisible) {
      if (activeRecorded.length > 0) {
        const located = locate(candidates, closedCount, activeRecorded[0]);
        if (located > closedCount) {
          activeFrom = located;
          const activeStart = candidates[located]?.msgIndex ?? boundary;
          resumeBase = activeStart;
          boundary = Math.min(Math.max(boundary, activeStart), length);
        }
      } else {
        const skipTo = Math.max(
          closedEnd,
          Math.min(params.cursor.syncedMessageCount, boundary),
        );
        while (
          activeFrom < candidates.length &&
          (candidates[activeFrom]?.msgIndex ?? length) < skipTo
        ) {
          activeFrom += 1;
        }
        if (activeFrom > closedCount) resumeBase = skipTo;
      }
    }
    compared = candidates.slice(activeFrom);
    const activeResult = reconcileRecordedTurns(activeRecorded, compared);
    // A list that ends inside the closed tasks' turns shows nothing of the active task.
    result = closedVisible ? activeResult : result;
    if (!closedVisible) {
      compared = [];
      result = { ...result, matched: 0, divergedAt: null };
    }
  }

  const activeMatches: PiActiveTurnMatch[] = activeRecorded.map((turn, k) => ({
    turnId: turn.turnId,
    msgIndex: k < result.matched ? (compared[k]?.msgIndex ?? null) : null,
  }));

  const resume =
    result.matched > 0
      ? (compared[result.matched - 1]?.end ?? resumeBase)
      : resumeBase;

  if (result.outcome === "diverged" && result.divergedAt !== null) {
    const activeIds = new Set(activeRecorded.map((t) => t.turnId));
    const divergedMsgIndex = compared[result.divergedAt]?.msgIndex ?? resume;
    return {
      boundary,
      withdraw: result.withdrawable.filter((id) => activeIds.has(id)),
      divergedMsgIndex,
      recordFrom: Math.max(divergedMsgIndex, skipBefore),
      stopIndex,
      activeMatches,
      converterVersion: running,
    };
  }
  return {
    boundary,
    withdraw: [],
    divergedMsgIndex: null,
    recordFrom:
      result.outcome === "shorter" ? null : Math.max(resume, skipBefore),
    stopIndex,
    activeMatches,
    converterVersion: running,
  };
}

/**
 * Applies a plan: withdraws its turns, then records the turns converted from
 * `recordFrom`. Returns the synced message count the cursor carries (a hint).
 */
export async function applyPiHistorySync(
  session: ContextSession<RequestProjection>,
  messages: readonly AgentMessage[],
  plan: PiHistorySyncPlan,
  nowMs: number,
): Promise<number> {
  if (plan.withdraw.length > 0) {
    await session.withdrawTurns(plan.withdraw);
  }
  if (plan.recordFrom === null) {
    return plan.stopIndex;
  }
  const { turns, nextSyncedCount } = convertPiMessagesToTurns(
    messages,
    plan.recordFrom,
    nowMs,
    session.state.turns.size,
  );
  await recordPiTurns(session, turns);
  return nextSyncedCount;
}
