import { describe, expect, it, vi } from "vitest";
import { rememberDeviceAlias, forgetDeviceAlias } from "../src/utils/debugger/device-alias";
import { cloudCallTargets, startCloudCall } from "../src/utils/cloud-android/activity";
import { noteCloudAndroidCall } from "../src/utils/cloud-android/leases";
import { AdbUseMeter } from "../src/utils/cloud-android/adb-use";
vi.mock("../src/utils/cloud-android/leases", () => ({
  noteCloudAndroidCall: vi.fn(() => vi.fn()),
}));

const held = (tool: string, args: Record<string, unknown>) => {
  vi.mocked(noteCloudAndroidCall).mockClear();
  startCloudCall(tool, cloudCallTargets(tool, args), args)();
  return vi.mocked(noteCloudAndroidCall).mock.calls.map(([id]) => id);
};

/** One adb message as the adb server writes it: header, then payload. */
function message(name: string, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(24);
  const cmd = Buffer.from(name, "latin1").readUInt32LE(0);
  header.writeUInt32LE(cmd, 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(2, 8);
  header.writeUInt32LE(payload.length, 12);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE((cmd ^ 0xffffffff) >>> 0, 20);
  return Buffer.concat([header, payload]);
}

describe("cloud lease activity", () => {
  it("holds only the devices a call names, until it finishes", () => {
    const finish = startCloudCall("describe", ["leased"]);
    expect(noteCloudAndroidCall).toHaveBeenLastCalledWith("leased");
    const release = vi.mocked(noteCloudAndroidCall).mock.results.at(-1)!.value;
    expect(release).not.toHaveBeenCalled();
    finish();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["e2e-execute", { name: "checkout" }],
    ["e2e-execute", { name: "checkout", platform: "ios" }],
    ["debugger-status", { port: 8081 }],
    ["react-profiler-start", { port: 8081 }],
    ["await_user_selection", {}],
    ["e2e-add-step", { command: "describe", args: "{}" }],
  ])("holds nothing for a %s that names no device", (tool, args) => {
    expect(held(tool, args)).toEqual([]);
  });

  it("resolves the debugger connection’s device id back to the leased serial", () => {
    rememberDeviceAlias("metro-id", "leased");
    try {
      expect(cloudCallTargets("debugger-status", { device_id: "metro-id" })).toEqual(["leased"]);
    } finally {
      forgetDeviceAlias("metro-id");
    }
  });

  it("keeps the explicit targets of recorded steps, including all devices", () => {
    expect(
      cloudCallTargets("e2e-add-step", { args: JSON.stringify({ devices: ["other", "leased"] }) })
    ).toEqual(["other", "leased"]);
  });
});

describe("adb traffic as use", () => {
  it("counts a new stream or data the host sends, not acknowledgements or the handshake", () => {
    const onUse = vi.fn();
    const meter = new AdbUseMeter(onUse);

    meter.push(message("CNXN", Buffer.from("host::\0")));
    meter.push(message("OKAY"));
    meter.push(message("CLSE"));
    expect(onUse).not.toHaveBeenCalled();
    meter.push(message("OPEN", Buffer.from("shell:getprop\0")));
    expect(onUse).toHaveBeenCalledTimes(1);
    meter.push(message("WRTE", Buffer.from("input")));
    expect(onUse).toHaveBeenCalledTimes(2);
  });

  it("follows messages split across and joined within chunks", () => {
    const onUse = vi.fn();
    const meter = new AdbUseMeter(onUse);
    const stream = Buffer.concat([
      message("OKAY"),
      message("OPEN", Buffer.from("sync:\0")),
      message("OKAY"),
      message("WRTE", Buffer.alloc(300, 1)),
    ]);

    for (let i = 0; i < stream.length; i += 7) meter.push(stream.subarray(i, i + 7));

    expect(onUse).toHaveBeenCalledTimes(2);
  });

  it("stops reading once the transport switches to TLS or is not adb", () => {
    const tls = vi.fn();
    const meter = new AdbUseMeter(tls);
    meter.push(message("STLS"));
    meter.push(message("OPEN", Buffer.from("shell:\0")));
    expect(tls).not.toHaveBeenCalled();

    const garbage = vi.fn();
    const lost = new AdbUseMeter(garbage);
    lost.push(Buffer.alloc(48, 0x41));
    lost.push(message("OPEN", Buffer.from("shell:\0")));
    expect(garbage).not.toHaveBeenCalled();
  });
});
