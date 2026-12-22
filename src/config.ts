import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  APPROVAL_MODES,
  type BudgetConfig,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  isOneOf,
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

/**
 * `defaultCacheTTLMs` rule shared by every config path: only a finite number `> 0` is
 * accepted; anything else (0, negative, non-finite, non-number) falls back to the
 * 5-minute default.
 */
export function isValidCacheTTLMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Returns `options` unchanged unless it carries an invalid `defaultCacheTTLMs`, which is
 * then dropped (falling back to the next config layer, else the 5-minute default).
 */
export function dropInvalidCacheTTL(options: PiCairnOptions): PiCairnOptions {
  if (
    options.defaultCacheTTLMs === undefined ||
    isValidCacheTTLMs(options.defaultCacheTTLMs)
  ) {
    return options;
  }
  const { defaultCacheTTLMs: _invalid, ...rest } = options;
  return rest;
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
  const result: { -readonly [K in keyof PiCairnOptions]: PiCairnOptions[K] } =
    {};

  if (isOneOf(APPROVAL_MODES, raw.approvalMode)) {
    result.approvalMode = raw.approvalMode;
  }
  if (isOneOf(CONTROLLER_MODES, raw.controllerMode)) {
    result.controllerMode = raw.controllerMode;
  }
  if (isOneOf(COLD_CACHE_MODES, raw.coldCacheMode)) {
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
  if (isValidCacheTTLMs(raw.defaultCacheTTLMs)) {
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

export interface LoadPiCairnOptionsParams {
  readonly cwd: string;
  readonly isProjectTrusted: boolean;
  readonly overrides?: PiCairnOptions | undefined;
}

/**
 * Loads optional cairn configuration from global (~/.pi/agent/cairn.json or PI_CODING_AGENT_DIR/cairn.json)
 * and, only when the project is trusted, project-local (<cwd>/<CONFIG_DIR_NAME>/cairn.json).
 */
export function loadPiCairnOptions(
  params: LoadPiCairnOptionsParams,
): PiCairnOptions {
  const agentDir = getAgentDir();
  const globalRaw = readJsonFile(join(agentDir, "cairn.json"));
  const projectRaw = params.isProjectTrusted
    ? readJsonFile(join(params.cwd, CONFIG_DIR_NAME, "cairn.json"))
    : undefined;

  const globalOpts = parsePartialOptions(globalRaw);
  const projectOpts = parsePartialOptions(projectRaw);
  const overrides = dropInvalidCacheTTL(params.overrides ?? {});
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
