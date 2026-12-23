/** The page of `argent model report`. It is one file that loads nothing. */

import { escapeHtml } from "./model-chart.js";
import type { Bug, ReportData, Rule, TimelineStep } from "./model-report.js";

const STYLE = `
:root {
  --ground: #ffffff; --raised: #f5f6f8; --ink: #16191f; --muted: #5c6470; --line: #d9dde3;
  --path: #1f55c4; --on-path: #ffffff; --broken: #b3261e; --broken-soft: #fdeceb; --holds: #1c6b43;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ground: #14161a; --raised: #1d2026; --ink: #e8eaee; --muted: #9aa3b0; --line: #333943;
    --path: #8fb2ff; --on-path: #10131a; --broken: #ff8a80; --broken-soft: #3a1d1c; --holds: #7dcea0;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--ground); color: var(--ink);
  font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
main { max-width: 1080px; margin: 0 auto; padding: 48px 20px 80px; }
h1 { font-size: 34px; line-height: 1.15; letter-spacing: -0.02em; margin: 0 0 12px; text-wrap: balance; }
h2 { font-size: 25px; line-height: 1.25; letter-spacing: -0.012em; margin: 0 0 8px; max-width: 30em; text-wrap: balance; }
h3 { font-size: 17px; margin: 36px 0 12px; }
p { margin: 0 0 12px; max-width: 68ch; }
code { font: 0.86em ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--raised); border-radius: 4px; padding: 1px 5px; overflow-wrap: anywhere; }
a { color: var(--path); }
.muted { color: var(--muted); }
table { border-collapse: collapse; width: 100%; font-size: 15px; }
th, td { text-align: left; vertical-align: top; padding: 10px 14px 10px 0; border-bottom: 1px solid var(--line); }
th { font-weight: 600; color: var(--muted); font-size: 13px; }
.scroll { overflow-x: auto; }
.result { font-weight: 600; white-space: nowrap; }
.result.broken { color: var(--broken); } .result.holds { color: var(--holds); }
.bug { border-top: 1px solid var(--line); margin-top: 64px; padding-top: 40px; }
.mechanism { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); gap: 40px; align-items: start; }
.why h3:first-child, .model h3 { margin-top: 24px; }
.why ul { margin: 0; padding-left: 18px; }
figure { margin: 0; }
figure svg { max-width: 100%; height: auto; display: block; }
figcaption { color: var(--muted); font-size: 14px; margin-top: 12px; max-width: 60ch; }
svg text { font: 12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; fill: var(--ink); }
svg .box { fill: var(--raised); stroke: var(--line); stroke-width: 1.2; }
svg .box.path { stroke: var(--path); stroke-width: 2; }
svg .box.partly { stroke: var(--broken); stroke-dasharray: 4 3; }
svg .box.broken { stroke: var(--broken); fill: var(--broken-soft); }
svg .box.end { fill: var(--broken-soft); stroke: var(--broken); stroke-width: 2.6; stroke-dasharray: none; }
svg .box.kept { stroke: var(--holds); stroke-width: 2; }
svg text.state { font-weight: 600; }
svg .detail { font-weight: 400; fill: var(--muted); }
svg .end .detail { font-weight: 600; fill: var(--broken); }
svg .arrow { fill: none; stroke: var(--muted); stroke-width: 1.2; opacity: 0.75; }
svg .arrow.path { stroke: var(--path); stroke-width: 2.2; opacity: 1; }
svg .head.other path { fill: var(--muted); } svg .head.path path { fill: var(--path); }
svg .gap { fill: var(--ground); opacity: 0.9; }
svg .step.other { fill: var(--muted); } svg .step.path { font-weight: 550; }
svg .badge { fill: var(--path); }
svg text.number { fill: var(--on-path); font-size: 11.5px; font-weight: 650; }
.steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 24px 18px; }
.steps li { display: grid; grid-template-rows: subgrid; grid-row: span 2; gap: 10px; align-content: start; }
.steps .head { display: flex; gap: 9px; align-items: flex-start; font-size: 14.5px; line-height: 1.4; }
.steps .badge { flex: none; min-width: 22px; height: 22px; border-radius: 11px; background: var(--path); color: var(--on-path); font-size: 12.5px; font-weight: 650; display: grid; place-items: center; }
.steps .note { display: block; color: var(--muted); font-size: 13px; }
.steps button { all: unset; cursor: zoom-in; display: block; border-radius: 14px; }
.steps button:focus-visible { outline: 3px solid var(--path); outline-offset: 2px; }
.steps img { width: 100%; display: block; border-radius: 14px; border: 1px solid var(--line); }
.steps .same { display: block; color: var(--muted); font-size: 13px; border-top: 1px solid var(--line); padding-top: 8px; }
.steps .last .badge { background: var(--broken); }
.steps .last img { border: 3px solid var(--broken); }
.steps .verdict { color: var(--broken); font-weight: 600; }
.proof { margin-top: 20px; }
.control .badge { background: var(--muted); color: var(--ground); }
.control .last .badge { background: var(--holds); }
.control .last img { border-color: var(--holds); }
.control .verdict { color: var(--holds); }
details { margin-top: 28px; } summary { cursor: pointer; color: var(--muted); }
dialog { border: 0; padding: 0; background: none; max-width: 96vw; max-height: 96vh; }
dialog img { display: block; max-width: 96vw; max-height: 94vh; border-radius: 16px; }
dialog::backdrop { background: rgb(0 0 0 / 0.72); }
@media (max-width: 760px) {
  main { padding-top: 28px; } h1 { font-size: 27px; } h2 { font-size: 21px; }
  .mechanism { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .steps { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media print { .steps li, figure { break-inside: avoid; } details { display: none; } }
`;

const SCRIPT = `
const dialog = document.querySelector("dialog");
document.addEventListener("click", ({ target }) => {
  const picture = target.closest(".steps button")?.querySelector("img");
  if (picture) {
    dialog.querySelector("img").src = picture.src;
    dialog.querySelector("img").alt = picture.alt;
    dialog.showModal();
  } else if (target.closest("dialog")) {
    dialog.close();
  }
});
`;

/** Text with \`code\` in it. */
function prose(text: string): string {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

function count(number: number, noun: string): string {
  return `${number} ${noun}${number === 1 ? "" : "s"}`;
}

function resultCell(rule: Rule, bugs: Bug[]): string {
  const own = bugs.filter((bug) => bug.rule === rule.id);
  const [first] = own;
  if (!first) {
    const holds = rule.result.startsWith("holds");
    const text = rule.result.charAt(0).toUpperCase() + rule.result.slice(1);
    return `<span class="result ${holds ? "holds" : ""}">${prose(text)}</span>`;
  }
  const confirmed = own.some((bug) => bug.verdict.confirmed);
  return `<a class="result ${confirmed ? "broken" : ""}" href="#${escapeHtml(first.name)}">${confirmed ? "Broken in the app" : "Not confirmed"}</a>`;
}

function stepList(steps: TimelineStep[], lastNote: string, control: boolean): string {
  const items = steps.map(({ number, text, gesture, seconds, picture }, index) => {
    const last = index === steps.length - 1;
    const time = seconds === null ? "" : `${seconds}&nbsp;s`;
    const note = [gesture ? "" : "happens by itself", time].filter(Boolean).join(", ");
    const shown = picture
      ? `<button type="button"><img src="${picture}" alt="The app after step ${number}: ${escapeHtml(text)}" loading="lazy"></button>`
      : '<span class="same">No new picture</span>';
    return (
      `<li${last ? ' class="last"' : ""}><div class="head"><span class="badge">${number}</span><span>${prose(text)}` +
      (note ? `<span class="note">${note}</span>` : "") +
      (last && lastNote ? `<span class="note verdict">${escapeHtml(lastNote)}</span>` : "") +
      `</span></div><div>${shown}</div></li>`
    );
  });
  return `<ol class="steps${control ? " control" : ""}">${items.join("")}</ol>`;
}

function readingsTable({ readings }: Bug): string {
  const names = [...new Set(readings.flatMap(({ predicted }) => Object.keys(predicted)))];
  if (names.length === 0) return "";
  const rows = readings.map(({ predicted, shown }, index) => {
    const cells = names.map((name) => {
      const value = shown[name] ?? null;
      if (value === null) return `<td class="muted">not read</td>`;
      return value === predicted[name]
        ? `<td>${escapeHtml(value)}</td>`
        : `<td class="result broken">${escapeHtml(value)}, not ${escapeHtml(predicted[name] ?? "?")}</td>`;
    });
    return `<tr><td>${index + 1}</td>${cells.join("")}</tr>`;
  });
  return (
    `<details><summary>What was read from the app after each step</summary><div class="scroll"><table>` +
    `<thead><tr><th>Step</th>${names.map((name) => `<th><code>${escapeHtml(name)}</code></th>`).join("")}</tr></thead>` +
    `<tbody>${rows.join("")}</tbody></table></div></details>`
  );
}

function bugSection(bug: Bug): string {
  const { ruleText: rule, verdict } = bug;
  const assumed = rule.source.startsWith("assumed");
  const fact = (heading: string, text: string | undefined) =>
    text ? `<h3>${heading}</h3><p>${prose(text)}</p>` : "";
  const code = (bug.code ?? []).map((place) => `<li><code>${escapeHtml(place)}</code></li>`);
  const { chart } = bug;
  const caption = [
    `The numbered path is the shortest way to break the rule. The model has ${count(chart.states, "state")}.`,
    bug.controlSteps.length > 0 ? "The path to the green box keeps the rule." : "",
    chart.whole ? "A box stands for all states that look the same to a user." : "",
    chart.boxes.some(({ breaks, end }) => breaks === "all" && !end)
      ? "The rule is also broken in the other red boxes."
      : "",
    chart.boxes.some(({ breaks, end }) => breaks === "some" && !end)
      ? "A dashed red border means that it is broken in some of the states."
      : "",
  ].filter(Boolean);
  const replayed = bug.readings.length > 0;
  return `
<section class="bug" id="${escapeHtml(bug.name)}">
  <h2>${escapeHtml(bug.rule)}: ${prose(bug.title)}</h2>
  <p><strong>The rule:</strong> ${prose(rule.sentence)}${assumed ? ' <span class="muted">This rule is an assumption, so this is a bug only if you agree with it.</span>' : ""}</p>
  ${verdict.confirmed ? "" : `<p class="result">Not confirmed in the app. ${escapeHtml(verdict.reason)}</p>`}
  <div class="mechanism">
    <div class="model">
      <h3>How the model gets there</h3>
      <figure>${bug.drawing}<figcaption>${caption.join(" ")}</figcaption></figure>
    </div>
    <div class="why">
      ${fact("Why it happens", bug.cause)}
      ${code.length > 0 ? `<ul>${code.join("")}</ul>` : ""}
      ${fact("What the replay forced", bug.forced)}
      ${fact("In normal use", bug.likelihood)}
    </div>
  </div>
  ${
    replayed
      ? `<h3>The same steps in the app</h3>${stepList(bug.steps, verdict.confirmed ? `${bug.rule} is broken` : "", false)}${bug.proof ? `<p class="proof"><strong>How this shows the bug:</strong> ${prose(bug.proof)}</p>` : ""}`
      : ""
  }
  ${
    replayed && bug.controlSteps.some((step) => step.picture)
      ? `<h3>For comparison: a run in which the rule holds</h3>${stepList(bug.controlSteps, `${bug.rule} holds`, true)}`
      : ""
  }
  ${readingsTable(bug)}
</section>`;
}

export function reportPage({ title, rules, bugs }: ReportData): string {
  const confirmed = new Set(bugs.filter((bug) => bug.verdict.confirmed).map((bug) => bug.rule));
  const others = bugs.length - bugs.filter((bug) => bug.verdict.confirmed).length;
  const summary = [
    `The app breaks ${confirmed.size} of ${count(rules.rules.length, "rule")}.`,
    confirmed.size > 0
      ? "Each was found in a TLA+ model of the code and then replayed in the app."
      : "",
    others > 0
      ? `${count(others, "prediction")} of the model ${others === 1 ? "is" : "are"} not confirmed.`
      : "",
    rules.commit
      ? `The model describes the code at commit <code>${escapeHtml(rules.commit)}</code>.`
      : "",
  ].filter(Boolean);
  const ruleRows = rules.rules.map(
    (rule) =>
      `<tr><td>${escapeHtml(rule.id)}</td><td>${prose(rule.sentence)}</td><td>${resultCell(rule, bugs)}</td></tr>`
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p>${summary.join(" ")}</p>
  <div class="scroll"><table>
    <thead><tr><th>ID</th><th>Rule</th><th>Result</th></tr></thead>
    <tbody>${ruleRows.join("")}</tbody>
  </table></div>
  ${bugs.map(bugSection).join("")}
  ${
    rules.leftOut.length > 0
      ? `<section class="bug"><h2>What the model leaves out</h2><ul>${rules.leftOut.map((item) => `<li>${prose(item)}</li>`).join("")}</ul></section>`
      : ""
  }
</main>
<dialog aria-label="Screenshot"><img alt=""></dialog>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
