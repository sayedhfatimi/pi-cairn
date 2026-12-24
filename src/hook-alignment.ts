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
}

/** A message's identity: its role and `timestamp`, and a tool result's `toolCallId`. */
function identityKey(message: AgentMessage): string | undefined {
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
   * serialized-equal one. `ABSENT` when none has its identity; `AMBIGUOUS` when several do
   * and none is equal (they can't be told apart). A message with no timestamp is found by
   * serialized equality alone (else `ABSENT`).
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
    return candidates.find((q) => this.serializedAt(q) === text) ?? AMBIGUOUS;
  }
}

function positionalAlignment(
  branchLength: number,
  hookLength: number,
): PiHookAlignment {
  return {
    positional: true,
    hookIndexOf: Array.from({ length: branchLength }, (_, i) => i),
    branchIndexOf: Array.from({ length: hookLength }, (_, q) => q),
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
    return byIdentity ?? positionalAlignment(branch.length, hook.length);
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
  return { positional, hookIndexOf, branchIndexOf };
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
 * Hook index of the branch message at `branchIndex`, at or after hook index `from`, or -1.
 */
export type HookLocator = (branchIndex: number, from: number) => number;

/** Index for index (the hook's list is the history, or lines up with it). */
export function positionalLocator(hookLength: number): HookLocator {
  return (i, from) => (i >= from && i < hookLength ? i : -1);
}

/** Positions an alignment found; past the branch's last message, one for one. */
export function alignedLocator(
  alignment: PiHookAlignment,
  branchLength: number,
  hookLength: number,
): HookLocator {
  if (alignment.positional) return positionalLocator(hookLength);
  const last = alignment.hookIndexOf[branchLength - 1] ?? -1;
  return (i, from) => {
    const q =
      i < branchLength
        ? (alignment.hookIndexOf[i] ?? -1)
        : last + 1 + (i - branchLength);
    return q >= from && q < hookLength ? q : -1;
  };
}

/** A message's role and content: serialized without its `timestamp`. */
function contentKey(message: AgentMessage): string {
  return JSON.stringify({ ...message, timestamp: undefined });
}

/** Positions of `key` in `index` at or after `from`: the earliest, or -1. */
function earliestFrom(
  index: ReadonlyMap<string, readonly number[]>,
  key: string | undefined,
  from: number,
): number {
  if (key === undefined) return -1;
  const positions = index.get(key) ?? [];
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((positions[mid] ?? 0) < from) lo = mid + 1;
    else hi = mid;
  }
  return positions[lo] ?? -1;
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
 * For lists that can't be aligned: a branch message is found by identity, else by role
 * and content with its timestamp ignored (Pi's custom messages carry another timestamp in
 * the run than on the branch); among several, the earliest at or after `from`.
 */
export function searchLocator(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): HookLocator {
  const byIdentity = indexBy(hook, identityKey);
  let byContent: Map<string, number[]> | undefined;
  return (i, from) => {
    const message = branch[i];
    if (message === undefined) return -1;
    const q = earliestFrom(byIdentity, identityKey(message), from);
    if (q >= 0) return q;
    byContent ??= indexBy(hook, contentKey);
    return earliestFrom(byContent, contentKey(message), from);
  };
}

/**
 * Hook index the active task starts at: the hook's messages before it, an extension's
 * included, are pruned (owner, 2026-12-24). It is where the active task's first branch
 * message (at `boundary`) is found, else its next one found, searching after the closed
 * tasks' last message found; with none of the active task's messages found (the boundary
 * at the branch's end), just after that closed message. With neither found, the boundary
 * as an index, as 0.9.1 applied it.
 */
export function activeStartInHook(
  locate: HookLocator,
  branchLength: number,
  hookLength: number,
  boundary: number,
): number {
  if (boundary <= 0) return 0;
  let afterClosed = -1;
  for (let i = Math.min(boundary, branchLength) - 1; i >= 0; i -= 1) {
    const q = locate(i, 0);
    if (q >= 0) {
      afterClosed = q + 1;
      break;
    }
  }
  for (let i = boundary; i < branchLength; i += 1) {
    const q = locate(i, Math.max(afterClosed, 0));
    if (q >= 0) return q;
  }
  return afterClosed >= 0 ? afterClosed : Math.min(boundary, hookLength);
}
