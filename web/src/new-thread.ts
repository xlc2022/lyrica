// Opening a new thread takes a request, and the page being left stays usable until it answers. What the user types
// meanwhile is meant for the new thread: the box they typed it in hands it, with the caret, to the new thread's box
// in the render that swaps the two. Held in memory only, never in the browser's storage.
import { useLayoutEffect, useRef, type RefObject } from "react";
import { post, threadPath, u, type Pool, type ThreadSummary } from "./api.ts";
import { go } from "./route.ts";

export interface Box {
  pool: Pool;
  /** The thread's path; absent for the home box, which only hands over. */
  base?: string;
  area: RefObject<HTMLTextAreaElement | null>;
  /** Nothing unsent here, on screen or still loading. */
  empty: () => boolean;
  /** Its text went to the new thread's box: nothing stays here. */
  gave?: () => void;
  take?: (text: string) => void;
}
type BoxRef = RefObject<Box>;

const boxes = new Set<BoxRef>();
/** The thread being opened, and the boxes that were empty when it was asked for: an older draft stays where it is. */
let opening: { pool: Pool; from: Set<BoxRef>; to?: string; text: string; caret?: [number, number] } | undefined;

/** Text typed in a private thread never moves to a general one. */
const gives = (box: BoxRef) => !!opening?.from.has(box) && (box.current.pool === opening.pool || opening.pool === "private");

/** Starts a thread (or, with `project`, a project's chat) and opens it. */
export async function startThread(userId: string, pool: Pool, opts: { project?: true; created: () => void }) {
  const mine: NonNullable<typeof opening> = { pool, from: new Set([...boxes].filter((b) => b.current.empty())), text: "" };
  opening = mine;
  try {
    const t = await post<ThreadSummary>(u(userId, "threads"), { pool, ...(opts.project ? { project: true } : {}) });
    mine.to = threadPath(userId, pool, t.id);
    opts.created();
    go({ page: "thread", userId, pool, threadId: t.id });
  } catch (e) {
    if (opening === mine) opening = undefined;
    throw e;
  }
}

/** A message box's part in the handover. Returns whether its text is about to move, when Enter must not send it from here. */
export function useHandover(box: Box): () => boolean {
  const ref = useRef(box);
  ref.current = box;
  useLayoutEffect(() => {
    boxes.add(ref);
    const { base, take, area } = ref.current;
    if (opening?.to && opening.to === base) {
      const { text, caret } = opening;
      opening = undefined;
      if (text) take?.(text);
      // React fills the box as this commit ends, before a microtask and any further key.
      if (caret) { area.current?.focus(); queueMicrotask(() => area.current?.setSelectionRange(...caret)); }
    }
    return () => {
      boxes.delete(ref);
      const el = area.current;
      if (!opening?.to || !el || !gives(ref)) return;
      if (document.activeElement === el) opening.caret = [el.selectionStart, el.selectionEnd];
      if (el.value) { opening.text = el.value; ref.current.gave?.(); }
    };
  }, [box.base]);
  return () => gives(ref);
}
