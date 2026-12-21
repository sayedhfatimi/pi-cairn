import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  type BudgetConfig,
  type Clock,
  ContextSession,
  type ControllerMode,
  DEFAULT_BUDGET_CONFIG,
  defaultClock,
  type EpistemicAuthority,
  type RequestProjection,
  resolveZone4NudgeThreshold,
  type SessionSnapshot,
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
  projectPiContext,
  snapToAtomicBoundary,
} from "./projector.js";
import {
  type PiModelInfo,
  PiProviderAdapter,
  PiSummarizer,
} from "./provider-bridge.js";
import {
  DEFAULT_PI_CURSOR,
  type PiCairnOptions,
  type PiSessionCursor,
} from "./types.js";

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
  private queue: Promise<void> = Promise.resolve();

  private async serialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.queue;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queue = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  constructor(params: {
    readonly getSessionManager: () => PiSessionManagerLike;
    readonly appendEntry: AppendCustomEntryFn;
    readonly options?: PiCairnOptions;
    readonly clock?: Clock;
  }) {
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
      return this.options.controllerMode ?? "autonomous";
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
        : (this.options.defaultContextWindow ?? 200_000);
    return new PiProviderAdapter({
      modelId,
      maxContextWindow,
      cacheTTLMs: this.options.defaultCacheTTLMs ?? 5 * 60 * 1_000,
    });
  }

  private buildBudget(): BudgetConfig {
    return {
      ...DEFAULT_BUDGET_CONFIG,
      ...(sanitizeBudgetPatch(this.options.budget) ?? {}),
    };
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.serialized(fn);
  }

  async getOrOpen(
    model?: PiModelInfo,
  ): Promise<ContextSession<RequestProjection>> {
    if (model !== undefined) {
      this.activeModel = model;
    }
    const sessionId = this.store.resolveActiveCairnSessionId();
    const provider = this.buildProvider(model);
    const exists = await this.store.exists(sessionId);

    if (exists) {
      return ContextSession.resume({
        sessionId,
        store: this.store,
        provider,
        summarizer: this.summarizer,
        clock: this.clock,
        snapshotIntervalEvents: 10,
      });
    }

    return ContextSession.open({
      sessionId,
      store: this.store,
      provider,
      summarizer: this.summarizer,
      clock: this.clock,
      budget: this.buildBudget(),
      approvalMode: this.options.approvalMode ?? "strict",
      controllerMode: this.options.controllerMode ?? "autonomous",
      coldCacheMode: this.options.coldCacheMode ?? "advisory",
      snapshotIntervalEvents: 10,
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
  async closeAndAdvanceTask(params: {
    readonly outcome: "completed" | "abandoned";
    readonly stubLine: string;
    readonly actor?: EpistemicAuthority;
    readonly model?: PiModelInfo;
    readonly nowMs?: number;
  }): Promise<{
    readonly stubId: string;
    readonly archiveRef: string;
    readonly promotedCount: number;
    readonly pendingProposalCount: number;
    readonly nextTaskId: string;
    readonly prunedMessageCount: number;
  }> {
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
        const tr = branchMessages[tailIdx] as ToolResultMessage;
        trailingResultIds.add(tr.toolCallId);
        tailIdx -= 1;
      }
      const tailMsg = tailIdx >= 0 ? branchMessages[tailIdx] : undefined;
      if (tailMsg !== undefined && tailMsg.role === "assistant") {
        const hasUnpairedCall = (tailMsg as AssistantMessage).content.some(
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
      archiveRef: stub?.archiveRefs[0] ?? `cairn://${sessionId}`,
      promotedCount: closed.promotedPinIds.length,
      pendingProposalCount: closed.pendingProposals.length,
      nextTaskId,
      prunedMessageCount: nextStart,
    };
  }

  async projectContext(params: {
    readonly messages: readonly AgentMessage[];
    readonly systemPromptText: string;
    readonly model?: PiModelInfo;
    readonly nowMs?: number;
  }) {
    if (params.model !== undefined) {
      this.activeModel = params.model;
    }

    // Zero-harm fast path: if no cairn events exist on this branch yet AND Zone 4 isn't
    // near compactionThreshold (or zone4NudgeThreshold when controllerMode !== "human"),
    // avoid writing any cairn entries on idle sessions.
    if (!this.hasActiveState()) {
      const budget = this.buildBudget();
      const effectiveMode = this.options.controllerMode ?? "autonomous";
      const nudgeThreshold =
        effectiveMode !== "human" ? resolveZone4NudgeThreshold(budget) : 0;
      const approxTokens = estimatePiMessagesTokens(params.messages);
      const needsAutoMask =
        this.options.autoMask !== false &&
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
  async inspect(model?: PiModelInfo): Promise<{
    readonly snapshot: SessionSnapshot | null;
    readonly cursor: PiSessionCursor;
  }> {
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
      (acc, m) => acc + JSON.stringify(m).length / 4,
      0,
    );
    const maxWindow =
      typeof model?.contextWindow === "number" &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0
        ? model.contextWindow
        : (this.options.defaultContextWindow ?? 200_000);
    return activeApproxTokens < maxWindow * 0.6;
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

/** Concise one-line TUI footer status string (returns undefined when cairn is inactive). */
export function formatStatusBar(
  snapshot: SessionSnapshot | null,
  cursor: PiSessionCursor,
): string | undefined {
  if (snapshot === null) return undefined;
  const totalPins =
    snapshot.consolidatedPins.length + snapshot.inPlacePins.length;
  const hasActivity =
    snapshot.livingPlan !== null ||
    totalPins > 0 ||
    snapshot.activeLessons.length > 0 ||
    snapshot.activeStubs.length > 0 ||
    snapshot.pendingProposals.length > 0 ||
    snapshot.controllerMode !== "human" ||
    cursor.activeTaskStartIndex > 0;

  if (!hasActivity) return undefined;

  const rawTaskId = snapshot.activeTask?.taskId;
  const taskLabel =
    rawTaskId === undefined
      ? "idle"
      : rawTaskId.length > 14
        ? `T${snapshot.taskCount}`
        : rawTaskId;
  const modeSuffix =
    snapshot.controllerMode === "autonomous"
      ? "[auto]"
      : snapshot.controllerMode === "reversible"
        ? "[rev]"
        : "";
  const parts: string[] = [`cairn${modeSuffix}:${taskLabel}`];
  if (totalPins > 0) {
    parts.push(`${totalPins}pin`);
  }
  if (snapshot.pendingProposals.length > 0) {
    parts.push(`${snapshot.pendingProposals.length}prop`);
  }
  if (cursor.activeTaskStartIndex > 0) {
    parts.push(`${cursor.activeTaskStartIndex}pruned`);
  }
  return parts.join(" ");
}

/** Formats cairn's authoritative Zones 2–3 as preservation instructions for Pi compaction. */
export function formatCompactionPreservation(
  snapshot: SessionSnapshot,
): string | undefined {
  const sections: string[] = [];
  if (snapshot.livingPlan !== null) {
    sections.push(
      `Living Plan (rev ${snapshot.livingPlan.revision}):\n${snapshot.livingPlan.content}`,
    );
  }
  const allPins = [...snapshot.consolidatedPins, ...snapshot.inPlacePins];
  if (allPins.length > 0) {
    sections.push(
      "Authoritative Pins (preserve verbatim):\n" +
        allPins
          .map(
            (p) =>
              `- [${p.pinId}${p.authority === "model_autonomous" ? ", MODEL" : ""}] ${p.content}`,
          )
          .join("\n"),
    );
  }
  if (snapshot.activeLessons.length > 0) {
    sections.push(
      "Lessons:\n" +
        snapshot.activeLessons
          .map((l) => `- [${l.lessonId}] ${l.content}`)
          .join("\n"),
    );
  }
  if (snapshot.activeStubs.length > 0) {
    sections.push(
      "Archived Task Stubs:\n" +
        snapshot.activeStubs
          .map(
            (s) =>
              `- [${s.outcome}${s.authority === "model_autonomous" ? ", MODEL" : ""}] ${s.summaryLine} (${s.archiveRefs.join(", ")})`,
          )
          .join("\n"),
    );
  }
  if (sections.length === 0) return undefined;
  return `Preserve the following authoritative cairn state verbatim in the summary:\n\n${sections.join("\n\n")}`;
}

export interface FormatInspectionOptions {
  readonly nowMs?: number;
  readonly cacheTTLMs?: number;
}

/** Renders a human-readable HUD snapshot for `/cairn inspect` and `cairn_inspect`. */
export function formatInspection(
  snapshot: SessionSnapshot | null,
  cursor: PiSessionCursor,
  opts?: FormatInspectionOptions,
): string {
  if (snapshot === null) {
    return "cairn session: inactive on this Pi branch (no Living Plan, Pins, Lessons, or Tasks recorded yet; run /cairn plan <text> or /cairn pin <text> to start).";
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const cacheTTLMs = opts?.cacheTTLMs ?? 5 * 60 * 1_000;
  let cacheStatus = "idle n/a (no requests sent yet)";
  if (snapshot.lastRequestAt !== null) {
    const idleSec = Math.max(
      0,
      Math.round((nowMs - snapshot.lastRequestAt) / 1_000),
    );
    const ttlSec = Math.round(cacheTTLMs / 1_000);
    const stateLabel =
      nowMs - snapshot.lastRequestAt > cacheTTLMs
        ? "COLD (closing/pruning is cache-free now)"
        : "WARM";
    cacheStatus = `idle ${idleSec}s / ${ttlSec}s TTL (${stateLabel})`;
  }

  const planPreview =
    snapshot.livingPlan === null
      ? "(none)"
      : `rev ${snapshot.livingPlan.revision} — ${
          snapshot.livingPlan.content.length > 100
            ? `${snapshot.livingPlan.content.slice(0, 100).replace(/\s+/g, " ")}...`
            : snapshot.livingPlan.content.replace(/\s+/g, " ")
        }`;

  const nudgeThreshold = resolveZone4NudgeThreshold(snapshot.budget);
  const nudgeSummary =
    snapshot.controllerMode !== "human"
      ? `, nudge ${nudgeThreshold > 0 ? nudgeThreshold : "off"}`
      : "";
  const lines: string[] = [
    `cairn session: ${snapshot.sessionId ?? "unopened"} (events=${snapshot.eventCount}, mode=${snapshot.approvalMode}, controller=${snapshot.controllerMode}, coldCache=${snapshot.coldCacheMode})`,
    `Active task: ${snapshot.activeTask?.taskId ?? "none"} (${snapshot.activeTask?.turnIds.length ?? 0} archived turns, Zone 4 pruned prefix=${cursor.activeTaskStartIndex} Pi msgs)`,
    `Window & Cache: ~${snapshot.activeTaskEstimatedTokens} working tok (compaction threshold ${snapshot.budget.compactionThreshold}${nudgeSummary}) | ${cacheStatus}`,
    `Living Plan: ${planPreview}`,
    `Pins: ${snapshot.consolidatedPins.length} consolidated (Zone 3), ${snapshot.inPlacePins.length} in-place (Zone 4)`,
    `Lessons: ${snapshot.activeLessons.length} | Task Stubs: ${snapshot.activeStubs.length} | Pending Proposals: ${snapshot.pendingProposals.length}`,
    `Mask Batches: ${snapshot.maskBatchCount} | Compactions: ${snapshot.compactionCount} | Restored Spans: ${snapshot.restoredSpanCount}`,
    `Prefix FP: ${snapshot.lastPrefixFingerprint ? snapshot.lastPrefixFingerprint.slice(0, 12) : "(none)"} | Model: ${snapshot.lastModelId ?? cursor.lastModelId ?? "unknown"}`,
  ];

  if (snapshot.consolidatedPins.length > 0) {
    lines.push("Consolidated Pins (Zone 3):");
    for (const p of snapshot.consolidatedPins) {
      const tag = p.authority === "model_autonomous" ? " [MODEL]" : "";
      lines.push(`  - ${p.pinId}${tag}: ${p.content}`);
    }
  }
  if (snapshot.inPlacePins.length > 0) {
    lines.push(
      "In-Place Mid-Task Pins (Zone 4 — promotes to Zone 3 on /cairn close):",
    );
    for (const p of snapshot.inPlacePins) {
      const tag = p.authority === "model_autonomous" ? " [MODEL]" : "";
      lines.push(`  - ${p.pinId}${tag}: ${p.content}`);
    }
  }
  if (snapshot.activeLessons.length > 0) {
    lines.push("Active Lessons (Zone 3):");
    for (const l of snapshot.activeLessons) {
      lines.push(`  - ${l.lessonId}: ${l.content}`);
    }
  }
  if (snapshot.activeStubs.length > 0) {
    lines.push("Archived Task Stubs:");
    for (const stub of snapshot.activeStubs) {
      const tag = stub.authority === "model_autonomous" ? ", MODEL" : "";
      lines.push(
        `  - [${stub.outcome}${tag}] ${stub.summaryLine} (${stub.archiveRefs.join(", ")})`,
      );
    }
  }
  if (snapshot.pendingProposals.length > 0) {
    lines.push(
      "Pending Proposals (use /cairn approve <id> or /cairn reject <id>):",
    );
    for (const prop of snapshot.pendingProposals) {
      const suffix =
        prop.payload.kind === "plan" ? ` (reason: ${prop.payload.reason})` : "";
      lines.push(
        `  - ${prop.proposalId} (${prop.kind}): ${prop.payload.content}${suffix}`,
      );
    }
  }

  return lines.join("\n");
}
