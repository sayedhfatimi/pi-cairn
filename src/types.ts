import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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

/** The active Pi model's identity and context window (`undefined` before a model is set). */
export function toModelInfo(ctx: ExtensionContext): PiModelInfo | undefined {
  if (ctx.model === undefined) return undefined;
  return {
    provider: ctx.model.provider,
    id: ctx.model.id,
    contextWindow: ctx.model.contextWindow,
  };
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

/** Fallback context window when the active model reports none (`defaultContextWindow`). */
export const DEFAULT_CONTEXT_WINDOW = 200_000;
/** Fallback prompt-cache TTL (`defaultCacheTTLMs`). */
export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "strict";
export const DEFAULT_CONTROLLER_MODE: ControllerMode = "autonomous";
export const DEFAULT_COLD_CACHE_MODE: ColdCacheMode = "advisory";
export const DEFAULT_AUTO_MASK = true;
/**
 * `ContextSession` snapshot cadence (committed events) for Pi sessions, kept in memory
 * only (`PiBranchSessionStore`). opencode-cairn writes no automatic snapshots since 0.11.0.
 */
export const SNAPSHOT_INTERVAL_EVENTS = 10;
/** Rough characters-per-token estimate for host messages (no tokenizer). */
export const APPROX_CHARS_PER_TOKEN = 4;

/** Effective `autoMask` option (on unless set to `false`). */
export function resolveAutoMask(options: PiCairnOptions): boolean {
  return options.autoMask ?? DEFAULT_AUTO_MASK;
}

export const DEFAULT_PI_CURSOR: PiSessionCursor = {
  activeTaskStartIndex: 0,
  syncedMessageCount: 0,
  lastObservedMessageCount: 0,
  pendingBoundaryAdvance: false,
  acknowledgeNextColdCache: false,
};

/**
 * Which cursor keys make the context hook persist a new `cairn:cursor` entry when they
 * change. The mapped type makes a new cursor key a compile error until it is listed here.
 * `lastObservedMessageCount` and `lastModelId` change on almost every hook and are written
 * only together with another change (see tracker B13).
 */
const CURSOR_KEY_PERSISTS: {
  readonly [K in keyof Required<PiSessionCursor>]: boolean;
} = {
  activeTaskStartIndex: true,
  syncedMessageCount: true,
  lastObservedMessageCount: false,
  pendingBoundaryAdvance: true,
  acknowledgeNextColdCache: true,
  lastModelId: false,
  nudgedTaskId: true,
  nudgedMsgIndex: true,
  nudgedMessage: true,
  converterVersion: true,
};

const CURSOR_PERSIST_KEYS = (
  Object.keys(CURSOR_KEY_PERSISTS) as (keyof PiSessionCursor)[]
).filter((key) => CURSOR_KEY_PERSISTS[key]);

/** True when `next` differs from `prev` in a key that warrants a new `cairn:cursor` entry. */
export function cursorNeedsPersist(
  prev: PiSessionCursor,
  next: PiSessionCursor,
): boolean {
  return CURSOR_PERSIST_KEYS.some((key) => next[key] !== prev[key]);
}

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
