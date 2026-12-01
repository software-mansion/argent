import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { networkInterfaces } from "node:os";
import * as path from "node:path";
import { argentHomeDir, canonicalPath, resolveHomeDir } from "@argent/configuration-core";

/** Response header naming the Argent home a tool-server runs under, as an opaque id. */
export const ARGENT_HOME_HEADER = "x-argent-home";

/** Canonical spelling of `dir`, also when it does not exist yet. */
function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  if (fs.existsSync(resolved) || parent === resolved) return canonicalPath(resolved);
  return path.join(canonicalDir(parent), path.basename(resolved));
}

export function argentHomeId(dir: string = argentHomeDir()): string {
  return createHash("sha256").update(canonicalDir(dir)).digest("hex").slice(0, 12);
}

/** Older tool-servers send no header and always run under `~/.argent`. */
export function peerArgentHomeId(header: string | string[] | undefined): string {
  if (typeof header === "string" && header) return header;
  return argentHomeId(path.join(resolveHomeDir(), ".argent"));
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// A client on this machine may reach one of its addresses from another one:
// Linux sends to a secondary IPv4 address from the primary. A client on another
// machine can't use one of our addresses as its source, because our replies to
// that address stay on this machine and its TCP handshake never completes.
// Link-local IPv6 addresses, the ones the OS gives a scope id, are left out: one
// is unique only on its own link, so a neighbor on another interface may have
// the same address as ours.
function isOwnAddress(address: string): boolean {
  // A dual-stack bind reports an IPv4 peer as "::ffff:192.168.1.5".
  const ip = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return Object.values(networkInterfaces()).some((list) =>
    list?.some((a) => (a.family === "IPv4" || a.scopeid === 0) && a.address === ip)
  );
}

/**
 * Whether the peer is on this machine: its address is loopback, the address it
 * connected to, or another address this machine owns. Decides who gets the
 * `x-argent-home` header and who may use /preview and the Chromium WebSocket
 * without a token (checkTokenExemptAccess in http.ts).
 */
export function isLocalConnection(socket: {
  remoteAddress?: string;
  localAddress?: string;
}): boolean {
  const remote = socket.remoteAddress;
  if (remote === undefined) return false;
  return LOOPBACK_ADDRESSES.has(remote) || remote === socket.localAddress || isOwnAddress(remote);
}
