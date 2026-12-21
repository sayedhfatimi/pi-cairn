import { createPiCairnExtension } from "./extension.js";

export {
  type AppendCustomEntryFn,
  PiBranchSessionStore,
  type PiSessionManagerLike,
} from "./branch-store.js";
export {
  executeCairnCommand,
  getCairnArgumentCompletions,
} from "./commands.js";
export { loadPiCairnOptions } from "./config.js";
export { createPiCairnExtension } from "./extension.js";
export {
  formatCompactionPreservation,
  formatInspection,
  formatStatusBar,
} from "./format.js";
export {
  convertPiMessagesToTurns,
  snapToAtomicBoundary,
} from "./pi-messages.js";
export { type PiProjectionResult, projectPiContext } from "./projector.js";
export {
  inferCacheWriteToReadRatio,
  PiProviderAdapter,
  PiSummarizer,
} from "./provider-bridge.js";
export { PiCairnManager } from "./session-manager.js";
export {
  ALL_CONTROLLER_CAIRN_TOOLS,
  AUTONOMOUS_ONLY_CAIRN_TOOLS,
  getAllowedControllerTools,
  REVERSIBLE_CAIRN_TOOLS,
  registerCairnTools,
  syncActiveControllerTools,
} from "./tools.js";
export {
  CAIRN_CURSOR_ENTRY_TYPE,
  CAIRN_EVENT_ENTRY_TYPE,
  CAIRN_RESET_ENTRY_TYPE,
  type CairnCursorEntryData,
  type CairnEventEntryData,
  type CairnResetEntryData,
  DEFAULT_PI_CURSOR,
  type PiCairnOptions,
  type PiModelInfo,
  type PiSessionCursor,
} from "./types.js";
export { renderZones23 } from "./zone-render.js";

const piCairnExtension = createPiCairnExtension();

export default piCairnExtension;
