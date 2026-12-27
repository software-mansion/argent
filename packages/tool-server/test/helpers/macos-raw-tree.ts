import type { DescribeNode } from "../../src/tools/describe/contract";

const LINE = /^( *)(AX\w+)(.*?)(?: \[([^\]]*)\])? \(([\d.,-]+)\)$/;
const FIELDS = / (?:(value|id|hint)=)?"((?:[^"\\]|\\.)*)"/g;
const FIELD_KEYS = { value: "value", id: "identifier", hint: "hint" } as const;

function parseFlags(text: string | undefined): Partial<DescribeNode> {
  const flags: Record<string, unknown> = {};
  for (const flag of text?.split(",") ?? []) {
    const [name, count] = flag.split("=");
    flags[name!] = count === undefined ? true : Number(count);
  }
  // A checked control prints only `checked`.
  if (flags.checked) flags.checkable = true;
  return flags;
}

function parseLine(line: string): { depth: number; node: DescribeNode } | undefined {
  const [, indent, role, fields, flags, frame] = LINE.exec(line) ?? [];
  if (!role) return undefined;
  const [x, y, width, height] = frame!.split(",").map(Number) as [number, number, number, number];
  const node: DescribeNode = {
    role,
    frame: { x, y, width, height },
    children: [],
    ...parseFlags(flags),
  };
  for (const [, key, text] of fields!.matchAll(FIELDS)) {
    const field = key ? FIELD_KEYS[key as keyof typeof FIELD_KEYS] : "label";
    node[field] = JSON.parse(`"${text}"`) as string;
  }
  return { depth: indent!.length, node };
}

/** The tree behind the text that `describe` with `raw: true` prints for a Mac app. */
export function parseRawTree(text: string): DescribeNode {
  const root: DescribeNode = {
    role: "AXApplication",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [],
  };
  const open: { depth: number; node: DescribeNode }[] = [{ depth: 0, node: root }];
  for (const line of text.split("\n")) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    while (open.at(-1)!.depth >= parsed.depth && open.length > 1) open.pop();
    open.at(-1)!.node.children.push(parsed.node);
    open.push(parsed);
  }
  return root;
}
