import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [appiumProvider];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
