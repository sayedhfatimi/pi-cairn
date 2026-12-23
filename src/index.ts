import { createPiCairnExtension } from "./extension.js";

export {
  type AppendCustomEntryFn,
  PiBranchSessionStore,
  type PiSessionManagerLike,
} from "./branch-store.js";
export {
  type CloseAndAdvanceTaskParams,
  type CloseAndAdvanceTaskResult,
  type PiCairnInspection,
  PiCairnManager,
  type PiCairnManagerParams,
  type ProjectContextParams,
} from "./cairn-manager.js";
export {
  type ExecuteCairnCommandOptions,
  executeCairnCommand,
  getCairnArgumentCompletions,
} from "./commands.js";
export { type LoadPiCairnOptionsParams, loadPiCairnOptions } from "./config.js";
export { createPiCairnExtension } from "./extension.js";
export {
  type FormatInspectionOptions,
  formatCompactionPreservation,
  formatInspection,
  formatStatusBar,
} from "./format.js";
export {
  convertPiMessagesToTurns,
  type PiTurnConversion,
  snapToAtomicBoundary,
} from "./pi-messages.js";
export {
  type PiProjectionResult,
  type ProjectPiContextParams,
  projectPiContext,
} from "./projector.js";
export {
  inferCacheWriteToReadRatio,
  PiProviderAdapter,
  type PiProviderAdapterOptions,
  PiSummarizer,
} from "./provider-bridge.js";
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
