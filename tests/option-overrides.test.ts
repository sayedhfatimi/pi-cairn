import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createStateSnapshot,
  isValidStateSnapshot,
  type SessionOpenedEvent,
} from "@sayedhfatimi/cairn/core";
import type { PiBranchSessionStore } from "../src/branch-store.js";
import {
  CAIRN_EVENT_ENTRY_TYPE,
  type CairnEventEntryData,
  createPiCairnExtension,
  loadPiCairnOptions,
  PiCairnManager,
  type PiCairnOptions,
} from "../src/index.js";
import { createMockPiHost, userMsg } from "./helpers.js";

// Programmatic overrides (`createPiCairnExtension(overrides)`,
// `loadPiCairnOptions({ overrides })`) and options handed straight to `PiCairnManager`
// are checked by the same per-key rules as cairn.json: an invalid value is dropped, so
// the next layer applies (the cairn.json value, else the default). Decision note:
// dev-vault projects/cairn/decisions/plugin-config-validation.md, "Every entry path".

/** One invalid value per key, as a JS caller could pass them. */
const INVALID_BY_KEY: readonly (readonly [keyof PiCairnOptions, unknown])[] = [
  ["approvalMode", "bogus"],
  ["approvalMode", 1],
  ["controllerMode", "god"],
  ["controllerMode", null],
  ["coldCacheMode", "never"],
  ["coldCacheMode", true],
  ["autoMask", "false"],
  ["autoMask", 0],
  ["showStatus", "no"],
  ["showStatus", 1],
  ["defaultContextWindow", 0],
  ["defaultContextWindow", -1],
  ["defaultContextWindow", Number.NaN],
  ["defaultContextWindow", Number.POSITIVE_INFINITY],
  ["defaultContextWindow", "200000"],
  ["defaultCacheTTLMs", 0],
  ["budget", { compactionThreshold: -1 }],
  ["budget", "big"],
];

/** A valid, non-default value for every key (and the cairn.json form of each). */
const VALID: PiCairnOptions = {
  approvalMode: "provisional",
  controllerMode: "human",
  coldCacheMode: "confirm",
  autoMask: false,
  defaultContextWindow: 64_000,
  defaultCacheTTLMs: 60_000,
  showStatus: false,
  budget: { minReclaimTokens: 900 },
};

/** A different valid value per key, to tell an override from the cairn.json layer. */
const OTHER_VALID: PiCairnOptions = {
  approvalMode: "strict",
  controllerMode: "reversible",
  coldCacheMode: "advisory",
  autoMask: true,
  defaultContextWindow: 32_000,
  defaultCacheTTLMs: 90_000,
  showStatus: true,
  budget: { minReclaimTokens: 700 },
};

let tmpRoot: string;
let agentDir: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "pi-cairn-overrides-"));
  agentDir = join(tmpRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function load(overrides?: PiCairnOptions): PiCairnOptions {
  return loadPiCairnOptions({
    cwd: tmpRoot,
    isProjectTrusted: false,
    overrides,
  });
}

function newManager(options: unknown): PiCairnManager {
  const sm = SessionManager.inMemory(join(tmpRoot, "mgr"));
  return new PiCairnManager({
    getSessionManager: () => sm,
    appendEntry: (t, d) => {
      sm.appendCustomEntry(t, d);
    },
    options: options as PiCairnOptions,
  });
}

describe("loadPiCairnOptions: programmatic overrides", () => {
  test("an invalid override with no cairn.json is dropped (the default applies)", () => {
    for (const [key, value] of INVALID_BY_KEY) {
      const overrides = { [key]: value } as PiCairnOptions;
      expect({ key, value, opts: load(overrides) }).toEqual({
        key,
        value,
        opts: {},
      });
    }
  });

  test("an invalid override falls back to the cairn.json value", () => {
    writeFileSync(join(agentDir, "cairn.json"), JSON.stringify(VALID));
    for (const [key, value] of INVALID_BY_KEY) {
      const overrides = { [key]: value } as PiCairnOptions;
      expect({ key, value, opts: load(overrides) }).toEqual({
        key,
        value,
        opts: VALID,
      });
    }
  });

  test("control: valid overrides replace cairn.json values unchanged", () => {
    writeFileSync(join(agentDir, "cairn.json"), JSON.stringify(VALID));
    expect(load(OTHER_VALID)).toEqual(OTHER_VALID);
    expect(load(VALID)).toEqual(VALID);
  });
});

describe("PiCairnManager options", () => {
  test("constructor: an invalid value is dropped, valid ones are kept", () => {
    for (const [key, value] of INVALID_BY_KEY) {
      const manager = newManager({ ...OTHER_VALID, [key]: value });
      const { [key]: _dropped, ...expected } = OTHER_VALID;
      expect({ key, value, opts: manager.getOptions() }).toEqual({
        key,
        value,
        opts: expected,
      });
    }
    expect(newManager(VALID).getOptions()).toEqual(VALID);
  });

  test("updateContext: an invalid value is dropped, valid ones are kept", () => {
    for (const [key, value] of INVALID_BY_KEY) {
      const manager = newManager(VALID);
      const sm = SessionManager.inMemory(join(tmpRoot, "mgr2"));
      manager.updateContext(() => sm, {
        ...OTHER_VALID,
        [key]: value,
      } as PiCairnOptions);
      const { [key]: _dropped, ...expected } = OTHER_VALID;
      expect({ key, value, opts: manager.getOptions() }).toEqual({
        key,
        value,
        opts: expected,
      });
    }
  });

  test("an invalid approvalMode is not persisted, so snapshots stay valid", async () => {
    const sm = SessionManager.inMemory(join(tmpRoot, "snap"));
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
      options: { approvalMode: "bogus" } as unknown as PiCairnOptions,
    });
    const session = await manager.getOrOpen();
    const store = (manager as unknown as { store: PiBranchSessionStore }).store;
    const sessionId = store.resolveActiveCairnSessionId();
    for (let i = 0; i < 12; i++) {
      await session.updatePlan(`Plan ${i}`, "Step");
    }

    const opened = sm
      .getEntries()
      .flatMap((e) =>
        e.type === "custom" && e.customType === CAIRN_EVENT_ENTRY_TYPE
          ? [(e.data as CairnEventEntryData).event]
          : [],
      )
      .find((ev): ev is SessionOpenedEvent => ev.type === "SessionOpened");
    expect(opened?.approvalMode).toBe("strict");
    expect(session.state.approvalMode).toBe("strict");
    expect(
      isValidStateSnapshot(createStateSnapshot(session.state, 0), sessionId),
    ).toBe(true);

    // With 13 events and a 10-event interval, resume starts from the cached snapshot
    // instead of replaying the whole log.
    expect(await store.loadSnapshot(sessionId)).not.toBeNull();
  });
});

describe("createPiCairnExtension(overrides)", () => {
  test("invalid mode overrides never reach SessionOpened", async () => {
    const host = createMockPiHost({ cwd: join(tmpRoot, "project") });
    createPiCairnExtension({
      approvalMode: "bogus",
      controllerMode: "god",
      coldCacheMode: "never",
    } as unknown as PiCairnOptions)(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    await host.commands.get("cairn")?.handler("plan Ship it", host.ctx);
    const messages = [userMsg("Start")];
    for (const m of messages) host.sm.appendMessage(m);
    await host.emit("context", { type: "context", messages });

    const opened = host.sm
      .getEntries()
      .flatMap((e) =>
        e.type === "custom" && e.customType === CAIRN_EVENT_ENTRY_TYPE
          ? [(e.data as CairnEventEntryData).event]
          : [],
      )
      .find((ev): ev is SessionOpenedEvent => ev.type === "SessionOpened");
    expect(opened).toBeDefined();
    expect({
      approvalMode: opened?.approvalMode,
      controllerMode: opened?.controllerMode,
      coldCacheMode: opened?.coldCacheMode,
    }).toEqual({
      approvalMode: "strict",
      controllerMode: "autonomous",
      coldCacheMode: "advisory",
    });
  });
});
