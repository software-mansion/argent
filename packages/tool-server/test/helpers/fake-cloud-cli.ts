import { ArgentCloudCliError, type CliLease } from "../../src/utils/cloud-android/cli";
import type {
  AndroidCatalog,
  AndroidConfig,
  AndroidConfigRequest,
  AndroidFolded,
  CloudAndroidCli,
  UrlInstall,
} from "../../src/utils/cloud-android/leases";

/**
 * A stand-in for the Argent Cloud client's session daemon: the leases it
 * holds, and what each lease verb answers. Leases get serials
 * `127.0.0.1:15555`, then 10 ports up, as the client hands them out.
 */
export interface FakeCloudCli {
  cli: CloudAndroidCli;
  /** Leases the daemon holds. */
  held: CliLease[];
  calls: string[];
  /** The next acquires' answers, in order; then a grant. */
  acquire: Array<{
    error?: ArgentCloudCliError;
    delayMs?: number;
    grantOnAbort?: boolean;
    config?: AndroidConfig;
  }>;
  /** Optional catalog returned by `cli.androidConfigs` (for shared CLI login). */
  catalog: AndroidCatalog | null;
  /** Optional handler / answer for `cli.fold`. */
  foldHandler:
    | ((
        leaseId: string,
        target: string,
        signal?: AbortSignal
      ) => Promise<AndroidFolded> | AndroidFolded)
    | null;
  /** Whether the client's `install` takes a URL. */
  installTakesUrl: boolean;
  /** Answer for `cli.installUrl`; an install that succeeds when unset. */
  installUrlHandler:
    | ((
        leaseId: string,
        url: string,
        options?: { sha256?: string }
      ) => Promise<UrlInstall> | UrlInstall)
    | null;
  /** Every status call's failure, instead of the held leases. */
  statusError: Error | null;
  /** Every release's failure. */
  releaseError: Error | null;
  /** The last acquire's options. */
  lastAcquire: {
    timeoutSecs: number;
    adbKeyPath: string;
    androidConfig?: AndroidConfigRequest;
  } | null;
}

export const FIRST_SERIAL = "127.0.0.1:15555";

export function fakeCloudCli(): FakeCloudCli {
  let next = 0;
  const grant = (config?: AndroidConfig): CliLease => {
    const n = next++;
    const lease: CliLease = {
      lease_id: `lease-${n + 1}`,
      platform: "android",
      instance_id: `host1/emu-${n + 1}`,
      adb_serial: `127.0.0.1:${15555 + 10 * n}`,
      held_here: true,
      ...(config ? { config } : {}),
    };
    fake.held.push(lease);
    return lease;
  };
  const fake: FakeCloudCli = {
    held: [],
    calls: [],
    acquire: [],
    catalog: null,
    foldHandler: null,
    installTakesUrl: true,
    installUrlHandler: null,
    statusError: null,
    releaseError: null,
    lastAcquire: null,
    cli: {
      acquire: async (_config, options) => {
        fake.calls.push("acquire");
        fake.lastAcquire = {
          timeoutSecs: options.timeoutSecs,
          adbKeyPath: options.adbKeyPath,
          ...(options.androidConfig ? { androidConfig: options.androidConfig } : {}),
        };
        const answer = fake.acquire.shift() ?? {};
        if (answer.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, answer.delayMs);
            options.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                // The router committed the lease just before the client stopped.
                if (answer.grantOnAbort) grant(answer.config);
                reject(options.signal!.reason as Error);
              },
              { once: true }
            );
          });
        }
        if (answer.error) throw answer.error;
        return grant(answer.config);
      },
      heldAndroidLeases: async () => {
        fake.calls.push("status");
        if (fake.statusError) throw fake.statusError;
        return [...fake.held];
      },
      release: async (_config, leaseId) => {
        fake.calls.push(`release ${leaseId}`);
        if (fake.releaseError) throw fake.releaseError;
        fake.held = fake.held.filter((l) => l.lease_id !== leaseId);
      },
      releaseAll: async () => {
        fake.calls.push("release --all");
        fake.held = [];
      },
      androidConfigs: async () => {
        fake.calls.push("configs");
        return fake.catalog;
      },
      installTakesUrl: async () => {
        fake.calls.push("install --help");
        return fake.installTakesUrl;
      },
      installUrl: async (_config, leaseId, url, options) => {
        fake.calls.push(
          `install ${leaseId} ${url}${options?.sha256 ? ` --sha256 ${options.sha256}` : ""}`
        );
        if (fake.installUrlHandler) return fake.installUrlHandler(leaseId, url, options);
        return { installed: true, output: "Success", warnings: [] };
      },
      reverseStart: async (_config, leaseId, port) => {
        fake.calls.push(`reverse start ${leaseId} ${port}`);
      },
      fold: async (_config, leaseId, target, options) => {
        fake.calls.push(`fold ${leaseId} ${target}`);
        if (fake.foldHandler) return fake.foldHandler(leaseId, target, options?.signal);
        const angle =
          target === "closed"
            ? 0
            : target === "half-open"
              ? 90
              : target === "open"
                ? 180
                : Number(target);
        return {
          hinge_angle: angle,
          ...(target === "closed" || target === "half-open" || target === "open"
            ? { posture: target }
            : {}),
        };
      },
    },
  };
  return fake;
}
