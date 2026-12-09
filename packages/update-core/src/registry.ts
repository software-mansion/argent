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

/** A registry document, or why there is none. */
type RegistryDocument =
  | { status: "ok"; json: unknown }
  /** The registry answered 404: no such package or version. */
  | { status: "not-found" }
  /** Anything else: a timeout, a dropped connection, a 5xx, a body that is not JSON. */
  | { status: "failed" };

/** Fetches a JSON document from the registry. Never throws. */
export function fetchRegistryDocument(url: string): Promise<RegistryDocument> {
  return new Promise((resolve) => {
    let resolved = false;
    const safeResolve = (value: RegistryDocument) => {
      if (!resolved) {
        resolved = true;
        resolve(value);
      }
    };
    const failed = () => safeResolve({ status: "failed" });

    const req = https.get(url, { timeout: REQUEST_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        safeResolve(res.statusCode === 404 ? { status: "not-found" } : { status: "failed" });
        return;
      }

      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          safeResolve({ status: "ok", json: JSON.parse(body) });
        } catch {
          failed();
        }
      });
      res.on("error", failed);
    });

    req.on("error", failed);
    req.on("timeout", () => {
      req.destroy();
      failed();
    });
  });
}

/**
 * Fetches the full packument (not `/latest`) — only it carries the `time` map
 * the release-age gate needs. Resolves null on any failure; never throws, so
 * an update check cannot crash its caller.
 */
export async function fetchRegistryInfo(url: string): Promise<RegistryInfo | null> {
  const document = await fetchRegistryDocument(url);
  const json = (document.status === "ok" ? document.json : null) as {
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
