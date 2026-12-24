import type { AgentMessage } from "@earendil-works/pi-agent-core";

// Pi runs extensions' `context` handlers in a chain, so an earlier extension may hand
// pi-cairn a list that differs from Pi's persisted branch: messages rewritten in place,
// a reminder prepended or appended, the oldest messages dropped (a sliding window).
// History is recorded from the branch; the boundary and the nudge anchor are kept in
// branch indices. This module locates the branch's messages in the hook's list so both
// can be translated (review 2026-12-24, R5-06 and R5-07; owner answer C).

/** Where the branch's messages sit in the hook's list. */
export interface PiHookAlignment {
  /**
   * `true`: hook index i is branch index i (equal lengths, as 0.9.1 aligned them, or the
   * branch found in order at the start of a longer list). Indices past the branch's end
   * continue one for one in both directions.
   */
  readonly positional: boolean;
  /** Hook index of each branch message; -1 for one the hook's list dropped (a leading run only). */
  readonly hookIndexOf: readonly number[];
  /** Branch index of each hook message; -1 for one an earlier extension added. */
  readonly branchIndexOf: readonly number[];
  /** Branch index of the first branch message the hook's list holds. */
  readonly firstFound: number;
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
    firstFound: 0,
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
 * none found at all, fails the identity alignment. An unmatched front exactly as long as
 * the missing branch messages before the first found is read as those messages rewritten
 * in place, not as a dropped front.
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
  if (firstFound > 0 && hookIndexOf[firstFound] === firstFound) {
    // The hook's unmatched front sits exactly where the branch's missing messages were:
    // read as those messages rewritten in place (owner, 2026-12-24, review F1), so they
    // are pruned with their task. An extension that prepends k messages and drops the k
    // oldest reads the same way: its messages are pruned once the boundary passes them.
    for (let i = 0; i < firstFound; i += 1) {
      hookIndexOf[i] = i;
      branchIndexOf[i] = i;
    }
    firstFound = 0;
  }
  const positional = firstFound === 0 && hookIndexOf.every((q, i) => q === i);
  return { positional, hookIndexOf, branchIndexOf, firstFound };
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
 * How many leading messages of the hook's list have, index for index, the identity of the
 * branch's message there: lists that can't be aligned still agree message for message up
 * to that count (a task boundary or a nudge anchor below it holds for both).
 */
export function identitiesInPlaceCount(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): number {
  const end = Math.min(branch.length, hook.length);
  for (let i = 0; i < end; i += 1) {
    const message = branch[i];
    const other = hook[i];
    const key = message === undefined ? undefined : identityKey(message);
    if (
      key === undefined ||
      other === undefined ||
      identityKey(other) !== key
    ) {
      return i;
    }
  }
  return end;
}
