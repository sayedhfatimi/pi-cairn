import {
  type ColdCacheConfirmation,
  resolveZone4NudgeThreshold,
  type SessionInspection,
  type TaskCloseOutcome,
  toSingleLine,
} from "@sayedhfatimi/cairn/core";
import type { CloseAndAdvanceTaskResult } from "./cairn-manager.js";
import { DEFAULT_CACHE_TTL_MS, type PiSessionCursor } from "./types.js";
import { modelTag, renderedPinContent } from "./zone-render.js";

const MODEL_PIN_HYGIENE_THRESHOLD = 3;
const MAX_HYGIENE_PIN_LIST = 10;
/** Characters of each pin shown in the hygiene hint. */
const HYGIENE_PIN_PREVIEW_CHARS = 72;
/** Longer active task ids show as `T<n>` in the status bar. */
const STATUS_TASK_ID_MAX_CHARS = 14;
/** Characters of the Living Plan shown in inspection output. */
const PLAN_PREVIEW_CHARS = 100;

export function formatModelPinHygieneHint(snapshot: SessionInspection): string {
  const modelPins = [
    ...snapshot.consolidatedPins,
    ...snapshot.inPlacePins,
  ].filter((p) => p.authority === "model_autonomous");
  if (modelPins.length < MODEL_PIN_HYGIENE_THRESHOLD) {
    return "";
  }
  const shown = modelPins.slice(0, MAX_HYGIENE_PIN_LIST);
  const overflow = modelPins.length - shown.length;
  const lines = shown.map((p) => {
    const compact = p.content.replace(/\s+/g, " ").trim();
    const preview =
      compact.length > HYGIENE_PIN_PREVIEW_CHARS
        ? `${compact.slice(0, HYGIENE_PIN_PREVIEW_CHARS)}...`
        : compact;
    return `  - ${p.pinId}: ${preview}`;
  });
  if (overflow > 0) {
    lines.push(`  ... and ${overflow} more (run cairn_inspect for full list)`);
  }
  return `\nActive [MODEL] pins (${modelPins.length}):\n${lines.join("\n")}\nTip: update rolling status/progress pins with cairn_supersede_pin(oldPinId, ...) or remove obsolete ones with cairn_unpin(pinId) instead of stacking duplicates.`;
}

/** Concise one-line TUI footer status string (returns undefined when cairn is inactive). */
export function formatStatusBar(
  snapshot: SessionInspection | null,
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
      : rawTaskId.length > STATUS_TASK_ID_MAX_CHARS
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
  snapshot: SessionInspection,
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
              `- [${p.pinId}${modelTag(p.authority)}] ${renderedPinContent(p.content, p.authority)}`,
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
              `- [${s.outcome}${modelTag(s.authority)}] ${toSingleLine(s.summaryLine)} (${s.archiveRefs.join(", ")})`,
          )
          .join("\n"),
    );
  }
  if (sections.length === 0) return undefined;
  return `Preserve the following authoritative cairn state verbatim in the summary:\n\n${sections.join("\n\n")}`;
}

export interface FormatInspectionOptions {
  readonly nowMs?: number;
  readonly cacheTTLMs?: number | undefined;
}

/** Renders a human-readable HUD snapshot for `/cairn inspect` and `cairn_inspect`. */
export function formatInspection(
  snapshot: SessionInspection | null,
  cursor: PiSessionCursor,
  opts?: FormatInspectionOptions,
): string {
  if (snapshot === null) {
    return "cairn session: inactive on this Pi branch (no Living Plan, Pins, Lessons, or Tasks recorded yet; run /cairn plan <text> or /cairn pin <text> to start).";
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const cacheTTLMs = opts?.cacheTTLMs ?? DEFAULT_CACHE_TTL_MS;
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
          snapshot.livingPlan.content.length > PLAN_PREVIEW_CHARS
            ? `${snapshot.livingPlan.content.slice(0, PLAN_PREVIEW_CHARS).replace(/\s+/g, " ")}...`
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
      const tag = modelTag(p.authority, " [MODEL]");
      lines.push(
        `  - ${p.pinId}${tag}: ${renderedPinContent(p.content, p.authority)}`,
      );
    }
  }
  if (snapshot.inPlacePins.length > 0) {
    lines.push(
      "In-Place Mid-Task Pins (Zone 4 — promotes to Zone 3 on /cairn close):",
    );
    for (const p of snapshot.inPlacePins) {
      const tag = modelTag(p.authority, " [MODEL]");
      lines.push(
        `  - ${p.pinId}${tag}: ${renderedPinContent(p.content, p.authority)}`,
      );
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
      const tag = modelTag(stub.authority);
      lines.push(
        `  - [${stub.outcome}${tag}] ${toSingleLine(stub.summaryLine)} (${stub.archiveRefs.join(", ")})`,
      );
    }
  }
  if (snapshot.pendingProposals.length > 0) {
    lines.push(
      "Pending Proposals (use /cairn approve <id> or /cairn reject <id>):",
    );
    for (const prop of snapshot.pendingProposals) {
      const suffix =
        prop.payload.kind === "plan"
          ? ` (reason: ${toSingleLine(prop.payload.reason)})`
          : "";
      lines.push(
        `  - ${prop.proposalId} (${prop.kind}): ${toSingleLine(prop.payload.content)}${suffix}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * The close/abandon result line shared by `cairn_close_task`, `cairn_abandon_task` and
 * `/cairn close|abandon`; `suffix` (hygiene hint, pending-proposal warning) follows the final `.`.
 */
export function formatCloseResult(
  outcome: TaskCloseOutcome,
  closed: CloseAndAdvanceTaskResult,
  suffix = "",
): string {
  return `Task ${outcome} (${closed.stubId}, ref: ${closed.archiveRef}, promoted ${closed.promotedCount} pin(s), pruned ${closed.prunedMessageCount} message(s)). Active task is now ${closed.nextTaskId}.${suffix}`;
}

/** The `details` object of the close/abandon tools' results. */
export function closeResultDetails(closed: CloseAndAdvanceTaskResult) {
  return {
    stubId: closed.stubId,
    archiveRef: closed.archiveRef,
    promotedCount: closed.promotedCount,
    nextTaskId: closed.nextTaskId,
    prunedMessageCount: closed.prunedMessageCount,
  };
}

/**
 * The human notice for a `coldCacheMode: "confirm"` request Pi sent anyway (it counts as
 * acknowledged).
 */
export function formatColdCacheAcknowledged(
  notice: ColdCacheConfirmation,
): string {
  return `cairn: cold cache. The session was idle for ${notice.idleTimeMs}ms (cacheTTL ${notice.cacheTTLMs}ms) with ${notice.staleWorkingTokens} tokens of stale working material. Pi sent this request anyway, so it pays a cold-cache write and counts as acknowledged. Next time, run "/cairn close <stub>" before resuming to trim context first.`;
}
