// A list edited on a page that may have been open for a while: saving it changes only what the person changed.

/** An edit of a list: the list it began with, and the list now. */
export interface ListEdit<T> { from: T[]; to: T[] }

/** The next step of `edit`, which begins with `stored`. */
export function editList<T>(edit: ListEdit<T> | undefined, stored: T[], to: T[]): ListEdit<T> { return { from: edit?.from ?? stored, to }; }

/** `now` with the additions, changes and removals of `edit`. `key` says which entries are the same one. */
export function applyEdit<T>(now: T[], { from, to }: ListEdit<T>, key: (entry: T) => string): T[] {
  const text = (list: T[]) => JSON.stringify(list);
  if (text(now) === text(from)) return to; // the person's order too
  const was = new Map(from.map((x) => [key(x), JSON.stringify(x)]));
  const kept = new Set(to.map(key));
  const changed = new Map(to.filter((x) => was.get(key(x)) !== JSON.stringify(x)).map((x) => [key(x), x]));
  const next = now.filter((x) => kept.has(key(x)) || !was.has(key(x))).map((x) => changed.get(key(x)) ?? x);
  const there = new Set(next.map(key));
  return [...next, ...[...changed].filter(([k]) => !there.has(k)).map(([, x]) => x)];
}
