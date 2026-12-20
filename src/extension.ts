import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { PiSessionManagerLike } from "./branch-store.js";
import {
  executeCairnCommand,
  getCairnArgumentCompletions,
} from "./commands.js";
import { loadPiCairnOptions } from "./config.js";
import type { PiModelInfo } from "./provider-bridge.js";
import {
  formatCompactionPreservation,
  formatStatusBar,
  PiCairnManager,
} from "./session-manager.js";
import { registerCairnTools } from "./tools.js";
import type { PiCairnOptions } from "./types.js";

const STATUS_KEY = "cairn";

function toModelInfo(ctx: ExtensionContext): PiModelInfo | undefined {
  if (ctx.model === undefined) return undefined;
  return {
    provider: ctx.model.provider,
    id: ctx.model.id,
    contextWindow: ctx.model.contextWindow,
  };
}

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
        const { snapshot, cursor } = await manager.inspect(toModelInfo(ctx));
        ctx.ui.setStatus(STATUS_KEY, formatStatusBar(snapshot, cursor));
      } catch {
        // Non-fatal UI status refresh error.
      }
    };

    // 1. Session lifecycle hooks (startup, reload, resume, fork, tree navigation, shutdown)
    pi.on("session_start", async (_event, ctx) => {
      syncContext(ctx, true);
      await refreshStatus(ctx);
    });

    pi.on("session_tree", async (_event, ctx) => {
      syncContext(ctx, false);
      await refreshStatus(ctx);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
      if (ctx.hasUI) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      }
      activeSessionManager = undefined;
      activeSystemPrompt = "";
    });

    // Capture Pi's active Zone 1 system prompt for cairn header budgeting without mutating it.
    pi.on("before_agent_start", async (event, ctx) => {
      syncContext(ctx, false);
      activeSystemPrompt = event.systemPrompt;
    });

    // 2. Context hook: 4-zone KV-cache-aware projection with universal Zone 1 immutability
    pi.on("context", async (event, ctx) => {
      syncContext(ctx, false);
      const result = await manager.runExclusive(() =>
        manager.projectContext({
          messages: event.messages,
          systemPromptText: activeSystemPrompt || ctx.getSystemPrompt(),
          model: toModelInfo(ctx),
        }),
      );
      await refreshStatus(ctx);
      if (!result.modified || result.messages === undefined) {
        return undefined;
      }
      return { messages: result.messages };
    });

    // 3. Compaction coordination: preserve authoritative Zones 2–3 if Pi compacts
    pi.on("session_before_compact", async (event, ctx) => {
      syncContext(ctx, false);
      if (!manager.hasActiveState()) return undefined;
      const { snapshot } = await manager.inspect(toModelInfo(ctx));
      const preservation = formatCompactionPreservation(snapshot);
      if (preservation === undefined) return undefined;

      // Also record a non-LLM custom entry so cairn's state survives cleanly on the branch.
      if (event.reason === "overflow" && ctx.hasUI) {
        ctx.ui.notify(
          "cairn: preserving authoritative Living Plan, Pins, Lessons, and Stubs across Pi compaction.",
          "info",
        );
      }
      return undefined;
    });

    pi.on("session_compact", async (_event, ctx) => {
      syncContext(ctx, false);
      await manager.onPiCompacted();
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
          );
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
