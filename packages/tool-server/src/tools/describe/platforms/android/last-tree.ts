import type { DescribeNode } from "../../contract";

const lastTrees = new Map<string, DescribeNode>();

export function rememberAndroidTree(serial: string, tree: DescribeNode): void {
  lastTrees.set(serial, tree);
}

/** The screen as Argent last read it. */
export function lastAndroidTree(serial: string): DescribeNode | undefined {
  return lastTrees.get(serial);
}
