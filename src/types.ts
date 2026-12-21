import type {
  ApprovalMode,
  BudgetConfig,
  CanonicalEvent,
  ColdCacheMode,
  ControllerMode,
  HarnessCursorBase,
  SessionId,
} from "@sayedhfatimi/cairn/core";

export interface PiModelInfo {
  readonly provider?: string;
  readonly id?: string;
  readonly contextWindow?: number;
}

export interface PiCairnOptions {
  /** Epistemic approval mode for model-proposed pins/lessons/plan updates. Default: "strict". */
  readonly approvalMode?: ApprovalMode;
  /** Controller authority mode ("human" | "reversible" | "autonomous"). Default: "autonomous". */
  readonly controllerMode?: ControllerMode;
  /** Cold-cache guardrail mode when resuming after idle > cacheTTL. Default: "advisory". */
  readonly coldCacheMode?: ColdCacheMode;
  /** Automatically run Stage-1 deterministic masking when Zone 4 exceeds compactionThreshold. Default: true. */
  readonly autoMask?: boolean;
  /** Fallback context window when active model omits contextWindow. Default: 200_000. */
  readonly defaultContextWindow?: number;
  /** Default prompt-cache TTL in ms for cold-cache detection. Default: 300_000 (5 min). */
  readonly defaultCacheTTLMs?: number;
  /** Show compact cairn status in Pi's TUI footer bar when UI is available. Default: true. */
  readonly showStatus?: boolean;
  /** Partial cairn BudgetConfig overrides. */
  readonly budget?: Partial<BudgetConfig>;
}

/**
 * Pi's persisted `cairn:cursor` entry: core `HarnessCursorBase` with the two booleans required.
 */
export interface PiSessionCursor extends HarnessCursorBase {
  /** Index in Pi's projected conversation messages where the active cairn task starts. */
  readonly activeTaskStartIndex: number;
  /** Number of Pi conversation messages already synced into cairn TurnRecorded events. */
  readonly syncedMessageCount: number;
  /** Last observed Pi conversation message count (fallback when closing outside context). */
  readonly lastObservedMessageCount: number;
  /** When true, the next context hook advances activeTaskStartIndex if close ran before final message sync. */
  readonly pendingBoundaryAdvance: boolean;
  /** When true, the next context hook acknowledges any ColdCacheConfirmation guardrail once. */
  readonly acknowledgeNextColdCache: boolean;
  /** Last active provider/model string ("provider/modelId") to detect mid-session switches. */
  readonly lastModelId?: string;
  /** Active taskId for which a once-per-task Zone 4 pressure nudge was anchored. */
  readonly nudgedTaskId?: string;
  /** Absolute Pi message index where the deterministic Zone 4 pressure nudge is anchored. */
  readonly nudgedMsgIndex?: number;
  /** Exact deterministic Zone 4 pressure nudge text re-applied at `nudgedMsgIndex` for KV-cache stability. */
  readonly nudgedMessage?: string;
}

export const DEFAULT_PI_CURSOR: PiSessionCursor = {
  activeTaskStartIndex: 0,
  syncedMessageCount: 0,
  lastObservedMessageCount: 0,
  pendingBoundaryAdvance: false,
  acknowledgeNextColdCache: false,
};

export const CAIRN_EVENT_ENTRY_TYPE = "cairn:event" as const;
export const CAIRN_CURSOR_ENTRY_TYPE = "cairn:cursor" as const;
export const CAIRN_RESET_ENTRY_TYPE = "cairn:reset" as const;

export interface CairnEventEntryData {
  readonly sessionId: SessionId;
  readonly event: CanonicalEvent;
}

export interface CairnCursorEntryData {
  readonly sessionId: SessionId;
  readonly cursor: PiSessionCursor;
}

export interface CairnResetEntryData {
  readonly resetAt: number;
}
