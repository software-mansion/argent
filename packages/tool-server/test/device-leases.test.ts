import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceClaims, deviceInUseMessage } from "../src/utils/device-claims";

const EMU = "emulator-5554";
const OTHER_EMU = "emulator-5556";
const noBoot = async () => null;

interface Server {
  claims: DeviceClaims;
  freeing: string[];
  freed: string[];
  advance: (ms: number) => void;
}

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.claims.stopSharing();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function leaseDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-"));
  dirs.push(dir);
  return dir;
}

function server(dir: string, freeMs = 0): Server {
  let time = 0;
  const freeing: string[] = [];
  const freed: string[] = [];
  const claims = new DeviceClaims(1_000, () => time, noBoot);
  claims.shareAcrossServers(dir, async (device) => {
    freeing.push(device);
    await new Promise((resolve) => setTimeout(resolve, freeMs));
    freed.push(device);
  });
  const created = { claims, freeing, freed, advance: (ms: number) => (time += ms) };
  servers.push(created);
  return created;
}

async function claimAndEnd(target: Server, session: string, devices = [EMU]): Promise<boolean> {
  const claim = await target.claims.claim(session, devices);
  if (claim.ok) claim.done(true);
  return claim.ok;
}

/** Leaves a socket file that nothing listens on, as a killed tool-server does. */
async function deadEntry(dir: string, pid: number | "self"): Promise<string> {
  const script = `
    const net = require("net");
    const pid = ${pid === "self" ? "process.pid" : pid};
    const file = require("path").join(${JSON.stringify(dir)}, pid + "-00000000.sock");
    net.createServer().listen(file, () => console.log(file));
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const file = await new Promise<string>((resolve) =>
    child.stdout.once("data", (data: Buffer) => resolve(data.toString().trim()))
  );
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  return file;
}

/** Sends a take as another tool-server with the lowest nonce does, and reads the first answer. */
async function sendTake(
  entry: string,
  take: { device: string; sentAt?: number; live?: boolean }
): Promise<unknown> {
  const socket = net.connect(entry);
  socket.write(
    `${JSON.stringify({ v: 1, op: "take", nonce: "0", live: false, sentAt: Date.now(), ...take })}\n`
  );
  const lines = readline.createInterface({ input: socket });
  const answer = await new Promise<string>((resolve) => lines.once("line", resolve));
  socket.destroy();
  return JSON.parse(answer);
}

describe("device claims across tool-servers", () => {
  it("refuses another tool-server while a claim is live and says when it ends", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(400);

    const refused = await b.claims.claim("b", [EMU]);
    expect(refused).toMatchObject({ ok: false, device: EMU, hold: { until: "idle", inMs: 600 } });
    expect(deviceInUseMessage(EMU, "b", !refused.ok ? refused.hold : undefined)).toContain(
      "Its claim ends in 1 s."
    );
    expect(await b.claims.ownerOf(EMU, "b")).toBe("another session");
    expect(a.freed).toEqual([]);
  });

  it("refuses another tool-server for the whole window of a held claim and says when it ends", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.claims.holdUntilRelease("a", EMU);
    a.advance(90_000);

    const refused = await b.claims.claim("b", [EMU]);
    expect(refused).toMatchObject({
      ok: false,
      hold: { until: "idle", inMs: 58.5 * 60_000, untilRelease: true },
    });
    expect(deviceInUseMessage(EMU, "b", !refused.ok ? refused.hold : undefined)).toContain(
      "until that session calls release-device or leaves the device idle for 59 min more."
    );
    a.claims.release("a", EMU, { keepHeld: true });
    expect(await claimAndEnd(b, "b")).toBe(false);
    expect(a.freed).toEqual([]);
  });

  it("gives a device to a waiting claim of another tool-server once the holder releases it", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.claims.holdUntilRelease("a", EMU);
    let settled = false;
    const waiting = b.claims.claimWithin("b", [EMU], 10_000).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(settled).toBe(false);

    a.claims.release("a", EMU);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(settled).toBe(false);
    b.advance(5_000);
    expect(await waiting).toMatchObject({ ok: true });
    expect(a.freed).toEqual([EMU]);
  });

  it("tells another tool-server a held claim lasts at least the held window during a long call", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    const claim = await a.claims.claim("a", [EMU]);
    expect(claim.ok).toBe(true);
    a.claims.holdUntilRelease("a", EMU);
    a.advance(61 * 60_000);

    expect(await b.claims.claim("b", [EMU])).toMatchObject({
      ok: false,
      hold: { until: "idle", inMs: 60 * 60_000, untilRelease: true },
    });
  });

  it("asks another tool-server once more right before a waiting claim runs out", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.claims.holdUntilRelease("a", EMU);
    const waiting = b.claims.claimWithin("b", [EMU], 3_000);
    await new Promise((resolve) => setTimeout(resolve, 100));

    a.claims.release("a", EMU);
    b.advance(2_600);
    expect(await waiting).toMatchObject({ ok: true });
  });

  it("hands an idle device over after the holder stopped its services", async () => {
    const dir = leaseDir();
    const a = server(dir, 50);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);

    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
    expect(await claimAndEnd(a, "a")).toBe(false);
  });

  it("tells the next call that reads captured data that the device was handed over", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);
    expect(await claimAndEnd(b, "b")).toBe(true);

    expect(a.claims.handOverNote("describe", [EMU])).toBeUndefined();
    expect(a.claims.handOverNote("view-network-logs", [EMU])).toContain(
      `took device ${EMU} at 1970-01-01T00:00:01.001Z`
    );
    expect(a.claims.handOverNote("view-network-logs", [EMU])).toBeUndefined();
    expect(b.claims.handOverNote("view-network-logs", [EMU])).toBeUndefined();
  });

  it("keeps a device while a call without a session runs on it", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);
    const endCall = await a.claims.callWithoutSession([EMU]);

    expect(await b.claims.claim("b", [EMU])).toMatchObject({ ok: false, hold: { until: "call" } });
    expect(a.freed).toEqual([]);
    endCall();
    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
  });

  it("keeps a device while a call without a session runs on a tool-server that took none", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    const endCall = await a.claims.callWithoutSession([EMU]);

    expect(await b.claims.claim("b", [EMU])).toMatchObject({ ok: false, hold: { until: "call" } });
    endCall();
    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
  });

  it("stops the services of an ended call without a session before another tool-server takes the device", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    (await a.claims.callWithoutSession([EMU]))();

    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
  });

  it("stops the services of a call without a session on a device it handed over", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);
    expect(await claimAndEnd(b, "b")).toBe(true);
    b.advance(1_001);
    (await a.claims.callWithoutSession([EMU]))();

    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU, EMU]);
  });

  it("keeps a device for a call without a session that starts while it stops its services", async () => {
    const dir = leaseDir();
    const a = server(dir, 200);
    const b = server(dir);
    (await a.claims.callWithoutSession([EMU]))();

    const taken = b.claims.claim("b", [EMU]);
    await vi.waitFor(() => expect(a.freeing).toEqual([EMU]));
    const endCall = await a.claims.callWithoutSession([EMU]);
    expect(await taken).toMatchObject({ ok: false, hold: { until: "call" } });
    endCall();
    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU, EMU]);
  });

  it("refuses a take it would yield to while a call without a session runs on the device", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(path.join(dir, "1-ffffffff.sock"), resolve));
    try {
      const taken = a.claims.claim("a", [EMU]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const endCall = await a.claims.callWithoutSession([EMU]);
      const entry = fs.readdirSync(dir).find((name) => name.startsWith(`${process.pid}-`))!;
      const answer = await sendTake(path.join(dir, entry), { device: EMU, live: true });
      expect(answer).toEqual({ held: true, hold: { until: "call" } });
      expect(a.freed).toEqual([]);
      endCall();
      await taken;
    } finally {
      silent.close();
    }
  }, 10_000);

  it("stops the services of a call without a session when the holder's session claims the device during its own such call", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);
    (await b.claims.callWithoutSession([EMU]))();

    const endCall = await a.claims.callWithoutSession([EMU]);
    expect(await claimAndEnd(a, "a")).toBe(true);
    endCall();
    expect(b.freed).toEqual([EMU]);
  });

  it("keeps a device for its earlier holder when both take it at once", async () => {
    for (let round = 0; round < 10; round++) {
      const dir = leaseDir();
      const a = server(dir);
      const b = server(dir);
      expect(await claimAndEnd(a, "a")).toBe(true);
      expect(await claimAndEnd(b, "b", [OTHER_EMU])).toBe(true);
      a.advance(1_001);

      const [ra, rb] = await Promise.all([a.claims.claim("a", [EMU]), b.claims.claim("b", [EMU])]);
      expect(ra.ok).toBe(true);
      expect(rb.ok).toBe(false);
      expect(a.freed).toEqual([]);
    }
  });

  it("keeps a device while a call without a session runs on it next to a claim of another", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a", [OTHER_EMU])).toBe(true);
    const endCall = await a.claims.callWithoutSession([EMU]);

    expect(await b.claims.claim("b", [EMU])).toMatchObject({ ok: false, hold: { until: "call" } });
    endCall();
  });

  it("keeps a device another tool-server took earlier while a call without a session runs on it", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(b, "b")).toBe(true);
    b.claims.release("b");
    const endCall = await a.claims.callWithoutSession([EMU]);

    expect(await b.claims.claim("b2", [EMU])).toMatchObject({ ok: false, hold: { until: "call" } });
    expect(await b.claims.ownerOf(EMU, "b2")).toBe("another session");
    expect(b.freed).toEqual([]);
    endCall();
    expect(await claimAndEnd(b, "b2")).toBe(true);
    expect(b.freed).toEqual([]);
  });

  it("admits one of two sessions that claim a device at once", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(b, "b")).toBe(true);
    b.claims.release("b");

    const claims = await Promise.all([a.claims.claim("x", [EMU]), a.claims.claim("y", [EMU])]);
    expect(claims.filter((claim) => claim.ok)).toHaveLength(1);
  });

  it("hands no device over for a call on several devices when a call without a session runs on one", async () => {
    const dir = leaseDir();
    const idle = server(dir);
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(idle, "idle")).toBe(true);
    idle.advance(1_001);
    expect(await claimAndEnd(b, "b", [OTHER_EMU])).toBe(true);
    b.claims.release("b");
    const endCall = await a.claims.callWithoutSession([OTHER_EMU]);

    expect(await b.claims.claim("b2", [EMU, OTHER_EMU])).toMatchObject({
      ok: false,
      device: OTHER_EMU,
    });
    expect(idle.freed).toEqual([]);
    endCall();
  });

  it("says a capture holds the device while a call runs", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    const start = await a.claims.claim("a", [EMU], "network-capture-start");
    if (start.ok) start.done(true, {});
    const call = await a.claims.claim("a", [EMU]);

    expect(await b.claims.claim("b", [EMU])).toMatchObject({
      ok: false,
      hold: { until: "capture" },
    });
    if (call.ok) call.done(true);
  });

  it("gives a device to exactly one of several tool-servers that take it at once", async () => {
    for (let round = 0; round < 20; round++) {
      const dir = leaseDir();
      const contenders = [server(dir), server(dir), server(dir)];
      const results = await Promise.all(contenders.map((each, i) => claimAndEnd(each, `s${i}`)));
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it("gives a device to one of two calls when one also takes an earlier device", async () => {
    for (let round = 0; round < 8; round++) {
      const dir = leaseDir();
      const holders = [server(dir, 100), server(dir, 200)];
      for (const [i, holder] of holders.entries()) {
        expect(await claimAndEnd(holder, `h${i}`, [[EMU], [OTHER_EMU]][i])).toBe(true);
        holder.advance(1_001);
      }
      const a = server(dir);
      const b = server(dir);
      const both = claimAndEnd(a, "a", [EMU, OTHER_EMU]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const results = await Promise.all([both, claimAndEnd(b, "b", [OTHER_EMU])]);
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it("hands no device over for a call that another tool-server refuses", async () => {
    const dir = leaseDir();
    const idle = server(dir);
    const busy = server(dir);
    const c = server(dir);
    expect(await claimAndEnd(idle, "idle")).toBe(true);
    idle.advance(1_001);
    const live = await busy.claims.claim("busy", [OTHER_EMU]);
    expect(live.ok).toBe(true);

    const refused = await c.claims.claim("c", [EMU, OTHER_EMU]);
    expect(refused).toMatchObject({ ok: false, device: OTHER_EMU });
    expect(idle.freed).toEqual([]);
    if (live.ok) live.done(true);
  });

  it("hands no device over for a call that another session of its own tool-server refuses", async () => {
    const dir = leaseDir();
    const idle = server(dir);
    const c = server(dir);
    expect(await claimAndEnd(idle, "idle")).toBe(true);
    idle.advance(1_001);
    expect(await claimAndEnd(c, "live", [OTHER_EMU])).toBe(true);

    const refused = await c.claims.claim("c", [EMU, OTHER_EMU]);
    expect(refused).toMatchObject({ ok: false, device: OTHER_EMU });
    expect(idle.freed).toEqual([]);
  });

  it("stops its services on a device it held before the folder was removed", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(await claimAndEnd(a, "a", [OTHER_EMU])).toBe(true);
    a.advance(1_001);

    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
  });

  it("makes the holder's own call during a hand-over wait for it", async () => {
    const dir = leaseDir();
    const a = server(dir, 200);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);

    const taking = claimAndEnd(b, "b");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const results = await Promise.all([taking, claimAndEnd(a, "a")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(a.freed).toEqual([EMU]);
  });

  it("keeps a device whose claim is still taking the call's other devices", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    const c = server(dir, 200);
    const claimC = await c.claims.claim("c", [OTHER_EMU]);
    if (claimC.ok) claimC.done(true);
    c.advance(1_001);

    const taking = b.claims.claim("b", [EMU, OTHER_EMU]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await claimAndEnd(a, "a")).toBe(false);
    expect((await taking).ok).toBe(true);
  });

  it("answers a peek at an idle device without handing it over", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    a.advance(1_001);

    expect(await b.claims.ownerOf(EMU, "b")).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.freed).toEqual([]);
    expect(await claimAndEnd(b, "b")).toBe(true);
    expect(a.freed).toEqual([EMU]);
  });

  it("is seen again after a temp cleaner removed the folder", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    const first = await a.claims.claim("a", [EMU]);
    fs.rmSync(dir, { recursive: true, force: true });

    expect(await claimAndEnd(a, "a")).toBe(true);
    expect(await claimAndEnd(b, "b")).toBe(false);
    if (first.ok) first.done(true);
  });

  it("keeps a live claim on one device when a call to another listens again", async () => {
    const dir = leaseDir();
    const a = server(dir);
    const b = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });

    const other = await a.claims.claim("a", [OTHER_EMU]);
    if (other.ok) other.done(true);
    expect(await claimAndEnd(b, "b")).toBe(false);
    expect(a.freed).toEqual([]);
  });

  it("keeps a device in use while it takes it again after the folder was removed", async () => {
    for (let round = 0; round < 10; round++) {
      const dir = leaseDir();
      const a = server(dir);
      const b = server(dir);
      const inFlight = await a.claims.claim("a", [EMU]);
      fs.rmSync(dir, { recursive: true, force: true });

      const [again, other] = await Promise.all([
        a.claims.claim("a", [EMU]),
        b.claims.claim("b", [EMU]),
      ]);
      expect([again.ok, other.ok]).toEqual([true, false]);
      if (inFlight.ok) inFlight.done(true);
      if (again.ok) again.done(true);
    }
  });

  it("stops its services on a device it yields after the folder was removed", async () => {
    for (let round = 0; round < 10; round++) {
      const dir = leaseDir();
      const a = server(dir);
      const b = server(dir);
      expect(await claimAndEnd(a, "a")).toBe(true);
      a.advance(1_001);
      fs.rmSync(dir, { recursive: true, force: true });

      const results = await Promise.all([claimAndEnd(a, "a"), claimAndEnd(b, "b")]);
      expect(results.filter(Boolean)).toHaveLength(1);
      if (results[1]) expect(a.freed).toEqual([EMU]);
    }
  });

  it("removes the entry of a killed tool-server", async () => {
    const dir = leaseDir();
    const file = await deadEntry(dir, "self");
    expect(await claimAndEnd(server(dir), "b")).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("takes a device past an entry that refuses while its process lives, and keeps the entry", async () => {
    const dir = leaseDir();
    const file = await deadEntry(dir, process.pid);
    expect(await claimAndEnd(server(dir), "b")).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("takes a device past a tool-server that accepts but does not answer", async () => {
    const dir = leaseDir();
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) =>
      silent.listen(path.join(dir, `${process.pid}-00000000.sock`), resolve)
    );
    try {
      expect(await claimAndEnd(server(dir), "b")).toBe(true);
    } finally {
      silent.close();
    }
  }, 10_000);

  it("asks again after it answered a take too late, as a stalled tool-server does", async () => {
    const dir = leaseDir();
    const a = server(dir);
    expect(await claimAndEnd(a, "a")).toBe(true);
    const entry = path.join(dir, fs.readdirSync(dir)[0]!);
    const b = server(dir);
    fs.renameSync(entry, `${entry}.away`);
    expect(await claimAndEnd(b, "b")).toBe(true);
    fs.renameSync(`${entry}.away`, entry);

    await sendTake(entry, { device: EMU, sentAt: Date.now() - 5_000 });

    expect(await a.claims.claim("a", [EMU])).toMatchObject({ ok: false, device: EMU });
  });

  it("removes an entry whose pid now names a process that started after it", async () => {
    const dir = leaseDir();
    const sleeper = spawn("sleep", ["30"]);
    try {
      const file = await deadEntry(dir, sleeper.pid!);
      const hourAgo = new Date(Date.now() - 3_600_000);
      fs.utimesSync(file, hourAgo, hourAgo);
      expect(await claimAndEnd(server(dir), "b")).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      sleeper.kill();
    }
  });
});
