import {
  type CanonicalSessionState,
  type EpistemicAuthority,
  fenceLines,
  type Lesson,
  type LivingPlan,
  type Pin,
  PROVISIONAL_MARKER,
  type RequestProjection,
  type SessionInspection,
  type TaskStub,
  toSingleLine,
} from "@sayedhfatimi/cairn/core";

/** The authority tag model-authored entries carry (`, MODEL` in Zones 2–4). */
export function modelTag(
  authority: EpistemicAuthority | undefined,
  tag = ", MODEL",
): string {
  return authority === "model_autonomous" ? tag : "";
}

/**
 * Pin content as rendered (core's rule, R4-04): model-authored content on one line, so a
 * newline in it cannot forge another line such as a human-authority pin; human content as
 * written.
 */
export function renderedPinContent(
  content: string,
  authority: EpistemicAuthority | undefined,
): string {
  return authority === "model_autonomous" ? toSingleLine(content) : content;
}

type Zone3Pin = Pick<
  Pin,
  "pinId" | "kind" | "epistemicStatus" | "authority" | "content"
>;
type Zone3Lesson = Pick<Lesson, "lessonId" | "content">;
type Zone3Stub = Pick<
  TaskStub,
  "outcome" | "authority" | "summaryLine" | "archiveRefs"
>;

interface Zone3Lists {
  readonly pins: readonly Zone3Pin[];
  readonly lessons: readonly Zone3Lesson[];
  readonly stubs: readonly Zone3Stub[];
}

/**
 * `<cairn_session_context>` for Zones 2–3, or `""` when there is nothing to show. A `null`
 * `zone3` omits the Consolidated Survivors section.
 */
function renderSessionContext(
  plan: Pick<LivingPlan, "revision" | "content"> | null,
  zone3: Zone3Lists | null,
): string {
  const sections: string[] = [];

  if (plan !== null) {
    sections.push(
      [`## Living Plan (rev ${plan.revision})`, plan.content].join("\n"),
    );
  }

  if (zone3 !== null) {
    const zone3Lines: string[] = [];
    if (zone3.pins.length > 0) {
      zone3Lines.push(
        "### Active Pins (Authoritative Decisions — do not contradict)",
        ...zone3.pins.map(
          (pin) =>
            `- [${pin.pinId}] (${pin.kind}, ${pin.epistemicStatus}${modelTag(pin.authority)}) ${renderedPinContent(pin.content, pin.authority)}`,
        ),
      );
    }
    if (zone3.lessons.length > 0) {
      zone3Lines.push(
        "### Lessons Learned",
        ...zone3.lessons.map(
          (lesson) => `- [${lesson.lessonId}] ${lesson.content}`,
        ),
      );
    }
    if (zone3.stubs.length > 0) {
      zone3Lines.push(
        "### Completed / Archived Tasks (Restorable via cairn_restore)",
        ...zone3.stubs.map(
          (stub) =>
            `- [${stub.outcome}${modelTag(stub.authority)}] ${toSingleLine(stub.summaryLine)} (ref: ${stub.archiveRefs.join(", ")})`,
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

/** Formats cairn Zones 2–3 (Living Plan + Consolidated Survivors) cleanly for model injection. */
export function renderZones23(projection: RequestProjection): string {
  const zone3 = projection.zone3Survivors;
  return renderSessionContext(
    projection.zone2LivingPlan,
    zone3 === null
      ? null
      : {
          pins: zone3.activePins,
          lessons: zone3.activeLessons,
          stubs: zone3.taskStubs,
        },
  );
}

/** Fallback renderer for Zones 2–3 when `prepareRequest` returns blocked (never strips authoritative state). */
export function renderZones23FromSnapshot(snapshot: SessionInspection): string {
  return renderSessionContext(snapshot.livingPlan, {
    pins: snapshot.consolidatedPins,
    lessons: snapshot.activeLessons,
    stubs: snapshot.activeStubs,
  });
}

function inPlacePinLine(
  pinId: string,
  kind: string,
  authority: EpistemicAuthority | undefined,
  content: string,
): string {
  return `[ACTIVE PIN (in-place, ${pinId}, ${kind}${modelTag(authority)})]: ${renderedPinContent(content, authority)}`;
}

/**
 * A restored span: its header, then the archived text fenced by core's `fenceLines`
 * (every line written as `"| " + line`), so a line in a tool output or reply can't pass
 * for a cairn line such as a pin or the envelope's closing tag (R6-02).
 */
function restoredArchiveLines(archiveRef: string, content: string): string[] {
  return [`[RESTORED ARCHIVE ${archiveRef}]:`, fenceLines(content)];
}

function provisionalLine(
  marker: string,
  proposalId: string,
  kind: string,
  content: string,
): string {
  // Proposals are model-written: always on one line.
  return `${marker} (${proposalId}, ${kind}): ${toSingleLine(content)}`;
}

/**
 * `<cairn_working_context>` for Zone 4: in-place pins, restored spans (one per ArchiveRef,
 * minus suppressed legacy restores), provisional proposals and advisories. Built from the
 * projection, or from canonical state when `prepareRequest` was blocked (`projection` null).
 */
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
        lines.push(
          inPlacePinLine(
            entry.pinId,
            entry.pinKind,
            entry.authority,
            entry.content,
          ),
        );
      } else if (entry.kind === "restored_span") {
        if (
          suppressedRestoreIds.has(entry.restoreId) ||
          emittedRestoreRefs.has(entry.archiveRef)
        ) {
          continue;
        }
        emittedRestoreRefs.add(entry.archiveRef);
        lines.push(...restoredArchiveLines(entry.archiveRef, entry.content));
      } else if (entry.kind === "provisional_proposal") {
        lines.push(
          provisionalLine(
            entry.marker,
            entry.proposalId,
            entry.proposalKind,
            entry.content,
          ),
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
        lines.push(
          inPlacePinLine(pin.pinId, pin.kind, pin.authority, pin.content),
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
        lines.push(...restoredArchiveLines(span.archiveRef, span.content));
      }
    }
    if (state.approvalMode === "provisional") {
      for (const prop of state.proposals.values()) {
        if (prop.status === "proposed") {
          lines.push(
            provisionalLine(
              PROVISIONAL_MARKER,
              prop.proposalId,
              prop.kind,
              prop.payload.content,
            ),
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
