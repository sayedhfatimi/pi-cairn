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
   * Position of `message` at or after `from`, or -1: the only hook message there with the
   * same identity (an extension may have rewritten its content), or among several, the
   * first serialized-equal one (none equal: -1, they can't be told apart). A message with
   * no timestamp is found by serialized equality alone.
   */
  find(message: AgentMessage, from: number): number {
    const text = JSON.stringify(message);
    const key = identityKey(message);
    if (key === undefined) {
      for (let q = from; q < this.hook.length; q += 1) {
        if (this.serializedAt(q) === text) return q;
      }
      return -1;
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
    if (candidates.length === 1) return candidates[0] ?? -1;
    return candidates.find((q) => this.serializedAt(q) === text) ?? -1;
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
 * - Equal lengths: index for index, as 0.9.1 did (an in-place rewrite changes nothing).
 * - Otherwise each branch message is looked up by identity (role, `timestamp`, a tool
 *   result's `toolCallId`), with serialized equality only to break ties. The lists align
 *   when the branch's messages from the first one found on are all found, in order:
 *   messages dropped before it are a dropped front; hook messages matched by none were
 *   added by an extension. A message missing or out of order after the first one found,
 *   or none found at all, makes the lists unalignable.
 */
export function alignHookMessages(
  branch: readonly AgentMessage[],
  hook: readonly AgentMessage[],
): PiHookAlignment | undefined {
  if (branch.length === hook.length) {
    return positionalAlignment(branch.length, hook.length);
  }
  const hookIndexOf: number[] = [];
  const branchIndexOf: number[] = hook.map(() => -1);
  const index = new HookIndex(hook);
  let firstFound = -1;
  let from = 0;
  for (let i = 0; i < branch.length; i += 1) {
    const message = branch[i];
    const q = message === undefined ? -1 : index.find(message, from);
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

/** Hook index of branch index `i`: past the branch's end, one for one; -1 when dropped. */
export function branchToHookIndex(
  alignment: PiHookAlignment,
  branchLength: number,
  i: number,
): number {
  if (alignment.positional) return i;
  if (i < branchLength) return alignment.hookIndexOf[i] ?? -1;
  const last = alignment.hookIndexOf[branchLength - 1] ?? -1;
  return last + 1 + (i - branchLength);
}
