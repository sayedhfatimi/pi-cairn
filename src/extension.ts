import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { ColdCacheConfirmation } from "@sayedhfatimi/cairn/core";
import type { PiSessionManagerLike } from "./branch-store.js";
import { PiCairnManager } from "./cairn-manager.js";
import {
  executeCairnCommand,
  getCairnArgumentCompletions,
} from "./commands.js";
import { loadPiCairnOptions } from "./config.js";
import { formatColdCacheAcknowledged, formatStatusBar } from "./format.js";
import { clearPiRunStart, notePiRunStart } from "./run-start.js";
import { registerCairnTools, syncActiveControllerTools } from "./tools.js";
import { type PiCairnOptions, toModelInfo } from "./types.js";

const STATUS_KEY = "cairn";

/**
 * Factory creating the Pi coding agent extension for `@sayedhfatimi/cairn`.
 * Optional `overrides` are merged on top of `~/.pi/agent/cairn.json` and trusted `.pi/cairn.json`.
 */
export function createPiCairnExtension(
  overrides?: PiCairnOptions,
): ExtensionFactory {
  return function piCairnExtension(pi: ExtensionAPI): void {
    let activeSessionManager: PiSessionManagerLike | undefined;
    let activeSystemPrompt = "";

    const getSessionManager = (): PiSessionManagerLike => {
      if (activeSessionManager === undefined) {
        throw new Error(
          "pi-cairn: SessionManager is not initialized yet (session_start has not fired).",
        );
      }
      return activeSessionManager;
    };

    const manager = new PiCairnManager({
      getSessionManager,
      appendEntry: (customType, data) => {
        pi.appendEntry(customType, data);
      },
      options: overrides,
    });

    const syncContext = (
      ctx: ExtensionContext,
      reloadOptions = false,
    ): void => {
      activeSessionManager = ctx.sessionManager;
      const model = toModelInfo(ctx);
      if (reloadOptions) {
        const loaded = loadPiCairnOptions({
          cwd: ctx.cwd,
          isProjectTrusted: ctx.isProjectTrusted(),
          overrides,
        });
        manager.updateContext(() => ctx.sessionManager, loaded, model);
      } else {
        manager.updateContext(() => ctx.sessionManager, undefined, model);
      }
    };

    const refreshStatus = async (ctx: ExtensionContext): Promise<void> => {
      if (!ctx.hasUI || manager.getOptions().showStatus === false) return;
      if (!manager.hasActiveState()) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      try {
        const { snapshot, cursor } = await manager.runExclusive(() =>
          manager.inspect(toModelInfo(ctx)),
        );
        ctx.ui.setStatus(STATUS_KEY, formatStatusBar(snapshot, cursor));
      } catch {
        // Non-fatal UI status refresh error.
      }
    };

    const syncControllerTools = async (
      ctx: ExtensionContext,
    ): Promise<void> => {
      try {
        const mode = await manager.runExclusive(() =>
          manager.getEffectiveControllerMode(toModelInfo(ctx)),
        );
        syncActiveControllerTools(pi, mode);
      } catch {
        // Non-fatal tool activation sync error.
      }
    };

    // 1. Session lifecycle hooks (startup, reload, resume, fork, tree navigation, shutdown)
    pi.on("session_start", async (_event, ctx) => {
      activeSystemPrompt = "";
      clearPiRunStart(manager);
      syncContext(ctx, true);
      await syncControllerTools(ctx);
      await refreshStatus(ctx);
    });

    pi.on("session_tree", async (_event, ctx) => {
      clearPiRunStart(manager);
      syncContext(ctx, false);
      await syncControllerTools(ctx);
      await refreshStatus(ctx);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
      if (ctx.hasUI) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      }
      activeSessionManager = undefined;
      activeSystemPrompt = "";
      clearPiRunStart(manager);
    });

    // Capture Pi's active Zone 1 system prompt for cairn header budgeting without mutating it,
    // and where the run starts: Pi fires this once per run (a prompt, or an idle custom
    // message with `triggerTurn`), before it appends the run's messages, and reports the
    // agent busy until `agent_settled`. A mid-run `/cairn close` uses it to tell the run in
    // progress from the run that opened the task.
    pi.on("before_agent_start", async (event, ctx) => {
      syncContext(ctx, false);
      activeSystemPrompt = event.systemPrompt;
      notePiRunStart(manager, ctx.sessionManager.getLeafId());
    });

    // Pi settles every run it started, aborted ones included. A run whose preparation fails
    // after `before_agent_start` settles nothing and leaves its start behind; the next
    // run's `before_agent_start` replaces it, and until then a close is idle (the start is
    // unused) or, while Pi compacts before that next prompt, the stale start covers only
    // what was added since (none, or `!cmd` output), which such a close keeps in view.
    pi.on("agent_settled", async () => {
      clearPiRunStart(manager);
    });

    // 2. Context hook: 4-zone KV-cache-aware projection with universal Zone 1 immutability (fail-open)
    pi.on("context", async (event, ctx) => {
      syncContext(ctx, false);
      try {
        let coldCacheNotice: ColdCacheConfirmation | undefined;
        const result = await manager.runExclusive(() =>
          manager.projectContext({
            messages: event.messages,
            systemPromptText: activeSystemPrompt || ctx.getSystemPrompt(),
            model: toModelInfo(ctx),
            onColdCacheAcknowledged: (notice) => {
              coldCacheNotice = notice;
            },
          }),
        );
        if (coldCacheNotice !== undefined) {
          const text = formatColdCacheAcknowledged(coldCacheNotice);
          if (ctx.hasUI) {
            ctx.ui.notify(text, "warning");
          } else {
            process.stderr.write(`${text}\n`);
          }
        }
        await refreshStatus(ctx);
        if (!result.modified || result.messages === undefined) {
          return undefined;
        }
        return { messages: result.messages };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`pi-cairn: context hook failed open (${message})`);
        return undefined;
      }
    });

    // 3. Compaction coordination: cancel redundant threshold compaction when cairn already pruned Zone 4
    pi.on("session_before_compact", async (event, ctx) => {
      syncContext(ctx, false);
      if (!manager.hasActiveState()) return undefined;
      return manager.runExclusive(async () => {
        // Archive what no context hook synced (the turn's final reply) before Pi drops it
        // from the branch; never block the compaction over it.
        try {
          await manager.syncUnsyncedBranchMessages(toModelInfo(ctx));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            `pi-cairn: pre-compaction sync failed open (${message})`,
          );
        }
        if (event.reason === "threshold") {
          const shouldCancel = await manager.shouldCancelThresholdCompaction(
            toModelInfo(ctx),
          );
          if (shouldCancel) {
            return { cancel: true };
          }
        }
        if (event.reason === "overflow" && ctx.hasUI) {
          ctx.ui.notify(
            "cairn: preserving authoritative Living Plan, Pins, Lessons, and Stubs across Pi compaction.",
            "info",
          );
        }
        return undefined;
      });
    });

    pi.on("session_compact", async (event, ctx) => {
      syncContext(ctx, false);
      await manager.runExclusive(() =>
        manager.onPiCompacted(event.compactionEntry),
      );
      await refreshStatus(ctx);
    });

    // 4. Human & orchestrator slash command: /cairn <subcommand>
    pi.registerCommand("cairn", {
      description:
        "Manage cairn 4-zone context pruning, Living Plan, Pins, Lessons, Archives, and Proposals",
      getArgumentCompletions: getCairnArgumentCompletions,
      handler: async (args, ctx) => {
        syncContext(ctx, false);
        try {
          const output = await executeCairnCommand(
            manager,
            args,
            toModelInfo(ctx),
            {
              // A host that cannot say whether the agent is idle is treated as running.
              agentIdle:
                typeof ctx.isIdle === "function" ? ctx.isIdle() : false,
            },
          );
          await syncControllerTools(ctx);
          await refreshStatus(ctx);
          if (ctx.hasUI) {
            ctx.ui.notify(output, "info");
          } else {
            process.stdout.write(`${output}\n`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorText = `cairn error: ${message}`;
          if (ctx.hasUI) {
            ctx.ui.notify(errorText, "error");
          } else {
            process.stderr.write(`${errorText}\n`);
          }
        }
      },
    });

    // 5. Model-callable tools (epistemic authority enforced)
    registerCairnTools(pi, manager, refreshStatus);
  };
}
