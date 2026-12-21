import { expect, setSystemTime, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Golden (characterisation) files: exact model-visible / persisted / user-visible text produced
 * by the released code. A refactor must leave every file under `__fixtures__/` byte-identical.
 * Regenerate only for an intended, owner-approved behaviour change:
 * `PI_CAIRN_UPDATE_GOLDENS=1 bun test tests/golden`.
 */
const FIXTURES_DIR = join(import.meta.dir, "__fixtures__");
const UPDATE = process.env.PI_CAIRN_UPDATE_GOLDENS === "1";

export function fixturePath(name: string): string {
  return join(FIXTURES_DIR, name);
}

export function readFixture(name: string): string {
  return readFileSync(fixturePath(name), "utf8");
}

/** Asserts `actual` equals the committed golden file byte-for-byte (`toBe`). */
export function expectGolden(name: string, actual: string): void {
  const path = fixturePath(`${name}.golden.txt`);
  if (UPDATE) {
    writeFileSync(path, actual);
  }
  if (!existsSync(path)) {
    throw new Error(
      `Missing golden file ${path} (run with PI_CAIRN_UPDATE_GOLDENS=1 to create it).`,
    );
  }
  expect(actual).toBe(readFileSync(path, "utf8"));
}

const UNDEFINED_MARKER = "<undefined>";

/**
 * Deterministic JSON for goldens: keeps key order (insertion order, as produced) and makes a
 * key that is present with value `undefined` visible as `"<undefined>"`, so present-but-undefined
 * and absent keys stay distinguishable. Maps and Sets are rendered as entry arrays.
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (v === undefined) return UNDEFINED_MARKER;
      if (v instanceof Map) return { "<Map>": [...v.entries()] };
      if (v instanceof Set) return { "<Set>": [...v.values()] };
      return v;
    },
    2,
  );
}

/**
 * Makes cairn's default id generator deterministic (`<prefix>-<time36>-<counter36>-<rand36>`):
 * freezes `Date.now()` and replaces `Math.random` with a seeded PRNG, so ids, their counters and
 * every hash over them (prefix fingerprints) are pinned exactly. Returns the restore function.
 */
export function useDeterministicRuntime(nowMs: number): () => void {
  setSystemTime(new Date(nowMs));
  let state = 0x9e3779b9;
  const random = spyOn(Math, "random").mockImplementation(() => {
    // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  });
  return () => {
    random.mockRestore();
    setSystemTime();
  };
}
