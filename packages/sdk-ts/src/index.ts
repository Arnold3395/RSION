export {
  discoverDaemonBaseUrl,
  readAuthToken,
  readDaemonPidInfo,
  resolveRsionHome,
  type DaemonPidInfo,
  type DiscoverDaemonOptions
} from "./discovery.js";

export {
  DEFAULT_CONTROL_TIMEOUT_MS,
  DEFAULT_FASTPATH_TIMEOUT_MS,
  RsionClient,
  RsionHttpError,
  type AssetRevisionSummary,
  type FlushReflectionRequest,
  type FlushReflectionResponse,
  type HealthzResponse,
  type IngestAckResponse,
  type ListAssetsQuery,
  type ProjectSummary,
  type RsionClientOptions,
  type StatsQuery
} from "./client.js";

export {
  RsionToolBlockedError,
  createRsionMiddleware,
  formatGuardBlockText,
  formatRescueText,
  type AfterToolCallInput,
  type AfterToolCallResult,
  type BeforeModelCallInput,
  type BeforeModelCallResult,
  type BeforeToolCallInput,
  type BeforeToolCallResult,
  type RsionMiddleware,
  type RsionMiddlewareOptions,
  type WrapToolOptions
} from "./middleware.js";

export {
  NATIVE_WINDOWS_HOOK_CS_SOURCE,
  ensureNativeWindowsHookBinary,
  findWindowsCscPath,
  resolveNativeWindowsHookBinary,
  type EnsureNativeHookResult
} from "./native-hook-win32.js";
