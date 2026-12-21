import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type ArchiveRef,
  type BudgetConfig,
  type Clock,
  ContextSession,
  type ControllerMode,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type EpistemicAuthority,
  KeyedMutex,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionInspection,
  type StubId,
  type TaskCloseOutcome,
  type TaskId,
} from "@sayedhfatimi/cairn/core";
import {
  type AppendCustomEntryFn,
  PiBranchSessionStore,
  type PiSessionManagerLike,
} from "./branch-store.js";
import { sanitizeBudgetPatch } from "./config.js";
import {
  convertPiMessagesToTurns,
  estimatePiMessagesTokens,
  isNudgeablePiTail,
  snapToAtomicBoundary,
} from "./pi-messages.js";
import { type PiProjectionResult, projectPiContext } from "./projector.js";
import { PiProviderAdapter, PiSummarizer } from "./provider-bridge.js";
import {
  APPROX_CHARS_PER_TOKEN,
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

/** The manager serialises everything on one queue: one Pi process, one active branch. */
const EXCLUSIVE_KEY = "pi-cairn";

export interface PiCairnManagerParams {
  readonly getSessionManager: () => PiSessionManagerLike;
  readonly appendEntry: AppendCustomEntryFn;
  readonly options?: PiCairnOptions;
  readonly clock?: Clock;
}

export interface CloseAndAdvanceTaskParams {
  readonly outcome: TaskCloseOutcome;
  readonly stubLine: string;
  readonly actor?: EpistemicAuthority;
  readonly model?: PiModelInfo;
  readonly nowMs?: number;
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
  readonly model?: PiModelInfo;
  readonly nowMs?: number;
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
    this.options = params.options ?? {};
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
      this.options = options;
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

  private buildProvider(model?: PiModelInfo): PiProviderAdapter {
    const info = model ?? this.activeModel;
    const modelId = this.resolveModelId(info);
    const maxContextWindow =
      typeof info.contextWindow === "number" &&
      Number.isFinite(info.contextWindow) &&
      info.contextWindow > 0
        ? info.contextWindow
        : (this.options.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW);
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
    const cursor = await this.loadCursor();

    // Read the exact current branch messages from Pi's SessionManager so the final
    // assistant reply of Task N is included in Task N's archive before closing.
    // Pi's `context` hook filters out `role === "system"` before invoking extensions,
    // so we MUST apply the exact same filter here to keep cursor indices aligned.
    let branchMessages: readonly AgentMessage[] = [];
    try {
      branchMessages = this.getSessionManager()
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    } catch {
      branchMessages = [];
    }

    // Detect an in-flight assistant tool-call message at the tail (model-invoked close
    // runs mid-turn before its toolResult is appended). When Pi executes multiple tool
    // calls sequentially from a single assistant message, earlier tool calls' toolResults
    // may already sit after that assistant message, so walk backward past trailing
    // toolResult messages before checking for an unpaired toolCall.
    let inFlightCallIndex: number | null = null;
    if (params.actor === "model_autonomous" && branchMessages.length > 0) {
      let tailIdx = branchMessages.length - 1;
      const trailingResultIds = new Set<string>();
      while (tailIdx >= 0 && branchMessages[tailIdx]?.role === "toolResult") {
        const toolResult = branchMessages[tailIdx] as ToolResultMessage;
        trailingResultIds.add(toolResult.toolCallId);
        tailIdx -= 1;
      }
      const tailMsg = tailIdx >= 0 ? branchMessages[tailIdx] : undefined;
      if (tailMsg !== undefined && tailMsg.role === "assistant") {
        const hasUnpairedCall = tailMsg.content.some(
          (b) => b.type === "toolCall" && !trailingResultIds.has(b.id),
        );
        if (hasUnpairedCall) {
          inFlightCallIndex = tailIdx;
        }
      }
    }
    const safePrevStart = snapToAtomicBoundary(
      branchMessages,
      Math.min(cursor.activeTaskStartIndex, branchMessages.length),
    );
    const preservePrecedingUser =
      inFlightCallIndex !== null &&
      inFlightCallIndex > 0 &&
      inFlightCallIndex - 1 > safePrevStart &&
      branchMessages[inFlightCallIndex - 1]?.role === "user";
    const syncEndIndex =
      preservePrecedingUser && inFlightCallIndex !== null
        ? inFlightCallIndex - 1
        : (inFlightCallIndex ?? branchMessages.length);
    const syncSlice =
      syncEndIndex < branchMessages.length
        ? branchMessages.slice(0, syncEndIndex)
        : branchMessages;

    let syncedCount = Math.min(cursor.syncedMessageCount, syncSlice.length);
    if (syncSlice.length > syncedCount) {
      const { turns, nextSyncedCount } = convertPiMessagesToTurns(
        syncSlice,
        syncedCount,
        nowMs,
        session.state.turns.size,
      );
      for (const turn of turns) {
        if (turn.kind === "assistant_turn") {
          await session.recordResponse(turn);
        } else {
          await session.recordTurn(turn);
        }
      }
      syncedCount = nextSyncedCount;
    }

    const closed = await session.closeTask({
      outcome: params.outcome,
      stubLine: params.stubLine,
      ...(params.actor !== undefined ? { actor: params.actor } : {}),
    });
    const stub = session.state.stubs.get(closed.stubId);
    const nextTaskId = await session.startTask(
      `Task ${session.state.stubs.size + 1}`,
    );

    const knownCount = Math.max(
      branchMessages.length,
      cursor.lastObservedMessageCount,
    );
    const nextStart =
      branchMessages.length > 0
        ? snapToAtomicBoundary(
            branchMessages,
            inFlightCallIndex !== null ? syncEndIndex : branchMessages.length,
          )
        : knownCount;

    const {
      nudgedTaskId: _nt,
      nudgedMsgIndex: _ni,
      nudgedMessage: _nm,
      ...cursorBase
    } = cursor;
    await this.saveCursor({
      ...cursorBase,
      activeTaskStartIndex: nextStart,
      syncedMessageCount: Math.min(syncedCount, nextStart),
      lastObservedMessageCount: knownCount,
      pendingBoundaryAdvance:
        inFlightCallIndex === null &&
        branchMessages.length === 0 &&
        knownCount > 0,
    });

    const sessionId = this.store.resolveActiveCairnSessionId();
    return {
      stubId: closed.stubId,
      archiveRef:
        stub?.archiveRefs[0] ?? (`cairn://${sessionId}` as ArchiveRef),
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
        return {
          modified: false,
          cursor: {
            ...DEFAULT_PI_CURSOR,
            lastObservedMessageCount: params.messages.length,
          },
          prunedCount: 0,
          maskedCount: 0,
          zone23Injected: false,
          prefixFingerprint: null,
        };
      }
    }

    const session = await this.getOrOpen(params.model);
    const cursor = await this.loadCursor();
    const modelKey = this.resolveModelId(params.model);

    const result = await projectPiContext({
      session,
      cursor,
      messages: params.messages,
      systemPromptText: params.systemPromptText,
      modelKey,
      options: this.options,
      nowMs: params.nowMs,
    });

    if (
      result.cursor.activeTaskStartIndex !== cursor.activeTaskStartIndex ||
      result.cursor.syncedMessageCount !== cursor.syncedMessageCount ||
      result.cursor.pendingBoundaryAdvance !== cursor.pendingBoundaryAdvance ||
      result.cursor.acknowledgeNextColdCache !==
        cursor.acknowledgeNextColdCache ||
      result.cursor.nudgedTaskId !== cursor.nudgedTaskId ||
      result.cursor.nudgedMsgIndex !== cursor.nudgedMsgIndex ||
      result.cursor.nudgedMessage !== cursor.nudgedMessage
    ) {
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
    let branchMessages: readonly AgentMessage[] = [];
    try {
      branchMessages = this.getSessionManager()
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    } catch {
      return false;
    }
    const safeStart = snapToAtomicBoundary(
      branchMessages,
      Math.min(cursor.activeTaskStartIndex, branchMessages.length),
    );
    const activeSlice = branchMessages.slice(safeStart);
    const activeApproxTokens = activeSlice.reduce(
      (acc, m) => acc + JSON.stringify(m).length / APPROX_CHARS_PER_TOKEN,
      0,
    );
    const maxWindow =
      typeof model?.contextWindow === "number" &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0
        ? model.contextWindow
        : (this.options.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW);
    return activeApproxTokens < maxWindow * THRESHOLD_COMPACTION_CANCEL_RATIO;
  }

  async acknowledgeNextColdCache(): Promise<void> {
    const cursor = await this.loadCursor();
    await this.saveCursor({
      ...cursor,
      acknowledgeNextColdCache: true,
    });
  }

  async onPiCompacted(): Promise<void> {
    if (!this.hasActiveState()) return;
    const cursor = await this.loadCursor();
    // Reconcile syncedMessageCount against Pi's post-compaction kept messages so kept turns
    // are NOT re-archived as duplicate turns on the next context hook.
    let keptCount = 0;
    try {
      keptCount = this.getSessionManager()
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system").length;
    } catch {
      keptCount = 0;
    }
    const {
      nudgedTaskId: _nt,
      nudgedMsgIndex: _ni,
      nudgedMessage: _nm,
      ...cursorBase
    } = cursor;
    await this.saveCursor({
      ...cursorBase,
      activeTaskStartIndex: 0,
      syncedMessageCount: keptCount,
      lastObservedMessageCount: keptCount,
      pendingBoundaryAdvance: false,
    });
  }

  async resetSession(nowMs = Date.now()): Promise<void> {
    await this.store.reset(nowMs);
  }
}
