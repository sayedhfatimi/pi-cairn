import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  type BudgetConfig,
  sanitizeBudgetPatch as sanitizeCoreBudgetPatch,
} from "@sayedhfatimi/cairn/core";
import type { PiCairnOptions } from "./types.js";

/**
 * Sanitizes an untrusted `budget` config value with core `sanitizeBudgetPatch` (known
 * `BudgetConfig` keys, finite values `>= 0`, integer-only keys checked), returning
 * `undefined` instead of `{}` when nothing valid remains.
 */
export function sanitizeBudgetPatch(
  raw: unknown,
): Partial<BudgetConfig> | undefined {
  const patch = sanitizeCoreBudgetPatch(raw);
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function readJsonFile(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed optional config files so Pi never fails to start.
  }
  return undefined;
}

function parsePartialOptions(
  raw: Record<string, unknown> | undefined,
): PiCairnOptions {
  if (raw === undefined) return {};
  const result: {
    approvalMode?: "strict" | "provisional";
    controllerMode?: "human" | "reversible" | "autonomous";
    coldCacheMode?: "advisory" | "confirm";
    autoMask?: boolean;
    defaultContextWindow?: number;
    defaultCacheTTLMs?: number;
    showStatus?: boolean;
    budget?: Partial<BudgetConfig>;
  } = {};

  if (raw.approvalMode === "strict" || raw.approvalMode === "provisional") {
    result.approvalMode = raw.approvalMode;
  }
  if (
    raw.controllerMode === "human" ||
    raw.controllerMode === "reversible" ||
    raw.controllerMode === "autonomous"
  ) {
    result.controllerMode = raw.controllerMode;
  }
  if (raw.coldCacheMode === "advisory" || raw.coldCacheMode === "confirm") {
    result.coldCacheMode = raw.coldCacheMode;
  }
  if (typeof raw.autoMask === "boolean") {
    result.autoMask = raw.autoMask;
  }
  if (
    typeof raw.defaultContextWindow === "number" &&
    Number.isFinite(raw.defaultContextWindow) &&
    raw.defaultContextWindow > 0
  ) {
    result.defaultContextWindow = raw.defaultContextWindow;
  }
  if (
    typeof raw.defaultCacheTTLMs === "number" &&
    Number.isFinite(raw.defaultCacheTTLMs) &&
    raw.defaultCacheTTLMs > 0
  ) {
    result.defaultCacheTTLMs = raw.defaultCacheTTLMs;
  }
  if (typeof raw.showStatus === "boolean") {
    result.showStatus = raw.showStatus;
  }
  const budget = sanitizeBudgetPatch(raw.budget);
  if (budget !== undefined) {
    result.budget = budget;
  }
  return result;
}

/**
 * Loads optional cairn configuration from global (~/.pi/agent/cairn.json or PI_CODING_AGENT_DIR/cairn.json)
 * and, only when the project is trusted, project-local (<cwd>/<CONFIG_DIR_NAME>/cairn.json).
 */
export function loadPiCairnOptions(params: {
  readonly cwd: string;
  readonly isProjectTrusted: boolean;
  readonly overrides?: PiCairnOptions;
}): PiCairnOptions {
  const agentDir = getAgentDir();
  const globalRaw = readJsonFile(join(agentDir, "cairn.json"));
  const projectRaw = params.isProjectTrusted
    ? readJsonFile(join(params.cwd, CONFIG_DIR_NAME, "cairn.json"))
    : undefined;

  const globalOpts = parsePartialOptions(globalRaw);
  const projectOpts = parsePartialOptions(projectRaw);
  const overrides = params.overrides ?? {};
  const { budget: rawOverrideBudget, ...restOverrides } = overrides;
  const overrideBudget = sanitizeBudgetPatch(rawOverrideBudget);

  const mergedBudget: Partial<BudgetConfig> = {
    ...(globalOpts.budget ?? {}),
    ...(projectOpts.budget ?? {}),
    ...(overrideBudget ?? {}),
  };

  return {
    ...globalOpts,
    ...projectOpts,
    ...restOverrides,
    ...(Object.keys(mergedBudget).length > 0 ? { budget: mergedBudget } : {}),
  };
}
