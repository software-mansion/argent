/**
 * xcodebuild's report of the free-profile cap, trimmed from a real log: the
 * installed apps follow the cap line inside `{( ... )}`, each with its team
 * prefix. In that run the own runner was com.argent.runner.t5dpz5ekad8, and
 * t5w6h93822s was a runner another team left on the phone.
 */
export function freeProfileCapLog(
  apps: readonly string[] = [
    "5DPZ5EKAD8.com.maciekstosio.ttiledgerapp",
    "2D63C2YCBH.org.reactjs.native.example.--PRODUCT-NAME-rfc1034identifier-oskar",
    "5W6H93822S.com.argent.runner.t5w6h93822s.uitests.xctrunner",
  ]
): string {
  return `Testing failed:
\tUnable to Install “ArgentRunnerUITests-Runner”
Recovery Suggestion: This device has reached the maximum number of installed apps using a free developer profile: {(
${apps.map((app) => `    "${app}"`).join(",\n")}
)}
User Info: {
    DVTErrorCreationDateKey = "2026-10-09 11:39:54 +0000";
    IDERunOperationFailingWorker = IDEInstallCoreDeviceWorker;
}
    ARGENT_RUNNER_APP_BUNDLE_ID=com.argent.runner.t5dpz5ekad8
** TEST FAILED **`;
}
