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
  clearRuntimeFlagOverrides,
  type FlagScope,
  type FlagDefinition,
  type FlagsPathOptions,
} from "./flags.js";

export {
  REMOTE_PREFERENCES_VERSION,
  RemotePreferencesValidationError,
  buildRemotePreferencesSnapshot,
  parseRemotePreferencesSnapshot,
  applyRemotePreferenceFlags,
  type RemotePreferencesSnapshot,
} from "./remote-preferences.js";

export {
  argentHomeDir,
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
