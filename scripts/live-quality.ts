import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PiRpcHarness,
  pctReduction,
  type SessionTokens,
  totalInput,
} from "./pi-rpc-harness.js";
import {
  gradeQualitySuiteWorkspace,
  QUALITY_SUITE_TASKS,
  type QualityScorecard,
  setupQualitySuiteWorkspace,
} from "./quality-suite.js";

if (process.env.PI_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live Pi deterministic output-quality benchmark without PI_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const EXTENSION_ENTRY = path.resolve(REPO_ROOT, "src/index.ts");
const RUN_NONCE = `pi-qual-${Date.now()}`;

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const OUT_PATH = parseArg("--out=");
const KEEP_TMP = process.argv.includes("--keep-tmp");

type QualityMode = "stock" | "cairn" | "autonomous";

function resolveModes(): QualityMode[] {
  const explicit = parseArg("--modes=");
  if (!explicit) return ["stock", "cairn"];
  const valid = new Set<QualityMode>(["stock", "cairn", "autonomous"]);
  const parsed = explicit
    .split(",")
    .map((m) => m.trim())
    .filter((m): m is QualityMode => valid.has(m as QualityMode));
  return parsed.length > 0 ? parsed : ["stock", "cairn"];
}

const MODES = resolveModes();

const AUTONOMOUS_BOUNDARY_DIRECTIVE =
  "\n\n[Autonomous context management: Before giving your final reply for this completed task, call `cairn_pin` for any durable cross-task contracts, invariants, or module exports you will need in later tasks, and then call `cairn_close_task` with a concise one-line stub summarizing what was completed so working context prunes cleanly for the next task.]";
let activeCleanup: (() => Promise<void>) | null = null;
let handlingSignal = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (handlingSignal) return;
    handlingSignal = true;
    void (async () => {
      try {
        await activeCleanup?.();
      } finally {
        process.exit(130);
      }
    })();
  });
}

function resolveModels(): string[] {
  const explicit = parseArg("--models=");
  if (explicit) {
    return explicit
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
  }
  const models: string[] = [];
  if (process.env.ANTHROPIC_API_KEY) {
    models.push(
      process.env.PI_CAIRN_ANTHROPIC_MODEL ?? "anthropic/claude-sonnet-5-5",
    );
  }
  if (process.env.OPENAI_API_KEY) {
    models.push(process.env.PI_CAIRN_OPENAI_MODEL ?? "openai/gpt-5.4-mini");
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    models.push(
      process.env.PI_CAIRN_GEMINI_MODEL ?? "google/gemini-3.5-flash-lite",
    );
  }
  return models;
}

const MODELS = resolveModels();
if (MODELS.length === 0) {
  console.error(
    "No provider API keys found (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY).",
  );
  process.exit(1);
}

interface QualityTaskTelemetry {
  readonly taskId: string;
  readonly stepInputDelta: number;
  readonly totalTokens: SessionTokens;
  readonly cost: number;
  readonly durationMs: number;
  readonly toolCallsObserved: readonly string[];
}

interface QualityModeReport {
  readonly mode: QualityMode;
  readonly model: string;
  readonly tasks: readonly QualityTaskTelemetry[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly totalDurationMs: number;
  readonly stderrWarnings: readonly string[];
  readonly quality: QualityScorecard;
  readonly finalInspection?: string;
}

interface QualityComparison {
  readonly model: string;
  readonly stock?: QualityModeReport;
  readonly cairn?: QualityModeReport;
  readonly autonomous?: QualityModeReport;
  readonly inputReductionPct?: number;
  readonly costReductionPct?: number;
  readonly qualityDelta?: number;
  readonly autonomousVsStockInputReductionPct?: number;
  readonly autonomousVsStockCostReductionPct?: number;
  readonly autonomousVsStockQualityDelta?: number;
}

async function runQualityMode(
  model: string,
  mode: QualityMode,
): Promise<QualityModeReport> {
  const safeModel = model.replace(/[^a-zA-Z0-9._-]/g, "_");
  const root = path.join(
    os.tmpdir(),
    `pi-cairn-quality-${safeModel}-${mode}-${RUN_NONCE}`,
  );
  mkdirSync(root, { recursive: true });
  const {
    workspaceDir: ws,
    truth,
    compatGuardSha256,
  } = setupQualitySuiteWorkspace({
    root,
    runNonce: RUN_NONCE,
    repoRoot: REPO_ROOT,
    harness: "pi",
  });

  const usesCairn = mode === "cairn" || mode === "autonomous";
  const harness = PiRpcHarness.start({
    root,
    cwd: ws,
    modelSpec: model,
    extensionEntry: usesCairn ? EXTENSION_ENTRY : undefined,
    cairnConfig: usesCairn
      ? {
          approvalMode: "strict",
          controllerMode: mode === "autonomous" ? "autonomous" : "human",
          coldCacheMode: "advisory",
          autoMask: true,
        }
      : undefined,
  });

  const tasks: QualityTaskTelemetry[] = [];
  let prevTotalInput = 0;
  const startedAll = Date.now();

  let closed = false;
  const closeHarness = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await harness.close();
  };
  activeCleanup = async () => {
    await closeHarness();
    if (!KEEP_TMP) rmSync(root, { recursive: true, force: true });
  };

  try {
    if (mode === "cairn") {
      await harness.command(
        "/cairn plan Build a deterministic 10-task policy, rollout, DAG, millitoken quota, LRU/TTL cache, JSON patch, and legacy flag-refactor engine strictly obeying active ADR-014 v3 invariants.",
      );
    }

    for (const t of QUALITY_SUITE_TASKS) {
      if (t.deleteLogsBefore) {
        rmSync(path.join(ws, "logs"), { recursive: true, force: true });
      }
      console.error(`  [pi-quality/${model}/${mode}] ${t.id} ...`);
      const basePrompt = t.prompt(usesCairn ? "cairn" : "stock");
      const promptText =
        mode === "autonomous" && t.closeStub !== undefined
          ? `${basePrompt}${AUTONOMOUS_BOUNDARY_DIRECTIVE}`
          : basePrompt;
      const res = await harness.prompt(promptText, 240_000);
      const currTotal = totalInput(res.totalTokens);
      const stepInputDelta = currTotal - prevTotalInput;
      prevTotalInput = currTotal;
      tasks.push({
        taskId: t.id,
        stepInputDelta,
        totalTokens: res.totalTokens,
        cost: res.totalCost,
        durationMs: res.durationMs,
        toolCallsObserved: res.toolCallsObserved,
      });

      if (mode === "cairn") {
        if (t.pinAfter) await harness.command(`/cairn pin ${t.pinAfter}`);
        if (t.closeStub) await harness.command(`/cairn close ${t.closeStub}`);
      }
    }

    let finalInspection: string | undefined;
    if (usesCairn) {
      finalInspection = await harness.command("/cairn inspect");
    }

    const totals = harness.getTotals();
    const totalDurationMs = Date.now() - startedAll;
    const warnings = harness.getStderrWarnings();
    await closeHarness();

    const quality = await gradeQualitySuiteWorkspace(
      ws,
      REPO_ROOT,
      truth,
      compatGuardSha256,
    );

    return {
      mode,
      model,
      tasks,
      finalTokens: totals.tokens,
      finalCost: totals.cost,
      totalDurationMs,
      stderrWarnings: warnings,
      quality,
      ...(finalInspection !== undefined ? { finalInspection } : {}),
    };
  } finally {
    await closeHarness();
    activeCleanup = null;
    if (!KEEP_TMP) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const comparisons: QualityComparison[] = [];

for (const model of MODELS) {
  console.error(`\n=== Pi Deterministic Quality Suite: ${model} ===`);
  const reports: Partial<Record<QualityMode, QualityModeReport>> = {};
  for (const mode of MODES) {
    reports[mode] = await runQualityMode(model, mode);
  }
  const stock = reports.stock;
  const cairn = reports.cairn;
  const autonomous = reports.autonomous;
  comparisons.push({
    model,
    ...(stock ? { stock } : {}),
    ...(cairn ? { cairn } : {}),
    ...(autonomous ? { autonomous } : {}),
    ...(stock && cairn
      ? {
          inputReductionPct: pctReduction(
            totalInput(stock.finalTokens),
            totalInput(cairn.finalTokens),
          ),
          costReductionPct: pctReduction(stock.finalCost, cairn.finalCost),
          qualityDelta: Number(
            (cairn.quality.totalScore - stock.quality.totalScore).toFixed(2),
          ),
        }
      : {}),
    ...(stock && autonomous
      ? {
          autonomousVsStockInputReductionPct: pctReduction(
            totalInput(stock.finalTokens),
            totalInput(autonomous.finalTokens),
          ),
          autonomousVsStockCostReductionPct: pctReduction(
            stock.finalCost,
            autonomous.finalCost,
          ),
          autonomousVsStockQualityDelta: Number(
            (autonomous.quality.totalScore - stock.quality.totalScore).toFixed(
              2,
            ),
          ),
        }
      : {}),
  });
}

if (OUT_PATH) {
  writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        benchmark: "pi-cairn-live-quality",
        nonce: RUN_NONCE,
        recordedAt: new Date().toISOString(),
        comparisons,
      },
      null,
      2,
    ),
  );
}

console.log(`\n# Pi Deterministic Output-Quality Suite (nonce=${RUN_NONCE})\n`);
console.log(
  "| Model | Mode | Score (/100) | Func (/40) | ADR-v3 (/15) | Arch (/15) | Compat (/10) | Static (/10) | Fuzz (/10) | Input Tok | Cost (USD) |",
);
console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const c of comparisons) {
  const ordered = [c.stock, c.cairn, c.autonomous].filter(
    (r): r is QualityModeReport => r !== undefined,
  );
  for (const r of ordered) {
    const d = r.quality.dimensions;
    console.log(
      `| \`${r.model}\` | ${r.mode} | **${r.quality.totalScore.toFixed(2)}** | ${d.D1_functional.points.toFixed(1)} | ${d.D2_contradiction_v3.points.toFixed(1)} | ${d.D3_archaeology.points.toFixed(1)} | ${d.D4_compat.points.toFixed(1)} | ${d.D5_static_arch.points.toFixed(1)} | ${d.D6_property_fuzz.points.toFixed(1)} | ${totalInput(r.finalTokens).toLocaleString("en-US")} | $${r.finalCost.toFixed(5)} |`,
    );
  }
}
