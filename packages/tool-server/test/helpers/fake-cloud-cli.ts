import { ArgentCloudCliError, type CliLease } from "../../src/utils/cloud-android/cli";
import type { CloudAndroidCli } from "../../src/utils/cloud-android/leases";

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
  acquire: Array<{ error?: ArgentCloudCliError; delayMs?: number; grantOnAbort?: boolean }>;
  /** Every status call's failure, instead of the held leases. */
  statusError: Error | null;
  /** Every release's failure. */
  releaseError: Error | null;
  /** The last acquire's options. */
  lastAcquire: { timeoutSecs: number; adbKeyPath: string } | null;
}

export const FIRST_SERIAL = "127.0.0.1:15555";

export function fakeCloudCli(): FakeCloudCli {
  let next = 0;
  const grant = (): CliLease => {
    const n = next++;
    const lease: CliLease = {
      lease_id: `lease-${n + 1}`,
      platform: "android",
      instance_id: `host1/emu-${n + 1}`,
      adb_serial: `127.0.0.1:${15555 + 10 * n}`,
      held_here: true,
    };
    fake.held.push(lease);
    return lease;
  };
  const fake: FakeCloudCli = {
    held: [],
    calls: [],
    acquire: [],
    statusError: null,
    releaseError: null,
    lastAcquire: null,
    cli: {
      acquire: async (_config, options) => {
        fake.calls.push("acquire");
        fake.lastAcquire = { timeoutSecs: options.timeoutSecs, adbKeyPath: options.adbKeyPath };
        const answer = fake.acquire.shift() ?? {};
        if (answer.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, answer.delayMs);
            options.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                // The router committed the lease just before the client stopped.
                if (answer.grantOnAbort) grant();
                reject(options.signal!.reason as Error);
              },
              { once: true }
            );
          });
        }
        if (answer.error) throw answer.error;
        return grant();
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
    },
  };
  return fake;
}
