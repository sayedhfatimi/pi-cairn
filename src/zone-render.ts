import {
  type CanonicalSessionState,
  PROVISIONAL_MARKER,
  type RequestProjection,
  type SessionInspection,
} from "@sayedhfatimi/cairn/core";

/** Formats cairn Zones 2–3 (Living Plan + Consolidated Survivors) cleanly for model injection. */
export function renderZones23(projection: RequestProjection): string {
  const sections: string[] = [];

  if (projection.zone2LivingPlan !== null) {
    sections.push(
      [
        `## Living Plan (rev ${projection.zone2LivingPlan.revision})`,
        projection.zone2LivingPlan.content,
      ].join("\n"),
    );
  }

  const zone3 = projection.zone3Survivors;
  if (zone3 !== null) {
    const zone3Lines: string[] = [];
    if (zone3.activePins.length > 0) {
      zone3Lines.push(
        "### Active Pins (Authoritative Decisions — do not contradict)",
        ...zone3.activePins.map(
          (pin) =>
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
        ),
      );
    }
    if (zone3.activeLessons.length > 0) {
      zone3Lines.push(
        "### Lessons Learned",
        ...zone3.activeLessons.map(
          (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
        ),
      );
    }
    if (zone3.taskStubs.length > 0) {
      zone3Lines.push(
        "### Completed / Archived Tasks (Restorable via cairn_restore)",
        ...zone3.taskStubs.map(
          (stub) =>
            `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
        ),
      );
    }
    if (zone3Lines.length > 0) {
      sections.push(
        ["## Consolidated Survivors (cairn)", ...zone3Lines].join("\n"),
      );
    }
  }

  if (sections.length === 0) return "";
  return [
    "<cairn_session_context>",
    ...sections,
    "</cairn_session_context>",
  ].join("\n\n");
}

/** Fallback renderer for Zones 2–3 when `prepareRequest` returns blocked (never strips authoritative state). */
export function renderZones23FromSnapshot(snapshot: SessionInspection): string {
  const sections: string[] = [];
  if (snapshot.livingPlan !== null) {
    sections.push(
      [
        `## Living Plan (rev ${snapshot.livingPlan.revision})`,
        snapshot.livingPlan.content,
      ].join("\n"),
    );
  }
  const zone3Lines: string[] = [];
  if (snapshot.consolidatedPins.length > 0) {
    zone3Lines.push(
      "### Active Pins (Authoritative Decisions — do not contradict)",
      ...snapshot.consolidatedPins.map(
        (pin) =>
          `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${pin.authority === "model_autonomous" ? ", MODEL" : ""}) ${pin.content}`,
      ),
    );
  }
  if (snapshot.activeLessons.length > 0) {
    zone3Lines.push(
      "### Lessons Learned",
      ...snapshot.activeLessons.map(
        (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
      ),
    );
  }
  if (snapshot.activeStubs.length > 0) {
    zone3Lines.push(
      "### Completed / Archived Tasks (Restorable via cairn_restore)",
      ...snapshot.activeStubs.map(
        (stub) =>
          `- [${stub.outcome}${stub.authority === "model_autonomous" ? ", MODEL" : ""}] ${stub.summaryLine} (ref: ${stub.archiveRefs.join(", ")})`,
      ),
    );
  }
  if (zone3Lines.length > 0) {
    sections.push(
      ["## Consolidated Survivors (cairn)", ...zone3Lines].join("\n"),
    );
  }
  if (sections.length === 0) return "";
  return [
    "<cairn_session_context>",
    ...sections,
    "</cairn_session_context>",
  ].join("\n\n");
}

export function buildZone4Envelope(
  projection: RequestProjection | null,
  state: CanonicalSessionState,
  advisories: readonly string[],
  suppressedRestoreIds: ReadonlySet<string>,
): string {
  const lines: string[] = [];
  const emittedRestoreRefs = new Set<string>();

  if (projection !== null) {
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "in_place_pin") {
        const authTag = entry.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${entry.pinId}, ${entry.pinKind}${authTag})]: ${entry.content}`,
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${entry.archiveRef}]:`, entry.content);
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          `${entry.marker} (${entry.proposalId}, ${entry.proposalKind}): ${entry.content}`,
        );
      }
    }
  } else if (state.activeTaskId !== null) {
    // Fallback when prepareRequest returned blocked: preserve active in-place pins,
    // restored spans, and provisional proposals (when in provisional mode).
    for (const pin of state.pins.values()) {
      if (
        pin.status === "active" &&
        pin.placement === "in-place" &&
        pin.createdTaskId === state.activeTaskId
      ) {
        const authTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
        lines.push(
          `[ACTIVE PIN (in-place, ${pin.pinId}, ${pin.kind}${authTag})]: ${pin.content}`,
        );
      }
    }
    for (let i = state.restoredSpans.length - 1; i >= 0; i--) {
      const span = state.restoredSpans[i];
      if (
        span !== undefined &&
        span.taskId === state.activeTaskId &&
        !suppressedRestoreIds.has(span.restoreId) &&
        !emittedRestoreRefs.has(span.archiveRef)
      ) {
        emittedRestoreRefs.add(span.archiveRef);
        lines.push(`[RESTORED ARCHIVE ${span.archiveRef}]:`, span.content);
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            `${PROVISIONAL_MARKER} (${prop.proposalId}, ${prop.kind}): ${prop.payload.content}`,
          );
        }
      }
    }
  }

  for (const note of advisories) {
    lines.push(`[cairn advisory]: ${note}`);
  }

  if (lines.length === 0) return "";
  return ["<cairn_working_context>", ...lines, "</cairn_working_context>"].join(
    "\n",
  );
}
