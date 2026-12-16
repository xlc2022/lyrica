// The text library's pure parts (src/TextModels.tsx), kept apart so a test can check them without a page.
import type { LibraryEntry } from "./api.ts";

/** One copy of a model, as GET …/library/text gives it. */
export type LibraryCopy = LibraryEntry["copies"][number];

/** JSON with object keys sorted, so two settings objects compare by value. */
export const canon = (v: unknown) => JSON.stringify(v, (_, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

/**
 * A copy's serving draft when its saved settings load or change: a fresh copy
 * of them unless the user has edited the draft since it was seeded from `from`.
 */
export function reseedDraft(draft: Record<string, unknown> | undefined, from: Record<string, unknown> | undefined, next: Record<string, unknown>): Record<string, unknown> {
  return !draft || (from !== undefined && canon(draft) === canon(from)) ? structuredClone(next) : draft;
}
