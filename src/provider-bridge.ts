import type {
  CompactSpanInput,
  CompactSpanResult,
  ConsolidationDraft,
  ConsolidationDraftInput,
  DistillPinInput,
  DistillPinResult,
  ProviderAdapter,
  ProviderCapabilities,
  RequestProjection,
  SummarizationPort,
} from "@sayedhfatimi/cairn/core";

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
}

/**
 * Lightweight ProviderAdapter bridging Pi's active model metadata into cairn's
 * ContextSession. `@earendil-works/pi-ai` owns wire serialization; cairn produces
 * the 4-zone RequestProjection that projector.ts projects onto Pi's context hook.
 */
export class PiProviderAdapter implements ProviderAdapter<RequestProjection> {
  readonly id = "pi";
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;

  constructor(options: PiProviderAdapterOptions) {
    this.modelId = options.modelId;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 5 * 60 * 1_000,
      supportsExplicitCacheBreakpoints:
        options.supportsExplicitCacheBreakpoints ?? true,
    };
  }

  countTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }

  serialize(projection: RequestProjection): RequestProjection {
    return projection;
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
