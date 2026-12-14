import type { DeviceInfo, InvokeToolOptions } from "@argent/registry";
import { InvalidToolInputError } from "./capability";
import { isIosPhysicalDevice, resolveDevice } from "./device-info";
import { redactSecretsFromError, resolveSecretPlaceholders } from "./secrets";
import { noteTypedSecrets } from "./typed-secrets";
import { isWebScheme, urlScheme } from "./url-schemes";

/**
 * The `url` parameter of `restart-app` and `launch-app`: the app starts with a
 * deep link, or receives it while running.
 */

/**
 * Failure stages of a URL launch refused before anything reached the app,
 * because the named app does not take the link as written: the app does not
 * declare the scheme, the launch helper does not take the URL, or no activity
 * of the app accepts the intent.
 */
export const URL_NOT_ACCEPTED_STAGE = {
  iosSchemeUndeclared: "ios_launch_url_scheme_undeclared",
  iosHelperInvalidUrl: "ios_launch_url_helper_invalid_url",
  androidUnresolved: "android_launch_url_unresolved",
} as const;

/** Every {@link URL_NOT_ACCEPTED_STAGE}. */
export const URL_NOT_ACCEPTED_STAGES: ReadonlySet<string> = new Set(
  Object.values(URL_NOT_ACCEPTED_STAGE)
);

const UNSUPPORTED: Partial<Record<DeviceInfo["platform"], string>> = {
  "macos": "Mac apps",
  "vega": "Vega",
  "chromium": "Chromium",
  "harmony": "HarmonyOS",
  // Its client cannot read the installed app's Info.plist, which the scheme check needs.
  "ios-remote": "Argent Cloud simulators",
};

function assertUrlSupported(device: DeviceInfo): void {
  const name = UNSUPPORTED[device.platform];
  if (!name) return;
  throw new InvalidToolInputError(
    `Launching with \`url\` is not supported on ${name}. It works on iOS and tvOS simulators, ` +
      "physical iPhones, and Android. Launch without `url`.",
    { failure_stage: "launch_url_platform", error_kind: "unsupported" }
  );
}

/** `url` with no scheme. `shown` is the value as the caller wrote it, placeholders unresolved. */
function assertHasScheme(url: string, shown: string): void {
  if (urlScheme(url)) return;
  throw new InvalidToolInputError(
    `\`url\` '${shown}' has no scheme. A URL needs one, such as myapp://path or https://.`,
    { failure_stage: "launch_url_scheme" }
  );
}

/**
 * Wrap a tool's `execute` so `url` is checked, and its `{{secret:NAME}}`
 * placeholders resolved, before the platform code runs. The placeholder form
 * is what every log and recording sees; the value exists only from here to the
 * device command. An error that quotes the value names the placeholder instead,
 * along its whole cause chain, since the agent sees the causes too.
 *
 * A simulator gets launch arguments with a URL only through the launch helper,
 * which never opens an http(s) URL, so those two are refused together there.
 */
export function withLaunchUrl<
  Params extends { udid: string; url?: string; launchArgs?: string[] },
  Result,
>(
  execute: (
    services: Record<string, unknown>,
    params: Params,
    options?: InvokeToolOptions
  ) => Promise<Result>
): (
  services: Record<string, unknown>,
  params: Params,
  options?: InvokeToolOptions
) => Promise<Result> {
  return async (services, params, options) => {
    if (params.url === undefined) return execute(services, params, options);
    const device = resolveDevice(params.udid);
    assertUrlSupported(device);
    const { text: url, secrets } = resolveSecretPlaceholders(params.url, {
      clientSecrets: options?.clientSecrets,
    });
    assertHasScheme(url, params.url);
    if (
      device.platform === "ios" &&
      !isIosPhysicalDevice(device) &&
      params.launchArgs?.length &&
      isWebScheme(urlScheme(url) ?? "")
    ) {
      throw new InvalidToolInputError(
        "Launch arguments cannot be combined with an http(s) `url` on a simulator: such a link " +
          "opens through the system, which passes no arguments. Nothing was stopped. Drop the " +
          "launch arguments or the `url`.",
        { failure_stage: "launch_url_with_args" }
      );
    }
    if (secrets.length === 0) return execute(services, params, options);
    // Before the device sees it: the app can show the value on screen.
    noteTypedSecrets(params.udid, secrets);
    try {
      return await execute(services, { ...params, url }, options);
    } catch (err) {
      for (let e: unknown = err, depth = 0; e instanceof Error && depth < 8; depth++) {
        redactSecretsFromError(e, secrets);
        e = e.cause;
      }
      throw err;
    }
  };
}
