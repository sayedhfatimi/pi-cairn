import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ContextSession } from "@sayedhfatimi/cairn/core";
import { PiBranchSessionStore } from "../src/branch-store.js";
import { PiCairnManager } from "../src/cairn-manager.js";
import {
  executeCairnCommand,
  getCairnArgumentCompletions,
} from "../src/commands.js";
import { loadPiCairnOptions, sanitizeBudgetPatch } from "../src/config.js";
import { createPiCairnExtension } from "../src/extension.js";
import { formatInspection } from "../src/format.js";
import { convertPiMessagesToTurns } from "../src/pi-messages.js";
import {
  inferCacheWriteToReadRatio,
  PiProviderAdapter,
  PiSummarizer,
} from "../src/provider-bridge.js";
import {
  CAIRN_CURSOR_ENTRY_TYPE,
  CAIRN_EVENT_ENTRY_TYPE,
} from "../src/types.js";
import {
  assistantTextMsg,
  assistantToolMsg,
  createMockPiHost,
  toolResultMsg,
  userMsg,
} from "./helpers.js";

describe("pi-cairn hardening", () => {
  test("config: sanitizes invalid budget patches and honors project trust boundary", () => {
    expect(
      sanitizeBudgetPatch({
        compactionThreshold: -10,
        maskRecencyTurns: 2.5,
        minMaskTargetTokens: Number.NaN,
        minReclaimTokens: 1200,
        lessonsCap: 800,
      }),
    ).toEqual({
      minReclaimTokens: 1200,
      lessonsCap: 800,
    });

    const tmpRoot = mkdtempSync(join(tmpdir(), "pi-cairn-cfg-"));
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      const piDir = join(tmpRoot, ".pi");
      mkdirSync(piDir, { recursive: true });
      writeFileSync(
        join(piDir, "cairn.json"),
        JSON.stringify({
          approvalMode: "provisional",
          budget: { compactionThreshold: -50, minReclaimTokens: 900 },
        }),
      );

      // Empty PI_CODING_AGENT_DIR must not crash or read relative cwd
      process.env.PI_CODING_AGENT_DIR = "";

      const untrusted = loadPiCairnOptions({
        cwd: tmpRoot,
        isProjectTrusted: false,
      });
      expect(untrusted.approvalMode).not.toBe("provisional");

      const trusted = loadPiCairnOptions({
        cwd: tmpRoot,
        isProjectTrusted: true,
      });
      expect(trusted.approvalMode).toBe("provisional");
      expect(trusted.budget?.compactionThreshold).toBeUndefined();
      expect(trusted.budget?.minReclaimTokens).toBe(900);

      // Invalid overrides.budget must not leak when global/project budgets are absent
      const badOverride = loadPiCairnOptions({
        cwd: tmpRoot,
        isProjectTrusted: false,
        overrides: { budget: { compactionThreshold: -5 } },
      });
      expect(badOverride.budget).toBeUndefined();
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("projector: skips aborted assistant turns and synthesizes missing mid-history tool results without wedging", () => {
    const msgs: AgentMessage[] = [
      userMsg("Run step 1"),
      assistantTextMsg("Partial aborted output", { stopReason: "aborted" }),
      assistantToolMsg("tc/bad:1", "read", { path: "a.ts" }),
      // Missing toolResult for tc/bad:1 followed by a new user message!
      userMsg("Retry step 2"),
      assistantToolMsg("tc_ok_2", "read", { path: "b.ts" }),
      toolResultMsg("tc_ok_2", "read", "file b contents"),
      // Trailing in-flight toolCall with no toolResult yet should wait
      assistantToolMsg("tc_inflight", "bash", { cmd: "bun test" }),
    ];

    const { turns, nextSyncedCount } = convertPiMessagesToTurns(msgs, 0, 1000);
    // Synced through index 6 (waiting at index 6 for tc_inflight's toolResult)
    expect(nextSyncedCount).toBe(6);
    expect(turns).toHaveLength(4);
    expect(turns[0]?.kind).toBe("user_turn");
    expect(turns[1]?.kind).toBe("tool_exchange");
    if (turns[1]?.kind === "tool_exchange") {
      expect(String(turns[1].toolUses[0]?.toolCallId)).toBe("tc_bad:1");
      expect(turns[1].toolResults[0]?.isError).toBe(true);
    }
    expect(turns[2]?.kind).toBe("user_turn");
    expect(turns[3]?.kind).toBe("tool_exchange");
  });

  test("projector: multi-tool loop never emits trailing user after toolResult and preserves Zone 4 prefix stability", async () => {
    const sm = SessionManager.inMemory("/tmp/pi-cairn-loop");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
    });
    const model = { provider: "anthropic", id: "claude-sonnet-5-5" };
    const session = await manager.getOrOpen(model);
    await session.pin({
      kind: "verbatim",
      content: "Keep API responses backwards compatible",
    });

    const u1 = userMsg("Inspect both files");
    const a1 = assistantToolMsg("tc_1", "read", { path: "a.ts" });
    const tr1 = toolResultMsg("tc_1", "read", "file a");
    const a2 = assistantToolMsg("tc_2", "read", { path: "b.ts" });
    const tr2 = toolResultMsg("tc_2", "read", "file b");

    const step1 = await manager.projectContext({
      messages: [u1, a1, tr1],
      systemPromptText: "Pi base",
      model,
    });
    expect(step1.modified).toBe(true);
    expect(step1.messages).toHaveLength(3);
    expect(step1.messages?.at(-1)?.role).toBe("toolResult");
    expect(JSON.stringify(step1.messages?.[0])).toContain(
      "Keep API responses backwards compatible",
    );

    const step2 = await manager.projectContext({
      messages: [u1, a1, tr1, a2, tr2],
      systemPromptText: "Pi base",
      model,
    });
    expect(step2.modified).toBe(true);
    expect(step2.messages).toHaveLength(5);
    expect(step2.messages?.at(-1)?.role).toBe("toolResult");
    // Leading message u1 stays byte-identical across tool steps -> KV cache hit!
    expect(JSON.stringify(step2.messages?.[0])).toBe(
      JSON.stringify(step1.messages?.[0]),
    );
  });

  test("projector: blocked ColdCacheConfirmation preserves Zones 2–3, in-place pins, and Stage-1 masks", async () => {
    let nowMs = 1_000_000;
    const sm = SessionManager.inMemory("/tmp/pi-cairn-cold");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
      clock: { now: () => nowMs },
      options: {
        coldCacheMode: "confirm",
        defaultCacheTTLMs: 60_000,
        autoMask: true,
        budget: {
          compactionThreshold: 900,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 200,
          minReclaimTokens: 200,
          coldCacheThresholdTokens: 50,
        },
      },
    });
    const model = { provider: "anthropic", id: "claude-sonnet-5-5" };
    const session = await manager.getOrOpen(model);
    await session.updatePlan("Phase 1 -> Phase 2", "Initial");
    await session.pin({
      kind: "verbatim",
      content: "Never break webhook signature format",
    });

    const u1 = userMsg("Check file");
    const a1 = assistantToolMsg("tc_cold_1", "read", { path: "big.ts" });
    const tr1 = toolResultMsg(
      "tc_cold_1",
      "read",
      "const line = 'payload';\n".repeat(180),
    );
    const a2 = assistantTextMsg("Done reading.");

    // Warm turn triggers Stage-1 masking and records lastRequestAt
    const warm = await manager.projectContext({
      messages: [u1, a1, tr1, a2, userMsg("Continue")],
      systemPromptText: "Pi base",
      model,
      nowMs,
    });
    expect(warm.maskedCount).toBeGreaterThan(0);

    // Advance past cacheTTL -> ColdCacheConfirmation blocked, and the sent request counts
    // as acknowledged: the human is told, the model sees no advisory.
    nowMs += 120_000;
    const notices: string[] = [];
    const cold = await manager.projectContext({
      messages: [u1, a1, tr1, a2, userMsg("Back after break")],
      systemPromptText: "Pi base",
      model,
      nowMs,
      onColdCacheAcknowledged: (notice) => {
        notices.push(notice.message);
      },
    });
    expect(cold.modified).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("exceeds cacheTTL");
    const allColdText = JSON.stringify(cold.messages);
    expect(allColdText).not.toContain("exceeds cacheTTL");
    expect(allColdText).not.toContain("/cairn ack");
    expect(allColdText).toContain("Phase 1 -> Phase 2");
    expect(allColdText).toContain("Never break webhook signature format");
    expect(JSON.stringify(cold.messages?.[2])).toContain("cairn://");

    // Acknowledge clears the guardrail on the next turn
    await manager.acknowledgeNextColdCache();
    const resumed = await manager.projectContext({
      messages: [u1, a1, tr1, a2, userMsg("Proceed now")],
      systemPromptText: "Pi base",
      model,
      nowMs: nowMs + 1000,
    });
    expect(JSON.stringify(resumed.messages)).not.toContain("exceeds cacheTTL");
  });

  test("read-only inspect, invalid commands, multiline plan, tool validation, and concurrent calls", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-hardening" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    const cairnCmd = host.commands.get("cairn");
    const inspectTool = host.tools.get("cairn_inspect");
    const proposePin = host.tools.get("cairn_propose_pin");
    const restoreTool = host.tools.get("cairn_restore");

    // Case-insensitive tab completions
    expect(getCairnArgumentCompletions("MODE p")?.map((i) => i.value)).toEqual([
      "mode provisional",
    ]);

    // Inspecting and running invalid/guard-blocked commands on inactive branch must NOT write any entries
    const beforeCount = host.sm.getBranch().length;
    const inspectRes = await inspectTool?.execute(
      "tc_i1",
      {},
      undefined,
      undefined,
      host.ctx as never,
    );
    expect(
      (inspectRes?.content[0] as { text?: string } | undefined)?.text,
    ).toContain("inactive on this Pi branch");
    await cairnCmd?.handler("unknownsub arg", host.ctx);
    await cairnCmd?.handler("unpin pin-1", host.ctx);
    await cairnCmd?.handler("approve prop-1", host.ctx);
    await cairnCmd?.handler("mask", host.ctx);
    await cairnCmd?.handler("ack", host.ctx);
    expect(host.sm.getBranch().length).toBe(beforeCount);

    // Reject empty/whitespace tool inputs and inactive restore
    await expect(
      proposePin?.execute(
        "tc_p_empty",
        { content: "   " },
        undefined,
        undefined,
        host.ctx as never,
      ),
    ).rejects.toThrow("must not be empty");
    await expect(
      restoreTool?.execute(
        "tc_r_inactive",
        { archiveRef: "cairn://sess-1/task-1" },
        undefined,
        undefined,
        host.ctx as never,
      ),
    ).rejects.toThrow("no active cairn state");

    // Multiline /cairn plan preserves newlines
    await cairnCmd?.handler("plan\nLine 1\nLine 2", host.ctx);
    expect(host.notifications.at(-1)?.msg).toContain(
      "Living Plan updated to rev 1",
    );

    // Concurrent cairn_propose_pin + cairn_inspect must serialize cleanly without race errors
    const [p1, p2, i2] = await Promise.all([
      proposePin?.execute(
        "tc_p1",
        { content: "Invariant A", kind: "verbatim" },
        undefined,
        undefined,
        host.ctx as never,
      ),
      proposePin?.execute(
        "tc_p2",
        { content: "Invariant B", kind: "invalid-kind" as never },
        undefined,
        undefined,
        host.ctx as never,
      ),
      inspectTool?.execute(
        "tc_i2",
        {},
        undefined,
        undefined,
        host.ctx as never,
      ),
    ]);
    expect((p1?.details as { kind?: string })?.kind).toBe("verbatim");
    expect((p2?.details as { kind?: string })?.kind).toBe("distilled");
    expect((i2?.content[0] as { text?: string } | undefined)?.text).toContain(
      "Pending Proposals",
    );

    // Closing with pending proposals emits warning
    await cairnCmd?.handler("close Task 1 done", host.ctx);
    expect(host.notifications.at(-1)?.msg).toContain(
      "2 pending proposal(s) remain unapproved",
    );
  });

  test("branch-store: ignores corrupt custom entries, preserves ArchiveRefs across /fork, and invalidates leaf snapshot cache", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-cairn-fork-"));
    try {
      const sm = SessionManager.create(tmpDir, tmpDir);
      const manager = new PiCairnManager({
        getSessionManager: () => sm,
        appendEntry: (t, d) => {
          sm.appendCustomEntry(t, d);
        },
      });
      const model = { provider: "anthropic", id: "claude-sonnet-5-5" };

      // Inject corrupt custom entries before opening
      sm.appendCustomEntry(CAIRN_EVENT_ENTRY_TYPE, { broken: true });
      sm.appendCustomEntry(CAIRN_CURSOR_ENTRY_TYPE, "not-an-object");

      const session = await manager.getOrOpen(model);
      await session.addLesson("Always run bun test before releasing");
      sm.appendMessage(userMsg("Task 1 secret TOKEN_XYZ"));
      sm.appendMessage(assistantTextMsg("Recorded TOKEN_XYZ"));

      const closed = await manager.closeAndAdvanceTask({
        outcome: "completed",
        stubLine: "Task 1 finished",
        model,
      });

      // Verify Active Lessons appear in formatInspection
      const inspected = await manager.inspect(model);
      const hud = formatInspection(inspected.snapshot, inspected.cursor);
      expect(hud).toContain("Active Lessons (Zone 3):");
      expect(hud).toContain("Always run bun test before releasing");

      // Fork session from current leaf into a new file -> ArchiveRef must still restore!
      const leafId = sm.getLeafId();
      expect(leafId).not.toBeNull();
      const forkedFile = sm.createBranchedSession(leafId as string);
      expect(forkedFile).toBeDefined();

      const forkedSm = SessionManager.open(forkedFile as string, tmpDir);
      const forkedManager = new PiCairnManager({
        getSessionManager: () => forkedSm,
        appendEntry: (t, d) => {
          forkedSm.appendCustomEntry(t, d);
        },
      });
      const forkedSession = await forkedManager.getOrOpen(model);
      const restoreId = await forkedSession.restore(closed.archiveRef as never);
      const restored = forkedSession.state.restoredSpans.find(
        (s) => s.restoreId === restoreId,
      );
      expect(restored?.content).toContain("TOKEN_XYZ");

      // Anchor-keyed snapshot cache must HIT across saveCursor, message appends, and delta events,
      // stay strictly isolated on /tree navigation to earlier ancestors, and clear on reset().
      const branchSm = SessionManager.inMemory("/tmp/pi-cairn-snap-cache");
      const branchStore = new PiBranchSessionStore(
        () => branchSm,
        (t, d) => {
          branchSm.appendCustomEntry(t, d);
        },
      );
      const snapProvider = new PiProviderAdapter({
        modelId: "anthropic/claude-sonnet-5-5",
        maxContextWindow: 200_000,
        cacheTTLMs: 300_000,
      });
      const snapSummarizer = new PiSummarizer();
      const snapSid = branchStore.resolveActiveCairnSessionId();
      const snapSess = await ContextSession.open({
        sessionId: snapSid,
        store: branchStore,
        provider: snapProvider,
        summarizer: snapSummarizer,
        snapshotIntervalEvents: 5,
      });
      const earlyLeafId = branchSm.getLeafId();
      expect(earlyLeafId).not.toBeNull();
      for (let i = 0; i < 6; i++) {
        await snapSess.pin({ kind: "verbatim", content: `Snap pin ${i}` });
      }
      // Advance Pi leaf with cursor save + message append -> snapshot MUST STILL HIT!
      await branchStore.saveCursor(snapSid, {
        activeTaskStartIndex: 0,
        syncedMessageCount: 0,
        lastObservedMessageCount: 0,
        pendingBoundaryAdvance: false,
        acknowledgeNextColdCache: false,
      });
      branchSm.appendMessage(userMsg("Advance leaf after snapshot"));
      const hitSnap = await branchStore.loadSnapshot(snapSid);
      expect(hitSnap).not.toBeNull();
      expect(hitSnap?.seq).toBeGreaterThanOrEqual(5);

      // Resuming with delta pin should hit cache and only load delta events
      const resumedSnapSess = await ContextSession.resume({
        sessionId: snapSid,
        store: branchStore,
        provider: snapProvider,
        summarizer: snapSummarizer,
        snapshotIntervalEvents: 5,
      });
      expect(resumedSnapSess.state.pins.size).toBe(6);

      // Navigating back via /tree to before the snapshot must NOT leak the descendant snapshot
      branchSm.branch(earlyLeafId as string);
      const ancestorSnap = await branchStore.loadSnapshot(snapSid);
      expect(ancestorSnap).toBeNull();

      // Tail loading via afterSeq
      const tailAfter2 = await branchStore.loadEvents(snapSid, { afterSeq: 2 });
      expect(tailAfter2.every((e) => e.seq > 2)).toBe(true);

      // Reset clears cached snapshots
      await branchStore.reset();
      expect(await branchStore.loadSnapshot(snapSid)).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("compaction: cancels redundant threshold compaction and reconciles syncedMessageCount on real compaction", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-hardening" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    host.sm.appendMessage(userMsg("Task 1"));
    host.sm.appendMessage(assistantTextMsg("Done 1"));
    await cairnCmd?.handler("close Task 1 done", host.ctx);
    host.sm.appendMessage(userMsg("Task 2 small prompt"));

    // Threshold compaction should be cancelled because cairn pruned Zone 4
    const beforeRes = (await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
    })) as { cancel?: boolean } | undefined;
    expect(beforeRes?.cancel).toBe(true);

    // Real overflow compaction must NOT be cancelled and must notify UI
    const overflowRes = (await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "overflow",
    })) as { cancel?: boolean } | undefined;
    expect(overflowRes).toBeUndefined();
    expect(host.notifications.at(-1)?.msg).toContain(
      "preserving authoritative Living Plan",
    );

    // After Pi compacts, onPiCompacted reconciles syncedMessageCount to kept branch messages
    const compactionId = host.sm.appendCompaction("Summary", null, 1_000);
    await host.emit("session_compact", {
      type: "session_compact",
      compactionEntry: host.sm.getEntry(compactionId),
      fromExtension: false,
      reason: "overflow",
      willRetry: false,
    });
    const output = await executeCairnCommand(
      new PiCairnManager({
        getSessionManager: () => host.sm,
        appendEntry: (t, d) => {
          host.sm.appendCustomEntry(t, d);
        },
      }),
      "inspect",
      { provider: "anthropic", id: "claude-sonnet-5-5" },
    );
    expect(output).toContain("pruned prefix=0 Pi msgs");
  });

  test("cost fixes: cairn_restore supports surgical query/includeToolOutputs and never gets Stage-1 auto-masked", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-hardening" });
    createPiCairnExtension({
      autoMask: true,
      budget: {
        compactionThreshold: 1_000,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 100,
        minReclaimTokens: 200,
      },
    })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });

    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Archaeology test", host.ctx);

    const bigLog = [
      ...Array.from({ length: 120 }, (_, i) => `INFO row=${i} noise`),
      "CRITICAL MARKER=CANARY_GATE_7741 value=PASS",
      ...Array.from({ length: 120 }, (_, i) => `INFO tail=${i} noise`),
    ].join("\n");

    const t1Messages = [
      userMsg("Read log"),
      assistantToolMsg("tc-read-1", "read", { path: "app.log" }),
      toolResultMsg("tc-read-1", "read", bigLog),
      assistantTextMsg("Done reading log"),
    ];
    for (const m of t1Messages) host.sm.appendMessage(m);
    await host.emit("context", { type: "context", messages: t1Messages });
    await cairnCmd?.handler("close Task 1 finished", host.ctx);

    const inspectOut = (await host.tools
      .get("cairn_inspect")
      ?.execute("tc-insp", {}, undefined, undefined, host.ctx as never)) as {
      content: { text: string }[];
    };
    const refMatch = inspectOut.content[0]?.text.match(/(cairn:\/\/[^\s)]+)/);
    expect(refMatch?.[1]).toBeDefined();
    const archiveRef = refMatch?.[1] as string;

    // Surgical query restore returns compact matching snippet instead of full log
    const restoreTool = host.tools.get("cairn_restore");
    const queryRes = (await restoreTool?.execute(
      "tc-rest-q",
      { archiveRef, query: "CANARY_GATE_7741", contextLines: 1 },
      undefined,
      undefined,
      host.ctx as never,
    )) as { content: { text: string }[] };
    const queryText = queryRes.content[0]?.text ?? "";
    expect(queryText).toContain("CANARY_GATE_7741");
    expect(queryText).toContain("(read-only)");
    expect(queryText.length).toBeLessThan(600);

    // Pure read-only restore must NOT persist SpanRestored or block a subsequent human /cairn restore
    const inspectAfterReadOnly = (await host.tools
      .get("cairn_inspect")
      ?.execute("tc-insp-2", {}, undefined, undefined, host.ctx as never)) as {
      content: { text: string }[];
    };
    expect(inspectAfterReadOnly.content[0]?.text).toContain(
      "Restored Spans: 0",
    );
    expect(inspectAfterReadOnly.content[0]?.text).toContain("Window & Cache:");

    // includeToolOutputs: false and maxChars work cleanly via cairn_restore tool
    const compactRes = (await restoreTool?.execute(
      "tc-rest-compact",
      { archiveRef, includeToolOutputs: false, maxChars: 400 },
      undefined,
      undefined,
      host.ctx as never,
    )) as { content: { text: string }[] };
    expect(compactRes.content[0]?.text).toContain("tool output omitted");
    expect(compactRes.content[0]?.text).not.toContain("INFO row=50");

    // Human /cairn restore <sameRef> after read-only cairn_restore MUST still inject into Zone 4!
    await cairnCmd?.handler(`restore ${archiveRef}`, host.ctx);
    const t2Messages: AgentMessage[] = [
      ...t1Messages,
      userMsg("Restore task 1"),
      assistantToolMsg("tc-rest-big", "cairn_restore", {
        archiveRef,
        query: "CANARY_GATE_7741",
      }),
      toolResultMsg(
        "tc-rest-big",
        "cairn_restore",
        `Restored ${archiveRef} (read-only):\n${"RESTORED_DATA ".repeat(500)}`,
      ),
      assistantToolMsg("tc-bash-1", "bash", { command: "echo ok" }),
      toolResultMsg("tc-bash-1", "bash", "ok"),
    ];
    const ctxRes = (await host.emit("context", {
      type: "context",
      messages: t2Messages,
    })) as { messages?: AgentMessage[] } | undefined;
    expect(ctxRes?.messages).toBeDefined();
    const restoredToolMsg = ctxRes?.messages?.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc-rest-big",
    );
    expect(JSON.stringify(restoredToolMsg)).toContain("RESTORED_DATA");
    expect(JSON.stringify(restoredToolMsg)).not.toContain("Masked tool output");
    // Human /cairn restore MUST appear in <cairn_working_context> despite earlier read-only cairn_restore
    expect(JSON.stringify(ctxRes?.messages)).toContain(
      `[RESTORED ARCHIVE ${archiveRef}]`,
    );
  });

  test("inferCacheWriteToReadRatio covers Anthropic 5.x/4.x, Vertex/Bedrock, OpenAI, and Gemini tiers and blocks unamortized Stage-1 masking in Pi", async () => {
    expect(inferCacheWriteToReadRatio("anthropic/claude-sonnet-5-5")).toBe(25);
    expect(inferCacheWriteToReadRatio("claude-haiku-5-20260514")).toBe(25);
    expect(
      inferCacheWriteToReadRatio(
        "publishers/anthropic/models/claude-opus-5@20261201",
      ),
    ).toBe(25);
    expect(inferCacheWriteToReadRatio("anthropic.claude-sonnet-5:0")).toBe(25);
    expect(inferCacheWriteToReadRatio("anthropic/claude-sonnet-4-6")).toBe(
      12.5,
    );
    expect(inferCacheWriteToReadRatio("openai/gpt-5.4-mini")).toBe(10);
    expect(inferCacheWriteToReadRatio("google/gemini-3.5-flash-lite")).toBe(10);
    expect(inferCacheWriteToReadRatio("openai/gpt-4o")).toBe(2);
    expect(inferCacheWriteToReadRatio("openai/gpt-4.1")).toBe(4);

    // Verify 25:1 guard skips unamortized mid-task masking in Pi context hook
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-hardening" });
    (host.ctx as { model: unknown }).model = {
      provider: "anthropic",
      id: "claude-sonnet-5-5",
      contextWindow: 200_000,
    };
    createPiCairnExtension({
      autoMask: true,
      budget: {
        compactionThreshold: 1_000,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 100,
        minReclaimTokens: 200,
      },
    })(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    await host.commands.get("cairn")?.handler("plan Cache economics", host.ctx);
    const msgs: AgentMessage[] = [
      userMsg("Read and write"),
      assistantToolMsg("tc-r1", "read", { path: "a.ts" }),
      toolResultMsg("tc-r1", "read", "R".repeat(4_000)),
      assistantToolMsg("tc-w1", "write", { path: "b.ts" }),
      toolResultMsg("tc-w1", "write", "W".repeat(4_000)),
    ];
    const res = (await host.emit("context", {
      type: "context",
      messages: msgs,
    })) as { messages?: AgentMessage[] } | undefined;
    // Under 25:1 (net 24x surcharge on ~1k suffix = 24k > ~1k * 4 = 4k), tc-r1 must NOT be masked!
    expect(JSON.stringify(res?.messages)).not.toContain("Masked tool output");
  });
});

describe("review 2026-12-22 fixes", () => {
  test("R5-01: confirm mode counts a sent blocked request as acknowledged, so later steps are warm and masked", async () => {
    let nowMs = 1_000_000;
    const sm = SessionManager.inMemory("/tmp/pi-cairn-cold-ack");
    const manager = new PiCairnManager({
      getSessionManager: () => sm,
      appendEntry: (t, d) => {
        sm.appendCustomEntry(t, d);
      },
      clock: { now: () => nowMs },
      options: {
        coldCacheMode: "confirm",
        defaultCacheTTLMs: 60_000,
        autoMask: true,
        budget: {
          compactionThreshold: 900,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 200,
          minReclaimTokens: 200,
          coldCacheThresholdTokens: 50,
          zone4NudgeThreshold: 0,
        },
      },
    });
    const model = { provider: "openai", id: "gpt-5.4-mini" };
    const session = await manager.getOrOpen(model);
    await session.updatePlan("Phase 1 -> Phase 2", "Initial");
    const notices: { idleTimeMs: number }[] = [];
    const project = (messages: AgentMessage[]) =>
      manager.projectContext({
        messages,
        systemPromptText: "Pi base",
        model,
        nowMs,
        onColdCacheAcknowledged: (notice) => {
          notices.push(notice);
        },
      });
    const big = (tag: string) => `const ${tag} = 'payload';\n`.repeat(180);

    const u1 = userMsg("Check file");
    const a1 = assistantToolMsg("tc_ack_1", "read", { path: "a.ts" });
    const tr1 = toolResultMsg("tc_ack_1", "read", big("a"));
    const a2 = assistantTextMsg("Done reading.");
    await project([u1, a1, tr1, a2, userMsg("Continue")]);
    expect(notices).toHaveLength(0);

    // Idle past the TTL: Pi sends the prompt anyway (nothing holds it).
    nowMs += 120_000;
    const coldAt = nowMs;
    const u2 = userMsg("Back after break", 2000);
    const history = [u1, a1, tr1, a2, userMsg("Continue"), u2];
    const step1 = await project(history);
    expect(JSON.stringify(step1.messages)).not.toContain("exceeds cacheTTL");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.idleTimeMs).toBe(120_000);
    // The sent request counts as acknowledged: its telemetry is recorded.
    expect((await manager.inspect(model)).snapshot?.lastRequestAt).toBe(coldAt);

    // Later steps are warm: no advisory, u2 stays byte-identical, Stage-1 auto-masking
    // runs again (tr3 once a later user turn makes it old enough), and the human is not
    // notified again.
    nowMs += 3_000;
    const a3 = assistantToolMsg("tc_ack_3", "read", { path: "b.ts" });
    const tr3 = toolResultMsg("tc_ack_3", "read", big("b"), 2002);
    const step2 = await project([...history, a3, tr3]);
    nowMs += 3_000;
    const step3 = await project([
      ...history,
      a3,
      tr3,
      assistantTextMsg("Read b.", { timestamp: 2003 }),
      userMsg("Next", 2004),
    ]);

    for (const step of [step2, step3]) {
      expect(JSON.stringify(step.messages)).not.toContain("exceeds cacheTTL");
    }
    const userTurn = (msgs: AgentMessage[] | undefined) =>
      JSON.stringify(
        msgs?.find((m) => JSON.stringify(m).includes("Back after break")),
      );
    expect(userTurn(step2.messages)).toBe(userTurn(step1.messages));
    expect(userTurn(step3.messages)).toBe(userTurn(step2.messages));
    const tr3Sent = step3.messages?.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_ack_3",
    );
    expect(JSON.stringify(tr3Sent)).toContain("Masked tool output");
    expect(notices).toHaveLength(1);
  });

  test("R5-01: the context hook tells the human with ui.notify when a cold request is acknowledged", async () => {
    const t0 = new Date("2026-12-23T10:00:00Z").getTime();
    setSystemTime(t0);
    try {
      const host = createMockPiHost({ cwd: "/tmp/pi-cairn-cold-notify" });
      createPiCairnExtension({
        coldCacheMode: "confirm",
        defaultCacheTTLMs: 60_000,
        budget: { coldCacheThresholdTokens: 1 },
      })(host.pi);
      await host.emit("session_start", {
        type: "session_start",
        reason: "startup",
      });
      await host.commands.get("cairn")?.handler("plan Cold plan", host.ctx);
      const history: AgentMessage[] = [
        userMsg("First prompt"),
        assistantTextMsg("First answer with some working material."),
      ];
      await host.emit("context", { type: "context", messages: history });
      const before = host.notifications.length;

      setSystemTime(t0 + 120_000);
      await host.emit("context", {
        type: "context",
        messages: [...history, userMsg("Back after break")],
      });
      const added = host.notifications.slice(before);
      expect(added).toHaveLength(1);
      expect(added[0]?.type).toBe("warning");
      expect(added[0]?.msg).toContain("idle for 120000ms (cacheTTL 60000ms)");
      expect(added[0]?.msg).toContain("counts as acknowledged");
    } finally {
      setSystemTime();
    }
  });

  test("R5-02: Pi compaction archives the last assistant reply no context hook synced", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-compact-sync" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    await host.commands.get("cairn")?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    const recordedText = async () => {
      const session = await new PiCairnManager({
        getSessionManager: () => host.sm,
        appendEntry: (t, d) => {
          host.sm.appendCustomEntry(t, d);
        },
      }).getOrOpen();
      return JSON.stringify([...session.state.turns.values()]);
    };

    host.sm.appendMessage(userMsg("Question 1"));
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(assistantTextMsg("Answer 1"));
    const keptId = host.sm.appendMessage(userMsg("Question 2", 2000));
    await host.emit("context", { type: "context", messages: branch() });
    // The turn ends with a final reply; Pi compacts before any context hook syncs it.
    host.sm.appendMessage(
      assistantTextMsg("FINAL_ANSWER_MARKER", { timestamp: 2001 }),
    );
    await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "manual",
    });
    host.sm.appendCompaction("Summary of Question 1", keptId, 1_000);
    await host.emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      reason: "manual",
      willRetry: false,
    });
    expect(await recordedText()).toContain("FINAL_ANSWER_MARKER");

    // The kept messages are not recorded twice by the next context hook.
    host.sm.appendMessage(userMsg("Question 3", 3000));
    await host.emit("context", { type: "context", messages: branch() });
    const text = await recordedText();
    expect(text.split("FINAL_ANSWER_MARKER")).toHaveLength(2);
    expect(text.split("Question 2")).toHaveLength(2);
    expect(text).toContain("Question 3");
  });

  test("R5-02 guard (passes without the fix too): a cancelled threshold compaction records the reply once", async () => {
    const host = createMockPiHost({ cwd: "/tmp/pi-cairn-compact-cancel" });
    createPiCairnExtension()(host.pi);
    await host.emit("session_start", {
      type: "session_start",
      reason: "startup",
    });
    const cairnCmd = host.commands.get("cairn");
    await cairnCmd?.handler("plan Sprint plan", host.ctx);
    const branch = () =>
      host.sm
        .buildSessionProjection()
        .messages.filter((m) => m.role !== "system");
    host.sm.appendMessage(userMsg("Task 1"));
    host.sm.appendMessage(assistantTextMsg("Done 1"));
    await cairnCmd?.handler("close Task 1 done", host.ctx);
    host.sm.appendMessage(userMsg("Task 2 small prompt", 2000));
    await host.emit("context", { type: "context", messages: branch() });
    host.sm.appendMessage(
      assistantTextMsg("TASK2_REPLY_MARKER", { timestamp: 2001 }),
    );

    const res = (await host.emit("session_before_compact", {
      type: "session_before_compact",
      reason: "threshold",
    })) as { cancel?: boolean } | undefined;
    expect(res?.cancel).toBe(true);

    host.sm.appendMessage(userMsg("Task 2 follow-up", 3000));
    await host.emit("context", { type: "context", messages: branch() });
    const session = await new PiCairnManager({
      getSessionManager: () => host.sm,
      appendEntry: (t, d) => {
        host.sm.appendCustomEntry(t, d);
      },
    }).getOrOpen();
    const text = JSON.stringify([...session.state.turns.values()]);
    expect(text.split("TASK2_REPLY_MARKER")).toHaveLength(2);
    expect(text).toContain("Task 2 follow-up");
  });
});
