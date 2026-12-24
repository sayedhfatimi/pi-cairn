import type { AgentMessage } from "@earendil-works/pi-agent-core";

// Pi runs extensions' `context` handlers in a chain, so an earlier extension may hand
// pi-cairn a list that differs from Pi's persisted branch: messages rewritten in place,
// a reminder prepended or appended, the oldest messages dropped (a sliding window).
// History is recorded from the branch, and only when the two lists align (owner answer C);
// the boundary and the nudge anchor are kept in branch indices. What the model sees
// follows one rule whether or not they align (owner, 2026-12-24): the hook's messages
// before the active task's first message are pruned (`activeStartInHook`).

/** Where the branch's messages sit in the hook's list. */
export interface PiHookAlignment {
  /**
   * `true`: hook index i is branch index i (every identity in place, an equal-length list
   * the identity alignment can't align, or the branch found in order at the start of a
   * longer list). Indices past the branch's end continue one for one in both directions.
   */
  readonly positional: boolean;
  /** Hook index of each branch message; -1 for one the hook's list dropped (a leading run only). */
  readonly hookIndexOf: readonly number[];
  /** Branch index of each hook message; -1 for one an earlier extension added. */
  readonly branchIndexOf: readonly number[];
  /**
   * `true`: index for index only because the identity alignment failed on an equal-length
   * list (0.9.1's alignment, used for recording); the view still searches the list.
   */
  readonly indexFallback: boolean;
}

/**
 * A message's identity: its role and `timestamp`, and a tool result's `toolCallId`. A
 * custom message's is its role and content without the timestamp: Pi stamps the run's
 * copy of one (an extension's `before_agent_start` or steered message) differently from
 * the branch's.
 */
function identityKey(message: AgentMessage): string | undefined {
  if (message.role === "custom") return `custom:${contentKey(message)}`;
  const timestamp = (message as { readonly timestamp?: unknown }).timestamp;
  if (typeof timestamp !== "number") return undefined;
  const toolCallId =
    message.role === "toolResult" ? `:${message.toolCallId}` : "";
  return `${message.role}:${timestamp}${toolCallId}`;
}

const ABSENT = -1;
const AMBIGUOUS = -2;

/** The hook's list indexed by identity, so each lookup costs a search, not a scan. */
class HookIndex {
  private readonly byKey = new Map<string, number[]>();
  private readonly serializedCache = new Map<number, string>();

  constructor(private readonly hook: readonly AgentMessage[]) {
    hook.forEach((message, q) => {
      const key = identityKey(message);
      if (key === undefined) return;
      const positions = this.byKey.get(key);
      if (positions === undefined) this.byKey.set(key, [q]);
      else positions.push(q);
    });
  }

  private serializedAt(q: number): string {
    let text = this.serializedCache.get(q);
    if (text === undefined) {
      text = JSON.stringify(this.hook[q]);
      this.serializedCache.set(q, text);
    }
    return text;
  }

  /**
   * Position of `message` at or after `from`: the only hook message there with the same
   * identity (an extension may have rewritten its content), or among several, the first
   * serialized-equal one, else the first equal but for its timestamp. `ABSENT` when none
   * has its identity; `AMBIGUOUS` when several do and none is equal (they can't be told
   * apart). A message with no timestamp is found by serialized equality alone (else
   * `ABSENT`).
   */
  find(message: AgentMessage, from: number): number {
    const key = identityKey(message);
    if (key === undefined) {
      const text = JSON.stringify(message);
      for (let q = from; q < this.hook.length; q += 1) {
        if (this.serializedAt(q) === text) return q;
      }
      return ABSENT;
    }
    const positions = this.byKey.get(key) ?? [];
    let lo = 0;
    let hi = positions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((positions[mid] ?? 0) < from) lo = mid + 1;
      else hi = mid;
    }
    const candidates = positions.slice(lo);
    if (candidates.length === 0) return ABSENT;
    if (candidates.length === 1) return candidates[0] ?? ABSENT;
    const text = JSON.stringify(message);
    const equal = candidates.find((q) => this.serializedAt(q) === text);
    if (equal !== undefined) return equal;
    // Equal but for the timestamp (a repeated custom message): the earliest, in order.
    const content = contentKey(message);
    const sameContent = candidates.find((q) => {
      const candidate = this.hook[q];
      return candidate !== undefined && contentKey(candidate) === content;
    });
    return sameContent ?? AMBIGUOUS;
  }
}

function positionalAlignment(
  branchLength: number,
  hookLength: number,
  indexFallback = false,
): PiHookAlignment {
  return {
    positional: true,
    hookIndexOf: Array.from({ length: branchLength }, (_, i) => i),
    branchIndexOf: Array.from({ length: hookLength }, (_, q) => q),
    indexFallback,
  };
}

/**
 * Aligns Pi's branch with the hook's list, or `undefined` when they can't be aligned.
 *
 * Each branch message is looked up by identity (role, `timestamp`, a tool result's
 * `toolCallId`), with serialized equality only to break ties. The lists align when the
 * branch's messages from the first one found on are all found, in order: messages before
 * it that no hook message has the identity of are a dropped front; hook messages matched
 * by none were added by an extension. A message missing or out of order after the first
 * one found, one whose identity several hook messages share with none equal to it, or
 * none found at all, fails the identity alignment.
 *
 * Lists of equal length try the identity alignment first (an extension that prepends k
 * messages and drops the k oldest), and otherwise align index for index, as 0.9.1 did
 * (an in-place rewrite changes nothing). Lists of other lengths that fail it are
 * unalignable.
 */
export function alignHookMessages(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): PiHookAlignment | undefined {
  if (branch.length === hook.length && sameIdentities(branch, hook)) {
    // Every message in place (the usual hook, or in-place rewrites): no search needed.
    return positionalAlignment(branch.length, hook.length);
  }
  const byIdentity = alignByIdentity(branch, hook);
  if (branch.length === hook.length) {
    return byIdentity ?? positionalAlignment(branch.length, hook.length, true);
  }
  return byIdentity;
}

function sameIdentities(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): boolean {
  return branch.every((message, i) => {
    const key = identityKey(message);
    const other = hook[i];
    return (
      key !== undefined && other !== undefined && identityKey(other) === key
    );
  });
}

function alignByIdentity(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): PiHookAlignment | undefined {
  const hookIndexOf: number[] = [];
  const branchIndexOf: number[] = hook.map(() => -1);
  const index = new HookIndex(hook);
  let firstFound = -1;
  let from = 0;
  for (let i = 0; i < branch.length; i += 1) {
    const message = branch[i];
    const q = message === undefined ? ABSENT : index.find(message, from);
    if (q === AMBIGUOUS) return undefined;
    if (q < 0) {
      if (firstFound >= 0) return undefined;
      hookIndexOf.push(-1);
      continue;
    }
    if (firstFound < 0) firstFound = i;
    hookIndexOf.push(q);
    branchIndexOf[q] = i;
    from = q + 1;
  }
  if (firstFound < 0) return undefined;
  const positional = firstFound === 0 && hookIndexOf.every((q, i) => q === i);
  return { positional, hookIndexOf, branchIndexOf, indexFallback: false };
}

/** Branch index of hook index `q`: past the branch's last message, one for one; -1 when it has none. */
export function hookToBranchIndex(
  alignment: PiHookAlignment,
  branchLength: number,
  q: number,
): number {
  if (alignment.positional) return q;
  const mapped = alignment.branchIndexOf[q];
  if (mapped !== undefined && mapped >= 0) return mapped;
  const last = alignment.hookIndexOf[branchLength - 1] ?? -1;
  return q > last ? branchLength + (q - last - 1) : -1;
}

/**
 * Finds the branch's messages in the hook's list, for what the model sees.
 */
export interface HookFinder {
  /** Hook index of branch message `i` by identity, wherever it is; -1 when not found. */
  identity(i: number): number;
  /**
   * Hook index of branch message `i` by role and content (its `timestamp` ignored) in
   * `[from, before)`: the earliest, or with `latest` the last; -1 when not found.
   */
  content(i: number, from: number, before: number, latest?: boolean): number;
}

/** Index for index: identities in place (the hook's list is the history, or lines up). */
export function positionalFinder(hookLength: number): HookFinder {
  return {
    identity: (i) => (i >= 0 && i < hookLength ? i : -1),
    content: () => -1,
  };
}

/** Positions an identity alignment found; past the branch's last message, one for one. */
export function alignedFinder(
  alignment: PiHookAlignment,
  branchLength: number,
  hookLength: number,
): HookFinder {
  const last = alignment.hookIndexOf[branchLength - 1] ?? -1;
  return {
    identity: (i) => {
      const q =
        i < branchLength
          ? (alignment.hookIndexOf[i] ?? -1)
          : last + 1 + (i - branchLength);
      return q >= 0 && q < hookLength ? q : -1;
    },
    content: () => -1,
  };
}

/** A message's role and content: serialized without its `timestamp`. */
function contentKey(message: AgentMessage): string {
  return JSON.stringify({ ...message, timestamp: undefined });
}

/** The message's role, `timestamp` and a tool result's `toolCallId`, for every role. */
function strictIdentityKey(message: AgentMessage): string | undefined {
  const timestamp = (message as { readonly timestamp?: unknown }).timestamp;
  if (typeof timestamp !== "number") return undefined;
  const toolCallId =
    message.role === "toolResult" ? `:${message.toolCallId}` : "";
  return `${message.role}:${timestamp}${toolCallId}`;
}

function indexBy(
  hook: readonly AgentMessage[],
  keyOf: (message: AgentMessage) => string | undefined,
): Map<string, number[]> {
  const index = new Map<string, number[]>();
  hook.forEach((message, q) => {
    const key = keyOf(message);
    if (key === undefined) return;
    const positions = index.get(key);
    if (positions === undefined) index.set(key, [q]);
    else positions.push(q);
  });
  return index;
}

/**
 * For lists no identity alignment holds: by identity (role, `timestamp`, a tool result's
 * `toolCallId`), the earliest match anywhere; by role and content with the timestamp
 * ignored (Pi's custom messages carry another timestamp in the run, an extension may
 * rebuild a message) only within the range asked for.
 */
export function searchFinder(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): HookFinder {
  const byIdentity = indexBy(hook, strictIdentityKey);
  let byContent: Map<string, number[]> | undefined;
  return {
    identity: (i) => {
      const message = branch[i];
      const key =
        message === undefined ? undefined : strictIdentityKey(message);
      return key === undefined ? -1 : (byIdentity.get(key)?.[0] ?? -1);
    },
    content: (i, from, before, latest = false) => {
      const message = branch[i];
      if (message === undefined) return -1;
      byContent ??= indexBy(hook, contentKey);
      const inRange = (byContent.get(contentKey(message)) ?? []).filter(
        (q) => q >= from && q < before,
      );
      return (latest ? inRange.at(-1) : inRange[0]) ?? -1;
    },
  };
}

/**
 * Hook index the active task starts at: the hook's messages before it, an extension's
 * included, are pruned (owner, 2026-12-24).
 *
 * - The active task's messages are found by identity wherever they are; content matches
 *   are bounded by the closed tasks' last message found (the closed anchor) and never
 *   pass the first active message found by identity.
 * - The closed anchor is the last closed message found by identity before the first
 *   active message found by identity, extended over the closed messages after it that
 *   follow by content; with none found by identity, the latest content match of the last
 *   closed message that has one, before that first active message.
 * - The view starts at the active task's first message; not found, just after the closed
 *   anchor (a rebuilt prompt stays in view); with no closed anchor either (a window that
 *   dropped the closed tasks), at the next active message found; with nothing found, at
 *   the boundary as an index, as 0.9.1 applied it.
 */
export function activeStartInHook(
  find: HookFinder,
  branchLength: number,
  hookLength: number,
  boundary: number,
): number {
  if (boundary <= 0) return 0;
  const closedEnd = Math.min(boundary, branchLength);
  let firstActive = -1;
  for (let i = boundary; i < branchLength && firstActive < 0; i += 1) {
    firstActive = find.identity(i);
  }
  const bound = firstActive >= 0 ? firstActive : hookLength;

  let anchor = -1;
  let anchorIndex = -1;
  for (let i = closedEnd - 1; i >= 0 && anchor < 0; i -= 1) {
    const q = find.identity(i);
    if (q >= 0 && q < bound) {
      anchor = q;
      anchorIndex = i;
    }
  }
  if (anchor >= 0) {
    for (let i = anchorIndex + 1; i < closedEnd; i += 1) {
      const q = find.content(i, anchor + 1, bound);
      if (q >= 0) anchor = q;
    }
  } else {
    for (let i = closedEnd - 1; i >= 0 && anchor < 0; i -= 1) {
      anchor = find.content(i, 0, bound, true);
    }
  }
  const afterClosed = anchor >= 0 ? anchor + 1 : -1;

  if (boundary < branchLength) {
    const atIdentity = find.identity(boundary);
    if (atIdentity >= 0) return atIdentity;
    const atContent = find.content(boundary, Math.max(afterClosed, 0), bound);
    if (atContent >= 0) return atContent;
  }
  if (afterClosed >= 0) return afterClosed;
  for (let i = boundary + 1; i < branchLength; i += 1) {
    const q = find.identity(i);
    if (q >= 0) return q;
    const byContent = find.content(i, 0, bound);
    if (byContent >= 0) return byContent;
  }
  return Math.min(boundary, hookLength);
}

/**
 * Hook index of branch message `i` at or after `from` (a carried nudge's message): by
 * identity, else by content; -1 when not found there.
 */
export function findFrom(
  find: HookFinder,
  i: number,
  from: number,
  hookLength: number,
): number {
  const q = find.identity(i);
  if (q >= from) return q;
  return find.content(i, from, hookLength);
}
