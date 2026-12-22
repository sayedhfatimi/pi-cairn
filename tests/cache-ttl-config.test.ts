import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createPiCairnExtension,
  loadPiCairnOptions,
  PiCairnManager,
  type PiCairnOptions,
} from "../src/index.js";
import { createMockPiHost, userMsg } from "./helpers.js";

// `defaultCacheTTLMs` accepts only a finite number > 0; anything else (0, negative,
// non-finite, non-number) falls back to the 5-minute default, on every path by which
// the value reaches core: cairn.json layers, programmatic overrides, and the manager.

const DEFAULT_TTL_MS = 300_000;

/** Invalid values a JS caller can pass (overrides, manager options). */
const INVALID_VALUES: readonly (readonly [string, unknown])[] = [
  ["0", 0],
  ["-1", -1],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ['"60000"', "60000"],
  ["null", null],
];

/** Invalid values as raw cairn.json text (1e400 parses to Infinity; JSON has no NaN). */
const INVALID_JSON: readonly string[] = ["0", "-1", "1e400", '"60000"', "null"];

let tmpRoot: string;
let agentDir: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "pi-cairn-ttl-"));
  agentDir = join(tmpRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(tmpRoot, ".pi"), { recursive: true });
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeGlobal(ttlJson: string): void {
  writeFileSync(
    join(agentDir, "cairn.json"),
    `{"defaultCacheTTLMs": ${ttlJson}}`,
  );
}

function writeProject(ttlJson: string): void {
  writeFileSync(
    join(tmpRoot, ".pi", "cairn.json"),
    `{"defaultCacheTTLMs": ${ttlJson}}`,
  );
}

function load(overrides?: PiCairnOptions): PiCairnOptions {
  return loadPiCairnOptions({
    cwd: tmpRoot,
    isProjectTrusted: true,
    overrides,
  });
}

describe("defaultCacheTTLMs: cairn.json layers", () => {
  test("global cairn.json: invalid values are dropped, a valid one is kept", () => {
    for (const raw of INVALID_JSON) {
      writeGlobal(raw);
      expect(load()).toEqual({});
    }
    writeGlobal("60000");
    expect(load()).toEqual({ defaultCacheTTLMs: 60_000 });
  });

  test("project cairn.json: an invalid value never replaces a valid global one", () => {
    writeGlobal("60000");
    for (const raw of INVALID_JSON) {
      writeProject(raw);
      expect(load()).toEqual({ defaultCacheTTLMs: 60_000 });
    }
    writeProject("90000");
    expect(load()).toEqual({ defaultCacheTTLMs: 90_000 });
  });
});

describe("defaultCacheTTLMs: programmatic overrides", () => {
  test("loadPiCairnOptions drops an invalid override and keeps a valid one", () => {
    for (const [label, value] of INVALID_VALUES) {
      const overrides = { defaultCacheTTLMs: value } as PiCairnOptions;
      expect({ label, opts: load(overrides) }).toEqual({ label, opts: {} });
    }
    expect(load({ defaultCacheTTLMs: 60_000 })).toEqual({
      defaultCacheTTLMs: 60_000,
    });
  });

  test("an invalid override never replaces a valid cairn.json value", () => {
    writeGlobal("60000");
    for (const [label, value] of INVALID_VALUES) {
      const overrides = { defaultCacheTTLMs: value } as PiCairnOptions;
      expect({ label, opts: load(overrides) }).toEqual({
        label,
        opts: { defaultCacheTTLMs: 60_000 },
      });
    }
    expect(load({ defaultCacheTTLMs: 30_000 })).toEqual({
      defaultCacheTTLMs: 30_000,
    });
  });

  /** Runs one context hook through the extension, then returns `/cairn inspect`'s text. */
  async function inspectAfterOneRequest(value: unknown): Promise<string> {
    const host = createMockPiHost({ cwd: join(tmpRoot, "project") });
    createPiCairnExtension({
      defaultCacheTTLMs: value,
    } as PiCairnOptions)(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairn = host.commands.get("cairn");
    await cairn?.handler("plan Ship the TTL fix", host.ctx);
    const messages = [userMsg("Start")];
    for (const m of messages) host.sm.appendMessage(m);
    await host.emit("context", { type: "context", messages });
    await cairn?.handler("inspect", host.ctx);
    return host.notifications.at(-1)?.msg ?? "";
  }

  test("createPiCairnExtension: an invalid override falls back to the 5-minute TTL", async () => {
    for (const [label, value] of INVALID_VALUES) {
      const text = await inspectAfterOneRequest(value);
      // "idle 0s" proves the request reached core (it fails open on a TTL core rejects).
      expect({ label, cache: /idle \d+s \/ \d+s TTL/.exec(text)?.[0] }).toEqual(
        { label, cache: "idle 0s / 300s TTL" },
      );
    }
    const valid = await inspectAfterOneRequest(60_000);
    expect(valid).toContain("idle 0s / 60s TTL (WARM)");
  });
});

describe("defaultCacheTTLMs: PiCairnManager options reach the provider", () => {
  /**
   * Two requests `idleMs` apart in `confirm` mode: the cacheTTL core reports when the
   * second is cold-blocked, else `null` (warm).
   */
  async function coldTTLAfter(
    value: unknown,
    idleMs: number,
  ): Promise<number | null> {
    let nowMs = 1_000_000;
    const sm = SessionManager.inMemory(join(tmpRoot, "mgr"));
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
      clock: { now: () => nowMs },
      options: {
        coldCacheMode: "confirm",
        defaultCacheTTLMs: value,
        budget: { coldCacheThresholdTokens: 0 },
      } as PiCairnOptions,
    });
    const model = { provider: "anthropic", id: "claude-sonnet-5-5" };
    const session = await manager.getOrOpen(model);
    await session.updatePlan("Plan", "Initial");
    const first = [userMsg("First")];
    await manager.projectContext({
      messages: first,
      systemPromptText: "Pi base",
      model,
      nowMs,
    });
    nowMs += idleMs;
    const second = await manager.projectContext({
      messages: [...first, userMsg("Second")],
      systemPromptText: "Pi base",
      model,
      nowMs,
    });
    const match = /exceeds cacheTTL (\d+)ms/.exec(
      JSON.stringify(second.messages ?? null),
    );
    return match === null ? null : Number(match[1]);
  }

  test("an invalid value gives core the 5-minute default", async () => {
    for (const [label, value] of INVALID_VALUES) {
      expect({
        label,
        ttl: await coldTTLAfter(value, DEFAULT_TTL_MS - 1_000),
      }).toEqual({ label, ttl: null });
      expect({
        label,
        ttl: await coldTTLAfter(value, DEFAULT_TTL_MS + 1_000),
      }).toEqual({ label, ttl: DEFAULT_TTL_MS });
    }
  });

  test("control: a valid value reaches core unchanged", async () => {
    expect(await coldTTLAfter(60_000, 59_000)).toBeNull();
    expect(await coldTTLAfter(60_000, 61_000)).toBe(60_000);
  });
});
