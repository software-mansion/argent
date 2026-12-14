import { setTimeout as delay } from "node:timers/promises";
import {
  RemoteAdbCloudError,
  type RemoteAdbCloud,
  type RemoteAdbInstance,
  type RemoteAdbTarget,
} from "../adapter";
import {
  getInstance,
  isGoneState,
  listActiveInstances,
  listRecipes,
  startInstance,
  stopInstance,
  type GenymotionRecipe,
} from "./api";
import {
  captureGenymotionConfig,
  genymotionConfig,
  GENYMOTION_TOKEN_ENV,
  type GenymotionConfig,
} from "./config";
import { adbConnect, adbDisconnect } from "./gmsaas";

const ONLINE_POLL_MS = 3_000;
const RECIPES_TTL_MS = 60_000;

let recipes: { at: number; targets: RemoteAdbTarget[] } | null = null;

function config(): GenymotionConfig {
  const configured = genymotionConfig();
  if (!configured) throw new RemoteAdbCloudError(`${GENYMOTION_TOKEN_ENV} is not set`, "refused");
  return configured;
}

function toTarget(recipe: GenymotionRecipe): RemoteAdbTarget {
  return {
    id: recipe.uuid,
    name: recipe.name,
    ...(recipe.sdkVersion !== undefined ? { apiLevel: recipe.sdkVersion } : {}),
    ...(recipe.screen ? { screen: recipe.screen } : {}),
  };
}

/**
 * The account's own recipes, and one official phone recipe per Android
 * version: the full official catalog would crowd `list-devices`, and
 * `boot-device` takes any recipe UUID.
 */
function offeredRecipes(all: GenymotionRecipe[]): GenymotionRecipe[] {
  const own = all.filter((r) => !r.isOfficial);
  const official = all.filter((r) => r.isOfficial);
  const phones = official.filter((r) => /phone/i.test(r.formFactor ?? ""));
  const perVersion = new Map<number | undefined, GenymotionRecipe>();
  for (const recipe of phones.length > 0 ? phones : official) {
    if (!perVersion.has(recipe.sdkVersion)) perVersion.set(recipe.sdkVersion, recipe);
  }
  const versions = [...perVersion.values()].sort(
    (a, b) => (b.sdkVersion ?? 0) - (a.sdkVersion ?? 0)
  );
  return [...own, ...versions];
}

async function waitOnline(
  cfg: GenymotionConfig,
  instance: RemoteAdbInstance,
  signal: AbortSignal
): Promise<void> {
  while (true) {
    const current = await getInstance(cfg, instance.id, signal);
    if (!current || isGoneState(current.state)) {
      throw new RemoteAdbCloudError(
        `the instance stopped while it started (state ${current?.state ?? "deleted"})`,
        "network"
      );
    }
    if (current.state === "ONLINE") return;
    await delay(ONLINE_POLL_MS, undefined, { signal });
  }
}

export const genymotion: RemoteAdbCloud = {
  id: "genymotion",
  label: "Genymotion SaaS",
  targetName: "recipe UUID",
  setupHint: `Set ${GENYMOTION_TOKEN_ENV} to a Genymotion SaaS API token in the tool server's environment, then restart the tool server (\`argent server stop\`).`,
  capture: captureGenymotionConfig,
  configured: () => genymotionConfig() !== null,

  async targets(signal) {
    if (recipes && Date.now() - recipes.at < RECIPES_TTL_MS) return recipes.targets;
    const targets = offeredRecipes(await listRecipes(config(), signal)).map(toTarget);
    recipes = { at: Date.now(), targets };
    return targets;
  },

  /**
   * The start request runs to its own timeout even when `signal` aborts, so
   * Argent always learns the instance it has to stop.
   */
  async start(target, name, signal) {
    const cfg = config();
    const started = await startInstance(cfg, target, name);
    const instance = { id: started.uuid, name: started.name || name };
    try {
      signal.throwIfAborted();
      await waitOnline(cfg, instance, signal);
    } catch (err) {
      await stopInstance(cfg, instance.id).catch(() => {});
      throw err;
    }
    return instance;
  },

  connect: (instance, signal) => adbConnect(config(), instance.id, signal),

  async status(instance) {
    const current = await getInstance(config(), instance.id);
    return !current || isGoneState(current.state) ? "gone" : "running";
  },

  async running() {
    const active = await listActiveInstances(config());
    return active.map((i) => ({ id: i.uuid, name: i.name }));
  },

  async stop(instance) {
    const cfg = config();
    await adbDisconnect(cfg, instance.id).catch(() => {});
    await stopInstance(cfg, instance.id);
  },
};
