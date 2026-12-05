const SUGGESTION_COUNT = 5;

/**
 * The installed ids closest to `requested`, best first. Ranked by how close its
 * last segment (the app's name) is to any segment of an installed id, so
 * `com.android.contacts` finds `com.google.android.contacts`, then by the
 * whole id.
 */
export function similarPackages(
  requested: string,
  installed: string[],
  count = SUGGESTION_COUNT
): string[] {
  const target = requested.toLowerCase();
  const name = target.split(".").pop() ?? target;
  return [...new Set(installed)]
    .filter((id) => id !== requested)
    .map((id) => {
      const lower = id.toLowerCase();
      const parts = lower.split(".").map((part) => normalizedDistance(name, part));
      return { id, byName: Math.min(...parts), byId: normalizedDistance(target, lower) };
    })
    .sort((a, b) => a.byName - b.byName || a.byId - b.byId)
    .slice(0, count)
    .map((match) => match.id);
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
