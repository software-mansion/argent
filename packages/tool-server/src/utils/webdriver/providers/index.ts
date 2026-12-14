import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";
import { kobitonProvider } from "./kobiton";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [appiumProvider, kobitonProvider];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
