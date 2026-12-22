import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";
import { sauceLabsProvider } from "./saucelabs";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [
  appiumProvider,
  sauceLabsProvider,
];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
