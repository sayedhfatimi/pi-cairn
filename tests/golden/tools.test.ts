import { describe, expect, test } from "bun:test";
import { createPiCairnExtension } from "../../src/index.js";
import { createMockPiHost } from "../helpers.js";
import { expectGolden, stableJson } from "./golden.js";

/**
 * Zone 1 golden: every registered tool's name, label, description, promptSnippet,
 * promptGuidelines, defaultActive and serialised TypeBox parameter schema (key order and
 * present-but-undefined keys included), in registration order, plus the `/cairn` command
 * registration. These bytes are the model's tool list (KV-cache prefix).
 */
describe("golden: Zone 1 tool definitions", () => {
  test("tool definitions and /cairn command registration are byte-identical", () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-golden-tools" });
    createPiCairnExtension()(host.pi);

    const tools = [...host.tools.values()].map((def) => {
      const { execute, ...rest } = def;
      expect(typeof execute).toBe("function");
      return rest;
    });
    expectGolden("tool-definitions", stableJson(tools));

    const command = host.commands.get("cairn");
    expect(command).toBeDefined();
    const { handler, ...commandRest } = command as NonNullable<typeof command>;
    expect(typeof handler).toBe("function");
    expectGolden(
      "cairn-command-registration",
      stableJson({
        ...commandRest,
        getArgumentCompletions: typeof (commandRest as Record<string, unknown>)
          .getArgumentCompletions,
      }),
    );
  });
});
