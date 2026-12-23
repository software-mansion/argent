import type { DeviceInfo, InvokeToolOptions } from "@argent/registry";
import { isApksim, unsupportedOnApksim } from "./apksim";
import { InvalidToolInputError } from "./capability";
import { isIosPhysicalDevice, resolveDevice } from "./device-info";
import { redactSecretsFromErrorChain, resolveSecretPlaceholders } from "./secrets";
import { noteTypedSecrets } from "./typed-secrets";
import { isWebScheme, urlScheme } from "./url-schemes";

/**
 * The `url` parameter of `restart-app` and `launch-app`: the app starts with a
 * deep link, or receives it while running.
 */

const UNSUPPORTED: Partial<Record<DeviceInfo["platform"], string>> = {
  "macos": "Mac apps",
  "vega": "Vega",
  "chromium": "Chromium",
  "harmony": "HarmonyOS",
  "webdriver": "WebDriver devices",
  // Its client cannot read the installed app's Info.plist, which the scheme check needs.
  "ios-remote": "Argent Cloud simulators",
};

/** Where an app can start with `url`, as a refusal says it. */
export const URL_LAUNCH_SUPPORTED =
  "It works on iOS and tvOS simulators, physical iPhones, and Android.";

/** Whether `url` is refused on the platform. */
export function urlLaunchUnsupported(platform: string): boolean {
  return Object.hasOwn(UNSUPPORTED, platform);
}

function assertUrlSupported(device: DeviceInfo): void {
  const name = UNSUPPORTED[device.platform];
  if (!name) return;
  throw new InvalidToolInputError(
    `Launching with \`url\` is not supported on ${name}. ${URL_LAUNCH_SUPPORTED} ` +
      "Launch without `url`.",
    { failure_stage: "launch_url_platform", error_kind: "unsupported" }
  );
}

/** False for an http(s) URL that does not parse; true for any other scheme. */
export function isOpenableUrl(value: string): boolean {
  return !/^https?:/i.test(value) || URL.canParse(value);
}

/**
 * `url` with no scheme, or an http(s) URL that does not parse, as open-url
 * refuses it. Checked once placeholders are resolved, since one can stand for
 * the host. `shown` is the value as the caller wrote it, placeholders unresolved.
 */
export function assertHasScheme(url: string, shown: string): void {
  if (!urlScheme(url)) {
    throw new InvalidToolInputError(
      `\`url\` '${shown}' has no scheme. A URL needs one, such as myapp://path or https://.`,
      { failure_stage: "launch_url_scheme" }
    );
  }
  if (!isOpenableUrl(url)) {
    throw new InvalidToolInputError(`\`url\` '${shown}' is not a valid http(s) URL.`, {
      failure_stage: "launch_url_invalid",
    });
  }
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
    // apksim opens no URLs, so the app would start without the link.
    if (device.platform === "android" && (await isApksim(params.udid))) {
      throw unsupportedOnApksim("launching with `url`");
    }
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
      redactSecretsFromErrorChain(err, secrets);
      throw err;
    }
  };
}
