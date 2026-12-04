// What stood open while it ran stays open when it ends, as it was, until it has
// left the view: a command's card with the tail of its output, a program with
// its calls, what the model thought. Folding it at its end would make the
// conversation shorter above the lines being read, and every one of them would
// drop. It folds once it is off the screen, where nothing that is seen moves;
// after a reload everything is folded as stored.
import { useEffect, useLayoutEffect, useSyncExternalStore, type RefObject } from "react";
import type { AssistantBlock } from "../../../src/core/types.ts";
import type { DraftBlock } from "./store.ts";

const ran = new Set<string>(); // calls seen running on this page
const held = new Set<string>();
const readers = new WeakMap<object, Set<HTMLDetailsElement>>();
let version = 0;
const subs = new Set<() => void>();
const changed = () => { version++; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => void subs.delete(f); };

// A component that reads what is held renders again when something is let go.
export const useHeld = (): number => useSyncExternalStore(subscribe, () => version);

// Whether a call is held open. `runs`: it is open now because it runs. Called
// while rendering, by whoever draws the call: the first render after it ended
// finds it held, so there is no frame in which it is folded.
export function callHeld(key: string, runs: boolean): boolean {
  if (runs) { ran.add(key); return false; }
  if (ran.delete(key)) held.add(key);
  return held.has(key);
}

export const callKey = (sessionId: string | undefined, id: string) => `${sessionId ?? ""}\0c:${id}`;
export const thoughtKey = (sessionId: string, blockId: string) => `${sessionId}\0t:${blockId}`;
export const thoughtHeld = (key: string) => held.has(key);

// The same draft can be on screen in more than one view. Read the disclosure's
// actual state at handoff, including a click that folded it while it streamed.
export function useThoughtReader(draft: object | undefined, ref: RefObject<HTMLDetailsElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!draft || !el) return;
    const views = readers.get(draft) ?? new Set<HTMLDetailsElement>();
    readers.set(draft, views);
    views.add(el);
    return () => { views.delete(el); };
  }, [draft, ref]);
}

export function holdThoughts(sid: string, eventId: string, drafts: Record<number, DraftBlock>, blocks: AssistantBlock[]) {
  for (const [slot, draft] of Object.entries(drafts)) {
    if (draft.kind !== "thinking") continue;
    const views = readers.get(draft.first ?? draft);
    if (!views || !Array.from(views).some((el) => el.open)) continue;
    const prefix = draft.text.trim();
    if (!prefix) continue;
    const matches = (b: AssistantBlock | undefined) => b?.type === "thinking" && b.thinking.trimStart().startsWith(prefix);
    let index = Number(slot);
    if (!matches(blocks[index])) {
      // Some providers omit output items when building the stored reply. Only
      // transfer to another slot when exactly one of this reply's thoughts fits.
      index = blocks.findIndex(matches);
      if (index < 0 || blocks.findLastIndex(matches) !== index) continue;
    }
    held.add(thoughtKey(sid, `${eventId}:${index}`));
  }
}

// It is let go: by leaving the view, or by the owner folding it themselves.
export function letGo(key: string) {
  if (held.delete(key)) changed();
}

// The same, said to no one: for whoever lets it go while drawing, and draws without it at once.
export const drop = (key: string) => void held.delete(key);

// What is held is let go when it has left the view (of the conversation it is in).
export function useLetGoUnseen(ref: RefObject<HTMLElement | null>, key: string, on: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const io = new IntersectionObserver((seen) => { if (!seen.at(-1)!.isIntersecting) letGo(key); }, { root: el.closest(".k-reading") });
    io.observe(el);
    return () => io.disconnect();
  }, [on, key]);
}
