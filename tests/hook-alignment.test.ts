import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { alignHookMessages, hookToBranchIndex } from "../src/hook-alignment.js";
import { assistantTextMsg, toolResultMsg, userMsg } from "./helpers.js";

// Owner answer C (review 2026-12-24, R5-06/R5-07): identity is role + timestamp (+ a tool
// result's toolCallId), serialized equality only breaks ties; equal lengths align index
// for index; a dropped front aligns; anything else missing or reordered does not.

const branch: AgentMessage[] = [
  userMsg("P1", 10),
  assistantTextMsg("R1", { timestamp: 20 }),
  userMsg("P2", 30),
  assistantTextMsg("R2", { timestamp: 40 }),
  userMsg("P3", 50),
];
const ext = userMsg("EXTENSION", 1);
const stamped = (m: AgentMessage): AgentMessage =>
  m.role === "user"
    ? { ...m, content: [{ type: "text", text: "stamped" }] }
    : m;

describe("alignHookMessages", () => {
  test("a front exactly where the branch's missing messages were reads as rewritten in place", () => {
    // Owner decision (2026-12-24, review F1): equal length, one message replaced at
    // index 0 (a prepend that drops as many reads the same way).
    const a = alignHookMessages(branch, [ext, ...branch.slice(1)]);
    expect(a?.positional).toBe(true);
    expect(a?.hookIndexOf).toEqual([0, 1, 2, 3, 4]);
    // Longer list: the same front plus an appended message.
    const b = alignHookMessages(branch, [ext, ...branch.slice(1), ext]);
    expect(b?.positional).toBe(true);
    // A front of another size than the missing messages is still a dropped front.
    const c = alignHookMessages(branch, [ext, ...branch.slice(2)]);
    expect(c?.positional).toBe(false);
    expect(c?.firstFound).toBe(2);
  });

  test("equal lengths: unchanged or rewritten in place (identity kept) is index for index", () => {
    expect(alignHookMessages(branch, branch)?.positional).toBe(true);
    expect(alignHookMessages(branch, branch.map(stamped))?.positional).toBe(
      true,
    );
  });

  test("equal lengths fall back to index for index when identity can't align them", () => {
    // A reply re-created under a new timestamp: missing after the first message found.
    const rewritten = branch.map((m, i) =>
      i === 3 ? assistantTextMsg("R2 again", { timestamp: 999 }) : m,
    );
    expect(alignHookMessages(branch, rewritten)?.positional).toBe(true);
    // Rewritten messages sharing one identity (ties, none equal): can't tell, so index
    // for index rather than reading the first as dropped.
    const same = [userMsg("A", 7), userMsg("B", 7), userMsg("C", 7)];
    expect(alignHookMessages(same, same.map(stamped))?.positional).toBe(true);
    expect(
      alignHookMessages(same, [ext, ...same.map(stamped)]),
    ).toBeUndefined();
  });

  test("the branch found in order at the start of a longer list is positional", () => {
    const a = alignHookMessages(branch, [...branch.map(stamped), ext]);
    expect(a?.positional).toBe(true);
    expect(a === undefined ? -1 : hookToBranchIndex(a, 5, 5)).toBe(5);
  });

  test("a dropped front and a prepended message", () => {
    const hook = [ext, ...branch.slice(2)];
    const a = alignHookMessages(branch, hook);
    expect(a).toBeDefined();
    if (a === undefined) return;
    expect(a.positional).toBe(false);
    expect(a.firstFound).toBe(2);
    expect(a.hookIndexOf).toEqual([-1, -1, 1, 2, 3]);
    expect(a.branchIndexOf).toEqual([-1, 2, 3, 4]);
    expect(hookToBranchIndex(a, 5, 0)).toBe(-1);
    expect(hookToBranchIndex(a, 5, 3)).toBe(4);
    // Past the branch's last message, one for one (a message an extension appended).
    expect(hookToBranchIndex(a, 5, 4)).toBe(5);
  });

  test("a message rewritten in place is found by its identity", () => {
    const a = alignHookMessages(branch, [ext, ...branch.map(stamped)]);
    expect(a?.hookIndexOf).toEqual([1, 2, 3, 4, 5]);
  });

  test("tool results with one timestamp are told apart by toolCallId", () => {
    const withTools = [
      ...branch,
      toolResultMsg("a", "read", "A", 60),
      toolResultMsg("b", "read", "B", 60),
    ];
    // An extension truncates both outputs and prepends a message.
    const hook = [
      ext,
      ...withTools.map((m) =>
        m.role === "toolResult"
          ? { ...m, content: [{ type: "text" as const, text: "[cut]" }] }
          : m,
      ),
    ];
    const a = alignHookMessages(withTools, hook);
    expect(a?.hookIndexOf).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("identical identities: serialized equality breaks the tie, none equal is not found", () => {
    const same = [userMsg("A", 7), userMsg("B", 7), userMsg("C", 7)];
    expect(alignHookMessages(same, [ext, ...same])?.hookIndexOf).toEqual([
      1, 2, 3,
    ]);
    // B is missing and A, C both carry its identity: B can't be found after A.
    expect(
      alignHookMessages(same, [ext, ext, same[0], same[2]] as AgentMessage[]),
    ).toBeUndefined();
  });

  test("a message missing after the first one found, a reordered list, or nothing found: unalignable", () => {
    expect(
      alignHookMessages(branch, [...branch.slice(0, 2), ...branch.slice(3)]),
    ).toBeUndefined();
    expect(
      alignHookMessages(branch, [ext, ...[...branch].reverse()]),
    ).toBeUndefined();
    expect(alignHookMessages(branch, [ext])).toBeUndefined();
  });
});
