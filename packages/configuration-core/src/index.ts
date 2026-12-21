export {
  FLAG_REGISTRY,
  getFlagDefinition,
  findProjectRoot,
  resolveProjectRoot,
  getFlagsPath,
  readFlags,
  setFlag,
  unsetFlag,
  isFlagEnabled,
  isFeatureEnabled,
  isCallerFeatureEnabled,
  callerFlagValues,
  encodeClientFlags,
  decodeClientFlags,
  type FlagScope,
  type FlagDefinition,
  type FlagsPathOptions,
} from "./flags.js";

export {
  argentHomeDir,
  argentHomeFrom,
  resolveHomeDir,
  isHomeDir,
  canonicalPath,
  configDir,
  configFilePath,
  type ConfigPathOptions,
} from "./paths.js";

export { writeFileAtomicSync } from "./write-file.js";

export { readConfigObject, updateConfig, getAtPath, setAtPath, deleteAtPath } from "./config.js";

export { getWhatsNewSeenVersion, setWhatsNewSeenVersion } from "./whats-new.js";

// Telemetry consent: read by @argent/telemetry before it records anything, and
// by the Argent client, which sends a caller's opt-out with each tool call.
export {
  getConsentState,
  isEnabled as isTelemetryEnabled,
  writeConsentFlag,
  setSessionConsentOverride,
  _resetConsentCacheForTest,
  type ConsentState,
  type ConsentSource,
} from "./telemetry-consent.js";

// Ordered environment + dotenv-file chain that `{{secret:…}}` placeholders and
// `argent secrets` resolve names through.
export {
  secretSources,
  secretsFileSource,
  clientSecretSource,
  decodeClientSecrets,
  encodeClientSecrets,
  lookupSecret,
  lookupPlaceholderSecret,
  placeholderNames,
  SECRET_PLACEHOLDER_RE,
  secretNames,
  describeSecretSources,
  secretPlacementAdvice,
  clientSecretPlacementAdvice,
  callerSecretPlacementAdvice,
  summarizeSecretSources,
  encodeSecretSourceSummaries,
  decodeSecretSourceSummaries,
  SECRET_ENV_PREFIX,
  type SecretSource,
  type SecretSourceSummary,
  type SecretSourceOptions,
} from "./secrets.js";

export {
  applyMergePolicy,
  MERGE_PRESETS,
  type MergePreset,
  type MergeFn,
  type MergePolicy,
  type MergeInputs,
} from "./merge.js";

export {
  CONFIG_SCHEMA,
  describeExpectedValue,
  getConfigDefinition,
  asBoolean,
  asString,
  asNumber,
  asPositiveInteger,
  asStringArray,
  MIN_SCRIPT_HEAP_LIMIT_MB,
  MIN_SCRIPT_TIMEOUT_MS,
  SAUCE_LABS_REGIONS,
  type ConfigDefinition,
} from "./config-schema.js";

export {
  getConfigValue,
  getConfigValueByKey,
  getConfigValueAtScope,
  setConfigValue,
  unsetConfigValue,
  listConfig,
  coerceCliValue,
  getRememberedAgent,
  setRememberedAgent,
  clearRememberedAgent,
  getAdditionalIosDeviceSets,
  getAndroidSdkRoot,
  getAndroidAdbServerPort,
  getAppiumCapabilities,
  getAppiumUrl,
  getInvalidSauceLabsRegion,
  getSauceLabsCapabilities,
  getSauceLabsRegion,
  getE2eBaselinesDirectory,
  isAutoUpdateEnabled,
  UnknownConfigKeyError,
  ConfigScopeError,
  ConfigValidationError,
  ConfigManagedElsewhereError,
  type ConfigEntryView,
} from "./config-access.js";

// Argent Cloud Android: the credential's canonical spelling and lease markers,
// shared by the launcher and the tool-server.
export {
  parseCloudAndroidCredential,
  cloudAndroidMarkersDir,
  prepareCloudAndroidMarkersDir,
  trustedCloudAndroidMarkersDir,
  __setCloudAndroidMarkersDirForTesting,
  UnsafeCloudAndroidMarkersError,
  cloudAndroidMarkerFile,
  readCloudAndroidMarker,
  readCloudAndroidMarkers,
  isLiveCloudAndroidMarker,
  cloudAndroidLeaseHolders,
  CLOUD_ANDROID_MARKER_TTL_MS,
  type CloudAndroidCredential,
  type CloudAndroidMarker,
} from "./cloud-android.js";

// The Argent Cloud client Argent runs, shared by the tool-server and the CLI.
export {
  argentCloudInstallStamp,
  resolveArgentCloudClient,
  argentCloudClientEnv,
  forArgentCloudUser,
  isArgentCloudUnsupportedHere,
  __resetArgentCloudPlatformForTests,
  ARGENT_CLOUD_COMMAND,
  ARGENT_CLOUD_COMMAND_NAME_ENV,
  ARGENT_DEV_CLOUD_BIN_ENV,
  type ArgentCloudClient,
  type ArgentCloudClientErrorCode,
} from "./argent-cloud.js";
