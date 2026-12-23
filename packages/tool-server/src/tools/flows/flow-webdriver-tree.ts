import type { DeviceInfo } from "@argent/registry";
import { describeWebDriver, webDriverAndroidSource } from "../describe/platforms/webdriver";
import type { DescribeTreeData } from "../describe/contract";
import { requireWebDriverDevice } from "../../utils/webdriver/sessions";
import { adaptFullAndroidHierarchyToDescribeResult } from "./flow-android-tree";
import { adaptIosRunnerTreeForFlows } from "./flow-ios-tree";

/**
 * The flow tree of a WebDriver device: UiAutomator2 page source through the
 * Android full-hierarchy adapter, XCUITest page source through the physical
 * iPhone's runner adapter. Both sources have the shape those adapters read.
 */
export async function queryWebDriverFlowTree(device: DeviceInfo): Promise<DescribeTreeData> {
  const session = requireWebDriverDevice(device.id);
  if (session.os === "ios") {
    return adaptIosRunnerTreeForFlows(
      await describeWebDriver(session, { markKeyboard: true, unclamped: true })
    );
  }
  const { xml, width, height } = await webDriverAndroidSource(session);
  return {
    tree: adaptFullAndroidHierarchyToDescribeResult(xml, width, height),
    source: "uiautomator",
    screen: { width, height },
  };
}
