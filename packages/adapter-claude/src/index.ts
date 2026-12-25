export {
  CLAUDE_HOOK_EVENTS,
  handleClaudeHookEvent,
  type ClaudeHookBackend,
  type ClaudeHookEventName,
  type ClaudeHookOutput
} from "./translator.js";

export {
  resolveEventTimeoutMs,
  runHookFast,
  tryDebouncedDaemonSpawn,
  type RunHookFastOptions,
  type RunHookFastResult
} from "./hook-fast.js";

export {
  buildClaudeHookCommand,
  ensureCurlAuthFile,
  inspectClaudeHooks,
  installClaudeHooks,
  isCurlAvailable,
  isRsionClaudeCommand,
  resolveClaudeSettingsPath,
  resolveClaudeTransport,
  resolveDefaultClaudeHookFastPath,
  uninstallClaudeHooks,
  type ClaudeHookEntry,
  type ClaudeHookInspectResult,
  type ClaudeHookMatcherGroup,
  type ClaudeHookTransport,
  type ClaudeInstallOptions,
  type ClaudeInstallResult,
  type ClaudeUninstallResult,
  type ResolvedClaudeTransport
} from "./installer.js";
