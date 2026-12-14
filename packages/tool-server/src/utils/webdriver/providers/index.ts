import type { WebDriverProvider } from "../provider";
import { appiumProvider } from "./appium";
import { testMuAiProvider } from "./testmuai";

export const WEBDRIVER_PROVIDERS: readonly WebDriverProvider[] = [appiumProvider, testMuAiProvider];

export function findWebDriverProvider(id: string): WebDriverProvider | undefined {
  return WEBDRIVER_PROVIDERS.find((provider) => provider.id === id);
}
