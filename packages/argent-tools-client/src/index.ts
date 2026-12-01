export {
  assertPrivateArgentHome,
  ensureToolsServer,
  killToolServer,
  killToolServerForInstallDir,
  readAllToolsServerStates,
  stateFileForBundle,
  buildToolsServerEnv,
  resolveToolsServerNode,
  spawnToolsServer,
  parseListeningPort,
  findFreePort,
  isToolsServerHealthy,
  isToolsServerProcessAlive,
  readToolsServerState,
  writeToolsServerState,
  writeToolsServerStateSync,
  clearToolsServerState,
  formatToolsServerUrl,
  healthCheckHost,
  generateAuthToken,
  AUTH_TOKEN_ENV,
  STATE_PATHS,
  type ToolsServerPaths,
  type ToolsServerState,
  type ToolsServerHandle,
  type BuildToolsServerEnvOptions,
  type SpawnToolsServerOptions,
} from "./launcher.js";

export {
  createToolsClient,
  errorBodyMessage,
  secretsTransportRefusal,
  type ToolsClient,
  type ToolMeta,
  type ToolInvocationResult,
  type CallToolOptions,
  type CreateToolsClientOptions,
} from "./tools-client.js";

export { ToolInvocationError } from "./errors.js";

export { canonicalToolId } from "@argent/registry";

export {
  readLinkConfig,
  writeLinkConfig,
  clearLinkConfig,
  getResolvedToolsUrl,
  formatLinkUrl,
  parseLinkUrl,
  parseLinkTarget,
  LINK_PATHS,
  LINK_URL_SCHEME,
  type LinkConfig,
  type ResolvedToolsUrl,
  type ToolsUrlSource,
  type ParsedLinkUrl,
  type ParsedLinkTarget,
} from "./link-config.js";

export {
  materializeArtifacts,
  isArtifactHandle,
  getDeviceIdFromArgs,
  artifactsRoot,
  artifactDir,
  ARTIFACT_MARKER,
  type ArtifactHandle,
  type ArtifactKind,
  type MaterializeContext,
  type MaterializedImage,
} from "./artifacts.js";

export {
  prepareFileInputs,
  applyClientFileDirectives,
  FILE_INPUT_MARKER,
  CLIENT_FILE_MARKER,
  type FileInputSpec,
  type FileInputKind,
  type FileInputWire,
  type ClientFileDirective,
  type PrepareFileInputsOptions,
  type AppliedClientFiles,
} from "./file-inputs.js";

export {
  AUTO_DESCRIBE_HEADER,
  CAPTURE_TIMEOUT_MS,
  PROFILING_CAPTURE_SKIPPED_NOTE,
  SECRET_CAPTURE_SKIPPED_NOTE,
  autoScreenshotEnabled,
  autoDescribeEnabled,
  shouldAutoScreenshot,
  shouldAutoDescribe,
  containsSecretPlaceholder,
  getUdidFromArgs,
  normalizeToolName,
  getAutoScreenshotDelayMs,
  describedTree,
  awaitScreenSettled,
  captureSettledScreen,
  type CaptureToolCall,
  type ScreenSettledResult,
} from "./auto-capture.js";
