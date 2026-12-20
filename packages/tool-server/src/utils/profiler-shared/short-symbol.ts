import { demangleSymbol } from "./demangle";

export function shortSymbolName(name: string): string {
  const demangled = demangleSymbol(name);
  if (demangled.startsWith("_Z")) return mangledScope(demangled) ?? demangled;
  const objc = demangled.startsWith("-[") || demangled.startsWith("+[");
  if (!demangled.includes(objc ? "]::" : "::")) return demangled;
  return shortCppName(demangled) ?? demangled;
}

interface Group {
  open: string;
  inner: Piece[];
}
type Piece = string | Group;

const CLOSERS: Record<string, string> = { "<": ">", "(": ")", "{": "}", "[": "]" };
const QUALIFIER = /^\s*(?:const\b|volatile\b|noexcept\b|&&?)/;
const MAX_TEMPLATE_ARGS = 40;
const MAX_FIRST_TEMPLATE_ARG = 60;

function shortCppName(name: string): string | null {
  const cleaned = name
    .replace(/std::__1::/g, "std::")
    .replace(/\[abi:[^\]]*\]/g, "")
    .replace(/ \(\.[\w.]+\)$/, "");
  const parsed = parsePieces(cleaned, 0, null);
  if (!parsed) return null;
  const pieces = parsed.pieces;
  const params = parameterListIndex(pieces);
  const nameEnd = params === -1 ? pieces.length : params;
  const { kept, start } = dropReturnType(pieces.slice(0, nameEnd));
  const short = kept + renderPieces(start).replace(/ (?:const|volatile)\b/g, "");
  return short.trim() || null;
}

function parsePieces(
  s: string,
  from: number,
  closer: string | null
): { pieces: Piece[]; end: number } | null {
  const pieces: Piece[] = [];
  let text = "";
  let i = from;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === closer) return { pieces: flush(pieces, text), end: i };
    const operator = operatorAt(s, i);
    if (operator) {
      text += operator;
      i += operator.length;
      continue;
    }
    if (ch === "-" && s[i + 1] === ">") {
      text += "->";
      i += 2;
      continue;
    }
    const groupCloser = CLOSERS[ch];
    if (groupCloser) {
      const inner = parsePieces(s, i + 1, groupCloser);
      if (!inner) return null;
      flush(pieces, text);
      text = "";
      pieces.push({ open: ch, inner: inner.pieces });
      i = inner.end + 1;
      continue;
    }
    text += ch;
    i++;
  }
  return closer === null ? { pieces: flush(pieces, text), end: i } : null;
}

function flush(pieces: Piece[], text: string): Piece[] {
  if (text) pieces.push(text);
  return pieces;
}

function operatorAt(s: string, i: number): string | null {
  if (!s.startsWith("operator", i) || /\w/.test(s[i - 1] ?? "")) return null;
  const rest = s.slice(i + "operator".length);
  const symbol = /^(?:\(\)|\[\]|<=>|->\*?|<<=?|>>=?|&&|\|\||\+\+|--|[-+*/%^&|~!=<>,]=?| )/.exec(
    rest
  );
  if (!symbol) return /^\w/.test(rest) ? null : "operator";
  return "operator" + symbol[0];
}

function parameterListIndex(pieces: Piece[]): number {
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i]!;
    if (typeof piece === "string") {
      if (!isQualifierText(piece)) return -1;
      continue;
    }
    return piece.open === "(" && i > 0 ? i : -1;
  }
  return -1;
}

function isQualifierText(text: string): boolean {
  let rest = text;
  while (rest.trim()) {
    const match = QUALIFIER.exec(rest);
    if (!match || match[0].length === 0) return false;
    rest = rest.slice(match[0].length);
  }
  return true;
}

/**
 * Drops what precedes the function name at the top level (a return type), but keeps a
 * leading description such as "invocation function for block in ".
 */
function dropReturnType(pieces: Piece[]): { kept: string; start: Piece[] } {
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i];
    if (typeof piece !== "string") continue;
    const space = lastSeparatorSpace(piece);
    if (space === -1) continue;
    const before = renderPieces(pieces.slice(0, i)) + piece.slice(0, space + 1);
    const after = [piece.slice(space + 1), ...pieces.slice(i + 1)].filter((p) => p !== "");
    return { kept: / in $/.test(before) ? before : "", start: after };
  }
  return { kept: "", start: pieces };
}

function lastSeparatorSpace(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== " ") continue;
    const next = text.slice(i + 1);
    if (/^(?:const|volatile)\b/.test(next) || text.slice(0, i).endsWith("operator")) continue;
    return i;
  }
  return -1;
}

function renderPieces(pieces: Piece[]): string {
  return pieces.map((p) => (typeof p === "string" ? p : renderGroup(p))).join("");
}

function renderGroup(group: Group): string {
  const inner = renderPieces(group.inner);
  if (group.open === "(") {
    if (inner === "" || inner === "anonymous namespace") return `(${inner})`;
    return "(…)";
  }
  if (group.open === "{") return `{${inner}}`;
  if (group.open === "[") return `[${inner}]`;
  if (inner.length <= MAX_TEMPLATE_ARGS) return `<${inner}>`;
  const first = firstTemplateArg(group.inner);
  if (first.length > MAX_FIRST_TEMPLATE_ARG) return "<…>";
  return first === inner.trim() ? `<${first}>` : `<${first}, …>`;
}

function firstTemplateArg(pieces: Piece[]): string {
  const out: Piece[] = [];
  for (const piece of pieces) {
    if (typeof piece === "string" && piece.includes(",")) {
      out.push(piece.slice(0, piece.indexOf(",")));
      break;
    }
    out.push(piece);
  }
  return renderPieces(out).trim();
}

/**
 * The leading scope of an Itanium-mangled name that no demangler could read, such as
 * `facebook::react::ReactInstance::ReactInstance…`. The trailing `…` marks the part
 * that was not decoded. Null when not even the first name can be read.
 */
function mangledScope(name: string): string | null {
  let i = 2;
  let local = false;
  while (name[i] === "Z") {
    local = true;
    i++;
  }
  if (name[i] === "L") i++;
  if (name[i] !== "N") return null;
  i++;
  while ("rVKO".includes(name[i] ?? "")) i++;
  const parts: string[] = [];
  let template = false;
  while (i < name.length) {
    if (name.startsWith("St", i)) {
      parts.push("std");
      i += 2;
      continue;
    }
    if (/^C[1-5]/.test(name.slice(i)) && parts.length > 0) {
      parts.push(parts[parts.length - 1]!);
      i += 2;
      continue;
    }
    if (/^D[0-2]/.test(name.slice(i)) && parts.length > 0) {
      parts.push(`~${parts[parts.length - 1]!}`);
      i += 2;
      continue;
    }
    if (name[i] === "B") {
      const tag = readSourceName(name, i + 1);
      if (!tag) break;
      i = tag.end;
      continue;
    }
    const source = readSourceName(name, i);
    if (!source) {
      template = name[i] === "I";
      break;
    }
    parts.push(source.name);
    i = source.end;
  }
  const scope = parts.filter((p) => p !== "__1").join("::");
  if (!scope) return null;
  const complete = name[i] === "E" && !local && !template;
  return complete ? scope : `${scope}${template ? "<…>" : ""}…`;
}

function readSourceName(s: string, from: number): { name: string; end: number } | null {
  const digits = /^\d+/.exec(s.slice(from));
  if (!digits) return null;
  const start = from + digits[0].length;
  const end = start + Number(digits[0]);
  if (end > s.length) return null;
  return { name: s.slice(start, end), end };
}
