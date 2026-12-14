import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";
import { browserStackProvider } from "./browserstack";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [
  appiumProvider,
  browserStackProvider,
];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
