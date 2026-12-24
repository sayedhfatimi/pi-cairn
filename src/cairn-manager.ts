import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ArchiveRef,
  type BudgetConfig,
  type Clock,
  type ColdCacheConfirmation,
  ContextSession,
  type ControllerMode,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type EpistemicAuthority,
  InvariantViolationError,
  KeyedMutex,
  makeArchiveRef,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionInspection,
  type StubId,
  type TaskCloseOutcome,
  type TaskId,
  type TurnId,
  turnGroupsEquivalent,
} from "@sayedhfatimi/cairn/core";
import {
  type AppendCustomEntryFn,
  computeKeptBaseline,
  cursorAfterPiCompaction,
  PiBranchSessionStore,
  type PiHistoryEra,
  type PiHistoryState,
  type PiSessionManagerLike,
  withoutNudgeAnchor,
} from "./branch-store.js";
import { sanitizeBudgetPatch, sanitizePiCairnOptions } from "./config.js";
import {
  applyPiHistorySync,
  type PiHistorySyncPlan,
  planPiHistorySync,
} from "./history-sync.js";
import { alignHookMessages, type PiHookAlignment } from "./hook-alignment.js";
import {
  computeSyncEndIndex,
  convertPiMessagesToTurns,
  estimatePiMessagesTokens,
  findInFlightToolCallIndex,
  findRunPromptIndex,
  isNudgeablePiTail,
  isRunPreface,
  snapToAtomicBoundary,
} from "./pi-messages.js";
import {
  type PiProjectionResult,
  projectPiContext,
  unmodifiedResult,
} from "./projector.js";
import { PiProviderAdapter, PiSummarizer } from "./provider-bridge.js";
import { locateObservedRunStart, observedPiRunStart } from "./run-start.js";
import {
  APPROX_CHARS_PER_TOKEN,
  cursorNeedsPersist,
  DEFAULT_APPROVAL_MODE,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_COLD_CACHE_MODE,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_CONTROLLER_MODE,
  DEFAULT_PI_CURSOR,
  type PiCairnOptions,
  type PiModelInfo,
  type PiSessionCursor,
  resolveAutoMask,
  SNAPSHOT_INTERVAL_EVENTS,
} from "./types.js";

/**
 * Pi's threshold compaction is cancelled when cairn's active slice is below this share of
 * the context window (cairn already pruned Zone 4).
 */
const THRESHOLD_COMPACTION_CANCEL_RATIO = 0.6;

/**
 * The closing task's turns whose span starts at or after `nextStart` (the messages a close
 * keeps for the next task), matched by content: this era's turns through the plan's
 * matches, and turns recorded before a compaction that happened mid-task against the
 * kept messages from `nextStart` up to the era's baseline (matched from the end).
 */
function turnsKeptForNextTask(
  session: ContextSession<RequestProjection>,
  branchMessages: readonly AgentMessage[],
  plan: PiHistorySyncPlan,
  era: PiHistoryEra,
  nextStart: number,
): TurnId[] {
  const ids: TurnId[] = [];
  const activeTaskId = session.state.activeTaskId;
  const baseline = era.baseline;
  if (activeTaskId !== null && baseline !== undefined && nextStart < baseline) {
    const keptTurns = convertPiMessagesToTurns(
      branchMessages.slice(0, baseline),
      nextStart,
      0,
    ).turns;
    const oldEraTurns = [...session.state.turns.entries()].filter(
      ([, recorded]) =>
        recorded.taskId === activeTaskId &&
        recorded.withdrawn !== true &&
        recorded.seq <= era.startSeq,
    );
    let k = keptTurns.length - 1;
    let t = oldEraTurns.length - 1;
    while (k >= 0 && t >= 0) {
      const kept = keptTurns[k];
      const old = oldEraTurns[t];
      if (
        kept === undefined ||
        old === undefined ||
        !turnGroupsEquivalent(old[1].turnGroup, kept)
      ) {
        break;
      }
      ids.unshift(old[0]);
      k -= 1;
      t -= 1;
    }
  }
  let reverted = false;
  for (const match of plan.activeMatches) {
    // A turn that matched nothing visible after a divergence is gone from the list; one
    // left over by a shorter list has no span to place, so it stays with the closing task.
    if (match.msgIndex === null) {
      if (plan.divergedMsgIndex !== null) reverted = true;
      if (reverted) ids.push(match.turnId);
      continue;
    }
    if (match.msgIndex >= nextStart) ids.push(match.turnId);
  }
  return ids;
}

/** `cursor` recording `version` as the converter that wrote the log (absent: the original). */
function withConverterVersion(
  cursor: PiSessionCursor,
  version: number | undefined,
): PiSessionCursor {
  const { converterVersion: _previous, ...rest } = cursor;
  return version === undefined ? rest : { ...rest, converterVersion: version };
}

/** The manager serialises everything on one queue: one Pi process, one active branch. */
const EXCLUSIVE_KEY = "pi-cairn";

export interface PiCairnManagerParams {
  readonly getSessionManager: () => PiSessionManagerLike;
  readonly appendEntry: AppendCustomEntryFn;
  readonly options?: PiCairnOptions | undefined;
  readonly clock?: Clock;
}

export interface CloseAndAdvanceTaskParams {
  readonly outcome: TaskCloseOutcome;
  readonly stubLine: string;
  readonly actor?: EpistemicAuthority;
  readonly model?: PiModelInfo | undefined;
  readonly nowMs?: number;
  /**
   * The agent's run state as the host reports it; a model close never sets it. `true`: no
   * tool call can be in flight (an unpaired call at the tail was left by a crash). `false`:
   * a run is in progress, so a human close starts the next task at the run's prompt.
   * Omitted: only an unpaired tool call at the tail counts as in flight.
   */
  readonly agentIdle?: boolean | undefined;
}

export interface CloseAndAdvanceTaskResult {
  readonly stubId: StubId;
  readonly archiveRef: ArchiveRef;
  readonly promotedCount: number;
  readonly pendingProposalCount: number;
  readonly nextTaskId: TaskId;
  readonly prunedMessageCount: number;
}

export interface ProjectContextParams {
  readonly messages: readonly AgentMessage[];
  readonly systemPromptText: string;
  readonly model?: PiModelInfo | undefined;
  readonly nowMs?: number;
  /** See `ProjectPiContextParams.onColdCacheAcknowledged`. */
  readonly onColdCacheAcknowledged?:
    | ((notice: ColdCacheConfirmation) => void)
    | undefined;
}

/** `inspect()` result: `snapshot` is `null` while cairn is inactive on the branch. */
export interface PiCairnInspection {
  readonly snapshot: SessionInspection | null;
  readonly cursor: PiSessionCursor;
}

/**
 * Coordinates cairn's ContextSession over the active Pi session branch.
 * Re-reads cleanly from Pi's session tree across `/resume`, `/fork`, `/clone`, `/tree`, and `/reload`.
 */
export class PiCairnManager {
  private readonly store: PiBranchSessionStore;
  private readonly summarizer: PiSummarizer;
  private readonly clock: Clock;
  private options: PiCairnOptions;
  private getSessionManager: () => PiSessionManagerLike;
  private activeModel: PiModelInfo = {};
  private readonly mutex = new KeyedMutex();

  constructor(params: PiCairnManagerParams) {
    this.getSessionManager = params.getSessionManager;
    this.options = sanitizePiCairnOptions(params.options);
    this.clock = params.clock ?? defaultClock;
    this.store = new PiBranchSessionStore(
      () => this.getSessionManager(),
      params.appendEntry,
    );
    this.summarizer = new PiSummarizer();
  }

  updateContext(
    getSessionManager: () => PiSessionManagerLike,
    options?: PiCairnOptions,
    model?: PiModelInfo,
  ): void {
    this.getSessionManager = getSessionManager;
    if (options !== undefined) {
      this.options = sanitizePiCairnOptions(options);
    }
    if (model !== undefined) {
      this.activeModel = model;
    }
  }

  getOptions(): PiCairnOptions {
    return this.options;
  }

  hasActiveState(): boolean {
    return this.store.hasActiveEvents();
  }

  /**
   * Returns the effective controllerMode for the active Pi branch without opening
   * or mutating storage on idle branches.
   */
  async getEffectiveControllerMode(
    model?: PiModelInfo,
  ): Promise<ControllerMode> {
    if (!this.hasActiveState()) {
      return this.options.controllerMode ?? DEFAULT_CONTROLLER_MODE;
    }
    const session = await this.getOrOpen(model);
    return session.state.controllerMode;
  }

  private resolveModelId(model?: PiModelInfo): string {
    const info = model ?? this.activeModel;
    const provider = info.provider ?? "pi";
    const id = info.id ?? "default";
    return `${provider}/${id}`;
  }

  /** The model's own context window when valid, else `defaultContextWindow`. */
  private resolveContextWindow(model: PiModelInfo | undefined): number {
    return typeof model?.contextWindow === "number" &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0
      ? model.contextWindow
      : (this.options.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW);
  }

  /**
   * The active branch's conversation messages as Pi's `context` hook sees them (system
   * messages filtered out, so cursor indices align), or `undefined` when Pi cannot build
   * the projection.
   */
  private readBranchMessages(): readonly AgentMessage[] | undefined {
    try {
      return this.getSessionManager()
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    } catch {
      return undefined;
    }
  }

  /**
   * Index in the branch messages where the extension observed the current run start, or
   * `undefined` when none was observed or it cannot be placed on the branch.
   */
  private locateRunStart(messageCount: number): number | undefined {
    const runStart = observedPiRunStart(this);
    if (runStart === undefined) return undefined;
    try {
      const index = locateObservedRunStart(this.getSessionManager(), runStart);
      // Both counts come from the same synchronous read of the branch; the bound only
      // guards against a session manager whose projections disagree.
      return index !== undefined && index <= messageCount ? index : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Index of the running run's prompt for a mid-run close (see `closeAndAdvanceTask`), or
   * `null` when none is found. With no observed start, or one before the task's start (a
   * model close in this run opened the task), the search starts at the task's start. From
   * an observed start at or after it, the run begins at the observed start moved back over
   * the preface just before it (`isRunPreface`: `!cmd` and `!!cmd` output, a custom
   * message, a branch or compaction summary), never before the task's start, so that
   * preface stays with the prompt it precedes. That is the run's prompt unless the search
   * from it finds one past the run's own opening (its prompt, after any preface Pi flushed
   * as the run started): a follow-up Pi delivered inside the run. With nothing found yet
   * (the prompt not appended) it is the run's start too, so a run about to open the task is
   * refused. A task that starts at a compaction summary, with kept messages before the
   * run, is read from the task's start as before run starts were observed.
   */
  private findRunPrompt(
    messages: readonly AgentMessage[],
    taskStart: number,
  ): number | null {
    const runStart = this.locateRunStart(messages.length);
    if (runStart === undefined || runStart < taskStart) {
      return findRunPromptIndex(messages, taskStart);
    }
    let from = runStart;
    while (from > taskStart && isRunPreface(messages[from - 1])) {
      from -= 1;
    }
    // After a compaction the task starts at its summary, and the messages it kept do not
    // tell whether the run opened the task: read the branch from the task's start instead.
    if (messages[taskStart]?.role === "compactionSummary" && from > taskStart) {
      return findRunPromptIndex(messages, taskStart);
    }
    let runBody = runStart;
    while (runBody < messages.length && isRunPreface(messages[runBody])) {
      runBody += 1;
    }
    const found = findRunPromptIndex(messages, from);
    return found !== null && found > runBody ? found : from;
  }

  private buildProvider(model?: PiModelInfo): PiProviderAdapter {
    const info = model ?? this.activeModel;
    const modelId = this.resolveModelId(info);
    const maxContextWindow = this.resolveContextWindow(info);
    return new PiProviderAdapter({
      modelId,
      maxContextWindow,
      cacheTTLMs: this.options.defaultCacheTTLMs ?? DEFAULT_CACHE_TTL_MS,
    });
  }

  private buildBudget(): BudgetConfig {
    return {
      ...DEFAULT_BUDGET_CONFIG,
      ...(sanitizeBudgetPatch(this.options.budget) ?? {}),
    };
  }

  /** Runs `fn` after every previously queued call has settled (FIFO; a rejection does not block the queue). */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(EXCLUSIVE_KEY, fn);
  }

  async getOrOpen(
    model?: PiModelInfo,
  ): Promise<ContextSession<RequestProjection>> {
    if (model !== undefined) {
      this.activeModel = model;
    }
    const sessionId = this.store.resolveActiveCairnSessionId();
    const provider = this.buildProvider(model);
    const sessionExists = await this.store.exists(sessionId);

    if (sessionExists) {
      return ContextSession.resume({
        sessionId,
        store: this.store,
        provider,
        summarizer: this.summarizer,
        clock: this.clock,
        snapshotIntervalEvents: SNAPSHOT_INTERVAL_EVENTS,
      });
    }

    return ContextSession.open({
      sessionId,
      store: this.store,
      provider,
      summarizer: this.summarizer,
      clock: this.clock,
      budget: this.buildBudget(),
      approvalMode: this.options.approvalMode ?? DEFAULT_APPROVAL_MODE,
      controllerMode: this.options.controllerMode ?? DEFAULT_CONTROLLER_MODE,
      coldCacheMode: this.options.coldCacheMode ?? DEFAULT_COLD_CACHE_MODE,
      snapshotIntervalEvents: SNAPSHOT_INTERVAL_EVENTS,
    });
  }

  async loadCursor(): Promise<PiSessionCursor> {
    return this.store.loadCursor();
  }

  /** The cursor (corrected after a lost post-compaction write) and the current era. */
  loadHistoryState(): PiHistoryState {
    return this.store.loadHistoryState();
  }

  async saveCursor(cursor: PiSessionCursor): Promise<void> {
    const sessionId = this.store.resolveActiveCairnSessionId();
    await this.store.saveCursor(sessionId, cursor);
  }

  /**
   * Synchronizes any unsynced Pi branch messages into cairn BEFORE closing the active task,
   * so Task N's final assistant reply is archived verbatim for lossless `cairn_restore`,
   * then closes the task and advances `activeTaskStartIndex` cleanly.
   */
  async closeAndAdvanceTask(
    params: CloseAndAdvanceTaskParams,
  ): Promise<CloseAndAdvanceTaskResult> {
    const nowMs = params.nowMs ?? Date.now();
    const session = await this.getOrOpen(params.model);
    const { cursor, era, cursorEventSeq } = this.loadHistoryState();

    // Read the exact current branch messages from Pi's SessionManager so the final
    // assistant reply of Task N is included in Task N's archive before closing.
    // Pi's `context` hook filters out `role === "system"` before invoking extensions,
    // so we MUST apply the exact same filter here to keep cursor indices aligned.
    const branchMessages = this.readBranchMessages() ?? [];

    // A close can run mid-turn: a model close before its own toolResult exists, and a
    // `/cairn close|abandon` command (Pi runs commands at once, even while a tool call
    // executes). Either way the in-flight call, its prompting user message and its results
    // belong to the next task. Nothing is in flight while the agent is idle.
    // Pi reports the agent busy from `agent_end` until `agent_settled`, and again from the
    // next `_startRun` before its prompt is appended. When the branch ends on a final
    // assistant reply, the run is over: a human or RPC close is an idle one. Final means
    // `stop` with no tool calls (Pi runs those whatever the stop reason) and no silent
    // context overflow (input over the window, which Pi retries after compacting, as it
    // may a `length` reply).
    const tail = branchMessages[branchMessages.length - 1];
    const runFinished =
      params.actor !== "model_autonomous" &&
      tail?.role === "assistant" &&
      tail.stopReason === "stop" &&
      !tail.content.some((block) => block.type === "toolCall") &&
      tail.usage.input + tail.usage.cacheRead <=
        this.resolveContextWindow(params.model ?? this.activeModel);
    const agentIdle = params.agentIdle === true || runFinished;
    const inFlightCallIndex = agentIdle
      ? null
      : findInFlightToolCallIndex(branchMessages);
    // The active task's start, reconciled with the log (a lost close-cursor write leaves
    // the cursor's boundary behind the closed task's recorded turns).
    const branchPlan = planPiHistorySync({
      session,
      messages: branchMessages,
      cursor,
      era,
      cursorEventSeq,
      cursorBoundary: cursor.activeTaskStartIndex,
    });
    const safePrevStart = snapToAtomicBoundary(
      branchMessages,
      branchPlan.boundary,
    );
    // Two closes in one assistant message (parallel tool calls): the first opened the active
    // task at this message (or at the user message preserved just before it) and nothing
    // has been synced into it since. A second close would archive the preserved user
    // message as a near-empty task and prune it from view.
    if (
      params.actor === "model_autonomous" &&
      inFlightCallIndex !== null &&
      safePrevStart > 0 &&
      safePrevStart >= inFlightCallIndex - 1 &&
      safePrevStart <= inFlightCallIndex &&
      cursor.syncedMessageCount <= safePrevStart
    ) {
      throw new Error(
        "This assistant message opened the active task (a close already ran in it), so the task has nothing to close yet. Continue the task and close it once it holds work.",
      );
    }
    // A human or RPC close while the agent runs (`agentIdle: false`): the run's prompt and
    // everything after it start the next task, so the instruction is never dropped while
    // the model streams, between a tool result and the next reply, or mid-chain. The run
    // begins where the extension saw Pi start it (`before_agent_start`), together with the
    // `!cmd` output, custom messages and branch or compaction summary just before it, and
    // never before the active task's start; nothing earlier is taken for its prompt, while
    // a follow-up Pi delivers inside the run still counts as one (`findRunPrompt`).
    // Without an observed start (a restart mid-run, a compaction since, a direct API call)
    // the prompt is read off the branch from the task's start. A model close keeps the
    // in-flight boundary.
    const runPromptIndex =
      params.actor !== "model_autonomous" &&
      params.agentIdle === false &&
      !agentIdle
        ? this.findRunPrompt(branchMessages, safePrevStart)
        : null;
    // The running prompt opened the active task (or was misread as doing so): closing would
    // archive the run and prune its instruction, or, keeping it in view, archive the same
    // run again on every close. Refused until the run finishes; nothing changes.
    if (runPromptIndex !== null && runPromptIndex <= safePrevStart) {
      throw new Error(
        "A run that may have started the current task is still in progress; close or abandon it once the run finishes (Esc, or the RPC `abort` command, stops the run).",
      );
    }
    const syncEndIndex =
      runPromptIndex ??
      computeSyncEndIndex(branchMessages, inFlightCallIndex, safePrevStart);
    const syncSlice =
      syncEndIndex < branchMessages.length
        ? branchMessages.slice(0, syncEndIndex)
        : branchMessages;

    // The whole list is the branch plan's list: reuse it.
    const slicePlan =
      syncSlice === branchMessages
        ? branchPlan
        : planPiHistorySync({
            session,
            messages: syncSlice,
            cursor,
            era,
            cursorEventSeq,
            cursorBoundary: safePrevStart,
          });
    const seqBeforeSync = session.state.lastSeq;
    const syncedCount = await applyPiHistorySync(
      session,
      syncSlice,
      slicePlan,
      nowMs,
      (err) => {
        // The close goes ahead (owner default 5); its archive keeps the turns as first
        // recorded.
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `pi-cairn: close sync could not withdraw ${slicePlan.withdraw.length} turn(s) whose messages changed; the closed task's archive keeps them as first recorded (${message})`,
        );
      },
    );
    // The branch plan still holds unless the sync withdrew or recorded turns.
    const branchPlanAfterSync =
      session.state.lastSeq === seqBeforeSync
        ? branchPlan
        : planPiHistorySync({
            session,
            messages: branchMessages,
            cursor,
            era,
            cursorEventSeq,
            cursorBoundary: safePrevStart,
          });

    const knownCount = Math.max(
      branchMessages.length,
      cursor.lastObservedMessageCount,
    );
    const nextStart =
      branchMessages.length > 0
        ? snapToAtomicBoundary(
            branchMessages,
            inFlightCallIndex !== null || runPromptIndex !== null
              ? syncEndIndex
              : branchMessages.length,
          )
        : knownCount;

    // Turns a context hook already recorded from the messages this close keeps for the
    // next task (a model close's kept prompt, a mid-run close's run) leave the closing
    // task, so they are archived once, in the next task, when the next hook records them.
    const keptTurnIds = turnsKeptForNextTask(
      session,
      branchMessages,
      branchPlanAfterSync,
      era,
      nextStart,
    );
    if (keptTurnIds.length > 0) {
      try {
        await session.withdrawTurns(keptTurnIds);
      } catch (err) {
        // The close goes ahead; the kept messages stay archived with the closed task and
        // in view for the next task (the cursor's boundary, written after it started).
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `pi-cairn: close could not withdraw ${keptTurnIds.length} turn(s) kept for the next task; they stay in the closed task's archive (the next task shows them but does not record them again) (${message})`,
        );
      }
    }

    // Core closes the task active now and archives it under
    // makeArchiveRef(sessionId, closedTaskId): the fallback ref below.
    const closedTaskId = session.state.activeTaskId;
    const closed = await session.closeTask({
      outcome: params.outcome,
      stubLine: params.stubLine,
      ...(params.actor !== undefined ? { actor: params.actor } : {}),
    });
    if (closedTaskId === null) {
      // Unreachable: core's closeTask throws when no task is active.
      throw new InvariantViolationError("No active task to close.");
    }
    const stub = session.state.stubs.get(closed.stubId);
    const nextTaskId = await session.startTask(
      `Task ${session.state.stubs.size + 1}`,
    );

    await this.saveCursor(
      withConverterVersion(
        {
          ...withoutNudgeAnchor(cursor),
          activeTaskStartIndex: nextStart,
          syncedMessageCount: Math.min(syncedCount, nextStart),
          lastObservedMessageCount: knownCount,
          pendingBoundaryAdvance:
            inFlightCallIndex === null &&
            branchMessages.length === 0 &&
            knownCount > 0,
        },
        slicePlan.converterVersion,
      ),
    );

    const sessionId = this.store.resolveActiveCairnSessionId();
    return {
      stubId: closed.stubId,
      archiveRef:
        stub?.archiveRefs[0] ?? makeArchiveRef(sessionId, closedTaskId),
      promotedCount: closed.promotedPinIds.length,
      pendingProposalCount: closed.pendingProposals.length,
      nextTaskId,
      prunedMessageCount: nextStart,
    };
  }

  async projectContext(
    params: ProjectContextParams,
  ): Promise<PiProjectionResult> {
    if (params.model !== undefined) {
      this.activeModel = params.model;
    }

    // Zero-harm fast path: if no cairn events exist on this branch yet AND Zone 4 isn't
    // near compactionThreshold (or zone4NudgeThreshold when controllerMode !== "human"),
    // avoid writing any cairn entries on idle sessions.
    if (!this.hasActiveState()) {
      const budget = this.buildBudget();
      const effectiveMode =
        this.options.controllerMode ?? DEFAULT_CONTROLLER_MODE;
      const nudgeThreshold =
        effectiveMode !== "human" ? resolveZone4NudgeThreshold(budget) : 0;
      const approxTokens = estimatePiMessagesTokens(params.messages);
      const needsAutoMask =
        // `!== false` (not truthiness) keeps 0.6.0's result for any runtime value.
        resolveAutoMask(this.options) !== false &&
        approxTokens >= budget.compactionThreshold;
      const needsNudge =
        nudgeThreshold > 0 &&
        approxTokens >= nudgeThreshold &&
        isNudgeablePiTail(params.messages, 0);
      if (!needsAutoMask && !needsNudge) {
        return unmodifiedResult(
          {
            ...DEFAULT_PI_CURSOR,
            lastObservedMessageCount: params.messages.length,
          },
          null,
        );
      }
    }

    const session = await this.getOrOpen(params.model);
    const { cursor, era, cursorEventSeq } = this.loadHistoryState();
    const modelKey = this.resolveModelId(params.model);
    // Pi runs extensions' `context` handlers in a chain, so an earlier extension may
    // change the hook's messages on every request (a timestamp, truncated old output, a
    // reminder prepended or appended, the oldest messages dropped). History is reconciled
    // and recorded from Pi's persisted branch instead, the list the close and
    // pre-compaction syncs read, so all three compare the same thing; the branch is
    // located in the hook's list (`alignHookMessages`) to show the active task there.
    // Messages an extension added are never recorded. A list that can't be aligned
    // records nothing on this hook; it is pruned at the cursor's boundary when its
    // messages below it are the branch's, index for index, and otherwise shown unpruned
    // (`projectPiContext`). A branch Pi cannot project, or
    // an empty one (a host that does not keep the hook's messages on the branch), falls
    // back to the hook's messages.
    const branch = this.readBranchMessages();
    let historyMessages: readonly AgentMessage[] = params.messages;
    let alignment: PiHookAlignment | undefined;
    let recordHistory = true;
    if (branch !== undefined && branch.length > 0) {
      historyMessages = branch;
      alignment = alignHookMessages(branch, params.messages);
      recordHistory = alignment !== undefined;
    }

    const result = await projectPiContext({
      session,
      cursor,
      era,
      messages: params.messages,
      historyMessages,
      alignment,
      recordHistory,
      // Only the hook's own messages are compared with drift tolerated. The trade-off
      // (core's, on this fallback path only): a real retype of a prompt whose next turn
      // is byte-identical is folded as drift, keeping the first recorded text.
      drift: historyMessages === params.messages,
      cursorEventSeq,
      systemPromptText: params.systemPromptText,
      modelKey,
      options: this.options,
      nowMs: params.nowMs,
      onColdCacheAcknowledged: params.onColdCacheAcknowledged,
    });

    if (cursorNeedsPersist(cursor, result.cursor)) {
      await this.saveCursor(result.cursor);
    }

    return result;
  }

  /**
   * Read-only inspection: returns `snapshot: null` when cairn is inactive on the current
   * Pi branch so inspecting never mutates the JSONL session tree.
   */
  async inspect(model?: PiModelInfo): Promise<PiCairnInspection> {
    if (!this.hasActiveState()) {
      return {
        snapshot: null,
        cursor: { ...DEFAULT_PI_CURSOR },
      };
    }
    const session = await this.getOrOpen(model);
    const cursor = await this.loadCursor();
    return {
      snapshot: session.inspect(),
      cursor,
    };
  }

  /** Estimates whether Pi's automatic threshold compaction can be safely cancelled because cairn pruned Zone 4. */
  async shouldCancelThresholdCompaction(model?: PiModelInfo): Promise<boolean> {
    if (!this.hasActiveState()) return false;
    const cursor = await this.loadCursor();
    if (cursor.activeTaskStartIndex <= 0) return false;
    const branchMessages = this.readBranchMessages();
    if (branchMessages === undefined) return false;
    const activeStart = snapToAtomicBoundary(
      branchMessages,
      Math.min(cursor.activeTaskStartIndex, branchMessages.length),
    );
    const activeSlice = branchMessages.slice(activeStart);
    const activeApproxTokens = activeSlice.reduce(
      (acc, m) => acc + JSON.stringify(m).length / APPROX_CHARS_PER_TOKEN,
      0,
    );
    const maxWindow = this.resolveContextWindow(model);
    return activeApproxTokens < maxWindow * THRESHOLD_COMPACTION_CANCEL_RATIO;
  }

  async acknowledgeNextColdCache(): Promise<void> {
    const cursor = await this.loadCursor();
    await this.saveCursor({
      ...cursor,
      acknowledgeNextColdCache: true,
    });
  }

  /**
   * Records the branch messages no context hook has synced yet, such as a turn's final reply
   * when Pi compacts right after it, so compaction (which resets the cursor to the kept
   * messages) never drops them from cairn's archive. Runs in Pi's `session_before_compact`,
   * which also fires mid-run (Pi compacts before the next assistant response); an
   * unfinished tool exchange at the tail stays unsynced.
   */
  async syncUnsyncedBranchMessages(
    model?: PiModelInfo,
    nowMs = Date.now(),
  ): Promise<void> {
    if (!this.hasActiveState()) return;
    const { cursor, era, cursorEventSeq } = this.loadHistoryState();
    // A close that could not read the branch left its boundary to the next context hook.
    if (cursor.pendingBoundaryAdvance) return;
    const branchMessages = this.readBranchMessages();
    if (branchMessages === undefined) return;
    const session = await this.getOrOpen(model);
    const plan = planPiHistorySync({
      session,
      messages: branchMessages,
      cursor,
      era,
      cursorEventSeq,
      cursorBoundary: cursor.activeTaskStartIndex,
    });
    const nextSyncedCount = await applyPiHistorySync(
      session,
      branchMessages,
      plan,
      nowMs,
    );
    if (
      nextSyncedCount !== cursor.syncedMessageCount ||
      plan.converterVersion !== cursor.converterVersion
    ) {
      await this.saveCursor(
        withConverterVersion(
          { ...cursor, syncedMessageCount: nextSyncedCount },
          plan.converterVersion,
        ),
      );
    }
  }

  /**
   * After a Pi compaction: the active task's view starts at the summary, and the summary
   * and kept messages (recorded before the compaction) count as synced, so they are not
   * recorded again. `compactionEntry` is the event's entry (default: the branch's latest).
   * When Pi cannot project the branch nothing is saved: the next load detects the cursor
   * older than the compaction and derives the same values.
   */
  async onPiCompacted(compactionEntry?: {
    readonly id: string;
  }): Promise<void> {
    if (!this.hasActiveState()) return;
    const sm = this.getSessionManager();
    let entryId = compactionEntry?.id;
    if (entryId === undefined) {
      try {
        const compactions = sm
          .getBranch()
          .filter((entry) => entry.type === "compaction");
        entryId = compactions[compactions.length - 1]?.id;
      } catch {
        return;
      }
    }
    let keptCount: number | undefined;
    if (entryId !== undefined) {
      keptCount = computeKeptBaseline(sm, entryId);
    } else {
      // No compaction entry on the branch (a host that reports one it did not append):
      // the visible list is what was kept.
      keptCount = this.readBranchMessages()?.length;
    }
    if (keptCount === undefined) return;
    const cursor = await this.loadCursor();
    await this.saveCursor(cursorAfterPiCompaction(cursor, keptCount));
  }

  async resetSession(nowMs = Date.now()): Promise<void> {
    await this.store.reset(nowMs);
  }
}
