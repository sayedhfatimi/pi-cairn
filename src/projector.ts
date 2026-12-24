import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  CAIRN_TOOL_NAMES,
  type CanonicalSessionState,
  type ColdCacheConfirmation,
  type ContextSession,
  extractLegacyRestoreIds,
  type HarnessHeader,
  inferCacheWriteToReadRatio,
  type PrepareRequestResult,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type TextBlock,
} from "@sayedhfatimi/cairn/core";
import { type PiHistoryEra, WHOLE_BRANCH_ERA } from "./branch-store.js";
import {
  activeTaskRecordedSince,
  applyPiHistorySync,
  planPiHistorySync,
} from "./history-sync.js";
import {
  hookToBranchIndex,
  identitiesInPlaceCount,
  type PiHookAlignment,
} from "./hook-alignment.js";
import {
  appendTrailingContext,
  applyStage1MasksToPiMessages,
  attachAnchoredNudgeToPiMessage,
  estimatePiMessagesTokens,
  extractContentText,
  extractTextBlocks,
  isNudgeablePiTail,
  prependLeadingContext,
  snapToAtomicBoundary,
} from "./pi-messages.js";
import {
  type PiCairnOptions,
  type PiSessionCursor,
  resolveAutoMask,
} from "./types.js";
import {
  buildZone4Envelope,
  renderZones23,
  renderZones23FromSnapshot,
} from "./zone-render.js";

/**
 * The active task's Stage-1 masks (toolCallId -> placeholder) read from canonical state, for
 * a blocked request; masks on withdrawn turns are left out. Exported for tests.
 */
export function collectActiveTaskMaskMap(
  state: CanonicalSessionState,
): Map<string, string> {
  const map = new Map<string, string>();
  if (state.activeTaskId === null) return map;
  for (const batch of state.maskBatches) {
    if (batch.taskId !== state.activeTaskId) continue;
    for (const target of batch.targets) {
      // A withdrawn turn's mask no longer applies (the message it masked was reverted).
      if (state.turns.get(target.turnId)?.withdrawn === true) continue;
      if (
        target.targetKind !== "user_turn" &&
        target.toolCallId !== undefined
      ) {
        map.set(target.toolCallId, target.placeholder);
      }
    }
  }
  return map;
}

function hasAnyCairnFeatures(
  session: ContextSession<RequestProjection>,
  cursor: PiSessionCursor,
  activeStart: number,
): boolean {
  const snapshot = session.inspect();
  return (
    activeStart > 0 ||
    cursor.pendingBoundaryAdvance === true ||
    snapshot.coldCacheMode === "confirm" ||
    snapshot.livingPlan !== null ||
    snapshot.consolidatedPins.length > 0 ||
    snapshot.inPlacePins.length > 0 ||
    snapshot.activeLessons.length > 0 ||
    snapshot.activeStubs.length > 0 ||
    snapshot.pendingProposals.length > 0 ||
    snapshot.restoredSpanCount > 0 ||
    snapshot.maskBatchCount > 0 ||
    snapshot.compactionCount > 0
  );
}

/** Masked tool outputs (toolCallId -> placeholder) the projection's Zone 4 turn groups carry. */
function collectProjectionMaskMap(
  projection: RequestProjection,
): Map<string, string> {
  const masks = new Map<string, string>();
  for (const entry of projection.zone4WorkingMaterial) {
    if (entry.kind === "turn_group" && entry.maskedToolOutputs !== undefined) {
      for (const mask of entry.maskedToolOutputs) {
        masks.set(mask.toolCallId, mask.placeholder);
      }
    }
  }
  return masks;
}

/** `prepareRequest` blocked because Zone 4 working material overflows the window. */
function isWorkingMaterialOverflow(
  prepared: PrepareRequestResult<RequestProjection>,
): boolean {
  return (
    prepared.status === "blocked" &&
    prepared.reason.kind === "BudgetConflict" &&
    prepared.reason.cause === "working_material_overflow"
  );
}

/** A pass-through result: Pi's messages are used unchanged. */
export function unmodifiedResult(
  cursor: PiSessionCursor,
  prefixFingerprint: string | null,
): PiProjectionResult {
  return {
    modified: false,
    cursor,
    prunedCount: 0,
    maskedCount: 0,
    zone23Injected: false,
    prefixFingerprint,
  };
}

export interface ProjectPiContextParams {
  readonly session: ContextSession<RequestProjection>;
  readonly cursor: PiSessionCursor;
  readonly messages: readonly AgentMessage[];
  readonly systemPromptText: string;
  readonly modelKey: string;
  readonly options: PiCairnOptions;
  readonly nowMs?: number | undefined;
  /**
   * Called once when `coldCacheMode: "confirm"` blocked this request: Pi sends it anyway,
   * so it counts as acknowledged (its telemetry is recorded and later steps are warm) and
   * the host tells the human.
   */
  readonly onColdCacheAcknowledged?:
    | ((notice: ColdCacheConfirmation) => void)
    | undefined;
  /**
   * The current era of Pi's message list (default: the whole list, no compaction). The
   * manager reads it from the branch.
   */
  readonly era?: PiHistoryEra | undefined;
  /** The running message converter's version (default `PI_CONVERTER_VERSION`). */
  readonly converterVersion?: number | undefined;
  /**
   * The messages to reconcile and record (default `messages`): Pi's persisted branch,
   * which an earlier extension's changes to `messages` do not touch. `messages` is still
   * what is projected; `alignment` says where the history's messages sit in it.
   */
  readonly historyMessages?: readonly AgentMessage[] | undefined;
  /**
   * Where `historyMessages` sit in `messages` (default: index for index). The cursor's
   * indices (boundary, synced count, nudge anchor) are history indices; the boundary is
   * translated into `messages` through it.
   */
  readonly alignment?: PiHookAlignment | undefined;
  /**
   * `false`: the hook's messages could not be aligned with `historyMessages` (an earlier
   * extension reordered or removed messages). Nothing is recorded or withdrawn on this
   * hook (the next hook that aligns, or the close, will), and the cursor is kept as it
   * was. The cursor's boundary is applied when the hook's messages below it have the
   * history's identities index for index; otherwise the list is shown unpruned.
   */
  readonly recordHistory?: boolean | undefined;
  /**
   * `true` when the history compared is the hook's own messages (Pi's branch is
   * unavailable): core's `drift`. An earlier extension's in-place rewrite of a tool output
   * is tolerated; a rewrite of a prompt is tolerated once a recorded turn follows it. The
   * newest prompt, rewritten before anything follows it, is withdrawn and recorded again
   * once (as core documents).
   */
  readonly drift?: boolean | undefined;
  /**
   * Seq of the last cairn event before `cursor` was written, when it was read from Pi's
   * branch (see `PiHistoryState.cursorEventSeq`).
   */
  readonly cursorEventSeq?: number | undefined;
}

export interface PiProjectionResult {
  readonly modified: boolean;
  readonly messages?: AgentMessage[];
  readonly cursor: PiSessionCursor;
  readonly prunedCount: number;
  readonly maskedCount: number;
  readonly zone23Injected: boolean;
  readonly prefixFingerprint: string | null;
}

/** Remaining-turn horizon Stage-1 cache economics amortise a prefix rewrite over. */
const STAGE1_EXPECTED_REMAINING_TURNS = 4;

/**
 * A new nudge is anchored only when the live active slice is at least this share of the
 * nudge threshold (not right after Pi compacted the live transcript).
 */
const NUDGE_TAIL_PRESSURE_RATIO = 0.85;

const SINGLE_TURN_SUBPHASE_HINT =
  " (In a long single-turn investigation or subagent run, you can call cairn_close_task after completing an evidence-gathering or research sub-phase — you stay in the same turn with a clean window while pinned findings remain in Zone 3.)";

/**
 * Projects Pi's `context` event messages through a cairn ContextSession.
 *
 * Guarantees:
 * - Zero-harm baseline: returns `{ modified: false }` when no cairn features are active.
 * - Universal Zone 1 cache-warmth: Pi's leading SystemMessage is never mutated;
 *   Zones 2–3 are placed cleanly at the top of the projected conversation.
 * - Atomic tool-call pairing: never orphans a ToolCall or ToolResultMessage.
 */
export async function projectPiContext(
  params: ProjectPiContextParams,
): Promise<PiProjectionResult> {
  const nowMs = params.nowMs ?? Date.now();
  const { session, messages, options } = params;
  const history = params.historyMessages ?? messages;
  const era = params.era ?? WHOLE_BRANCH_ERA;

  // Advance pending boundary if /cairn close ran without branch message visibility. When
  // a hook has recorded into the active task since the cursor was written, the advance
  // was applied (only the cursor write that cleared it was lost): not applied again.
  let pendingBoundary: number | undefined;
  if (
    params.cursor.pendingBoundaryAdvance === true &&
    !(
      params.cursorEventSeq !== undefined &&
      activeTaskRecordedSince(session, params.cursorEventSeq)
    )
  ) {
    const trailingIsUser =
      history.length > 0 && history[history.length - 1]?.role === "user";
    const boundary = trailingIsUser ? history.length - 1 : history.length;
    pendingBoundary = snapToAtomicBoundary(history, boundary);
  }

  // Sync newly completed Pi turns into cairn's canonical event stream, reconciled with
  // the turns already recorded (the log is the truth, the cursor a hint).
  const plan = planPiHistorySync({
    session,
    messages: history,
    cursor: params.cursor,
    era,
    cursorBoundary: pendingBoundary ?? params.cursor.activeTaskStartIndex,
    ...(pendingBoundary !== undefined ? { skipBefore: pendingBoundary } : {}),
    converterVersion: params.converterVersion,
    cursorEventSeq: params.cursorEventSeq,
    ...(params.drift === true ? { compareOptions: { drift: true } } : {}),
  });
  const aligned = params.recordHistory !== false;
  const syncedMessageCount = aligned
    ? await applyPiHistorySync(session, history, plan, nowMs)
    : Math.min(params.cursor.syncedMessageCount, history.length);
  const divergedAt = aligned ? plan.divergedMsgIndex : null;

  // The plan's boundary indexes the history list; the hook's messages are shown from the
  // same point through the alignment. Messages an earlier extension put before the first
  // history message the hook kept (a prepended reminder) stay in view; a boundary inside
  // a front the extension dropped prunes nothing. A list that can't be aligned is shown
  // unpruned, unless it holds the history's messages in place up to the cursor's boundary:
  // that boundary is then applied, as 0.9.1 did (owner, 2026-12-24), and a carried nudge
  // on a message in place is sent there.
  const alignment = params.alignment;
  /** Unaligned lists: leading messages whose history identity sits at the same index. */
  const inPlaceCount = aligned ? 0 : identitiesInPlaceCount(history, messages);
  /** The active task's start in history indices (what the cursor keeps). */
  let activeStart: number;
  /** Hook index the shown active slice starts at, after `frontLength` kept messages. */
  let viewStart: number;
  let frontLength = 0;
  if (!aligned) {
    activeStart = params.cursor.activeTaskStartIndex;
    viewStart =
      activeStart <= inPlaceCount
        ? snapToAtomicBoundary(messages, activeStart)
        : 0;
  } else if (alignment === undefined || alignment.positional) {
    activeStart = snapToAtomicBoundary(messages, plan.boundary);
    viewStart = activeStart;
  } else {
    activeStart = snapToAtomicBoundary(history, plan.boundary);
    if (activeStart <= alignment.firstFound) {
      viewStart = 0;
    } else {
      viewStart = (alignment.hookIndexOf[activeStart - 1] ?? -1) + 1;
      frontLength = Math.min(
        alignment.hookIndexOf[alignment.firstFound] ?? 0,
        viewStart,
      );
    }
  }
  /** Hook indices of the shown messages, in order. */
  const viewIndices: number[] = [];
  for (let q = 0; q < frontLength; q += 1) viewIndices.push(q);
  for (let q = viewStart; q < messages.length; q += 1) viewIndices.push(q);
  const viewMessages = viewIndices.flatMap((q) => {
    const message = messages[q];
    return message === undefined ? [] : [message];
  });
  /** History index of hook index `q` (-1: none, or unaligned past the messages in place). */
  const historyIndexOf = (q: number): number =>
    !aligned
      ? q < inPlaceCount
        ? q
        : -1
      : alignment === undefined
        ? q
        : hookToBranchIndex(alignment, history.length, q);
  const tailHistoryIndex =
    messages.length > 0 ? historyIndexOf(messages.length - 1) : -1;
  /** The message count the cursor records as observed, in history indices. */
  const observedCount = aligned
    ? tailHistoryIndex + 1
    : params.cursor.lastObservedMessageCount;
  const activeTaskId = session.state.activeTaskId;
  const autoMaskEnabled = resolveAutoMask(options);
  const hasActiveFeatures = hasAnyCairnFeatures(
    session,
    params.cursor,
    activeStart,
  );
  const nudgeEnabled =
    session.state.controllerMode !== "human" &&
    resolveZone4NudgeThreshold(session.state.budget) > 0;

  // A nudge anchored at or after a reverted point is dropped (its message is gone).
  const carriedNudgeValid =
    (aligned ||
      (params.cursor.nudgedMsgIndex ?? Number.POSITIVE_INFINITY) <
        inPlaceCount) &&
    nudgeEnabled &&
    !(
      divergedAt !== null &&
      params.cursor.nudgedMsgIndex !== undefined &&
      params.cursor.nudgedMsgIndex >= divergedAt
    ) &&
    params.cursor.pendingBoundaryAdvance !== true &&
    activeTaskId !== null &&
    params.cursor.nudgedTaskId === activeTaskId &&
    params.cursor.nudgedMsgIndex !== undefined &&
    params.cursor.nudgedMessage !== undefined &&
    params.cursor.nudgedMsgIndex >= activeStart &&
    params.cursor.nudgedMsgIndex < observedCount &&
    !(
      session.state.controllerMode === "reversible" &&
      params.cursor.nudgedMessage.includes("cairn_pin")
    );

  let nudgedTaskId: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedTaskId
    : undefined;
  let nudgedMsgIndex: number | undefined = carriedNudgeValid
    ? params.cursor.nudgedMsgIndex
    : undefined;
  let nudgedMessage: string | undefined = carriedNudgeValid
    ? params.cursor.nudgedMessage
    : undefined;

  const buildUpdatedCursor = (): PiSessionCursor =>
    aligned ? alignedCursor() : unalignedCursor();
  // Nothing was recorded and nothing shown pruned: the cursor stays for the next hook.
  const unalignedCursor = (): PiSessionCursor => ({
    ...params.cursor,
    acknowledgeNextColdCache: false,
    lastModelId: params.modelKey,
  });
  const alignedCursor = (): PiSessionCursor => ({
    activeTaskStartIndex: activeStart,
    syncedMessageCount,
    lastObservedMessageCount: observedCount,
    pendingBoundaryAdvance: false,
    acknowledgeNextColdCache: false,
    lastModelId: params.modelKey,
    ...(nudgedTaskId !== undefined &&
    nudgedMsgIndex !== undefined &&
    nudgedMessage !== undefined
      ? { nudgedTaskId, nudgedMsgIndex, nudgedMessage }
      : {}),
    ...(plan.converterVersion !== undefined
      ? { converterVersion: plan.converterVersion }
      : {}),
  });

  const header: HarnessHeader = {
    systemPrompt: params.systemPromptText || "Pi coding assistant",
  };

  if (!hasActiveFeatures && !autoMaskEnabled && !nudgeEnabled) {
    return unmodifiedResult(buildUpdatedCursor(), null);
  }

  // Avoid double-counting trailing user message when already ingested into activeTask.
  const lastMsg = messages[messages.length - 1];
  const trailingUserAlreadySynced =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    (aligned
      ? syncedMessageCount > tailHistoryIndex
      : syncedMessageCount >= messages.length);
  const pendingInput: TextBlock[] =
    lastMsg !== undefined &&
    lastMsg.role === "user" &&
    !trailingUserAlreadySynced
      ? extractTextBlocks(lastMsg.content)
      : [];

  // Run Stage-1 deterministic masking explicitly (never silently committing unprojected
  // Stage-2 compaction inside prepareRequest).
  let acknowledgeColdCache = params.cursor.acknowledgeNextColdCache === true;
  let prepared = await session.prepareRequest(header, pendingInput, {
    autoCompact: false,
    acknowledgeColdCache,
  });

  // Pi sends the request whatever this hook returns, so a cold-cache confirmation block
  // cannot hold it: the sent request counts as acknowledged. Preparing it again with the
  // acknowledgement records its telemetry, so the following steps are warm.
  if (
    prepared.status === "blocked" &&
    prepared.reason.kind === "ColdCacheConfirmation"
  ) {
    const coldCacheNotice = prepared.reason;
    acknowledgeColdCache = true;
    prepared = await session.prepareRequest(header, pendingInput, {
      autoCompact: false,
      acknowledgeColdCache,
    });
    params.onColdCacheAcknowledged?.(coldCacheNotice);
  }

  const zone4TotalTokens =
    prepared.telemetry.zoneTokens.zone4WorkingMaterial +
    prepared.telemetry.zoneTokens.pendingInput;
  const shouldRunStage1 =
    autoMaskEnabled &&
    ((prepared.status === "ready" &&
      zone4TotalTokens > session.state.budget.compactionThreshold) ||
      isWorkingMaterialOverflow(prepared));

  const initialAdvisories = prepared.advisories;
  if (shouldRunStage1) {
    const isHardOverflow = isWorkingMaterialOverflow(prepared);
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
      cacheEconomics: {
        cacheWriteToReadRatio: inferCacheWriteToReadRatio(params.modelKey),
        expectedRemainingTurns: STAGE1_EXPECTED_REMAINING_TURNS,
        forceForOverflow: isHardOverflow,
      },
    });
    if (masked.stage1MaskedCount > 0) {
      prepared = await session.prepareRequest(header, pendingInput, {
        autoCompact: false,
        acknowledgeColdCache,
      });
    }
  }

  // Anchor Zone4PressureAdvisory at most once per task onto the brand-new tail message
  // (user or toolResult) so earlier cached turns stay untouched and subsequent turns stay
  // byte-identical without repeating the nudge.
  // Also verify the live active slice is actually near the threshold (e.g. not right after
  // Pi compacted the live transcript while canonical turns remain archived in cairn).
  const pressureAdvisory = prepared.advisories.find(
    (a) => a.kind === "Zone4PressureAdvisory",
  );
  let newlyAnchored = false;
  if (
    aligned &&
    nudgedTaskId === undefined &&
    activeTaskId !== null &&
    pressureAdvisory !== undefined &&
    viewMessages.length > frontLength &&
    estimatePiMessagesTokens(viewMessages.slice(frontLength)) >=
      Math.floor(pressureAdvisory.nudgeThreshold * NUDGE_TAIL_PRESSURE_RATIO)
  ) {
    const tailIdx = tailHistoryIndex;
    const isFreshTail =
      (divergedAt !== null && tailIdx >= divergedAt) ||
      params.cursor.lastObservedMessageCount === 0 ||
      tailIdx >= params.cursor.lastObservedMessageCount;
    if (isFreshTail && isNudgeablePiTail(viewMessages, frontLength)) {
      const tailMsg = messages[messages.length - 1];
      const isSingleTurnFallback = tailMsg?.role !== "user";
      nudgedTaskId = activeTaskId;
      nudgedMsgIndex = tailIdx;
      nudgedMessage = isSingleTurnFallback
        ? `${pressureAdvisory.message}${SINGLE_TURN_SUBPHASE_HINT}`
        : pressureAdvisory.message;
      newlyAnchored = true;
    }
  }

  const hasAnchoredNudge =
    nudgedMsgIndex !== undefined && nudgedMessage !== undefined;
  if (
    !hasActiveFeatures &&
    session.state.maskBatches.length === 0 &&
    !hasAnchoredNudge
  ) {
    return unmodifiedResult(
      buildUpdatedCursor(),
      prepared.status === "ready"
        ? prepared.projection.prefixFingerprint
        : null,
    );
  }

  const advisories: string[] = [];
  const seenAdvisoryKeys = new Set<string>();
  for (const adv of [...prepared.advisories, ...initialAdvisories]) {
    if (adv.kind === "Zone4PressureAdvisory") continue;
    const key = `${adv.kind}:${adv.message}`;
    if (seenAdvisoryKeys.has(key)) continue;
    seenAdvisoryKeys.add(key);
    advisories.push(adv.message);
  }

  // An acknowledged cold-cache request is rendered like any ready request: core emits no
  // advisory for it, and the human is told through `onColdCacheAcknowledged` instead.
  let projection: RequestProjection | null = null;
  if (prepared.status === "ready") {
    projection = prepared.projection;
  } else if (prepared.reason.kind === "BudgetConflict") {
    advisories.push(
      `${prepared.reason.message} Unpin stale pins or run "/cairn close <stub>".`,
    );
  }

  const prunedCount = messages.length - viewMessages.length;

  const maskedMap =
    projection !== null
      ? collectProjectionMaskMap(projection)
      : collectActiveTaskMaskMap(session.state);

  const sliced = viewMessages;

  // Legacy dedup: suppress ONLY specific `restoreId`s that were already emitted (or masked)
  // as tool-results by pre-readArchive versions of `cairn_restore`. Read-only `cairn_restore`
  // tool results never append SpanRestored events and MUST NEVER suppress a subsequent human
  // `/cairn restore <sameRef>` in the same task.
  const suppressedRestoreIds = new Set<string>();
  for (const msg of sliced) {
    if (msg.role !== "toolResult") continue;
    const toolResult = msg;
    // Exact name match only (not core isCairnRestoreToolName, which also accepts
    // prefixed / upper-case names).
    if (toolResult.toolName !== CAIRN_TOOL_NAMES.restore || toolResult.isError)
      continue;
    const rawText = extractContentText(toolResult.content);
    for (const restoreId of extractLegacyRestoreIds(rawText)) {
      suppressedRestoreIds.add(restoreId);
    }
  }

  const { messages: maskedMessages, maskedCount } =
    applyStage1MasksToPiMessages(sliced, maskedMap);

  let nudgeApplied = false;
  if (nudgedMsgIndex !== undefined && nudgedMessage !== undefined) {
    const anchor = nudgedMsgIndex;
    const relIdx = viewIndices.findIndex((q) => historyIndexOf(q) === anchor);
    const targetMsg = maskedMessages[relIdx];
    // Only apply onto an unmasked target message at its exact active-slice index.
    if (
      relIdx >= 0 &&
      relIdx < maskedMessages.length &&
      targetMsg !== undefined &&
      targetMsg === sliced[relIdx]
    ) {
      const annotated = attachAnchoredNudgeToPiMessage(
        targetMsg,
        nudgedMessage,
      );
      if (annotated !== null) {
        maskedMessages[relIdx] = annotated;
        nudgeApplied = true;
      }
    }
  }
  // If a brand-new nudge could not be delivered (e.g. maskRecencyTurns === 0 masked the
  // tail message on the same turn), clear the anchor so the task can still nudge later.
  if (newlyAnchored && !nudgeApplied) {
    nudgedTaskId = undefined;
    nudgedMsgIndex = undefined;
    nudgedMessage = undefined;
  }

  // Never drop Zones 2–3 even when prepareRequest returned blocked!
  const zone23Text =
    projection !== null
      ? renderZones23(projection)
      : renderZones23FromSnapshot(session.inspect());
  const zone4Text = buildZone4Envelope(
    projection,
    session.state,
    advisories,
    suppressedRestoreIds,
  );

  const hasAnyMutation =
    prunedCount > 0 ||
    maskedCount > 0 ||
    nudgeApplied ||
    zone23Text.length > 0 ||
    zone4Text.length > 0;

  if (!hasAnyMutation) {
    return unmodifiedResult(
      buildUpdatedCursor(),
      projection?.prefixFingerprint ?? null,
    );
  }

  let projectedMessages: AgentMessage[] = maskedMessages;
  if (zone23Text.length > 0) {
    projectedMessages = prependLeadingContext(
      projectedMessages,
      zone23Text,
      nowMs,
    );
  } else if (
    projectedMessages.length > 0 &&
    projectedMessages[0]?.role === "assistant"
  ) {
    projectedMessages = prependLeadingContext(
      projectedMessages,
      "[Task boundary — previous task archived to Zone 3]",
      nowMs,
    );
  }
  if (zone4Text.length > 0) {
    projectedMessages = appendTrailingContext(
      projectedMessages,
      zone4Text,
      nowMs,
    );
  }

  return {
    modified: true,
    messages: projectedMessages,
    cursor: buildUpdatedCursor(),
    prunedCount,
    maskedCount,
    zone23Injected: zone23Text.length > 0,
    prefixFingerprint: projection?.prefixFingerprint ?? null,
  };
}
