/**
 * Tells use of an emulator from mere connection upkeep by reading the adb wire
 * protocol the adb server sends it, without changing a byte.
 *
 * Every adb client on this host, a tool, `adb` in a shell or Android Studio,
 * reaches the emulator through the adb server, which multiplexes them all
 * over one transport. Each message has a 24-byte header: the command, two
 * arguments, the payload's length and checksum, and the command's complement.
 * A new stream (`OPEN`) or data the host sends on one (`WRTE`) is use.
 * Acknowledgements (`OKAY`) and closes (`CLSE`) are not: the host sends them
 * for every message of a stream the emulator sends on its own, such as the
 * screen or logcat. The handshake (`CNXN`, `AUTH`) is not either.
 *
 * A transport that switches to TLS (`STLS`), or bytes that are not adb, can
 * not be read; from then on the meter reports nothing for that connection,
 * and tool calls alone keep the lease.
 */

const HEADER_BYTES = 24;
const MAX_PAYLOAD_BYTES = 1024 * 1024;

function command(name: string): number {
  return Buffer.from(name, "latin1").readUInt32LE(0);
}

const A_OPEN = command("OPEN");
const A_WRTE = command("WRTE");
const A_STLS = command("STLS");
const KNOWN = new Set(
  ["CNXN", "AUTH", "OPEN", "OKAY", "CLSE", "WRTE", "STLS", "SYNC"].map(command)
);

export class AdbUseMeter {
  private header = Buffer.alloc(0);
  private skip = 0;
  private lost = false;

  constructor(private readonly onUse: () => void) {}

  push(chunk: Buffer): void {
    let offset = 0;
    while (!this.lost && offset < chunk.length) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, chunk.length - offset);
        this.skip -= n;
        offset += n;
        continue;
      }
      const need = HEADER_BYTES - this.header.length;
      const take = chunk.subarray(offset, offset + need);
      this.header = this.header.length ? Buffer.concat([this.header, take]) : Buffer.from(take);
      offset += take.length;
      if (this.header.length < HEADER_BYTES) return;
      this.read(this.header);
      this.header = Buffer.alloc(0);
    }
  }

  private read(header: Buffer): void {
    const cmd = header.readUInt32LE(0);
    const length = header.readUInt32LE(12);
    const magic = header.readUInt32LE(20);
    if (!KNOWN.has(cmd) || (cmd ^ 0xffffffff) >>> 0 !== magic || length > MAX_PAYLOAD_BYTES) {
      this.lost = true;
      return;
    }
    if (cmd === A_STLS) {
      this.lost = true;
      return;
    }
    if (cmd === A_OPEN || cmd === A_WRTE) this.onUse();
    this.skip = length;
  }
}
