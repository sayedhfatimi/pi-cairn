import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  PiRpcHarness,
  pctReduction,
  type SessionTokens,
  totalInput,
} from "./pi-rpc-harness.js";

if (process.env.PI_CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live Pi coding sprint benchmark without PI_CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const EXTENSION_ENTRY = path.resolve(import.meta.dir, "../src/index.ts");
const RUN_NONCE = `pi-sprint-${Date.now()}`;

function parseArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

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

interface SprintTaskSnapshot {
  readonly task: string;
  readonly stepInputDelta: number;
  readonly totalTokens: SessionTokens;
  readonly cost: number;
  readonly durationMs: number;
  readonly testsPassedAfterTask: boolean;
}

interface SprintModeReport {
  readonly mode: "stock" | "cairn";
  readonly model: string;
  readonly snapshots: readonly SprintTaskSnapshot[];
  readonly finalTokens: SessionTokens;
  readonly finalCost: number;
  readonly fullSuitePassed: boolean;
  readonly proposalFlowVerified?: boolean;
  readonly stderrWarnings: readonly string[];
}

interface SprintComparison {
  readonly model: string;
  readonly taskCount: number;
  readonly stock: SprintModeReport;
  readonly cairn: SprintModeReport;
  readonly inputReductionPct: number;
  readonly costReductionPct: number;
}

function makeRealisticBoilerplate(
  moduleName: string,
  helperCount = 65,
): string {
  const lines: string[] = [
    `// ${moduleName}.ts (${RUN_NONCE}) — realistic service module`,
  ];
  for (let i = 1; i <= helperCount; i += 1) {
    lines.push(
      `export function ${moduleName}Telemetry_${i}(id: string, meta: Record<string, string>): string {`,
      `  return \`${moduleName}:\${id}:v${i}:\${Object.keys(meta).length}\`;`,
      "}",
    );
  }
  return lines.join("\n");
}

function setupCodingRepo(root: string): string {
  rmSync(root, { recursive: true, force: true });
  const ws = path.join(root, "ws");
  mkdirSync(path.join(ws, "src"), { recursive: true });
  mkdirSync(path.join(ws, "tests"), { recursive: true });

  writeFileSync(
    path.join(ws, "package.json"),
    JSON.stringify(
      {
        name: "checkout-sprint-bench",
        version: "0.0.1",
        type: "module",
        scripts: { test: "bun test" },
      },
      null,
      2,
    ),
  );

  // 1. validator.ts
  writeFileSync(
    path.join(ws, "src", "validator.ts"),
    [
      "export interface AuthToken {",
      "  readonly sub: string;",
      "  readonly aud: string;",
      "  readonly expMs: number;",
      "}",
      "export interface ValidationResult {",
      "  readonly ok: boolean;",
      "  readonly error?: string;",
      "}",
      '// BUG: enforce sub non-empty (missing_sub), aud === "checkout-api" (bad_audience), expMs > nowMs (token_expired).',
      "export function validateToken(token: AuthToken, _nowMs: number): ValidationResult {",
      '  if (!token.sub.trim()) return { ok: false, error: "missing_sub" };',
      "  return { ok: true };",
      "}",
      "",
      makeRealisticBoilerplate("validator", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "validator.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { validateToken } from "../src/validator.js";',
      'describe("validateToken", () => {',
      '  test("validates sub, aud, and expMs", () => {',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 2_000 }, 1_000)).toEqual({ ok: true });',
      '    expect(validateToken({ sub: "u1", aud: "other", expMs: 2_000 }, 1_000)).toEqual({ ok: false, error: "bad_audience" });',
      '    expect(validateToken({ sub: "u1", aud: "checkout-api", expMs: 1_000 }, 1_000)).toEqual({ ok: false, error: "token_expired" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 2. pricing.ts
  writeFileSync(
    path.join(ws, "src", "pricing.ts"),
    [
      "export interface ChargeRequest {",
      "  readonly idempotencyKey: string;",
      "  readonly unitPriceCents: number;",
      "  readonly quantity: number;",
      "}",
      "export interface ChargeQuote {",
      "  readonly ok: boolean;",
      "  readonly subtotalCents?: number;",
      "  readonly error?: string;",
      "}",
      "// BUG: check non-empty idempotencyKey (missing_idempotency_key), positive unitPriceCents & quantity (invalid_amount),",
      "// and apply 10% bulk discount Math.round(raw * 0.9) when quantity >= 10.",
      "export function quoteCharge(req: ChargeRequest): ChargeQuote {",
      "  return { ok: true, subtotalCents: req.unitPriceCents * req.quantity };",
      "}",
      "",
      makeRealisticBoilerplate("pricing", 75),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "pricing.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { quoteCharge } from "../src/pricing.js";',
      'describe("quoteCharge", () => {',
      '  test("quotes charges with bulk discount and verbose fixture trace", () => {',
      `    for (let i = 1; i <= 120; i += 1) { console.log("[pricing-trace:${RUN_NONCE}] row=" + i + " sku=SKU-" + i + " currency=USD mode=integer-cents checksum=" + (i * 131)); }`,
      '    expect(quoteCharge({ idempotencyKey: "k1", unitPriceCents: 500, quantity: 3 })).toEqual({ ok: true, subtotalCents: 1500 });',
      '    expect(quoteCharge({ idempotencyKey: "k2", unitPriceCents: 500, quantity: 10 })).toEqual({ ok: true, subtotalCents: 4500 });',
      '    expect(quoteCharge({ idempotencyKey: " ", unitPriceCents: 500, quantity: 1 })).toEqual({ ok: false, error: "missing_idempotency_key" });',
      '    expect(quoteCharge({ idempotencyKey: "k3", unitPriceCents: 0, quantity: 1 })).toEqual({ ok: false, error: "invalid_amount" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 3. coupon.ts
  writeFileSync(
    path.join(ws, "src", "coupon.ts"),
    [
      "export interface CouponResult {",
      "  readonly ok: boolean;",
      "  readonly discountedCents?: number;",
      "  readonly error?: string;",
      "}",
      '// BUG: support undefined/empty code (no discount), "SAVE10" (Math.round(cents * 0.9)), "FLAT500" (Math.max(0, cents - 500)), else { ok: false, error: "unknown_coupon" }.',
      "export function applyCoupon(subtotalCents: number, _code?: string): CouponResult {",
      "  return { ok: true, discountedCents: subtotalCents };",
      "}",
      "",
      makeRealisticBoilerplate("coupon", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "coupon.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { applyCoupon } from "../src/coupon.js";',
      'describe("applyCoupon", () => {',
      '  test("applies SAVE10, FLAT500, empty, and rejects unknown", () => {',
      "    expect(applyCoupon(2000)).toEqual({ ok: true, discountedCents: 2000 });",
      '    expect(applyCoupon(2000, "SAVE10")).toEqual({ ok: true, discountedCents: 1800 });',
      '    expect(applyCoupon(300, "FLAT500")).toEqual({ ok: true, discountedCents: 0 });',
      '    expect(applyCoupon(2000, "NOPE")).toEqual({ ok: false, error: "unknown_coupon" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 4. tax.ts
  writeFileSync(
    path.join(ws, "src", "tax.ts"),
    [
      "export interface TaxResult {",
      "  readonly ok: boolean;",
      "  readonly taxCents?: number;",
      "  readonly error?: string;",
      "}",
      '// BUG: compute integer Math.round(amountCents * rate) for "US-CA" (0.0825), "UK" (0.2), "DE" (0.19), "US-OR" (0); unknown region -> { ok: false, error: "unknown_region" }.',
      "export function computeTaxCents(_amountCents: number, _region: string): TaxResult {",
      "  return { ok: true, taxCents: 0 };",
      "}",
      "",
      makeRealisticBoilerplate("tax", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "tax.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { computeTaxCents } from "../src/tax.js";',
      'describe("computeTaxCents", () => {',
      '  test("computes regional integer-cent tax", () => {',
      '    expect(computeTaxCents(4000, "US-CA")).toEqual({ ok: true, taxCents: 330 });',
      '    expect(computeTaxCents(4000, "UK")).toEqual({ ok: true, taxCents: 800 });',
      '    expect(computeTaxCents(4000, "US-OR")).toEqual({ ok: true, taxCents: 0 });',
      '    expect(computeTaxCents(4000, "XX")).toEqual({ ok: false, error: "unknown_region" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 5. ratelimit.ts
  writeFileSync(
    path.join(ws, "src", "ratelimit.ts"),
    [
      "// BUG: allow at most `limit` calls per `windowMs` per actorId (sliding window: evict timestamps <= nowMs - windowMs).",
      "export class SlidingWindowLimiter {",
      "  private readonly hits = new Map<string, number[]>();",
      "  constructor(private readonly limit: number, private readonly windowMs: number) {}",
      "  allow(_actorId: string, _nowMs: number): boolean {",
      "    void this.hits;",
      "    void this.limit;",
      "    void this.windowMs;",
      "    return true;",
      "  }",
      "}",
      "",
      makeRealisticBoilerplate("ratelimit", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "ratelimit.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { SlidingWindowLimiter } from "../src/ratelimit.js";',
      'describe("SlidingWindowLimiter", () => {',
      '  test("enforces max calls per window and recovers after window", () => {',
      "    const limiter = new SlidingWindowLimiter(2, 60_000);",
      '    expect(limiter.allow("a", 1_000)).toBe(true);',
      '    expect(limiter.allow("a", 2_000)).toBe(true);',
      '    expect(limiter.allow("a", 3_000)).toBe(false);',
      '    expect(limiter.allow("a", 62_000)).toBe(true);',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 6. webhook.ts
  writeFileSync(
    path.join(ws, "src", "webhook.ts"),
    [
      'import { createHmac, timingSafeEqual } from "node:crypto";',
      "// BUG: compute HMAC-SHA256 hex digest of payload with secret and compare via timingSafeEqual.",
      "export function verifyWebhookSignature(payload: string, secret: string, signatureHex: string): boolean {",
      "  void createHmac;",
      "  void timingSafeEqual;",
      "  void payload;",
      "  void secret;",
      "  void signatureHex;",
      "  return false;",
      "}",
      "",
      makeRealisticBoilerplate("webhook", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "webhook.test.ts"),
    [
      'import { createHmac } from "node:crypto";',
      'import { describe, expect, test } from "bun:test";',
      'import { verifyWebhookSignature } from "../src/webhook.js";',
      'describe("verifyWebhookSignature", () => {',
      '  test("verifies valid HMAC-SHA256 hex signatures and rejects bad ones", () => {',
      '    const payload = "{\\"ok\\":true}";',
      '    const secret = "whsec_test";',
      '    const good = createHmac("sha256", secret).update(payload).digest("hex");',
      "    expect(verifyWebhookSignature(payload, secret, good)).toBe(true);",
      '    expect(verifyWebhookSignature(payload, secret, "00".repeat(32))).toBe(false);',
      '    expect(verifyWebhookSignature(payload, secret, "short")).toBe(false);',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 7. ledger.ts
  writeFileSync(
    path.join(ws, "src", "ledger.ts"),
    [
      "export interface LedgerEntry {",
      "  readonly idempotencyKey: string;",
      "  readonly actorId: string;",
      "  readonly totalCents: number;",
      "  readonly recordedAtMs: number;",
      "}",
      '// BUG: reject duplicate idempotencyKey with { ok: false, error: "duplicate_key" }.',
      "export class InMemoryLedger {",
      "  private readonly entries: LedgerEntry[] = [];",
      "  append(entry: LedgerEntry): { ok: boolean; error?: string } {",
      "    this.entries.push(entry);",
      "    return { ok: true };",
      "  }",
      "  list(): readonly LedgerEntry[] {",
      "    return this.entries.slice();",
      "  }",
      "}",
      "",
      makeRealisticBoilerplate("ledger", 65),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "ledger.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      'describe("InMemoryLedger", () => {',
      '  test("records unique entries and rejects duplicate_key", () => {',
      "    const ledger = new InMemoryLedger();",
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_000 })).toEqual({ ok: true });',
      '    expect(ledger.append({ idempotencyKey: "k1", actorId: "u1", totalCents: 1500, recordedAtMs: 1_005 })).toEqual({ ok: false, error: "duplicate_key" });',
      "    expect(ledger.list()).toHaveLength(1);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 8. router.ts
  writeFileSync(
    path.join(ws, "src", "router.ts"),
    [
      'import { type AuthToken, validateToken } from "./validator.js";',
      'import { type ChargeRequest, quoteCharge } from "./pricing.js";',
      'import { applyCoupon } from "./coupon.js";',
      'import { computeTaxCents } from "./tax.js";',
      'import { SlidingWindowLimiter } from "./ratelimit.js";',
      'import { InMemoryLedger } from "./ledger.js";',
      "",
      "export interface CheckoutInput {",
      "  readonly token: AuthToken;",
      "  readonly charge: ChargeRequest;",
      "  readonly region: string;",
      "  readonly couponCode?: string;",
      "  readonly nowMs: number;",
      "}",
      "export interface CheckoutOutcome {",
      "  readonly ok: boolean;",
      "  readonly totalCents?: number;",
      "  readonly error?: string;",
      "}",
      "// TODO: 1) validateToken -> 2) limiter.allow(token.sub, nowMs) else 'rate_limited' -> 3) quoteCharge ->",
      "// 4) applyCoupon(subtotalCents, couponCode) -> 5) computeTaxCents(discountedCents, region) ->",
      "// 6) totalCents = discountedCents + taxCents -> 7) ledger.append -> return { ok: true, totalCents }.",
      "export function handleCheckout(",
      "  _ledger: InMemoryLedger,",
      "  _limiter: SlidingWindowLimiter,",
      "  _input: CheckoutInput,",
      "): CheckoutOutcome {",
      "  void validateToken;",
      "  void quoteCharge;",
      "  void applyCoupon;",
      "  void computeTaxCents;",
      '  return { ok: false, error: "not_implemented" };',
      "}",
      "",
      makeRealisticBoilerplate("router", 45),
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(ws, "tests", "router.test.ts"),
    [
      'import { describe, expect, test } from "bun:test";',
      'import { InMemoryLedger } from "../src/ledger.js";',
      'import { SlidingWindowLimiter } from "../src/ratelimit.js";',
      'import { handleCheckout } from "../src/router.js";',
      'describe("handleCheckout", () => {',
      '  test("runs full checkout pipeline end-to-end", () => {',
      "    const ledger = new InMemoryLedger();",
      "    const limiter = new SlidingWindowLimiter(2, 60_000);",
      '    const validToken = { sub: "alice", aud: "checkout-api", expMs: 5_000 };',
      '    expect(handleCheckout(ledger, limiter, { token: { ...validToken, aud: "wrong" }, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_000 })).toEqual({ ok: false, error: "bad_audience" });',
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_000 })).toEqual({ ok: true, totalCents: 4860 });',
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c1", unitPriceCents: 500, quantity: 10 }, region: "UK", couponCode: "SAVE10", nowMs: 1_001 })).toEqual({ ok: false, error: "duplicate_key" });',
      '    expect(handleCheckout(ledger, limiter, { token: validToken, charge: { idempotencyKey: "c2", unitPriceCents: 500, quantity: 1 }, region: "UK", nowMs: 1_002 })).toEqual({ ok: false, error: "rate_limited" });',
      "    expect(ledger.list()).toEqual([{ idempotencyKey: 'c1', actorId: 'alice', totalCents: 4860, recordedAtMs: 1_000 }]);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  return ws;
}

async function runBunTest(cwd: string, testFile?: string): Promise<boolean> {
  const args = testFile ? ["test", testFile] : ["test"];
  const proc = Bun.spawn(["bun", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return (await proc.exited) === 0;
}

interface SprintTask {
  readonly name: string;
  readonly prompt: (mode: "stock" | "cairn") => string;
  readonly testFile?: string;
  readonly pinAfter?: string;
  readonly closeStub?: string;
}

const SPRINT_TASKS: readonly SprintTask[] = [
  {
    name: "validator",
    prompt: () =>
      "Read src/validator.ts and tests/validator.test.ts, fix validateToken in src/validator.ts, and run `bun test tests/validator.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/validator.test.ts",
    pinAfter:
      'validator.ts exports validateToken(token: AuthToken, nowMs: number): ValidationResult (missing_sub, bad_audience for aud!=="checkout-api", token_expired for expMs<=nowMs).',
    closeStub: "Task 1: validateToken fixed and validator.test.ts passing",
  },
  {
    name: "pricing",
    prompt: () =>
      "Read src/pricing.ts and tests/pricing.test.ts, fix quoteCharge in src/pricing.ts, and run `bun test tests/pricing.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/pricing.test.ts",
    pinAfter:
      "pricing.ts exports quoteCharge(req: ChargeRequest): ChargeQuote (missing_idempotency_key, invalid_amount, 10% bulk discount at quantity>=10).",
    closeStub: "Task 2: quoteCharge fixed and pricing.test.ts passing",
  },
  {
    name: "coupon",
    prompt: () =>
      "Read src/coupon.ts and tests/coupon.test.ts, fix applyCoupon in src/coupon.ts, and run `bun test tests/coupon.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/coupon.test.ts",
    pinAfter:
      "coupon.ts exports applyCoupon(subtotalCents, code?): CouponResult (empty=no discount, SAVE10=10% off, FLAT500=-500 floored at 0, else unknown_coupon).",
    closeStub: "Task 3: applyCoupon fixed and coupon.test.ts passing",
  },
  {
    name: "tax",
    prompt: () =>
      "Read src/tax.ts and tests/tax.test.ts, fix computeTaxCents in src/tax.ts, and run `bun test tests/tax.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/tax.test.ts",
    pinAfter:
      "tax.ts exports computeTaxCents(amountCents, region): TaxResult (US-CA 8.25%, UK 20%, DE 19%, US-OR 0%, else unknown_region).",
    closeStub: "Task 4: computeTaxCents fixed and tax.test.ts passing",
  },
  {
    name: "ratelimit",
    prompt: () =>
      "Read src/ratelimit.ts and tests/ratelimit.test.ts, fix SlidingWindowLimiter.allow in src/ratelimit.ts, and run `bun test tests/ratelimit.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/ratelimit.test.ts",
    pinAfter:
      "ratelimit.ts exports SlidingWindowLimiter(limit, windowMs) with allow(actorId, nowMs): boolean (evicts ts <= nowMs - windowMs).",
    closeStub:
      "Task 5: SlidingWindowLimiter fixed and ratelimit.test.ts passing",
  },
  {
    name: "webhook",
    prompt: () =>
      "Read src/webhook.ts and tests/webhook.test.ts, fix verifyWebhookSignature in src/webhook.ts, and run `bun test tests/webhook.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/webhook.test.ts",
    pinAfter:
      "webhook.ts exports verifyWebhookSignature(payload, secret, signatureHex): boolean using HMAC-SHA256 + timingSafeEqual.",
    closeStub:
      "Task 6: verifyWebhookSignature fixed and webhook.test.ts passing",
  },
  {
    name: "ledger",
    prompt: (mode) =>
      mode === "cairn"
        ? "Read src/ledger.ts and tests/ledger.test.ts, fix InMemoryLedger.append in src/ledger.ts, run `bun test tests/ledger.test.ts` via bash, and ALSO call cairn_propose_pin to propose pinning InMemoryLedger.append duplicate_key contract. Keep your final reply to one short line."
        : "Read src/ledger.ts and tests/ledger.test.ts, fix InMemoryLedger.append in src/ledger.ts, and run `bun test tests/ledger.test.ts` via bash to confirm it passes. Keep your final reply to one short line.",
    testFile: "tests/ledger.test.ts",
    closeStub: "Task 7: InMemoryLedger fixed and ledger.test.ts passing",
  },
  {
    name: "router",
    prompt: () =>
      "Read src/router.ts and tests/router.test.ts, implement handleCheckout in src/router.ts wiring all previously fixed modules, and run `bun test` via bash to confirm the entire test suite passes. Keep your final reply to one short line.",
  },
];

async function runSprintMode(
  model: string,
  mode: "stock" | "cairn",
): Promise<SprintModeReport> {
  const safeName = model.replace(/[^a-z0-9]/gi, "-");
  const root = `/tmp/pi-cairn-sprint-${safeName}-${mode}-${Date.now()}`;
  const ws = setupCodingRepo(root);

  const harness = PiRpcHarness.start({
    root,
    cwd: ws,
    modelSpec: model,
    extensionEntry: mode === "cairn" ? EXTENSION_ENTRY : undefined,
    cairnConfig:
      mode === "cairn"
        ? {
            approvalMode: "strict",
            coldCacheMode: "advisory",
            autoMask: true,
            budget: {
              compactionThreshold: 12_000,
              maskRecencyTurns: 1,
              minMaskTargetTokens: 250,
              minReclaimTokens: 400,
            },
          }
        : undefined,
  });

  const snapshots: SprintTaskSnapshot[] = [];
  let prevTotalInput = 0;
  let proposalFlowVerified: boolean | undefined;

  try {
    if (mode === "cairn") {
      await harness.command(
        "/cairn plan Fix 7 checkout modules (validator, pricing, coupon, tax, ratelimit, webhook, ledger), wire handleCheckout in router.ts, and pass full bun test.",
      );
    }

    for (const task of SPRINT_TASKS) {
      const res = await harness.prompt(task.prompt(mode));
      const stepDelta = totalInput(res.totalTokens) - prevTotalInput;
      prevTotalInput = totalInput(res.totalTokens);
      const passed = await runBunTest(ws, task.testFile);

      snapshots.push({
        task: task.name,
        stepInputDelta: stepDelta,
        totalTokens: res.totalTokens,
        cost: res.totalCost,
        durationMs: res.durationMs,
        testsPassedAfterTask: passed,
      });

      if (mode === "cairn") {
        if (task.name === "ledger") {
          const inspectOut = await harness.command("/cairn inspect");
          const match = inspectOut.match(/-\s+(prop-[^\s]+)\s+\(/);
          if (match?.[1]) {
            await harness.command(`/cairn approve ${match[1]}`);
            proposalFlowVerified = true;
          } else {
            proposalFlowVerified = false;
          }
        }
        if (task.pinAfter) {
          await harness.command(`/cairn pin ${task.pinAfter}`);
        }
        if (task.closeStub) {
          await harness.command(`/cairn close ${task.closeStub}`);
        }
      }
    }

    const fullSuitePassed = await runBunTest(ws);
    const totals = harness.getTotals();

    return {
      mode,
      model,
      snapshots,
      finalTokens: totals.tokens,
      finalCost: totals.cost,
      fullSuitePassed,
      ...(proposalFlowVerified !== undefined ? { proposalFlowVerified } : {}),
      stderrWarnings: harness.getStderrWarnings(),
    };
  } finally {
    await harness.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log(
    `=== pi-cairn Live Coding Sprint Benchmark B (8 tasks, nonce=${RUN_NONCE}) ===`,
  );
  console.log(`Models: ${MODELS.join(", ")}\n`);

  const comparisons: SprintComparison[] = [];

  for (const model of MODELS) {
    console.log(`\n--- Coding Sprint: ${model} ---`);
    const stock = await runSprintMode(model, "stock");
    console.log(
      `  stock: input=${totalInput(stock.finalTokens).toLocaleString()} (uncached=${stock.finalTokens.input.toLocaleString()}, cacheRead=${stock.finalTokens.cache.read.toLocaleString()}, cacheWrite=${stock.finalTokens.cache.write.toLocaleString()}), cost=$${stock.finalCost.toFixed(5)}, bun test=${stock.fullSuitePassed ? "PASS" : "FAIL"}`,
    );

    const cairn = await runSprintMode(model, "cairn");
    console.log(
      `  cairn: input=${totalInput(cairn.finalTokens).toLocaleString()} (uncached=${cairn.finalTokens.input.toLocaleString()}, cacheRead=${cairn.finalTokens.cache.read.toLocaleString()}, cacheWrite=${cairn.finalTokens.cache.write.toLocaleString()}), cost=$${cairn.finalCost.toFixed(5)}, bun test=${cairn.fullSuitePassed ? "PASS" : "FAIL"}, propose_pin=${cairn.proposalFlowVerified ? "PASS" : "FAIL"}`,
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
      taskCount: SPRINT_TASKS.length,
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
          benchmark: "pi-cairn-live-coding-sprint",
          nonce: RUN_NONCE,
          taskCount: SPRINT_TASKS.length,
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

await main();
