// Consent reading lives in @argent/configuration-core, so the Argent client can
// read a caller's opt-out without depending on this package.
export {
  getConsentState,
  isTelemetryEnabled as isEnabled,
  writeConsentFlag,
  setSessionConsentOverride,
  _resetConsentCacheForTest,
  type ConsentState,
  type ConsentSource,
} from "@argent/configuration-core";
