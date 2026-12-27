import { createHash } from "node:crypto";
import { focusedLean, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import type { MacApp } from "./screen";

/**
 * Where a press would send or buy something, to compare it with an earlier one. A part is missing
 * when nothing tells it. All but the app are hashes, as they can end up in a trace.
 */
export interface Place {
  /** The bundle id. */
  app: string;
  /** The address of the page or frame around the control, without its fragment. */
  page?: string;
  /** Another one once that page was loaded anew, also at the same address. */
  document?: string;
  window?: string;
}

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function holds(window: LeanNode, handle: number): boolean {
  let isInside = false;
  walkLean([window], (node) => {
    if (node.handle === handle) isInside = true;
  });
  return isInside;
}

async function addressOf({ api }: MacApp, page: number): Promise<string | undefined> {
  const reply = await api
    .call<{ address?: string | null }>("Element.address", { element: page })
    .catch(() => undefined);
  return reply?.address?.replace(/#.*$/s, "") || undefined;
}

/** `pressed` is the control, or for a key what has the keyboard. */
export async function placeOf(app: MacApp, pressed = focusedLean(app.seen ?? [])): Promise<Place> {
  const { bundleId } = app.api;
  const { page, handle } = pressed ?? {};
  const window = app.seen?.find((root) => handle !== undefined && holds(root, handle));
  const address = page === undefined ? undefined : await addressOf(app, page);
  const numbered = (kind: string, number?: number) =>
    number === undefined ? undefined : hashOf(`${bundleId} ${kind} ${number}`);
  return {
    app: bundleId,
    page: address && hashOf(address),
    document: numbered("document", page),
    window: numbered("window", window?.handle),
  };
}
