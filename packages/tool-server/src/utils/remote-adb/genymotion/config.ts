/** The variable gmsaas reads too, so a CI job that already uses gmsaas needs nothing new. */
export const GENYMOTION_TOKEN_ENV = "GENYMOTION_API_TOKEN";
/** The variable gmsaas reads for its API too. */
export const GENYMOTION_URL_ENV = "GM_PLATFORM_BASE_URL";
export const MAX_RUN_ENV = "ARGENT_GENYMOTION_MAX_RUN_MINUTES";
const DEFAULT_URL = "https://api.geny.io/cloud";
/** Also when unset, so a device Argent lost stops in an organization without a maximum run duration. */
const DEFAULT_MAX_RUN_MINUTES = 120;
/** The range gmsaas accepts for `--max-run-duration`; 0 turns the limit off. */
const MAX_RUN_LIMIT = 28_800;

export interface GenymotionConfig {
  token: string;
  baseUrl: string;
  /** Genymotion SaaS stops a device this many minutes after its boot; 0 for no limit. */
  maxRunMinutes: number;
  /** Why `boot-device` refuses to start a device: the run limit set is not valid. */
  maxRunError: string | null;
}

function parseMaxRunMinutes(
  raw: string | undefined
): Pick<GenymotionConfig, "maxRunMinutes" | "maxRunError"> {
  const value = raw?.trim();
  if (!value) return { maxRunMinutes: DEFAULT_MAX_RUN_MINUTES, maxRunError: null };
  if (/^\d+$/.test(value) && Number(value) <= MAX_RUN_LIMIT) {
    return { maxRunMinutes: Number(value), maxRunError: null };
  }
  return {
    maxRunMinutes: DEFAULT_MAX_RUN_MINUTES,
    maxRunError: `${MAX_RUN_ENV} is '${value}'. Set whole minutes from 0 to ${MAX_RUN_LIMIT}, or unset it, then restart the tool server (\`argent server stop\`)`,
  };
}

let captured: GenymotionConfig | null = null;

/**
 * Takes the token out of the tool-server's environment, so no child process
 * (adb, a flow's `script` step) inherits it. Only gmsaas gets it, explicitly.
 */
export function captureGenymotionConfig(): void {
  const token = process.env[GENYMOTION_TOKEN_ENV]?.trim();
  delete process.env[GENYMOTION_TOKEN_ENV];
  captured = token
    ? {
        token,
        baseUrl: (process.env[GENYMOTION_URL_ENV] || DEFAULT_URL).replace(/\/+$/, ""),
        ...parseMaxRunMinutes(process.env[MAX_RUN_ENV]),
      }
    : null;
}

export function genymotionConfig(): GenymotionConfig | null {
  return captured;
}
