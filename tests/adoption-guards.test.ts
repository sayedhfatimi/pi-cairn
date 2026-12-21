import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  loadPiCairnOptions,
  PiCairnManager,
  PiProviderAdapter,
} from "../src/index.js";

// Guards for the cairn 0.9.0 primitives the plugin adopts (pass on 0.6.0 too).
describe("adopted primitives keep 0.6.0 behaviour", () => {
  test("runExclusive is FIFO and a rejection does not block the queue", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-mutex");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: () => undefined,
    });
    const log: string[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 1));
    const a = manager.runExclusive(async () => {
      log.push("a:start");
      await tick();
      log.push("a:end");
      return "a";
    });
    const b = manager.runExclusive(async () => {
      log.push("b:start");
      await tick();
      throw new Error("b failed");
    });
    const c = manager.runExclusive(async () => {
      log.push("c:start");
      return "c";
    });
    expect(await a).toBe("a");
    await expect(b).rejects.toThrow("b failed");
    expect(await c).toBe("c");
    const d = await manager.runExclusive(async () => {
      log.push("d:start");
      return "d";
    });
    expect(d).toBe("d");
    expect(log).toEqual(["a:start", "a:end", "b:start", "c:start", "d:start"]);
  });

  test("PiProviderAdapter reads inherited and getter-backed options", () => {
    const proto = { modelId: "anthropic/claude-sonnet-5-5", cacheTTLMs: 1_000 };
    const adapter = new PiProviderAdapter(Object.create(proto) as typeof proto);
    expect(adapter.id).toBe("pi");
    expect(adapter.modelId).toBe("anthropic/claude-sonnet-5-5");
    expect(adapter.capabilities).toEqual({
      maxContextWindow: 200_000,
      cacheTTLMs: 1_000,
      supportsExplicitCacheBreakpoints: true,
      cacheWriteToReadRatio: 25,
    });
    const explicitUndefined = new PiProviderAdapter({
      modelId: "gpt-4o",
      maxContextWindow: undefined as unknown as number,
    });
    expect(explicitUndefined.capabilities.maxContextWindow).toBe(200_000);
    expect(explicitUndefined.capabilities.cacheWriteToReadRatio).toBe(2);
  });

  test("cairn.json mode values outside the unions are ignored", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "pi-cairn-modes-"));
    const prev = process.env.PI_CODING_AGENT_DIR;
    try {
      const agentDir = join(tmpRoot, "agent");
      mkdirSync(agentDir, { recursive: true });
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const read = (raw: Record<string, unknown>) => {
        writeFileSync(join(agentDir, "cairn.json"), JSON.stringify(raw));
        return loadPiCairnOptions({ cwd: tmpRoot, isProjectTrusted: false });
      };
      expect(
        read({
          approvalMode: "STRICT",
          controllerMode: "auto",
          coldCacheMode: ["confirm"],
        }),
      ).toEqual({});
      expect(
        JSON.stringify(
          read({
            coldCacheMode: "confirm",
            controllerMode: "reversible",
            approvalMode: "provisional",
          }),
        ),
      ).toBe(
        '{"approvalMode":"provisional","controllerMode":"reversible","coldCacheMode":"confirm"}',
      );
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
