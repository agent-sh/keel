// The page's own Find (components/FindBar.tsx) on the find key, for a view of a conversation (the
// full stream, the Conversation lens): the browser's reaches only what is drawn, and this one every
// place of the branch shown, folded, not drawn or not read yet. The key is the conversation's in its
// pane (the pane with the keys; with the keys in no pane, the one at the helm or the only one) from
// anywhere but a text field: in the message box it is the conversation's too, and any other field
// (a terminal's, a panel's, a menu's) keeps its own.
import { useEffect, useRef, useState, type RefObject } from "react";
import { findKey } from "./find-key.ts";
import { isMac } from "./keys.ts";
import { setUI, useUI } from "./ui.ts";
import { focusBox } from "./utils.ts";

// A folded step opens first. Its full call row takes the search hit, then scrolls
// to the open result after the transcript has positioned the step.
export function useCallSearchHit(sessionId: string | undefined, id: string, root: RefObject<HTMLElement | null>, pick: (open: boolean, byFind?: boolean) => void) {
  const hit = useUI(s => s.focusCall && s.focusCall.session === sessionId && s.focusCall.id === id ? s.focusCall : null);
  useEffect(() => {
    if (!hit) return;
    pick(true, hit.byFind);
    setUI({ focusCall: null });
    const el = root.current;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!el?.isConnected) return;
      el.scrollIntoView({ block: "center" });
      el.classList.add("flash");
      setTimeout(() => el.classList.remove("flash"), 1600);
    }));
  }, [hit]);
}

// A touch screen has no find key: the session menu asks for Find by the session's id.
const ASK = "keel:find";
export function askFind(sessionId: string): void { window.dispatchEvent(new CustomEvent(ASK, { detail: sessionId })); }

export function paneHasFindKeys(el: HTMLElement | null): boolean {
  if (!el?.offsetParent) return false;
  const mine = el.closest("[data-station]");
  const at = document.activeElement?.closest("[data-station]");
  return at ? at === mine : !mine || mine.hasAttribute("data-helm");
}

// `ask`: a request to take the keyboard (each press; 0 while closed). `close` gives the keyboard back.
export function useFindAsk(scroller: RefObject<HTMLElement | null>, sessionId: string): { ask: number; close: () => void } {
  const [ask, setAsk] = useState(0);
  const from = useRef<HTMLElement | null>(null);
  const menu = useRef(false);
  const sessionNow = useRef(sessionId);
  sessionNow.current = sessionId;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !findKey(e, isMac)) return;
      const t = document.activeElement as HTMLElement | null;
      if (!paneHasFindKeys(scroller.current)) return;
      const field = !!t && (t.matches("input, textarea, select") || t.isContentEditable);
      if (field && !t.matches('[data-testid="composer"], [data-testid="find-input"]')) return;
      e.preventDefault();
      if (!t?.closest('[data-testid="find-bar"]')) { from.current = t; menu.current = false; }
      setAsk((n) => n + 1);
    };
    // (On the document: it is asked before the page's Find of the desktop app, on the window, at any order of mounting.)
    document.addEventListener("keydown", onKey);
    // From the menu: no field to give the keyboard back to, and none to open on a phone when Find closes.
    const onAsk = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== sessionNow.current || !scroller.current?.offsetParent) return;
      from.current = null;
      menu.current = true;
      setAsk((n) => n + 1);
    };
    window.addEventListener(ASK, onAsk);
    return () => { document.removeEventListener("keydown", onKey); window.removeEventListener(ASK, onAsk); };
  }, []);
  useEffect(() => setAsk(0), [sessionId]);
  const close = () => {
    setAsk(0);
    const back = from.current, byMenu = menu.current;
    from.current = null;
    menu.current = false;
    if (back?.isConnected && back !== document.body) back.focus({ preventScroll: true });
    else if (byMenu) (document.activeElement as HTMLElement | null)?.blur();
    else focusBox(sessionId);
  };
  return { ask, close };
}
