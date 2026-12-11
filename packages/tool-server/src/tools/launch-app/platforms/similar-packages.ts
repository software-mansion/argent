const SUGGESTION_COUNT = 5;

/**
 * The installed ids closest to `requested`, best first. A build variant
 * (`com.acme.wallet` for `com.acme.wallet.debug`, or the reverse) ranks first.
 * Other ids are scored by how close the requested app name (its last segment)
 * is to any segment of the id, so `com.android.contacts` finds
 * `com.google.android.contacts`, plus how close the two ids are after their
 * shared leading segments, so `com.acme.app` finds `com.acme.myapp`.
 */
export function similarPackages(
  requested: string,
  installed: string[],
  count = SUGGESTION_COUNT
): string[] {
  const target = requested.toLowerCase();
  const ranked = [...new Set(installed)]
    .filter((id) => id !== requested)
    .map((id) => {
      const lower = id.toLowerCase();
      return { id, score: score(target, lower), byId: normalizedDistance(target, lower) };
    })
    .sort((a, b) => a.score - b.score || a.byId - b.byId)
    .map((match) => match.id);
  return withSibling(ranked.slice(0, count), ranked, target);
}

/**
 * Keeps one id from the requested id's vendor (`com.acme.` for `com.acme.app`)
 * in the list, in the last slot, when the ranking pushed every one out.
 */
function withSibling(top: string[], ranked: string[], target: string): string[] {
  const vendor = target.slice(0, target.lastIndexOf(".") + 1);
  const isSibling = (id: string) => vendor !== "" && id.toLowerCase().startsWith(vendor);
  if (top.length === 0 || top.some(isSibling)) return top;
  const sibling = ranked.find(isSibling);
  return sibling ? [...top.slice(0, -1), sibling] : top;
}

function score(target: string, candidate: string): number {
  if (isBuildVariant(target, candidate)) return 0;
  const name = target.split(".").pop() ?? target;
  const byName = Math.min(...candidate.split(".").map((part) => normalizedDistance(name, part)));
  return byName + distanceAfterSharedPrefix(target, candidate);
}

function isBuildVariant(a: string, b: string): boolean {
  return a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

function distanceAfterSharedPrefix(a: string, b: string): number {
  const left = a.split(".");
  const right = b.split(".");
  let shared = 0;
  while (shared < left.length - 1 && shared < right.length - 1 && left[shared] === right[shared]) {
    shared++;
  }
  return normalizedDistance(left.slice(shared).join("."), right.slice(shared).join("."));
}

function normalizedDistance(a: string, b: string): number {
  return editDistance(a, b) / Math.max(a.length, b.length, 1);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length]!;
}
