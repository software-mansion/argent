import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";
import { awsDeviceFarmProvider } from "./aws-device-farm";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [
  appiumProvider,
  awsDeviceFarmProvider,
];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
