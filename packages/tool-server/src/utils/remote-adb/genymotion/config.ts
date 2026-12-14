/** The variable gmsaas reads too, so a CI job that already uses gmsaas needs nothing new. */
export const GENYMOTION_TOKEN_ENV = "GENYMOTION_API_TOKEN";
const GENYMOTION_URL_ENV = "ARGENT_GENYMOTION_API_URL";
const DEFAULT_URL = "https://api.geny.io/cloud";

export interface GenymotionConfig {
  token: string;
  baseUrl: string;
}

/** Plain http only to this host, so the token never crosses a network in clear text. */
function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function parseGenymotionConfig(env: NodeJS.ProcessEnv): GenymotionConfig | null {
  const token = env[GENYMOTION_TOKEN_ENV]?.trim();
  if (!token) return null;
  const raw = env[GENYMOTION_URL_ENV]?.trim() || DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    process.stderr.write(`[remote-adb] ignoring ${GENYMOTION_URL_ENV}: not a URL\n`);
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) {
    process.stderr.write(`[remote-adb] ignoring ${GENYMOTION_URL_ENV}: use https\n`);
    return null;
  }
  return { token, baseUrl: raw.replace(/\/+$/, "") };
}

let captured: GenymotionConfig | null = null;

/**
 * Takes the token out of the tool-server's environment, so no child process
 * (adb, a flow's `script` step) inherits it. Only gmsaas gets it, explicitly.
 */
export function captureGenymotionConfig(): void {
  captured = parseGenymotionConfig(process.env);
  delete process.env[GENYMOTION_TOKEN_ENV];
  delete process.env[GENYMOTION_URL_ENV];
}

export function genymotionConfig(): GenymotionConfig | null {
  return captured;
}
