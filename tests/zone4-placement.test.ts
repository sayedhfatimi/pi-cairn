import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiCairnManager } from "../src/cairn-manager.js";
import { appendTrailingContext } from "../src/pi-messages.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

// The Zone 4 envelope goes on the tail of the request, as in OpenCode's
// `withZone4Envelope`: into the last message when it is a `user` message, else into a
// new synthetic `user` message appended at the end. Messages before the tail are never
// touched, so an envelope that changes mid tool loop rewrites only the tail.

const ENVELOPE = "<cairn_working_context>\nPinned\n</cairn_working_context>";
const NOW = 5_000;

const json = (v: unknown): string => JSON.stringify(v);

describe("appendTrailingContext", () => {
  test("toolResult tail: a new synthetic user message carries the envelope", () => {
    const input: AgentMessage[] = [
      userMsg("Inspect both files"),
      assistantToolMsg("tc_1", "read", { path: "a.ts" }),
      toolResultMsg("tc_1", "read", "file a"),
    ];
    const before = json(input);
    const out = appendTrailingContext(input, ENVELOPE, NOW);
    expect(json(input)).toBe(before);
    expect(out).toHaveLength(4);
    for (let i = 0; i < input.length; i++) expect(out[i]).toBe(input[i]);
    expect(out[3]).toEqual({
      role: "user",
      content: [{ type: "text", text: ENVELOPE }],
      timestamp: NOW,
    });
  });

  test("assistant tail and empty input: a new synthetic user message", () => {
    const input: AgentMessage[] = [userMsg("Hi"), assistantTextMsg("Hello")];
    const out = appendTrailingContext(input, ENVELOPE, NOW);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(input[0]);
    expect(out[1]).toBe(input[1]);
    expect(out[2]?.role).toBe("user");
    expect(appendTrailingContext([], ENVELOPE, NOW)).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: ENVELOPE }],
        timestamp: NOW,
      },
    ]);
  });

  test("user tail: the envelope is the last block of that message", () => {
    const input: AgentMessage[] = [
      userMsg("First"),
      assistantTextMsg("Done"),
      userMsg("Second"),
    ];
    const out = appendTrailingContext(input, ENVELOPE, NOW);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(input[0]);
    expect(out[1]).toBe(input[1]);
    expect(out[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Second" },
        { type: "text", text: ENVELOPE },
      ],
      timestamp: 1000,
    });
    const stringTail: AgentMessage = {
      role: "user",
      content: "Plain",
      timestamp: 7,
    };
    expect(appendTrailingContext([stringTail], ENVELOPE, NOW)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Plain" },
          { type: "text", text: ENVELOPE },
        ],
        timestamp: 7,
      },
    ]);
  });
});

function newManager(path: string) {
  const sm = SessionManager.inMemory(path);
  const manager = new PiCairnManager({
    getSessionManager: () => sm,
    appendEntry: (t, d) => {
      sm.appendCustomEntry(t, d);
    },
  });
  return { sm, manager };
}

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" };

describe("projectContext: Zone 4 envelope on the tail", () => {
  test("tool loop: the envelope trails the toolResult; the user message is untouched", async () => {
    const { manager } = newManager("/tmp/pi-cairn-z4-loop");
    const session = await manager.getOrOpen(MODEL);
    await session.pin({ kind: "verbatim", content: "Keep the API stable" });

    const u1 = userMsg("Inspect both files");
    const input = [
      u1,
      assistantToolMsg("tc_1", "read", { path: "a.ts" }),
      toolResultMsg("tc_1", "read", "file a"),
    ];
    const step = await manager.projectContext({
      messages: input,
      systemPromptText: "Pi base",
      model: MODEL,
    });
    expect(step.zone23Injected).toBe(false);
    const out = step.messages ?? [];
    expect(out).toHaveLength(4);
    expect(json(out.slice(0, 3))).toBe(json(input));
    const tail = out[3];
    expect(tail?.role).toBe("user");
    expect(json(tail)).toContain("<cairn_working_context>");
    expect(json(tail)).toContain("Keep the API stable");
  });

  test("user tail: the envelope goes into that user message", async () => {
    const { manager } = newManager("/tmp/pi-cairn-z4-user");
    const session = await manager.getOrOpen(MODEL);
    await session.pin({ kind: "verbatim", content: "Keep the API stable" });

    const input = [
      userMsg("First"),
      assistantTextMsg("Done"),
      userMsg("Second"),
    ];
    const step = await manager.projectContext({
      messages: input,
      systemPromptText: "Pi base",
      model: MODEL,
    });
    const out = step.messages ?? [];
    expect(out).toHaveLength(3);
    expect(json(out.slice(0, 2))).toBe(json(input.slice(0, 2)));
    expect(out[2]?.role).toBe("user");
    const content = (out[2] as { content: { text: string }[] }).content;
    expect(content[0]?.text).toBe("Second");
    expect(content.at(-1)?.text).toContain("Keep the API stable");
  });

  test("an envelope change between tool steps leaves every earlier message unchanged", async () => {
    const { manager } = newManager("/tmp/pi-cairn-z4-change");
    const session = await manager.getOrOpen(MODEL);
    await session.pin({ kind: "verbatim", content: "Keep the API stable" });

    const u1 = userMsg("Inspect both files");
    const a1 = assistantToolMsg("tc_1", "read", { path: "a.ts" });
    const tr1 = toolResultMsg("tc_1", "read", "file a");
    const a2 = assistantToolMsg("tc_2", "read", { path: "b.ts" });
    const tr2 = toolResultMsg("tc_2", "read", "file b");

    const step1 = await manager.projectContext({
      messages: [u1, a1, tr1],
      systemPromptText: "Pi base",
      model: MODEL,
    });
    // The envelope changes mid task (a new pin).
    const resumed = await manager.getOrOpen(MODEL);
    await resumed.pin({ kind: "verbatim", content: "Log every retry" });
    const step2 = await manager.projectContext({
      messages: [u1, a1, tr1, a2, tr2],
      systemPromptText: "Pi base",
      model: MODEL,
    });

    const out1 = step1.messages ?? [];
    const out2 = step2.messages ?? [];
    expect(out1).toHaveLength(4);
    expect(out2).toHaveLength(6);
    // Everything step 1 sent before its tail is byte-identical in step 2.
    expect(json(out2.slice(0, 3))).toBe(json(out1.slice(0, 3)));
    // ...and so is the rest of the transcript before step 2's tail.
    expect(json(out2.slice(0, 5))).toBe(json([u1, a1, tr1, a2, tr2]));
    expect(json(out1[3])).not.toContain("Log every retry");
    expect(json(out2[5])).toContain("Log every retry");
    expect(json(out2[5])).toContain("Keep the API stable");
  });

  test("the synthetic tail is never a nudge anchor and never shifts the anchor index", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-z4-nudge");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
      options: {
        controllerMode: "autonomous",
        autoMask: false,
        budget: { compactionThreshold: 400, zone4NudgeThreshold: 250 },
      },
    });
    const session = await manager.getOrOpen(MODEL);
    await session.pin({ kind: "verbatim", content: "Keep the API stable" });

    // A long single-prompt tool loop: the nudge falls back to the toolResult tail.
    const loop: AgentMessage[] = [userMsg("Audit billing.ts")];
    for (let i = 1; i <= 3; i++) {
      loop.push(
        assistantToolMsg(`tc_${i}`, "read", { path: `p${i}.ts` }),
        toolResultMsg(`tc_${i}`, "read", `DATA ${i}\n${"L".repeat(500)}`),
      );
    }
    const step1 = await manager.projectContext({
      messages: loop,
      systemPromptText: "Pi base",
      model: MODEL,
    });
    const cursor1 = await manager.loadCursor();
    const anchor = loop.length - 1;
    expect(cursor1.nudgedMsgIndex).toBe(anchor);
    const out1 = step1.messages ?? [];
    expect(out1).toHaveLength(loop.length + 1);
    expect(json(out1[anchor])).toContain("<cairn_advisory>");
    expect(json(out1.at(-1))).not.toContain("<cairn_advisory>");
    expect(json(out1.at(-1))).toContain("<cairn_working_context>");

    const next = [
      ...loop,
      assistantToolMsg("tc_4", "read", { path: "p4.ts" }),
      toolResultMsg("tc_4", "read", "DATA 4"),
    ];
    const step2 = await manager.projectContext({
      messages: next,
      systemPromptText: "Pi base",
      model: MODEL,
    });
    const cursor2 = await manager.loadCursor();
    expect(cursor2.nudgedMsgIndex).toBe(anchor);
    const out2 = step2.messages ?? [];
    expect(out2).toHaveLength(next.length + 1);
    // The anchored message and everything before it are byte-identical across steps.
    expect(json(out2.slice(0, anchor + 1))).toBe(
      json(out1.slice(0, anchor + 1)),
    );
    expect(json(out2.slice(anchor + 1, next.length))).toBe(
      json(next.slice(anchor + 1)),
    );
    expect(json(out2.at(-1))).not.toContain("<cairn_advisory>");
    expect(json(out2.at(-1))).toContain("<cairn_working_context>");
  });
});
