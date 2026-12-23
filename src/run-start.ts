import type { PiSessionManagerLike } from "./branch-store.js";
import type { PiCairnManager } from "./cairn-manager.js";

/**
 * Where Pi's current agent run began, as the extension observed it: the session leaf when
 * `before_agent_start` fired (`null`: the session had no entries). Pi appends everything the
 * run adds after that entry: the `!cmd` output and custom messages it held while the run
 * started, then the run's prompt (a user message, or the custom message that triggered it).
 * Held in memory only and never persisted, so a restarted Pi has none.
 */
export interface ObservedRunStart {
  readonly afterEntryId: string | null;
}

// Kept beside the manager rather than on it, so the exported `PiCairnManager` surface is
// unchanged; only the extension (which sees Pi's run events) records it.
const observedRunStarts = new WeakMap<PiCairnManager, ObservedRunStart>();

/** Records the start of a run (`before_agent_start`), replacing any earlier one. */
export function notePiRunStart(
  manager: PiCairnManager,
  afterEntryId: string | null,
): void {
  observedRunStarts.set(manager, { afterEntryId });
}

/** Forgets the run start (`agent_settled`, or the session or branch changed). */
export function clearPiRunStart(manager: PiCairnManager): void {
  observedRunStarts.delete(manager);
}

export function observedPiRunStart(
  manager: PiCairnManager,
): ObservedRunStart | undefined {
  return observedRunStarts.get(manager);
}

/**
 * Index of the run's first message in the active branch's messages (system messages
 * filtered out, as the `context` hook sees them), or the message count when the run has
 * added none yet. `undefined` when the observation cannot place the run on this branch: its
 * entry is not on the branch, or a compaction since the run started rewrote the messages
 * before it (the caller then reads the run's prompt off the branch instead).
 */
export function locateObservedRunStart(
  sessionManager: PiSessionManagerLike,
  runStart: ObservedRunStart,
): number | undefined {
  const path = sessionManager.getBranch();
  let from = 0;
  if (runStart.afterEntryId !== null) {
    const at = path.findIndex((entry) => entry.id === runStart.afterEntryId);
    if (at < 0) return undefined;
    from = at + 1;
  }
  const runEntries = path.slice(from);
  if (runEntries.some((entry) => entry.type === "compaction")) {
    return undefined;
  }
  const runEntryIds = new Set(runEntries.map((entry) => entry.id));
  let index = 0;
  for (const projected of sessionManager.buildSessionProjection().entries) {
    const visible = projected.messages.filter(
      (message) => message.role !== "system",
    ).length;
    if (visible > 0 && runEntryIds.has(projected.sourceEntry.id)) {
      return index;
    }
    index += visible;
  }
  return index;
}
