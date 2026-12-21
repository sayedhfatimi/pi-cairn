import { describe, expect, test } from "bun:test";
import { sanitizeBudgetPatch } from "../src/config.js";

// Review Focus 4: junk budget config keeps Pi's `undefined`-on-empty result exactly.
describe("sanitizeBudgetPatch (Pi wrapper)", () => {
  test("returns undefined when nothing valid remains", () => {
    for (const raw of [
      undefined,
      null,
      "x",
      42,
      [],
      [1, 2],
      {},
      { maskRecencyTurns: 2.5, foo: 1, outputReserve: -1 },
      { compactionThreshold: Number.NaN, lessonsCap: Number.POSITIVE_INFINITY },
      { compactKeepRecentTurns: 1, zone4NudgeThreshold: "5" },
    ]) {
      expect(sanitizeBudgetPatch(raw)).toBeUndefined();
    }
  });

  test("keeps valid keys in DEFAULT_BUDGET_CONFIG order, then zone4NudgeThreshold", () => {
    const inherited = Object.create({ lessonsCap: 10 }) as Record<
      string,
      unknown
    >;
    inherited.zone4NudgeThreshold = 0;
    inherited.maskRecencyTurns = 3;
    inherited.outputReserve = 1.5;
    expect(JSON.stringify(sanitizeBudgetPatch(inherited))).toBe(
      '{"outputReserve":1.5,"lessonsCap":10,"maskRecencyTurns":3,"zone4NudgeThreshold":0}',
    );
    expect(
      JSON.stringify(
        sanitizeBudgetPatch({
          coldCacheThresholdTokens: 0,
          compactionKeepRecentTurns: 2,
          compactionThreshold: 900,
          maskRecencyTurns: 2.5,
        }),
      ),
    ).toBe(
      '{"compactionThreshold":900,"compactionKeepRecentTurns":2,"coldCacheThresholdTokens":0}',
    );
  });
});
