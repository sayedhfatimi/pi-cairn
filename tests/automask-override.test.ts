import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { createPiCairnExtension, type PiCairnOptions } from "../src/index.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// A non-boolean `autoMask` override from a JS caller (0, "no") is dropped like an invalid
// cairn.json value, so the default (`true`) applies: the idle session opens and Stage-1
// masking runs. Before 0.8.0 such values reached the plugin unchecked, and a falsy one
// (0) opened the session but skipped masking.

let agentDir: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
  // No user/global cairn.json may leak into the options under test.
  agentDir = mkdtempSync(join(tmpdir(), "pi-cairn-automask-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const BIG = "export function validateToken() { return check(aud); }\n".repeat(
  40,
);

function overThresholdMessages(): Message[] {
  return [
    userMsg("Read both files"),
    assistantToolMsg("c1", "read", { path: "a.ts" }),
    toolResultMsg("c1", "read", BIG),
    assistantToolMsg("c2", "read", { path: "b.ts" }),
    toolResultMsg("c2", "read", BIG),
    assistantTextMsg("Read both."),
    userMsg("Now summarise"),
  ];
}

async function runIdleContextHook(autoMask: unknown) {
  const host = createMockPiHost({ cwd: join(agentDir, "project") });
  const overrides = {
    budget: {
      compactionThreshold: 300,
      maskRecencyTurns: 1,
      minMaskTargetTokens: 50,
      minReclaimTokens: 50,
      zone4NudgeThreshold: 0,
    },
    ...(autoMask === undefined ? {} : { autoMask }),
  } as unknown as PiCairnOptions;
  createPiCairnExtension(overrides)(host.pi);
  await host.emit("session_start", {
    type: "session_start",
    reason: "startup",
  });
  const messages = overThresholdMessages();
  for (const m of messages) host.sm.appendMessage(m);
  const cairnEntries = () =>
    host.sm
      .getBranch()
      .flatMap((e) =>
        e.type === "custom" && e.customType.startsWith("cairn:") ? [e] : [],
      );
  expect(cairnEntries()).toEqual([]);
  const result = (await host.emit("context", { type: "context", messages })) as
    | { messages: unknown[] }
    | undefined;
  const eventTypes = cairnEntries().flatMap((e) =>
    e.customType === "cairn:event"
      ? [(e.data as { event: { type: string } }).event.type]
      : [],
  );
  return {
    wroteCairnEntries: cairnEntries().length > 0,
    sessionOpened: eventTypes.includes("SessionOpened"),
    stage1Ran: eventTypes.includes("MaskBatchApplied"),
    maskedInOutput: JSON.stringify(result ?? null).includes(
      "Masked tool output",
    ),
  };
}

describe("invalid autoMask overrides fall back to the default", () => {
  test("autoMask: 0 is dropped: the idle session opens and Stage-1 masking runs", async () => {
    expect(await runIdleContextHook(0)).toEqual({
      wroteCairnEntries: true,
      sessionOpened: true,
      stage1Ran: true,
      maskedInOutput: true,
    });
  });

  test('autoMask: "no" is dropped: the idle session opens and Stage-1 masking runs', async () => {
    expect(await runIdleContextHook("no")).toEqual({
      wroteCairnEntries: true,
      sessionOpened: true,
      stage1Ran: true,
      maskedInOutput: true,
    });
  });

  test("controls: default masks over the threshold, false stays idle", async () => {
    expect(await runIdleContextHook(undefined)).toEqual({
      wroteCairnEntries: true,
      sessionOpened: true,
      stage1Ran: true,
      maskedInOutput: true,
    });
    expect(await runIdleContextHook(false)).toEqual({
      wroteCairnEntries: false,
      sessionOpened: false,
      stage1Ran: false,
      maskedInOutput: false,
    });
  });
});
