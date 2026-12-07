import semver from "semver";

/**
 * The first release whose `argent-cloud` name serves the lease commands
 * (`login` without a lease, `acquire --platform`, `list`, `status`). 1.1 and
 * 1.2 still serve the `sim-remote` commands under that name.
 */
export const MIN_ARGENT_CLOUD_VERSION = "1.3.0";

export function parseArgentCloudVersion(output: string): string | null {
  const match = /^(?:argent-cloud|sim-remote) v?(\d+\.\d+\.\d+\S*)$/.exec(
    output.trim().split("\n")[0]?.trim() ?? ""
  );
  return match && semver.valid(match[1]) ? match[1] : null;
}

/** Whether a reported version is below the minimum. Prereleases of the minimum count as recent. */
export function isArgentCloudOutdated(version: string): boolean {
  const coerced = semver.coerce(version);
  return coerced !== null && semver.lt(coerced, MIN_ARGENT_CLOUD_VERSION);
}
