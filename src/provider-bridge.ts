import {
  type CompactSpanInput,
  type CompactSpanResult,
  type ConsolidationDraft,
  type ConsolidationDraftInput,
  type DistillPinInput,
  type DistillPinResult,
  inferCacheWriteToReadRatio,
  ProjectionPassthroughAdapter,
  type SummarizationPort,
} from "@sayedhfatimi/cairn/core";

/**
 * Re-exported from cairn core (X-01): the multi-vendor cache-write / cache-read pricing
 * ratio, so voluntary Stage-1 masking avoids mid-task prefix cache busts that cannot amortize.
 */
export { inferCacheWriteToReadRatio };

export interface PiModelInfo {
  readonly provider?: string;
  readonly id?: string;
  readonly contextWindow?: number;
}

export interface PiProviderAdapterOptions {
  readonly modelId: string;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  readonly supportsExplicitCacheBreakpoints?: boolean;
  readonly cacheWriteToReadRatio?: number;
}

/**
 * Lightweight ProviderAdapter bridging Pi's active model metadata into cairn's
 * ContextSession. `@earendil-works/pi-ai` owns wire serialization; cairn produces
 * the 4-zone RequestProjection that projector.ts projects onto Pi's context hook.
 * Core `ProjectionPassthroughAdapter` with the adapter id `"pi"`.
 */
export class PiProviderAdapter extends ProjectionPassthroughAdapter<"pi"> {
  constructor(options: PiProviderAdapterOptions) {
    // Read each option with a property get (inherited and getter-backed options work as
    // before); keep absent options absent.
    const {
      modelId,
      maxContextWindow,
      cacheTTLMs,
      supportsExplicitCacheBreakpoints,
      cacheWriteToReadRatio,
    } = options;
    super({
      id: "pi",
      modelId,
      ...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
      ...(cacheTTLMs !== undefined ? { cacheTTLMs } : {}),
      ...(supportsExplicitCacheBreakpoints !== undefined
        ? { supportsExplicitCacheBreakpoints }
        : {}),
      ...(cacheWriteToReadRatio !== undefined ? { cacheWriteToReadRatio } : {}),
    });
  }
}

/**
 * Deterministic SummarizationPort for Pi.
 * Task-boundary closing and Stage-1 masking never invoke summarization;
 * Stage-2 fallback and pin consolidation work reliably offline.
 */
export class PiSummarizer implements SummarizationPort {
  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    return {
      summary: `[Compacted ${input.turnIds.length} turns (${input.turnIds[0] ?? "?"}..${input.turnIds[input.turnIds.length - 1] ?? "?"}) — full history restorable via cairn_restore]`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    const trimmed = input.sourceText.trim();
    return {
      content: trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed,
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    const allIds = input.activePins.map((p) => p.pinId);
    return {
      mergedPins: [
        {
          content: input.activePins.map((p) => p.content).join(" | "),
          mergedFrom: allIds,
        },
      ],
      rationale: `Merged ${input.activePins.length} active pins into 1 distilled pin`,
    };
  }
}
