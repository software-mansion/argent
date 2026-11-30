// `argent secrets` — which names a `{{secret:<NAME>}}` placeholder resolves to and
// from which source, checkable before an undefined name fails mid-flow at typing
// time. Values are never printed: that would put the credential in terminal
// scrollback and, when an agent runs the command, in its context.

import pc from "picocolors";
import { getResolvedToolsUrl, secretsTransportRefusal } from "@argent/tools-client";
import {
  isFeatureEnabled,
  secretSources,
  secretNames,
  SECRET_ENV_PREFIX,
} from "@argent/configuration-core";
import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";

const LIST_OPTIONS = { json: { kind: "boolean" } } as const satisfies OptionSpecs;

export async function secrets(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "list") return cmdList(rest);
  if (sub === "--help" || sub === "-h") return printUsage();
  if (sub === "--json") return cmdList(rest[0] === "list" ? [sub, ...rest.slice(1)] : argv);
  console.error(`Error: unknown subcommand "secrets ${sub}". Try \`argent secrets --help\`.`);
  process.exit(2);
}

function printUsage(): void {
  console.log(`Usage: argent secrets [list] [--json]

List the secrets a \`{{secret:<NAME>}}\` placeholder can resolve, and the sources
they come from. Names only — a value is never printed.

A name is resolved by the machine running the tool-server, taking the first
source that defines it:

  1. ${SECRET_ENV_PREFIX}<NAME> in the environment    prefixed variables only
  2. <project>/.argent/secrets.env             every key (gitignore this file)
  3. <project>/.env.local, then <project>/.env  only ${SECRET_ENV_PREFIX}-prefixed keys
  4. <argent-home>/secrets.env                 every key, any project

A secrets file applies to the next tool call — no restart. An environment
variable only reaches a tool-server started after it was exported.

Over a link, \`argent enable forward-secrets\` makes each call send the value
this machine has for each placeholder in the call, ahead of the tool-server's.

Examples:
  echo 'APP_PASSWORD=…' >> "\${ARGENT_HOME_DIR:-$HOME/.argent}/secrets.env"   # available in every project
  argent secrets                                                             # check it is picked up`);
}

async function cmdList(argv: string[]): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) return printUsage();
  let json: boolean;
  try {
    const { positionals, options } = parseCommandArgs(argv, LIST_OPTIONS);
    if (positionals.length > 0) throw new UsageError(`Unexpected argument "${positionals[0]}"`);
    json = options.json === true;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`Error: ${err.message}. Try \`argent secrets --help\`.`);
    process.exit(2);
  }
  const sources = secretSources();
  const all = secretNames(sources);

  if (json) {
    console.log(
      JSON.stringify(
        {
          secrets: all,
          sources: sources.map((s) => ({
            source: s.label,
            present: s.present,
            names: s.names,
            ...(s.needsPrefix ? { needsPrefix: true } : {}),
          })),
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`Secrets available to \`{{secret:<NAME>}}\` on this machine:\n`);
  // Only the first source defining a name is used; later copies are marked rather
  // than listed as if they applied — losing silently to a forgotten file is the
  // case this command exists to answer.
  const claimed = new Set<string>();
  for (const source of sources) {
    console.log(`  ${source.label}`);
    if (!source.present) {
      console.log(`    ${pc.dim("not found")}`);
    } else if (source.needsPrefix) {
      console.log(
        `    ${pc.dim(`no ${SECRET_ENV_PREFIX}* keys — only prefixed keys are exposed from a file the app shares`)}`
      );
    } else if (source.names.length === 0) {
      console.log(`    ${pc.dim("no secrets")}`);
    } else {
      const rendered = source.names.map((name) =>
        claimed.has(name) ? pc.dim(`${name} (shadowed above)`) : name
      );
      for (const name of source.names) claimed.add(name);
      console.log(`    ${rendered.join(", ")}`);
    }
  }

  console.log(
    `\n${all.length === 0 ? "No secrets are defined." : `${all.length} name${all.length === 1 ? "" : "s"} in effect: ${all.join(", ")}`}`
  );
  console.log(
    pc.dim("Values are never printed. Run `argent secrets --help` to see where to add one.")
  );

  // Resolution happens wherever the tool-server runs, so a link to another machine
  // makes this listing describe the wrong host unless calls forward these secrets.
  const note = await linkedSecretsNote();
  if (note !== undefined) console.log(pc.yellow(`\n${note}`));
}

/** What a linked tool-server does with this machine's secrets; undefined with no link. */
export async function linkedSecretsNote(): Promise<string | undefined> {
  const routed = await getResolvedToolsUrl().catch(() => ({ url: null }));
  if (!routed.url) return undefined;
  let note: string;
  const refusal = secretsTransportRefusal(routed.url);
  if (!isFeatureEnabled("forward-secrets")) {
    note =
      `Placeholders resolve there, against that machine's environment and secrets files — ` +
      `not the ones listed by \`argent secrets\`. Run \`argent enable forward-secrets\` to have ` +
      `each call send the value listed there for each placeholder it names.`;
  } else if (refusal === undefined) {
    note =
      `A call sends it the value \`argent secrets\` lists for each placeholder the call names; ` +
      `that machine's own sources resolve the rest.`;
  } else {
    note = `forward-secrets refuses a call that names a secret of this machine: ${refusal}.`;
  }
  return `Note: a remote tool-server is linked (${routed.url}). ${note}`;
}
