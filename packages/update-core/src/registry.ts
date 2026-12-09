import https from "node:https";

const REQUEST_TIMEOUT_MS = 10_000;

export interface VersionAt {
  version: string;
  publishedAt: string | null;
}

export interface RegistryInfo {
  latest: VersionAt;
  /** version → ISO 8601 publish time (also includes created/modified). */
  times: Record<string, string>;
}

/**
 * Fetches a JSON document from the registry. Resolves null on any failure,
 * a status other than 200 included; never throws.
 */
export function fetchRegistryJson(url: string): Promise<unknown> {
  return new Promise((resolve) => {
    let resolved = false;
    const safeResolve = (value: unknown) => {
      if (!resolved) {
        resolved = true;
        resolve(value);
      }
    };

    const req = https.get(url, { timeout: REQUEST_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        safeResolve(null);
        return;
      }

      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          safeResolve(JSON.parse(body));
        } catch {
          safeResolve(null);
        }
      });
      res.on("error", () => safeResolve(null));
    });

    req.on("error", () => safeResolve(null));
    req.on("timeout", () => {
      req.destroy();
      safeResolve(null);
    });
  });
}

/**
 * Fetches the full packument (not `/latest`) — only it carries the `time` map
 * the release-age gate needs. Resolves null on any failure; never throws, so
 * an update check cannot crash its caller.
 */
export async function fetchRegistryInfo(url: string): Promise<RegistryInfo | null> {
  const json = (await fetchRegistryJson(url)) as {
    "dist-tags"?: { latest?: string };
    "time"?: Record<string, string>;
  } | null;
  const latestVersion = json?.["dist-tags"]?.latest;
  if (!json || !latestVersion) return null;
  const times = json.time ?? {};
  return {
    latest: { version: latestVersion, publishedAt: times[latestVersion] ?? null },
    times,
  };
}
