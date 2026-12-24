import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ContextSession,
  compactedTurnIds,
  type ReconcileOptions,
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

/**
 * Position of the latest run of `candidates` (from `from` on, starting at a message index
 * at or before `limit`) equivalent, turn by turn, to all of `run`; -1 when there is none
 * or `run` is empty.
 */
function locateRun(
  candidates: readonly PiTurnSpan[],
  from: number,
  run: readonly EraTurn[],
  limit: number,
  options: ReconcileOptions | undefined,
): number {
  if (run.length === 0) return -1;
  for (let p = candidates.length - run.length; p >= Math.max(0, from); p -= 1) {
    if ((candidates[p]?.msgIndex ?? limit + 1) > limit) continue;
    let matches = true;
    for (let k = 0; k < run.length; k += 1) {
      const candidate = candidates[p + k];
      const turn = run[k];
      if (
        candidate === undefined ||
        turn === undefined ||
        !turnGroupsEquivalent(candidate.turnGroup, turn.turnGroup, options)
      ) {
        matches = false;
        break;
      }
    }
    if (matches) return p;
  }
  return -1;
}

/**
 * Index just past the messages after the list's last compaction summary that the active
 * task recorded before the compaction: the longest run of leading turns there equivalent
 * to the active task's last live turns. `messages.length` when there is no summary.
 */
function afterKeptMessages(
  session: ContextSession<RequestProjection>,
  messages: readonly AgentMessage[],
  options: ReconcileOptions | undefined,
): number {
  let summary = -1;
  messages.forEach((m, i) => {
    if (m.role === "compactionSummary") summary = i;
  });
  if (summary < 0) return messages.length;
  const { spans } = convertPiMessagesToSpans(messages, summary + 1, 0);
  const activeTaskId = session.state.activeTaskId;
  const live = [...session.state.turns.values()].filter(
    (t) => t.taskId === activeTaskId && t.withdrawn !== true,
  );
  for (let k = Math.min(spans.length, live.length); k > 0; k -= 1) {
    const tail = live.slice(live.length - k);
    if (
      tail.every((t, i) => {
        const span = spans[i];
        return (
          span !== undefined &&
          turnGroupsEquivalent(span.turnGroup, t.turnGroup, options)
        );
      })
    ) {
      return spans[k - 1]?.end ?? summary + 1;
    }
  }
  return summary + 1;
}

/** Position of the first of `candidates` from `from` on starting at or after `index`. */
function firstAtOrAfter(
  candidates: readonly PiTurnSpan[],
  from: number,
  index: number,
): number {
  let k = Math.max(0, from);
  while (k < candidates.length && (candidates[k]?.msgIndex ?? index) < index) {
    k += 1;
  }
  return k;
}

export interface PlanPiHistorySyncParams {
  readonly session: ContextSession<RequestProjection>;
  /** The Pi messages to record from (the whole visible list, or a close's prefix of it). */
  readonly messages: readonly AgentMessage[];
  readonly cursor: {
    readonly syncedMessageCount: number;
    readonly converterVersion?: number;
    readonly pendingBoundaryAdvance?: boolean;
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
  /**
   * Seq of the last cairn event before the cursor was written (`undefined`: unknown, the
   * cursor is taken as the active task's). A cursor older than the active task's start
   * gives no boundary for it.
   */
  readonly cursorEventSeq?: number | undefined;
  /**
   * Core's comparison options. Only a path that compares against the hook's own
   * messages (Pi's branch unavailable) passes `{ drift: true }`: there an earlier
   * extension's in-place rewrite of a tool output is not an edit, nor is a rewrite of a
   * prompt once a recorded turn follows it; the newest prompt, rewritten before anything
   * follows it, is withdrawn and recorded again once (as core documents). Pi's branch is
   * compared strictly (a changed prompt or tool result there is a real edit).
   */
  readonly compareOptions?: ReconcileOptions | undefined;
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
 *   and the active task is compared from its live turns, found as a run by content
 *   (that is its start), or from its boundary when they are not found.
 * - The active task's boundary is the cursor's when the cursor was written after the task
 *   started; an older cursor (a lost close-cursor write) gives way to the log's: after
 *   the era's kept messages, the closed tasks' turns and the active task's own first
 *   turn. The active task's turns are located, as a whole run, at their latest
 *   occurrence starting at or before that boundary.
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
    let recordFrom = Math.max(
      Math.min(params.cursor.syncedMessageCount, length),
      era.baseline ?? 0,
      skipBefore,
    );
    if (era.baseline === undefined) {
      // Pi cannot say how many messages its compaction kept, and a stale cursor's count
      // is the old era's: never skip past the messages after the summary that the active
      // task did not record before the compaction (matched by content at its tail).
      recordFrom = Math.max(
        Math.min(
          recordFrom,
          afterKeptMessages(session, messages, params.compareOptions),
        ),
        skipBefore,
      );
    }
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
  const closedRecorded = recorded.slice(0, closedCount);
  const activeRecorded = recorded.slice(closedCount);
  const activeTask =
    activeTaskId === null ? undefined : session.state.tasks.get(activeTaskId);
  // The cursor's boundary is the active task's only when the cursor was written after
  // the task started; an older cursor (the close's write was lost) says nothing of it.
  const cursorTrusted =
    params.cursorEventSeq === undefined ||
    activeTask === undefined ||
    params.cursorEventSeq >= activeTask.startedSeq;
  const taskStartedInEra =
    activeTask !== undefined && activeTask.startedSeq > era.startSeq;
  // The era's own messages start after the kept ones, which were recorded before the
  // compaction. A task that started after the compaction at a kept message (a close
  // that kept them for it withdrew them from the closing task) owns them from its start,
  // and its turns sit below the era's baseline: candidates start at the lowest of them.
  const lowestEraIndex = recorded.reduce(
    (lowest, t) => Math.min(lowest, t.msgIndex),
    length,
  );
  const baseline = Math.min(
    era.baseline,
    length,
    lowestEraIndex,
    cursorTrusted && taskStartedInEra && closedCount === 0
      ? cursorBoundary
      : length,
  );
  const { spans: candidates, nextSyncedCount: stopIndex } =
    convertPiMessagesToSpans(messages, baseline, 0);

  // Closed tasks' turns first: where they end, or where an edit changed one of them.
  // Turns a Stage-2 compaction replaced (a log from pi-cairn 0.1.0) are never withdrawn,
  // which core refuses, and once an edit at or before one takes it out of the list it is
  // left out of the comparison, so later hooks do not diverge there again (RX-01).
  const compacted = compactedTurnIds(session.state);
  const compareOptions: ReconcileOptions | undefined =
    compacted.size > 0
      ? { ...params.compareOptions, compacted }
      : params.compareOptions;
  const closedResult = reconcileRecordedTurns(
    closedRecorded,
    candidates,
    compareOptions,
  );
  const closedDiverged = closedResult.outcome === "diverged";
  if (!closedDiverged && closedResult.matched < closedCount) {
    // The list ends inside the closed tasks' turns: nothing of the active task shows.
    return {
      boundary: Math.min(
        Math.max(cursorBoundary, candidates.at(-1)?.end ?? baseline),
        length,
      ),
      withdraw: [],
      divergedMsgIndex: null,
      recordFrom: null,
      stopIndex,
      activeMatches: activeRecorded.map((t) => ({
        turnId: t.turnId,
        msgIndex: null,
      })),
      converterVersion: running,
    };
  }
  const closedEnd =
    closedCount > 0 && !closedDiverged
      ? (candidates[closedCount - 1]?.end ?? baseline)
      : null;
  const searchFrom = closedDiverged
    ? (closedResult.divergedAt ?? 0)
    : closedCount;

  // The latest the active task can start: the cursor's boundary when it is the active
  // task's (trusted and within the list), else the log's (after the era's kept messages,
  // the closed task's turns and the start of the active task's own turns).
  const lowestActiveIndex = activeRecorded.reduce(
    (lowest, t) => Math.min(lowest, t.msgIndex),
    Number.POSITIVE_INFINITY,
  );
  const bound =
    cursorTrusted && params.cursorBoundary <= length
      ? cursorBoundary
      : Math.min(
          Math.max(
            Math.min(era.baseline, length),
            closedEnd ?? 0,
            Number.isFinite(lowestActiveIndex) ? lowestActiveIndex : 0,
          ),
          length,
        );
  // A pending boundary advance this hook does not apply (a hook applied it already and
  // its cursor write was lost) leaves the cursor's boundary below the real start.
  const pendingUnapplied =
    params.cursor.pendingBoundaryAdvance === true &&
    params.skipBefore === undefined;
  // A boundary on a message that makes no turn (an image-only prompt, an excluded bash
  // run) extends to the first turn at or after it.
  const firstTurnAtBound =
    candidates[firstAtOrAfter(candidates, searchFrom, bound)]?.msgIndex ??
    bound;
  const limit = pendingUnapplied ? length : Math.max(bound, firstTurnAtBound);

  // The active task's live turns, located as a run by content: the latest occurrence
  // that starts at or before the limit (repeated short prompts do not mislead it).
  const located = locateRun(
    candidates,
    searchFrom,
    activeRecorded,
    limit,
    compareOptions,
  );
  let activeFrom: number;
  let boundary: number;
  let resumeBase: number;
  if (closedDiverged) {
    // A closed task's message changed (a context edit; an edit that drops a message
    // shifts every later index): Pi cannot revert across a close, so its turns stay.
    if (located >= 0) {
      activeFrom = located;
      boundary = candidates[located]?.msgIndex ?? bound;
    } else {
      activeFrom = firstAtOrAfter(candidates, searchFrom, bound);
      boundary = bound;
    }
    resumeBase = Math.max(boundary, baseline);
  } else {
    boundary = bound;
    if (activeRecorded.length > 0) {
      // A log written before this sync (v0.8.0) recorded a close's kept prompt into both
      // tasks: the active run then starts inside the closed tasks' turns. Compared there,
      // nothing is withdrawn.
      const overlapping =
        located >= 0
          ? -1
          : locateRun(candidates, 0, activeRecorded, limit, compareOptions);
      // Not located at all: the active task's own messages changed (a revert), compared
      // from just after the closed tasks' turns.
      activeFrom =
        located >= 0 ? located : overlapping >= 0 ? overlapping : closedCount;
      if (located >= 0 && pendingUnapplied) {
        boundary = Math.max(
          boundary,
          candidates[located]?.msgIndex ?? boundary,
        );
      }
      resumeBase =
        activeFrom > closedCount
          ? (candidates[activeFrom]?.msgIndex ?? closedEnd ?? baseline)
          : (closedEnd ?? baseline);
    } else {
      // Nothing recorded yet: messages after the closed tasks' turns up to the cursor's
      // count were skipped (a pending advance) or recorded with the closed task (a close
      // whose withdrawal failed); recording starts after them.
      const skipTo =
        closedEnd === null
          ? baseline
          : Math.max(
              closedEnd,
              Math.min(params.cursor.syncedMessageCount, boundary),
            );
      activeFrom = firstAtOrAfter(candidates, closedCount, skipTo);
      resumeBase = skipTo;
    }
  }
  const compared = candidates.slice(activeFrom);
  const result = reconcileRecordedTurns(
    activeRecorded,
    compared,
    compareOptions,
  );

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
 * `recordFrom`. Returns the synced message count the cursor carries (a hint). With
 * `onWithdrawError`, a withdrawal that throws is reported to it and nothing is recorded
 * (otherwise it throws).
 */
export async function applyPiHistorySync(
  session: ContextSession<RequestProjection>,
  messages: readonly AgentMessage[],
  plan: PiHistorySyncPlan,
  nowMs: number,
  onWithdrawError?: (err: unknown) => void,
): Promise<number> {
  if (plan.withdraw.length > 0) {
    try {
      await session.withdrawTurns(plan.withdraw);
    } catch (err) {
      if (onWithdrawError === undefined) throw err;
      // The turns stay as first recorded; recording the changed messages too would keep
      // both versions, so nothing is recorded.
      onWithdrawError(err);
      return plan.recordFrom ?? plan.stopIndex;
    }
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
