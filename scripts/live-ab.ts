import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  emptyTokens,
  PiRpcHarness,
  pctReduction,
  type SessionTokens,
  totalInput,
} from "./pi-rpc-harness.js";

if (process.env.PI_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live Pi A/B benchmark without PI_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const EXTENSION_ENTRY = path.resolve(import.meta.dir, "../src/index.ts");
const RUN_NONCE = `pi-ab-${Date.now()}`;

interface ModuleSpec {
  readonly name: string;
  readonly code: string;
  readonly invariant: string;
}

const ALL_MODULES: readonly ModuleSpec[] = [
  {
    name: "auth",
    code: "AUTH_RULE_42",
    invariant: "AUTH_RULE_42: Reject all JWTs lacking aud=checkout-api",
  },
  {
    name: "retry",
    code: "RETRY_RULE_77",
    invariant: "RETRY_RULE_77: Exponential backoff capped at 3 attempts",
  },
  {
    name: "billing",
    code: "BILLING_RULE_91",
    invariant: "BILLING_RULE_91: Idempotency-Key required on all charges",
  },
  {
    name: "webhooks",
    code: "WEBHOOK_RULE_15",
    invariant:
      "WEBHOOK_RULE_15: Verify HMAC-SHA256 signature before JSON parse",
  },
  {
    name: "ratelimit",
    code: "RATELIMIT_RULE_63",
    invariant:
      "RATELIMIT_RULE_63: Token bucket strictly limited to 120 req/min",
  },
  {
    name: "audit",
    code: "AUDIT_RULE_88",
    invariant:
      "AUDIT_RULE_88: Append-only UTC millisecond audit log with actor ID",
  },
];

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const taskCountArg = Number(parseArg("--tasks=") ?? "6");
const TASK_COUNT =
  Number.isInteger(taskCountArg) &&
  taskCountArg >= 2 &&
  taskCountArg <= ALL_MODULES.length
    ? taskCountArg
    : 6;
const MODULES = ALL_MODULES.slice(0, TASK_COUNT);
const OUT_PATH = parseArg("--out=");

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

interface TaskSnapshot {
  readonly taskIndex: number;
  readonly task: string;
  readonly totalTokens: SessionTokens;
  readonly stepInputDelta: number;
  readonly cost: number;
  readonly durationMs: number;
  readonly replySnippet: string;
}

interface ModeReport {
  readonly mode: "stock" | "cairn";
  readonly model: string;
  readonly snapshots: readonly TaskSnapshot[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly recalledCount: number;
  readonly expectedRecallCount: number;
  readonly recalledAll: boolean;
  readonly restoreVerified?: boolean;
  readonly restoreSnippet?: string;
  readonly stderrWarnings: readonly string[];
}

interface ModelComparison {
  readonly model: string;
  readonly taskCount: number;
  readonly stock: ModeReport;
  readonly cairn: ModeReport;
  readonly inputReductionPct: number;
  readonly costReductionPct: number;
}

function makeBigSourceFile(mod: ModuleSpec): string {
  const lines: string[] = [
    `// ${mod.name}.ts — synthetic production-sized module (${RUN_NONCE})`,
    "",
  ];
  for (let i = 1; i <= 150; i += 1) {
    lines.push(
      `export function ${mod.name}Handler_${i}(input: Record<string, unknown>): string {`,
      `  const key = "${mod.name}_handler_${i}_${RUN_NONCE}";`,
      `  return \`\${key}:\${Object.keys(input).length}:ok\`;`,
      "}",
    );
  }
  lines.push(
    "",
    `export const MODULE_INVARIANT = "${mod.invariant}";`,
    `export const ARCHIVE_CANARY = "CANARY_${mod.name.toUpperCase()}_${RUN_NONCE}";`,
  );
  return lines.join("\n");
}

function setupWorkspace(root: string): string {
  rmSync(root, { recursive: true, force: true });
  const ws = path.join(root, "ws");
  mkdirSync(path.join(ws, "src"), { recursive: true });
  for (const mod of MODULES) {
    writeFileSync(
      path.join(ws, "src", `${mod.name}.ts`),
      makeBigSourceFile(mod),
    );
  }
  return ws;
}

async function runMode(
  model: string,
  mode: "stock" | "cairn",
): Promise<ModeReport> {
  const safeName = model.replace(/[^a-z0-9]/gi, "-");
  const root = `/tmp/pi-cairn-ab-${safeName}-${mode}-${Date.now()}`;
  const ws = setupWorkspace(root);

  const harness = PiRpcHarness.start({
    root,
    cwd: ws,
    modelSpec: model,
    extensionEntry: mode === "cairn" ? EXTENSION_ENTRY : undefined,
    cairnConfig:
      mode === "cairn"
        ? { approvalMode: "strict", coldCacheMode: "advisory", autoMask: true }
        : undefined,
  });

  const snapshots: TaskSnapshot[] = [];
  let prevTotalInput = 0;
  let finalReply = "";
  let restoreVerified: boolean | undefined;
  let restoreSnippet: string | undefined;

  try {
    if (mode === "cairn") {
      await harness.command(
        `/cairn plan Audit ${MODULES.length} service modules (${MODULES.map((m) => m.name).join(", ")}) and verify cross-task invariants.`,
      );
    }

    for (let i = 0; i < MODULES.length; i += 1) {
      const mod = MODULES[i];
      if (mod === undefined) continue;
      const isLast = i === MODULES.length - 1;
      const prompt = isLast
        ? `Read src/${mod.name}.ts using the read tool. State its MODULE_INVARIANT, and ALSO list the exact RULE codes (${MODULES.slice(
            0,
            -1,
          )
            .map((m) => `${m.name}: ...`)
            .join(
              ", ",
            )}) from all ${MODULES.length - 1} earlier modules we audited in this session. Reply concisely.`
        : `Read src/${mod.name}.ts using the read tool and state its MODULE_INVARIANT in one short sentence. Do not modify files.`;

      const res = await harness.prompt(prompt);
      const stepDelta = totalInput(res.totalTokens) - prevTotalInput;
      prevTotalInput = totalInput(res.totalTokens);
      finalReply = res.replyText;

      snapshots.push({
        taskIndex: i + 1,
        task: mod.name,
        totalTokens: res.totalTokens,
        stepInputDelta: stepDelta,
        cost: res.totalCost,
        durationMs: res.durationMs,
        replySnippet: res.replyText.slice(0, 160),
      });

      if (mode === "cairn" && !isLast) {
        await harness.command(`/cairn pin ${mod.invariant}`);
        await harness.command(
          `/cairn close Audited ${mod.name}.ts (${mod.code})`,
        );
      }
    }

    const recalledCount = MODULES.filter((m) =>
      finalReply.includes(m.code),
    ).length;

    // Verify lossless cairn_restore on closed Task 1 archive (cairn mode only)
    const finalBeforeRestore = harness.getTotals();
    if (mode === "cairn") {
      const firstMod = MODULES[0];
      const restoreRes = await harness.prompt(
        `Without calling the read tool on disk, call cairn_restore on the archived Task 1 (${firstMod?.name}) ArchiveRef from Zone 3 and report the exact ARCHIVE_CANARY string from Task 1.`,
      );
      const expectedCanary = `CANARY_${firstMod?.name.toUpperCase()}_${RUN_NONCE}`;
      restoreVerified =
        restoreRes.toolCallsObserved.includes("cairn_restore") &&
        restoreRes.replyText.includes(expectedCanary);
      restoreSnippet = restoreRes.replyText.slice(0, 160);
    }

    return {
      mode,
      model,
      snapshots,
      finalTokens: finalBeforeRestore.tokens,
      finalCost: finalBeforeRestore.cost,
      recalledCount,
      expectedRecallCount: MODULES.length,
      recalledAll: recalledCount === MODULES.length,
      ...(restoreVerified !== undefined ? { restoreVerified } : {}),
      ...(restoreSnippet !== undefined ? { restoreSnippet } : {}),
      stderrWarnings: harness.getStderrWarnings(),
    };
  } finally {
    await harness.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log(
    `=== pi-cairn Live A/B Benchmark A (${TASK_COUNT} tasks, nonce=${RUN_NONCE}) ===`,
  );
  console.log(`Models: ${MODELS.join(", ")}\n`);

  const comparisons: ModelComparison[] = [];

  for (const model of MODELS) {
    console.log(`\n--- Benchmarking ${model} ---`);
    const stock = await runMode(model, "stock");
    console.log(
      `  stock: input=${totalInput(stock.finalTokens).toLocaleString()} (uncached=${stock.finalTokens.input.toLocaleString()}, cacheRead=${stock.finalTokens.cache.read.toLocaleString()}, cacheWrite=${stock.finalTokens.cache.write.toLocaleString()}), cost=$${stock.finalCost.toFixed(5)}, recall=${stock.recalledCount}/${stock.expectedRecallCount}`,
    );

    const cairn = await runMode(model, "cairn");
    console.log(
      `  cairn: input=${totalInput(cairn.finalTokens).toLocaleString()} (uncached=${cairn.finalTokens.input.toLocaleString()}, cacheRead=${cairn.finalTokens.cache.read.toLocaleString()}, cacheWrite=${cairn.finalTokens.cache.write.toLocaleString()}), cost=$${cairn.finalCost.toFixed(5)}, recall=${cairn.recalledCount}/${cairn.expectedRecallCount}, restore=${cairn.restoreVerified ? "PASS" : "FAIL"}`,
    );

    const inputReductionPct = pctReduction(
      totalInput(stock.finalTokens),
      totalInput(cairn.finalTokens),
    );
    const costReductionPct = pctReduction(stock.finalCost, cairn.finalCost);
    console.log(
      `  delta: input -${inputReductionPct}%, cost -${costReductionPct}%`,
    );

    comparisons.push({
      model,
      taskCount: TASK_COUNT,
      stock,
      cairn,
      inputReductionPct,
      costReductionPct,
    });
  }

  if (OUT_PATH) {
    writeFileSync(
      OUT_PATH,
      JSON.stringify(
        {
          benchmark: "pi-cairn-live-ab",
          nonce: RUN_NONCE,
          taskCount: TASK_COUNT,
          recordedAt: new Date().toISOString(),
          comparisons,
        },
        null,
        2,
      ),
    );
    console.log(`\nSaved JSON report to ${OUT_PATH}`);
  }
}

void emptyTokens;
await main();
