import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import semver from "semver";
import {
  MIN_ARGENT_CLOUD_VERSION,
  isArgentCloudOutdated,
  parseArgentCloudVersion,
} from "@argent/configuration-core";

const execFileAsync = promisify(execFile);

const BIN_NAME = "argent-cloud";
const LEGACY_NAME = "sim-remote";
const RELEASES_URL = "https://github.com/software-mansion/argent-cloud/releases";
const RELEASE_URL_ENV = "ARGENT_CLOUD_RELEASE_URL";
const VERSION_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const FIRST_ARGENT_CLOUD_ASSET_VERSION = "1.4.0";

export interface ArgentCloudInstall {
  path: string;
  /** Null unless `--version` prints `argent-cloud x.y.z` or `sim-remote x.y.z`; 1.0.x prints neither. */
  version: string | null;
}

export interface ArgentCloudRelease {
  asset: string;
  /** Null for the latest release. */
  version: string | null;
  baseUrl: string;
}

/** Bad platform, version, download, or checksum. The message is ready to print. */
export class ArgentCloudInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgentCloudInstallError";
  }
}

export function argentCloudInstallPath(): string {
  return path.join(os.homedir(), ".local", "bin", BIN_NAME);
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function realpathOrSelf(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function pathDirs(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
}

function argentCloudOnPath(): string[] {
  return pathDirs()
    .map((dir) => path.join(dir, BIN_NAME))
    .filter(isExecutableFile);
}

async function readVersion(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], {
      timeout: VERSION_TIMEOUT_MS,
      encoding: "utf8",
    });
    return parseArgentCloudVersion(stdout);
  } catch {
    return null;
  }
}

/** Every `argent-cloud` on PATH in PATH order, then `~/.local/bin/argent-cloud`, each file once. */
export async function findArgentCloudInstalls(): Promise<ArgentCloudInstall[]> {
  const seen = new Set<string>();
  const installs: ArgentCloudInstall[] = [];
  for (const bin of [...argentCloudOnPath(), argentCloudInstallPath()]) {
    const real = realpathOrSelf(bin);
    if (seen.has(real) || !isExecutableFile(bin)) continue;
    seen.add(real);
    installs.push({ path: bin, version: await readVersion(bin) });
  }
  return installs;
}

export function isUsableArgentCloud(install: ArgentCloudInstall): boolean {
  return install.version !== null && !isArgentCloudOutdated(install.version);
}

function runsUnderRosetta(): boolean {
  try {
    return (
      execFileSync("sysctl", ["-n", "sysctl.proc_translated"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "1"
    );
  } catch {
    return false;
  }
}

function releaseTarget(): string {
  const { platform, arch } = process;
  if (platform === "darwin") {
    if (arch === "arm64" || runsUnderRosetta()) return "aarch64-apple-darwin";
    throw new ArgentCloudInstallError(
      `argent-cloud runs on Apple silicon Macs only; this Mac is ${arch}.`
    );
  }
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-gnu";
  if (platform === "linux") {
    throw new ArgentCloudInstallError(`there is no argent-cloud build for Linux on ${arch}.`);
  }
  if (platform === "win32") {
    throw new ArgentCloudInstallError(
      "there is no argent-cloud build for Windows. Run Argent inside WSL instead."
    );
  }
  throw new ArgentCloudInstallError(`there is no argent-cloud build for ${platform}.`);
}

function pinnedVersion(requested: string): string {
  const version = semver.valid(semver.clean(requested));
  if (!version) {
    throw new ArgentCloudInstallError(`"${requested}" is not a version such as 1.4.0.`);
  }
  if (semver.lt(version, FIRST_ARGENT_CLOUD_ASSET_VERSION)) {
    throw new ArgentCloudInstallError(
      `releases before ${FIRST_ARGENT_CLOUD_ASSET_VERSION} have no argent-cloud asset. Pick ${FIRST_ARGENT_CLOUD_ASSET_VERSION} or newer.`
    );
  }
  return version;
}

function releaseBaseUrl(version: string | null): string {
  const override = process.env[RELEASE_URL_ENV]?.trim().replace(/\/+$/, "");
  if (override) return override;
  return version ? `${RELEASES_URL}/download/v${version}` : `${RELEASES_URL}/latest/download`;
}

/** The asset to download for this computer. `requested` pins a version; without it, the latest. */
export function resolveArgentCloudRelease(requested?: string): ArgentCloudRelease {
  const asset = `${BIN_NAME}-${releaseTarget()}`;
  const version = requested === undefined ? null : pinnedVersion(requested);
  return { asset, version, baseUrl: releaseBaseUrl(version) };
}

function errorText(err: unknown): string {
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

async function download(url: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
      throw new ArgentCloudInstallError(`could not download ${url}: HTTP ${response.status}.`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (err instanceof ArgentCloudInstallError) throw err;
    throw new ArgentCloudInstallError(`could not download ${url}: ${errorText(err)}.`);
  }
}

function expectedChecksum(sums: string, asset: string): string {
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (hash && (name === asset || name === `*${asset}`)) return hash.toLowerCase();
  }
  throw new ArgentCloudInstallError(`SHA256SUMS lists no ${asset}.`);
}

async function writeExecutable(target: string, contents: Buffer): Promise<void> {
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${BIN_NAME}.${randomBytes(6).toString("hex")}`);
  try {
    await fs.writeFile(tmp, contents);
    await fs.chmod(tmp, 0o755);
    await fs.rename(tmp, target);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** Points an existing `sim-remote` next to the install at it, as install.sh does. */
async function relinkLegacyName(dir: string): Promise<void> {
  const legacy = path.join(dir, LEGACY_NAME);
  const stat = await fs.lstat(legacy).catch(() => null);
  if (!stat) return;
  if (stat.isSymbolicLink() && (await fs.readlink(legacy)) === BIN_NAME) return;
  await fs.unlink(legacy);
  await fs.symlink(BIN_NAME, legacy);
}

/** Downloads the release, checks it against SHA256SUMS, and installs it as `~/.local/bin/argent-cloud`. */
export async function installArgentCloud(release: ArgentCloudRelease): Promise<ArgentCloudInstall> {
  const binary = await download(`${release.baseUrl}/${release.asset}`);
  const sums = await download(`${release.baseUrl}/SHA256SUMS`);
  const actual = createHash("sha256").update(binary).digest("hex");
  if (actual !== expectedChecksum(sums.toString("utf8"), release.asset)) {
    throw new ArgentCloudInstallError(
      `${release.asset} does not match its SHA256SUMS entry; nothing was installed.`
    );
  }
  const target = argentCloudInstallPath();
  try {
    await writeExecutable(target, binary);
    await relinkLegacyName(path.dirname(target));
  } catch (err) {
    throw new ArgentCloudInstallError(`could not install ${target}: ${errorText(err)}.`);
  }
  const installed = { path: target, version: await readVersion(target) };
  if (!isUsableArgentCloud(installed)) {
    throw new ArgentCloudInstallError(
      `installed ${target}, but it does not report argent-cloud ${MIN_ARGENT_CLOUD_VERSION} or newer. On Linux it needs glibc 2.35 or newer.`
    );
  }
  return installed;
}

/** What stops a shell, or another tool that reads PATH, from running `installed`. */
export function argentCloudPathNotes(installed: string): string[] {
  const dir = path.dirname(installed);
  if (!pathDirs().some((entry) => path.resolve(entry) === dir)) {
    return [`Add ${dir} to PATH to run argent-cloud directly.`];
  }
  const first = argentCloudOnPath()[0];
  if (first && realpathOrSelf(first) !== realpathOrSelf(installed)) {
    return [`${first} comes first on PATH. Remove it so other tools run ${installed}.`];
  }
  return [];
}
