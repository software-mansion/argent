/**
 * The chart in `argent model report`: the states of a model as a user sees
 * them, with the path to a broken rule marked. TLC lists every state and step,
 * and the report file of the model names them. States with the same name are
 * one box.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import dagre from "@dagrejs/dagre";
import { ModelError, runTlc, tlcProblem, type ModelState, type ModelTrace } from "./model-tlc.js";

/** How the report names what is in the model. */
export interface ChartView {
  /** The state as the user sees it. Null leaves it out of the chart. */
  state: (state: ModelState) => string | null;
  /** The step as the user sees it. Null leaves its arrow out. */
  step: (action: string, before: ModelState, after: ModelState) => string | null;
}

interface GraphState {
  vars: ModelState;
  holds: boolean;
}

interface ModelGraph {
  states: Map<string, GraphState>;
  steps: { from: string; to: string; action: string }[];
}

interface Box {
  name: string;
  start: boolean;
  /** The last box on the path to the broken rule. */
  end: boolean;
  /** The last box of the control. */
  kept: boolean;
  /** Whether the rule is broken in every state behind the box, in some, or in none. */
  breaks: "all" | "some" | "none";
}

interface Arrow {
  from: string;
  to: string;
  names: string[];
  /** The numbers of the steps on the path to the broken rule that take this arrow. */
  path: number[];
  control: boolean;
}

export interface Chart {
  boxes: Box[];
  arrows: Arrow[];
  /** How many states the model has. */
  states: number;
  /** Whether it shows the whole model, or only the sequences because the rest doesn't fit. */
  whole: boolean;
  /** The steps of the bug that stay in one box, so the chart can't show them. */
  unseen: { step: number; box: string }[];
}

/** A model with more than this is drawn with its two sequences only. */
const MAX_BOXES = 12;
const MAX_ARROWS = 18;

const CONFIG_KEYWORDS =
  "SPECIFICATION|INIT|NEXT|CONSTANTS?|INVARIANTS?|PROPERTY|PROPERTIES|CONSTRAINTS?|ACTION_CONSTRAINTS?|SYMMETRY|VIEW|ALIAS|POSTCONDITION|CHECK_DEADLOCK";

/** A TLC configuration without its rules, so that TLC goes on past a broken one. */
export function withoutRules(config: string): string {
  return config
    .replace(/\\\*.*$/gm, "")
    .replace(/\(\*[\s\S]*?\*\)/g, "")
    .replace(
      new RegExp(
        `\\b(INVARIANTS?|PROPERTY|PROPERTIES|ALIAS)\\b[\\s\\S]*?(?=\\b(?:${CONFIG_KEYWORDS})\\b|$)`,
        "g"
      ),
      ""
    )
    .trim();
}

/** Reads the state graph that TLC wrote, with each state as JSON in its label. */
export function readGraph(dot: string): ModelGraph {
  const text = String.raw`"((?:[^"\\]|\\.)*)"`;
  const states = new Map<string, GraphState>();
  for (const [, id, label] of dot.matchAll(new RegExp(`^(-?\\d+) \\[label=${text}`, "gm"))) {
    const quoted = (JSON.parse(`"${label}"`) as string).replace(/^json = /, "");
    states.set(id!, JSON.parse(JSON.parse(quoted) as string) as GraphState);
  }
  const steps = [...dot.matchAll(new RegExp(`^(-?\\d+) -> (-?\\d+) \\[label=${text}`, "gm"))].map(
    // "Send(1)" is the action Send.
    ([, from, to, label]) => ({ from: from!, to: to!, action: label!.replace(/\(.*$/s, "") })
  );
  return { states, steps };
}

/** Every state and step of the sequence's model, and whether `rule` holds in each state. */
export async function modelGraph(options: {
  module: string;
  config: string;
  rule: string;
  variables: string[];
  scratch: string;
}): Promise<ModelGraph> {
  const { module, config, rule, variables, scratch } = options;
  const chart = path.join(scratch, "ArgentChart.tla");
  const settings = path.join(scratch, "ArgentChart.cfg");
  const fields = variables.map((name) => `${name} |-> ${name}`).join(", ");
  fs.writeFileSync(
    chart,
    [
      "---- MODULE ArgentChart ----",
      `EXTENDS ${path.basename(module, ".tla")}, TLC, Json`,
      `ArgentState == [json |-> ToJson([holds |-> ${rule}, vars |-> [${fields}]])]`,
      "====",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    settings,
    `${withoutRules(fs.readFileSync(config, "utf8"))}\nALIAS ArgentState\n`
  );
  const graph = path.join(scratch, "graph");
  const { outcome, output } = await runTlc({
    module: chart,
    config: settings,
    graph,
    library: path.dirname(module),
  });
  if (outcome !== "holds") {
    throw new ModelError(`TLC could not list the states of ${module}:\n${tlcProblem(output)}`);
  }
  return readGraph(fs.readFileSync(`${graph}.dot`, "utf8"));
}

export function buildChart(
  graph: ModelGraph,
  view: ChartView,
  bug: ModelTrace,
  control: ModelTrace | null
): Chart {
  const boxes = new Map<string, { start: boolean; states: number; broken: number }>();
  const box = (name: string) => {
    const found = boxes.get(name) ?? { start: false, states: 0, broken: 0 };
    boxes.set(name, found);
    return found;
  };
  const arrows = new Map<string, Arrow>();
  const arrow = (from: string, to: string): Arrow => {
    const key = JSON.stringify([from, to]);
    const found = arrows.get(key) ?? { from, to, names: [], path: [], control: false };
    arrows.set(key, found);
    return found;
  };

  const names = new Map<string, string | null>();
  for (const [id, { vars, holds }] of graph.states) {
    const name = view.state(vars);
    names.set(id, name);
    if (name === null) continue;
    const { states, broken } = box(name);
    Object.assign(box(name), { states: states + 1, broken: broken + (holds ? 0 : 1) });
  }
  for (const { from, to, action } of graph.steps) {
    const [before, after] = [names.get(from), names.get(to)];
    if (before == null || after == null || before === after) continue;
    const name = view.step(action, graph.states.get(from)!.vars, graph.states.get(to)!.vars);
    if (name === null) continue;
    const { names: known } = arrow(before, after);
    if (!known.includes(name)) known.push(name);
  }

  /** Marks the boxes and arrows of a sequence. A step of a sequence is never left out. */
  const mark = (
    trace: ModelTrace,
    use: (arrow: Arrow, step: number, name: string) => void,
    stays: (step: number, box: string) => void = () => {}
  ) => {
    const name = (state: ModelState) => {
      const found = view.state(state);
      if (found === null) throw new ModelError("`state` gives no name to a state of a sequence.");
      return found;
    };
    let from = name(trace.start);
    box(from).start = true;
    const visited = new Set([from]);
    for (const [index, { action, before, after }] of trace.steps.entries()) {
      const to = name(after);
      box(to);
      visited.add(to);
      if (to === from) stays(index + 1, to);
      else use(arrow(from, to), index + 1, view.step(action, before, after) ?? action);
      from = to;
    }
    return visited;
  };
  const unseen: Chart["unseen"] = [];
  const visited = mark(
    bug,
    (used, step, name) => {
      used.path.push(step);
      // The name of the step on the path comes first.
      used.names = [name, ...used.names.filter((other) => other !== name)];
    },
    (step, box) => unseen.push({ step, box })
  );
  if (control) {
    for (const name of mark(control, (used, _step, stepName) => {
      used.control = true;
      const others = used.names.filter((other) => other !== stepName);
      if (used.path.length === 0) used.names = [stepName, ...others];
    })) {
      visited.add(name);
    }
  }

  const end = view.state(bug.steps.at(-1)!.after);
  const kept = control ? view.state(control.steps.at(-1)!.after) : null;
  const whole = boxes.size <= MAX_BOXES && arrows.size <= MAX_ARROWS;
  const drawn = [...arrows.values()]
    .filter((each) => whole || each.path.length > 0 || each.control)
    // The first name is that of the step in the sequence.
    .map((each) => (whole ? each : { ...each, names: each.names.slice(0, 1) }));
  if (!whole) for (const name of [...boxes.keys()]) if (!visited.has(name)) boxes.delete(name);
  return {
    boxes: [...boxes].map(([name, { start, states, broken }]) => ({
      name,
      start,
      end: name === end,
      kept: name === kept && name !== end,
      // Next to the two sequences, other states with the same name say nothing.
      breaks: !whole || broken === 0 ? "none" : broken === states ? "all" : "some",
    })),
    arrows: drawn,
    states: graph.states.size,
    whole,
    unseen,
  };
}

export function escapeHtml(text: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  };
  return text.replace(/[&<>"]/g, (character) => entities[character]!);
}

const LINE = 17;
const CHARACTER = 6.9;

/** Splits text into lines of at most `width` characters, at spaces. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const part of text.split("\n")) {
    let line = "";
    for (const word of part.split(/\s+/)) {
      if (line && line.length + word.length + 1 > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines;
}

const size = (lines: string[]) => ({
  width: Math.max(...lines.map((line) => line.length)) * CHARACTER,
  height: lines.length * LINE,
});

/** Text around a middle line. In a box, `detail` sets the lines after the first part apart. */
function textLines(
  lines: string[],
  x: number,
  y: number,
  attributes: string,
  detailFrom = lines.length
): string {
  const top = y - ((lines.length - 1) * LINE) / 2 + 4.5;
  const spans = lines.map((line, index) => {
    const detail = index >= detailFrom ? ' class="detail"' : "";
    return `<tspan${detail} x="${round(x)}" y="${round(top + index * LINE)}">${escapeHtml(line)}</tspan>`;
  });
  return `<text ${attributes}>${spans.join("")}</text>`;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** A curve through the middle of each stretch between the points. */
function curve(points: { x: number; y: number }[]): string {
  const at = ({ x, y }: { x: number; y: number }) => `${round(x)} ${round(y)}`;
  const middle = (a: { x: number; y: number }, b: { x: number; y: number }) => ({
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  });
  const [first, ...rest] = points;
  let d = `M${at(first!)}`;
  for (let i = 0; i < rest.length - 1; i++) {
    d += ` Q${at(rest[i]!)} ${at(i === rest.length - 2 ? rest[i + 1]! : middle(rest[i]!, rest[i + 1]!))}`;
  }
  return rest.length === 1 ? `${d} L${at(rest[0]!)}` : d;
}

/** The chart as SVG. The page styles its classes. `id` keeps its arrowheads apart from other charts. */
export function drawChart(chart: Chart, id: string, claim: string): string {
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({
    rankdir: "TB",
    nodesep: 34,
    ranksep: 38,
    edgesep: 22,
    marginx: 12,
    marginy: 12,
  });
  const lines = new Map(chart.boxes.map(({ name }) => [name, wrap(name, 30)]));
  for (const { name } of chart.boxes) {
    const { width, height } = size(lines.get(name)!);
    graph.setNode(name, { width: width + 30, height: height + 18 });
  }
  const labels = chart.arrows.map(({ names, path: steps }) => {
    const shown = names.slice(0, 2);
    if (names.length > 2) shown.push(`or ${names.length - 2} more`);
    return { lines: shown.flatMap((name) => wrap(name, 24)), badge: steps.join(", ") };
  });
  for (const [index, { from, to, path: steps }] of chart.arrows.entries()) {
    const { lines: text, badge } = labels[index]!;
    const { width, height } = size(text);
    graph.setEdge(
      from,
      to,
      {
        width: width + 12 + (badge ? badgeWidth(badge) + 6 : 0),
        height: height + 6,
        labelpos: "c",
        // Keeps the path to the broken rule straight.
        weight: steps.length > 0 ? 8 : 1,
      },
      String(index)
    );
  }
  dagre.layout(graph);

  const { width = 0, height = 0 } = graph.graph() as { width?: number; height?: number };
  const lineShapes: string[] = [];
  const labelShapes: string[] = [];
  for (const [index, { from, to, path: steps }] of chart.arrows.entries()) {
    const edge = graph.edge(from, to, String(index)) as {
      points: { x: number; y: number }[];
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const kind = steps.length > 0 ? "path" : "other";
    lineShapes.push(
      `<path class="arrow ${kind}" d="${curve(edge.points)}" marker-end="url(#${id}-${kind})"/>`
    );
    const { lines: text, badge } = labels[index]!;
    const left = edge.x - edge.width / 2;
    labelShapes.push(
      `<rect class="gap" x="${round(left)}" y="${round(edge.y - edge.height / 2)}" width="${round(edge.width)}" height="${round(edge.height)}"/>`
    );
    let textLeft = left + 6;
    if (badge) {
      const wide = badgeWidth(badge);
      labelShapes.push(
        `<rect class="badge" x="${round(left + 2)}" y="${round(edge.y - 9)}" width="${wide}" height="18" rx="9"/>`,
        `<text class="number" x="${round(left + 2 + wide / 2)}" y="${round(edge.y + 4)}" text-anchor="middle">${badge}</text>`
      );
      textLeft += wide + 2;
    }
    labelShapes.push(textLines(text, textLeft, edge.y, `class="step ${kind}"`));
  }
  const onPath = new Set(
    chart.arrows.flatMap(({ from, to, path: steps }) => (steps.length > 0 ? [from, to] : []))
  );
  const boxShapes = chart.boxes.map(({ name, start, end, kept, breaks }) => {
    const node = graph.node(name) as { x: number; y: number; width: number; height: number };
    const kind = [
      breaks === "all" ? "broken" : "",
      breaks === "some" ? "partly" : "",
      start ? "start" : "",
      end ? "end" : "",
      kept ? "kept" : "",
      onPath.has(name) ? "path" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      `<rect class="box ${kind}" x="${round(node.x - node.width / 2)}" y="${round(node.y - node.height / 2)}" width="${round(node.width)}" height="${round(node.height)}" rx="8"/>` +
      textLines(
        lines.get(name)!,
        node.x,
        node.y,
        `class="state ${kind}" text-anchor="middle"`,
        wrap(name.split("\n")[0]!, 30).length
      )
    );
  });
  const marker = (kind: string) =>
    `<marker id="${id}-${kind}" class="head ${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z"/></marker>`;
  return (
    `<svg viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}" width="${Math.ceil(width)}" role="img" aria-label="${escapeHtml(claim)}">` +
    `<defs>${marker("path")}${marker("other")}</defs>` +
    [...lineShapes, ...boxShapes, ...labelShapes].join("") +
    "</svg>"
  );
}

const badgeWidth = (badge: string) => Math.max(18, badge.length * 7 + 8);
