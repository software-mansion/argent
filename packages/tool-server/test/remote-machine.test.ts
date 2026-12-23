import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry, ServiceState } from "@argent/registry";

// The suite-wide stub always answers `sim-remote`; resolve for real instead.
vi.unmock("../src/utils/argent-cloud-bin");

import { axServiceBlueprint } from "../src/blueprints/ax-service";
import {
  IOS_REMOTE_AUDIO_SESSION_NAMESPACE,
  iosRemoteAudioSessionBlueprint,
} from "../src/blueprints/ios-remote-audio-session";
import { nativeDevtoolsBlueprint } from "../src/blueprints/native-devtools";
import { remoteMachineBlueprint } from "../src/blueprints/remote-machine";
import { screenRecordingSessionBlueprint } from "../src/blueprints/screen-recording-session";
import { simulatorServerBlueprint } from "../src/blueprints/simulator-server";
import { forgetArgentCloudBin } from "../src/utils/argent-cloud-bin";

const REMOTE = "remote:0000AAAA-0000-0000-0000-000000000001";
const LOCAL = "0000AAAA-0000-0000-0000-000000000001";

// A stand-in client whose `watch-machine` exits as the real one does: once the
// login stops driving its machine, here when the `released` file appears.
describe.skipIf(process.platform === "win32")("an Argent Cloud simulator's services", () => {
  let dir: string;
  let envBin: string | undefined;
  let registry: Registry;

  const client = (watchMachine: string) => {
    const bin = join(dir, "argent-cloud");
    writeFileSync(bin, `#!/bin/sh\n${watchMachine}\n`);
    chmodSync(bin, 0o755);
  };
  const release = () => writeFileSync(join(dir, "released"), "");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "argent-machine-"));
    client(
      `echo watching\nwhile [ ! -e "${dir}/released" ]; do sleep 0.02; done\nrm "${dir}/released"`
    );
    // On PATH, an installed `argent-cloud` would be found first.
    envBin = process.env.ARGENT_DEV_CLOUD_BIN;
    process.env.ARGENT_DEV_CLOUD_BIN = join(dir, "argent-cloud");
    forgetArgentCloudBin();
    registry = new Registry();
    registry.registerBlueprint(remoteMachineBlueprint);
    registry.registerBlueprint(iosRemoteAudioSessionBlueprint);
  });

  afterEach(async () => {
    await registry.dispose();
    if (envBin === undefined) delete process.env.ARGENT_DEV_CLOUD_BIN;
    else process.env.ARGENT_DEV_CLOUD_BIN = envBin;
    forgetArgentCloudBin();
    rmSync(dir, { recursive: true, force: true });
  });

  it("start again once the login stops driving the machine", async () => {
    const urn = `${IOS_REMOTE_AUDIO_SESSION_NAMESPACE}:${REMOTE}`;
    const first = await registry.resolveService(urn);
    expect(await registry.resolveService(urn)).toBe(first);

    release();
    await vi.waitFor(() => expect(registry.getServiceState(urn)).toBe(ServiceState.IDLE));

    // The next lease can hand out the same UDID.
    expect(await registry.resolveService(urn)).not.toBe(first);
    expect(existsSync(join(dir, "released"))).toBe(false);
  });

  it("do not start when the client cannot watch the machine", async () => {
    client(`echo "error: unrecognized subcommand 'watch-machine'" >&2\nexit 2`);

    await expect(
      registry.resolveService(`${IOS_REMOTE_AUDIO_SESSION_NAMESPACE}:${REMOTE}`)
    ).rejects.toThrow(/unrecognized subcommand 'watch-machine'/);
  });

  it.each([
    ["native devtools", nativeDevtoolsBlueprint],
    ["the accessibility service", axServiceBlueprint],
    ["the simulator-server link", simulatorServerBlueprint],
    ["a screen recording", screenRecordingSessionBlueprint],
  ])("%s depends on the machine, and a local simulator's does not", (_name, blueprint) => {
    // The registry passes the URN's payload, the device id, as a string.
    const deps = (id: string) => blueprint.getDependencies!(id as never);
    expect(deps(REMOTE)).toEqual({ remoteMachine: remoteMachineBlueprint.getURN("") });
    expect(deps(LOCAL)).toEqual({});
  });
});
