import { Registry, type ToolDefinition } from "@argent/registry";
import { isFeatureEnabled } from "@argent/configuration-core";
import { simulatorServerBlueprint } from "../blueprints/simulator-server";
import { iosDeviceRunnerBlueprint } from "../blueprints/ios-device-runner";
import { nativeDevtoolsBlueprint } from "../blueprints/native-devtools";
import { androidDevtoolsBlueprint } from "../blueprints/android-devtools";
import { androidChromeCdpBlueprint } from "../blueprints/android-chrome-cdp";
import { axServiceBlueprint } from "../blueprints/ax-service";
import { chromiumCdpBlueprint } from "../blueprints/chromium-cdp";
import { chromiumJsRuntimeDebuggerBlueprint } from "../blueprints/chromium-js-runtime-debugger";
import { tvControlBlueprint } from "../blueprints/tv-control";
import { androidTvControlBlueprint } from "../blueprints/android-tv-control";
import { macosAppBlueprint } from "../blueprints/macos-app";
import { androidNetworkInspectorBlueprint } from "../blueprints/android-network-inspector";
import { androidNetworkShaperBlueprint } from "../blueprints/android-network-shaper";
import { nativeDevtoolsStatusTool } from "../tools/native-devtools/native-devtools-status";
import { createNativeNetworkLogsTool } from "../tools/native-devtools/native-network-logs";
import { nativeFindViewsTool } from "../tools/native-devtools/native-find-views";
import { nativeFullHierarchyTool } from "../tools/native-devtools/native-full-hierarchy";
import { nativeDescribeScreenTool } from "../tools/native-devtools/native-describe-screen";
import { nativeViewAtPointTool } from "../tools/native-devtools/native-view-at-point";
import { nativeUserInteractableViewAtPointTool } from "../tools/native-devtools/native-user-interactable-view-at-point";
import { jsRuntimeDebuggerBlueprint } from "../blueprints/js-runtime-debugger";
import { networkInspectorBlueprint } from "../blueprints/network-inspector";
import { reactProfilerSessionBlueprint } from "../blueprints/react-profiler-session";
import { createListDevicesTool } from "../tools/devices/list-devices";
import { releaseDeviceTool } from "../tools/devices/release-device";
import { createClaimDeviceTool } from "../tools/devices/claim-device";
import { createBootDeviceTool } from "../tools/devices/boot-device";
import { createShutdownDeviceTool } from "../tools/devices/shutdown-device";
import { createLaunchAppTool } from "../tools/launch-app";
import { createRestartAppTool } from "../tools/restart-app";
import { terminateAppTool } from "../tools/terminate-app";
import { listAppsTool } from "../tools/list-apps";
import { reinstallAppTool } from "../tools/reinstall-app";
import { uninstallAppTool } from "../tools/uninstall-app";
import { settingsPermissionsTool } from "../tools/settings-permissions";
import { systemSettingsTool } from "../tools/system-settings";
import { createOpenUrlTool } from "../tools/open-url";
import { createScreenshotTool } from "../tools/screenshot";
import { gestureTapTool } from "../tools/gesture-tap";
import { gestureSwipeTool } from "../tools/gesture-swipe";
import { gestureScrollTool } from "../tools/gesture-scroll";
import { gestureHoverTool } from "../tools/gesture-hover";
import { gestureDragTool } from "../tools/gesture-drag";
import { gestureCustomTool } from "../tools/gesture-custom";
import { gesturePinchTool } from "../tools/gesture-pinch";
import { gestureRotateTool } from "../tools/gesture-rotate";
import { buttonTool } from "../tools/button";
import { createKeyboardTool } from "../tools/keyboard";
import { createPasteTool } from "../tools/paste";
import { createClipboardTool } from "../tools/clipboard";
import { createRotateTool } from "../tools/rotate";
import { shakeTool } from "../tools/shake";
import { telephonyTool } from "../tools/telephony";
import { biometricsTool } from "../tools/biometrics";
import { clearAppDataTool } from "../tools/clear-app-data";
import { networkConditionsTool } from "../tools/network-conditions";
import { foldTool } from "../tools/fold";
import { createTvRemoteTool } from "../tools/tv-remote";
import { createRunSequenceTool } from "../tools/run-sequence";
import { debuggerConnectTool } from "../tools/debugger/debugger-connect";
import { createDebuggerStatusTool } from "../tools/debugger/debugger-status";
import { debuggerEvaluateTool } from "../tools/debugger/debugger-evaluate";
import { debuggerReloadMetroTool } from "../tools/debugger/debugger-reload-metro";
import { createDebuggerComponentTreeTool } from "../tools/debugger/debugger-component-tree";
import { debuggerInspectElementTool } from "../tools/debugger/debugger-inspect-element";
import { createDebuggerLogRegistryTool } from "../tools/debugger/debugger-log-registry";
import { networkLogsTool } from "../tools/network/network-logs";
import { networkRequestTool } from "../tools/network/network-request";
import { createNetworkCaptureStartTool } from "../tools/network/network-capture-start";
import { createNetworkCaptureStopTool } from "../tools/network/network-capture-stop";
import { createDeviceLogsStartTool } from "../tools/device-logs/device-logs-start";
import { createDeviceLogsTool } from "../tools/device-logs/device-logs";
import { createDeviceLogsStopTool } from "../tools/device-logs/device-logs-stop";
import { deviceLogCaptureBlueprint } from "../blueprints/device-log-capture";
import { createDescribeTool } from "../tools/describe";
import { createUiTreeTool } from "../tools/ui-tree";
import { createAlertTool } from "../tools/alert";
import { createForegroundAppTool } from "../tools/foreground-app";
import { createFillTool } from "../tools/fill";
import { createAwaitUiElementTool } from "../tools/await-ui-element";
import { createAwaitNetworkRequestTool } from "../tools/await-network-request";
import { createAwaitScreenIdleTool } from "../tools/await-screen-idle";
import { createReactProfilerStartTool } from "../tools/profiler/react/react-profiler-start";
import { createReactProfilerStopTool } from "../tools/profiler/react/react-profiler-stop";
import { createReactProfilerStatusTool } from "../tools/profiler/react/react-profiler-status";
import { reactProfilerAnalyzeTool } from "../tools/profiler/react/react-profiler-analyze";
import { reactProfilerComponentSourceTool } from "../tools/profiler/react/react-profiler-component-source";
import { reactProfilerCpuSummaryTool } from "../tools/profiler/react/react-profiler-cpu-summary";
import { reactProfilerRendersTool } from "../tools/profiler/react/react-profiler-renders";
import { reactProfilerFiberTreeTool } from "../tools/profiler/react/react-profiler-fiber-tree";
import { nativeProfilerStartTool } from "../tools/profiler/native-profiler/native-profiler-start";
import { nativeProfilerStopTool } from "../tools/profiler/native-profiler/native-profiler-stop";
import { nativeProfilerAnalyzeTool } from "../tools/profiler/native-profiler/native-profiler-analyze";
import { nativeProfilerLaunchAnalysisTool } from "../tools/profiler/native-profiler/native-profiler-launch-analysis";
import { nativeProfilerSessionBlueprint } from "../blueprints/native-profiler-session";
import { audioRecordingSessionBlueprint } from "../blueprints/audio-recording-session";
import { audioRecordStartTool } from "../tools/audio/recording/audio-record-start";
import { audioRecordStopTool } from "../tools/audio/recording/audio-record-stop";
import { createAudioInputTool } from "../tools/audio/audio-input";
import { screenRecordingSessionBlueprint } from "../blueprints/screen-recording-session";
import { iosAudioSessionBlueprint } from "../blueprints/ios-audio-session";
import { iosRemoteAudioSessionBlueprint } from "../blueprints/ios-remote-audio-session";
import { createScreenRecordingStartTool } from "../tools/screen-recording/screen-recording-start";
import { screenRecordingStopTool } from "../tools/screen-recording/screen-recording-stop";
import { profilerCpuQueryTool } from "../tools/profiler/query/profiler-cpu-query";
import { profilerCommitQueryTool } from "../tools/profiler/query/profiler-commit-query";
import { profilerStackQueryTool } from "../tools/profiler/query/profiler-stack-query";
import { profilerCombinedReportTool } from "../tools/profiler/combined/profiler-combined-report";
import { profilerLoadTool } from "../tools/profiler/query/profiler-load";
import { createStopSimulatorServerTool } from "../tools/simulator/stop-simulator-server";
import { createStopAllSimulatorServersTool } from "../tools/simulator/stop-all-simulator-servers";
import { stopMetroTool } from "../tools/simulator/stop-metro";
import { createFlowStartRecordingTool } from "../tools/flows/flow-start-recording";
import { createFlowAddStepTool } from "../tools/flows/flow-add-step";
import { createFlowTreeTool } from "../tools/flows/flow-tree-tool";
import { createFlowInsertEchoTool } from "../tools/flows/flow-insert-echo";
import { flowSetVarsTool } from "../tools/flows/flow-set-vars";
import { createFlowAddScriptTool } from "../tools/flows/flow-add-script";
import { flowFinishRecordingTool } from "../tools/flows/flow-finish-recording";
import { createRunFlowTool } from "../tools/flows/flow-run";
import { createCheckFlowTool } from "../tools/flows/flow-check";
import { flowReadPrerequisiteTool } from "../tools/flows/flow-read-prerequisite";
import { gatherWorkspaceDataTool } from "../tools/workspace/gather-workspace-data";
import { updateArgentTool } from "../tools/system/update-argent";
import { dismissUpdateTool } from "../tools/system/dismiss-update";
import { getSkillTool } from "../tools/system/get-skill";
import { createScreenshotDiffTool } from "../tools/screenshot-diff";
import { createProposeVariantTool } from "../tools/variants/propose-variant";
import { awaitUserSelectionTool } from "../tools/variants/await-user-selection";
import { chromiumTabsTool } from "../tools/chromium-tabs";
import { chromiumCookiesTool } from "../tools/chromium-cookies";
import { chromiumStorageTool } from "../tools/chromium-storage";
import { filePanelTool } from "../tools/file-panel";
import { menuBarTool } from "../tools/menu-bar";
import { axServiceRef, type AXServiceApi } from "../blueprints/ax-service";
import { resolveDevice } from "./device-info";
import { setLivePanelSourceProvider } from "./foldable";
import { setUiOrientationSourceProvider } from "./ios-ui-orientation";

export function createRegistry(): Registry {
  // Gates every dispatch path (flow-execute, flow-add-step, run-sequence), not
  // just the HTTP edge in http.ts. Re-read per invocation, so `argent
  // enable/disable <flag>` needs no tool-server restart.
  const registry = new Registry({ isFlagEnabled: (flag) => isFeatureEnabled(flag) });

  // The panel a foldable renders to is asked of the ax-service before every
  // touch and capture (`utils/foldable.ts`); that daemon is a service of this
  // registry, started on first use like a `describe` starts it.
  setLivePanelSourceProvider((udid) => {
    const ref = axServiceRef(resolveDevice(udid));
    return registry.resolveService<AXServiceApi>(ref.urn, ref.options);
  });
  // The same daemon names the interface orientation, which the tools turn
  // captures, frames and touches by on an iOS simulator (`utils/ios-ui-orientation.ts`).
  setUiOrientationSourceProvider((udid) => {
    const ref = axServiceRef(resolveDevice(udid));
    return registry.resolveService<AXServiceApi>(ref.urn, ref.options);
  });
  registry.registerBlueprint(simulatorServerBlueprint);
  registry.registerBlueprint(iosDeviceRunnerBlueprint);
  registry.registerBlueprint(jsRuntimeDebuggerBlueprint);
  registry.registerBlueprint(networkInspectorBlueprint);
  registry.registerBlueprint(deviceLogCaptureBlueprint);
  registry.registerBlueprint(reactProfilerSessionBlueprint);
  registry.registerBlueprint(nativeProfilerSessionBlueprint);
  registry.registerBlueprint(screenRecordingSessionBlueprint);
  registry.registerBlueprint(audioRecordingSessionBlueprint);
  registry.registerBlueprint(iosAudioSessionBlueprint);
  registry.registerBlueprint(iosRemoteAudioSessionBlueprint);
  registry.registerBlueprint(nativeDevtoolsBlueprint);
  registry.registerBlueprint(androidDevtoolsBlueprint);
  registry.registerBlueprint(androidChromeCdpBlueprint);
  registry.registerBlueprint(axServiceBlueprint);
  registry.registerBlueprint(chromiumCdpBlueprint);
  registry.registerBlueprint(chromiumJsRuntimeDebuggerBlueprint);
  registry.registerBlueprint(tvControlBlueprint);
  registry.registerBlueprint(androidTvControlBlueprint);
  registry.registerBlueprint(macosAppBlueprint);
  registry.registerBlueprint(androidNetworkInspectorBlueprint);
  registry.registerBlueprint(androidNetworkShaperBlueprint);

  registry.registerTool(createListDevicesTool(registry));
  registry.registerTool(releaseDeviceTool);
  registry.registerTool(createClaimDeviceTool(registry));
  registry.registerTool(createBootDeviceTool(registry));
  registry.registerTool(createShutdownDeviceTool(registry));
  registry.registerTool(createLaunchAppTool(registry));
  registry.registerTool(createRestartAppTool(registry));
  registry.registerTool(terminateAppTool);
  registry.registerTool(listAppsTool);
  registry.registerTool(reinstallAppTool);
  registry.registerTool(uninstallAppTool);
  registry.registerTool(settingsPermissionsTool);
  registry.registerTool(systemSettingsTool);
  registry.registerTool(createOpenUrlTool(registry));
  registry.registerTool(createScreenshotTool(registry));
  registry.registerTool(createScreenshotDiffTool(registry));
  registry.registerTool(createScreenRecordingStartTool(registry));
  registry.registerTool(screenRecordingStopTool);
  registry.registerTool(audioRecordStartTool);
  registry.registerTool(audioRecordStopTool);
  registry.registerTool(createAudioInputTool(registry));
  registry.registerTool(gestureTapTool);
  registry.registerTool(chromiumTabsTool);
  registry.registerTool(chromiumCookiesTool);
  registry.registerTool(chromiumStorageTool);
  registry.registerTool(gestureSwipeTool);
  registry.registerTool(gestureScrollTool);
  registry.registerTool(gestureHoverTool);
  registry.registerTool(gestureDragTool);
  registry.registerTool(gestureCustomTool);
  registry.registerTool(gesturePinchTool);
  registry.registerTool(gestureRotateTool);
  registry.registerTool(buttonTool);
  registry.registerTool(createKeyboardTool(registry));
  registry.registerTool(createPasteTool(registry));
  registry.registerTool(createClipboardTool(registry));
  registry.registerTool(filePanelTool);
  registry.registerTool(menuBarTool);
  registry.registerTool(createRotateTool(registry));
  registry.registerTool(shakeTool);
  registry.registerTool(telephonyTool);
  registry.registerTool(biometricsTool);
  registry.registerTool(clearAppDataTool);
  registry.registerTool(networkConditionsTool);
  registry.registerTool(foldTool);
  registry.registerTool(createTvRemoteTool(registry));
  registry.registerTool(createRunSequenceTool(registry));
  registry.registerTool(debuggerConnectTool);
  registry.registerTool(createDebuggerStatusTool(registry));
  registry.registerTool(debuggerEvaluateTool);
  registry.registerTool(debuggerReloadMetroTool);
  registry.registerTool(createDebuggerComponentTreeTool());
  registry.registerTool(debuggerInspectElementTool);
  registry.registerTool(createDebuggerLogRegistryTool(registry));
  registry.registerTool(networkLogsTool);
  registry.registerTool(networkRequestTool);
  registry.registerTool(createNetworkCaptureStartTool(registry));
  registry.registerTool(createNetworkCaptureStopTool(registry));
  registry.registerTool(createDeviceLogsStartTool(registry));
  registry.registerTool(createDeviceLogsTool(registry));
  registry.registerTool(createDeviceLogsStopTool(registry));
  registry.registerTool(createAwaitNetworkRequestTool(registry));
  registry.registerTool(createDescribeTool(registry));
  registry.registerTool(createUiTreeTool(registry));
  registry.registerTool(createAlertTool(registry));
  registry.registerTool(createForegroundAppTool(registry));
  registry.registerTool(createFillTool(registry));
  registry.registerTool(createAwaitUiElementTool(registry));
  registry.registerTool(createAwaitScreenIdleTool(registry));
  registry.registerTool(createReactProfilerStartTool(registry));
  registry.registerTool(createReactProfilerStopTool(registry));
  registry.registerTool(createReactProfilerStatusTool(registry));
  registry.registerTool(reactProfilerAnalyzeTool);
  registry.registerTool(reactProfilerComponentSourceTool);
  registry.registerTool(reactProfilerCpuSummaryTool);
  registry.registerTool(reactProfilerRendersTool);
  registry.registerTool(reactProfilerFiberTreeTool);
  registry.registerTool(nativeProfilerStartTool);
  registry.registerTool(nativeProfilerStopTool);
  registry.registerTool(nativeProfilerAnalyzeTool);
  registry.registerTool(nativeProfilerLaunchAnalysisTool);
  registry.registerTool(profilerCpuQueryTool);
  registry.registerTool(profilerCommitQueryTool);
  registry.registerTool(profilerStackQueryTool);
  registry.registerTool(profilerCombinedReportTool);
  registry.registerTool(profilerLoadTool);
  registry.registerTool(gatherWorkspaceDataTool);
  registry.registerTool(nativeDevtoolsStatusTool);
  registry.registerTool(createNativeNetworkLogsTool(registry));
  registry.registerTool(nativeFindViewsTool);
  registry.registerTool(nativeFullHierarchyTool);
  registry.registerTool(nativeDescribeScreenTool);
  registry.registerTool(nativeViewAtPointTool);
  registry.registerTool(nativeUserInteractableViewAtPointTool);

  registry.registerTool(createStopSimulatorServerTool(registry));
  registry.registerTool(createStopAllSimulatorServersTool(registry));
  registry.registerTool(stopMetroTool);

  registry.registerTool(createFlowStartRecordingTool(registry));
  registry.registerTool(createFlowAddStepTool(registry));
  registry.registerTool(createFlowTreeTool(registry));
  registry.registerTool(createFlowInsertEchoTool(registry));
  registry.registerTool(flowSetVarsTool);
  registry.registerTool(createFlowAddScriptTool(registry));
  registry.registerTool(flowFinishRecordingTool);
  registry.registerTool(flowReadPrerequisiteTool);
  registry.registerTool(createRunFlowTool(registry));
  registry.registerTool(createCheckFlowTool(registry));

  registry.registerTool(updateArgentTool);
  registry.registerTool(dismissUpdateTool);
  registry.registerTool(getSkillTool);

  // Argent Lens is macOS-only, so these are not registered off-darwin at all —
  // unknown there rather than hidden. On darwin their `featureFlag:
  // "argent-lens"` gates exposure in http.ts, re-checked per request.
  if (process.platform === "darwin") {
    for (const tool of createLensTools(registry)) registry.registerTool(tool);
  }

  return registry;
}

function createLensTools(registry: Registry): ToolDefinition<any, any>[] {
  return [createProposeVariantTool(registry), awaitUserSelectionTool];
}

/** Every tool argent can serve, keyed by id, including the Lens tools off macOS. */
export function listToolDefinitions(registry: Registry): Map<string, ToolDefinition<any, any>> {
  const definitions = new Map<string, ToolDefinition<any, any>>();
  for (const id of registry.getSnapshot().tools) definitions.set(id, registry.getTool(id)!);
  for (const tool of createLensTools(registry)) definitions.set(tool.id, tool);
  return definitions;
}
