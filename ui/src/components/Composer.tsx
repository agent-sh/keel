import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { ArrowUp, ChevronDown, CornerDownRight, File as FileIcon, FileText, Folder, ListPlus, MousePointerClick, Paperclip, MessageSquare, Plus, Slash, SlidersHorizontal, Square, X } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { draftFiles } from "../../../src/core/session-draft.ts";
import type { PromptBlock, Session } from "../../../src/core/types.ts";
import { slash, type SlashItem } from "../lib/extend.ts";
import { completedPrompt, loadMcpPrompts } from "../lib/tools-ui.ts";
import { promptArgAt, type PromptArg } from "../lib/prompt-args.ts";
import { loadAgentCommands } from "../lib/acp-commands.ts";
import { fromBlock, MAX_EDGE, toAttachment, toBlock, type Attachment } from "../lib/images.ts";
import { boxRefused, ownFocus, takeKeys } from "../lib/asks.ts";
import { notePress } from "../lib/presses.ts";
import { BACKGROUND_KEYS, composing, fuzzy, isMac, keyLabel, QUEUE_KEYS, SEND_KEYS } from "../lib/keys.ts";
import { splitId } from "../lib/fleet-ids.ts";
import { appendDraftText, draftGone, draftHere, dropDraftFile, fromServer, getDraft, isKeeping, keepDraftFile, keeps, draftListed, keepText, keptText, onPanelText, textTaken, typing, type Draft } from "../lib/drafts.ts";
import { daemonAway, hasSavedImage, messageRefused, namedSends, savedAttachments, sendDrafts, setSendDraft, setSendImage, shelfKey, shown, unread, useSendDrafts, type SendDraft } from "../lib/send-drafts.ts";
import { dropNewDraftFiles, keepNewDraftFile, newDraftFile, newDraftFiles, onNewDraftDrop } from "../lib/new-draft-files.ts";
import { sendWaitingSoon } from "../lib/resend.ts";
import { api, getState, onFeature, readAtOpen, reportError, reportUnlessGone, useStore, useModels, failed, whileHeard, type ListedModel } from "../lib/store.ts";
import { openFocus } from "../lib/self-focus.ts";
import { menuClosed, stopHeld } from "../lib/looks.ts";
import { overBox } from "../lib/escape.ts";
import { getUI, onUI, savePref, seedComposer, setUI, useCrowded, useUI } from "../lib/ui.ts";
import { lineage } from "../../../src/core/tree.ts";
import { promptToEdit } from "../lib/edit-last.ts";
import { STATE_WORD } from "../../../src/core/state-words.ts";
import { PASTED } from "../lib/paste-key.ts";
import { pointFrom, pointNote, pointSize, withPoints, type Point } from "../lib/point-note.ts";
import { registerBox, withQuote } from "../lib/quote.ts";
import { hasDictationBox, registerDictation, stopDictation, useDictation } from "../lib/dictation.ts";
import { dictated, type Base } from "../lib/dictated.ts";
import { SpeechBand, SpeechButtons } from "./Speech.tsx";
import { pastedFiles, shellClipboard, shellPaste, type Pasted } from "../lib/shell.ts";
import { appSaysNow, useAppSays } from "./Stale.tsx";
import { cn, fmtSize, scrollMotion } from "../lib/utils.ts";
import { Kbd } from "./Kbd.tsx";
import { itemClass, popupClass, iconButton } from "./ui.tsx";
import { FallbackChip } from "./Fallback.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ContextMeter, EffortPicker, QueuePanel } from "./TurnControls.tsx";
import type { ModelPick } from "./ModelMenu.tsx";
import { SpeedPicker } from "./SpeedPicker.tsx";
import { LimitChip } from "./Limits.tsx";
import { SETTLE_MS } from "../lib/settle.ts";
import { DESK_QUERY } from "../lib/phone.ts";
import { useDesk, usePhoneFocus } from "../lib/focus.ts";

// The two presses of Escape that open the rewind come within this time.
const ESC_TWICE_MS = 700;

// The box's tools draw again only when what they show changes, not with every render of the box (a
// turn that starts or ends, a key): a field drawn again is written again (React sets its name and
// type), and a list of panes that follow busy sessions changed many times a second for nothing.
// The permission menu's parts (Base UI popover, dialog, switch) load after the page; its place in the row is kept meanwhile.
const PermissionMenu = lazy(() => import("./PermissionMenu.tsx").then((m) => ({ default: m.PermissionMenu })));
const Pickers = {
  Mode: memo(function Mode({ sessionId, openSignal }: { sessionId: string; openSignal: number }) {
    return <Suspense fallback={<span className="k-mode-pick inline-block h-8 w-9 shrink-0" aria-hidden="true" />}><PermissionMenu sessionId={sessionId} openSignal={openSignal} /></Suspense>;
  }),
  Model: memo(ModelPicker), Effort: memo(EffortPicker), Speed: memo(SpeedPicker), Fallback: memo(FallbackChip), Limit: memo(LimitChip), Meter: memo(ContextMeter),
};
// The + in a session's message box on a desk: the mode, the model, the effort and the context in one popup. A key
// that asks for one of them (Alt M, Alt E, /permissions) opens it with that picker's own menu. The pickers stay
// mounted while it is closed (a picker that mounted with the ask would take it as its first value and open nothing),
// and an ask reaches its picker once the popup is in place: a menu placed against a trigger that is still hidden
// measures nothing, and its observer is told of the size twice in one frame.
// A popup the key opened is there for that one menu: it goes when the menu does (a choice or Escape), and the
// keyboard is back in the box, as it was when the pickers stood in the box's row. One a press on the + opened stays.
type Asks = { mode: number; model: number; effort: number };
function BoxMore({ asks, children }: { asks: Asks; children: (asks: Asks) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [given, setGiven] = useState(asks);
  const latest = useRef(asks);
  latest.current = asks;
  const shown = useRef(false);
  const byKey = useRef(false);
  const plus = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null);
  const key = `${asks.mode}|${asks.model}|${asks.effort}`, was = useRef(key);
  useEffect(() => {
    if (key === was.current) return;
    was.current = key;
    if (shown.current) setGiven(latest.current);
    // One a press opened that is still arriving stays the press's: it is given the ask when it is in place (settled).
    else if (!open) { byKey.current = true; setOpen(true); }
  }, [key]);
  const change = (o: boolean) => { if (!o) shown.current = byKey.current = false; setOpen(o); };
  const settled = (o: boolean) => { shown.current = o; if (o) setGiven(latest.current); };
  // The menu a key asked for is known by its trigger's own words (aria-expanded, aria-controls): once it was open
  // and is gone from the page, the popup the key opened closes. Not while the menu is still leaving: it is placed
  // against its trigger, and a trigger hidden under it changes the size its observer was just told.
  useEffect(() => {
    const el = popup.current;
    if (!open || !el) return;
    let menu = "", frame = 0, tries = 0;
    const close = () => {
      if (!byKey.current) return;
      if (menu && document.getElementById(menu) && tries++ < 90) { frame = requestAnimationFrame(close); return; }
      byKey.current = shown.current = false;
      setOpen(false);
      plus.current?.closest(".k-composer-box")?.querySelector<HTMLElement>("textarea")?.focus();
    };
    const look = () => {
      if (!byKey.current) return;
      const on = el.querySelector('[aria-expanded="true"]');
      cancelAnimationFrame(frame);
      if (on) { menu = on.getAttribute("aria-controls") || menu || "-"; tries = 0; }
      else if (menu) frame = requestAnimationFrame(close);
    };
    const mo = new MutationObserver(look);
    mo.observe(el, { subtree: true, attributes: true, attributeFilter: ["aria-expanded", "aria-controls"] });
    return () => { mo.disconnect(); cancelAnimationFrame(frame); };
  }, [open]);
  return (
    <Popover.Root open={open} onOpenChange={change} onOpenChangeComplete={settled}>
      <Popover.Trigger ref={plus} className="k-box-more grid size-8 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg data-popup-open:bg-hover" data-testid="box-more" aria-label="Mode, model and context" title="Mode, model and context">
        <Plus className="size-4" />
      </Popover.Trigger>
      <Popover.Portal keepMounted>
        <Popover.Positioner side="top" align="start" sideOffset={6} className="z-50">
          <Popover.Popup ref={popup} className="k-box-more-pop flex flex-col items-start gap-1 rounded-lg border border-line bg-raised p-1.5 shadow-3 outline-none" data-testid="box-more-popup">{children(given)}</Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
const FileInput = memo(function FileInput({ at, take }: { at: { current: HTMLInputElement | null }; take: { current: (files: File[]) => void } }) {
  return <input ref={at} type="file" multiple hidden data-testid="attach-input" onChange={(e) => { take.current([...(e.target.files ?? [])]); e.target.value = ""; }} />;
});

type Menu =
  | { kind: "slash"; query: string; start: number }
  | { kind: "file"; query: string; start: number }
  // An argument of an MCP prompt whose server suggests values (completion/complete).
  | ({ kind: "arg"; query: string } & PromptArg);

type Option = { key: string; label: ReactNode; detail?: string; disabled?: boolean; icon: ReactNode; apply: () => void };

const draftKey = (id?: string) => `keel.draft.${id ?? "new"}`;
const draftView = () => { const r = getUI().route; return r.name === "session" ? r.id : r.name === "new" ? "start" : r.name; };
// The key that queues a message for after the running turn, as this platform names it.
const queueKeys = keyLabel(QUEUE_KEYS).join(" ");
// Said once in a page's life, the first time Tab goes from a draft to the queue button.
let queueKeySaid = false;
// A desk-sized window: focus may go to the message box by itself there.
const DESK = matchMedia(DESK_QUERY);
// A window lower than this many rem is short: the toolbar keeps to one row.
const SHORT_REM = 28;
// How full the context must be for a phone's resting box to show its ring.
const REST_RING = 0.8;
// A finger, not a pointer and keys: hints name what is tapped.
const TOUCH = matchMedia("(hover: none) and (pointer: coarse)");
// A session's message box on a phone has no mic of its own: its tools row holds the conversation button instead (bridge.css,
// `.k-dictate`), and the keyboard dictates. The box says so where the mic would be looked for.
const MIC_AWAY = "Reply, or dictate with the keyboard's mic";

function useSlashItems() {
  const [, force] = useState(0);
  useEffect(() => slash.subscribe(() => force((n) => n + 1)), []);
  return slash.all();
}

// Images of kept sends being read back from the session's draft after a reload.
const reading = new Set<string>();
// The queued prompt of each box that is on its way, by its shelf: the next one goes after it.
const outgoing = new Map<string, Promise<void>>();
const MAX_FILES = 20;
// The box's text as this browser keeps it. A store with no room for it holds none, not an older text: the box
// then takes it from the durable copy (keepText in lib/drafts.ts).
const storeDraft = (key: string, text: string) => {
  try { if (text) return localStorage.setItem(key, text); } catch { /* full */ }
  try { localStorage.removeItem(key); } catch { /* storage is unavailable */ }
};

const heading = (d: SendDraft) => (d.state === "waiting" ? "Waiting for Keel" : d.state === "refused" ? (d.queue ? "Not queued" : "Not sent") : d.state === "unconfirmed" ? "Delivery unconfirmed" : "Saved draft");

// What Enter does where a card above the box holds the keyboard (`at` is the focused control, `card` its card).
function cardEnter(at: Element, card: Element) {
  const kind = (card as HTMLElement).dataset.testid;
  if (kind === "question") return "Enter answers the question above";
  if ((at as HTMLElement).dataset.testid === "allow-once") return "Enter allows once";
  return "The keys are on the request above";
}

const OFF_BRANCH = "You are reading another branch. Choose Reply from this branch to reply there, or Back to the current one.";

type ComposerProps = {
  // The session the box writes to (none: the start page). Only its id: the box is not drawn
  // again when the session's row changes.
  session?: { id: string };
  // `id` names the send: a session's route takes the same one once (see lib/resend.ts).
  onSend: (text: string, images: PromptBlock[], id?: string) => Promise<unknown> | void;
  // While a turn runs, Enter steers (the text joins the turn at its next model
  // call) and Ctrl Shift Enter (QUEUE_KEYS) or the queue button queues it for
  // after the turn. Tab queues nothing: with a draft it goes to the queue
  // button, so Tab then Enter queues.
  onQueue?: (text: string, images: PromptBlock[], id?: string) => Promise<unknown> | void;
  // The start box: makes a session with no first message and opens it, for a command typed
  // where no session exists yet (/goal starts one, as a plain prompt does).
  onStart?: () => Promise<{ id: string }>;
  // The start box: Alt+Enter and the Send menu's "Start in background" make the session
  // without opening it. The box empties and keeps the keyboard; the caller says it started.
  onSendBackground?: (text: string, images: PromptBlock[], id?: string) => Promise<unknown> | void;
  onStop?: () => void;
  // What Escape does when nothing is open (no menu, popup or side panel; default: stop a working turn).
  onEscape?: () => void;
  // What Stop stops when that is not the turn of the session shown (an agent's own work):
  // the button then says it in words. A turn's Stop is the same mark in every pane.
  stopLabel?: string;
  // What a Stop leaves going, said on the button ("its 3 agents go on"): the owner's Stop ends the turn only.
  stopLeaves?: string;
  working?: boolean;
  model: string;
  // A switch that asks first (the cache warning) returns its promise: until it
  // settles nothing is sent, so a message never leaves on the model being left.
  // `pick`: the effort set on the model's row (a session's picker sets both).
  onModel: (id: string, pick?: ModelPick) => unknown;
  workspace?: string; // the folder @-mentions search
  // Why nothing can be sent now (the place picked for a new session does not
  // answer): Enter says it and the draft stays in the box.
  hold?: string;
  autoFocus?: boolean;
  // A box with no session that rests as one line on a phone until it is tapped (the start box, while something waits above
  // the sessions' rows: the first answer is then in view).
  resting?: boolean;
  // The station that has the keys (several message boxes can be on screen): only it answers Alt+M.
  focus?: boolean;
  // The session's cards above the box (its plan and jobs, held messages):
  // they scroll with the queue and the kept messages.
  above?: ReactNode;
  // What waits on the owner's answer (requests of the session and of its
  // agents): shown last, nearest the box, and kept in view.
  asks?: ReactNode;
  // The session takes no message from here (another program runs it): the box gives way to this line, the cards stay.
  closed?: string;
};

export function Composer(props: ComposerProps) {
  if (props.closed) {
    return (
      <Tray asks={props.asks}>
        {props.above}
        <p className="rounded-lg border border-line bg-raised px-3 py-2 text-caption text-muted" data-testid="composer-closed">{props.closed}</p>
      </Tray>
    );
  }
  return <SessionComposer key={draftKey(props.session?.id)} {...props} />;
}

const SessionComposer = memo(function SessionComposer({
  session, onSend, onQueue, onStart, onSendBackground, onStop, onEscape, stopLabel, stopLeaves, working, model, onModel, workspace, autoFocus, resting, focus = true, hold, above, asks,
}: ComposerProps) {
  const sid = session?.id;
  const key = draftKey(sid);
  const shelf = shelfKey(sid);
  const dictationBox = sid ?? "start";
  const saved = useSendDrafts(shelf);
  const [text, commitText] = useState(() => localStorage.getItem(key) ?? "");
  const [newFilesReady, setNewFilesReady] = useState(!!sid);
  const openingNew = useRef<Promise<void> | undefined>(undefined);
  const pendingFileBatches = useRef(0);
  const [addingFiles, setAddingFiles] = useState(false);
  const [images, commitImages] = useState<Attachment[]>([]);
  // Resolve changes immediately so a late response reads the whole current
  // draft, including edits or attachments React has not painted yet.
  const draft = useRef({ text, images });
  const dictating = useRef<{
    base: Base;
    original: string;
    heard: string;
    edited?: boolean;
    send?: { queue: boolean; background: boolean; images: Attachment[]; points: Point[]; left: boolean; unwatch: () => void };
  } | null>(null);
  const writeText = (next: string) => commitText(draft.current.text = next);
  const setText = (next: SetStateAction<string>) => {
    const value = typeof next === "function" ? next(draft.current.text) : next;
    if (dictating.current && value !== draft.current.text) dictating.current.edited = true;
    if (!value) seeded.current = null; // sent or cleared: what comes next is the owner's
    writeText(value);
  };
  const setImages = (next: SetStateAction<Attachment[]>) => commitImages(draft.current.images = typeof next === "function" ? next(draft.current.images) : next);
  // What the owner pointed at on the page (lib/point.ts): each a chip in the box, with its picture among the
  // images. They are part of the draft, kept with it across a reload, and go with the message as their notes.
  const pointsKey = `keel.points.${sid ?? "new"}`;
  const [points, commitPoints] = useState<Point[]>(() => { try { return JSON.parse(localStorage.getItem(pointsKey) ?? "[]") as Point[]; } catch { return []; } });
  const pointed = useRef(points);
  // What a button put in this box last (a starter, a prompt that came back): while the box holds just that, none of it is the owner's.
  const seeded = useRef<{ text: string; images: string[] } | null>(null);
  // The preview and the send take the same snapshot, including Point's notes
  // and each crop's place among the pictures. Typing does not build the notes.
  const readDraft = useCallback(() => {
    const { text, images } = draft.current;
    const points = pointed.current;
    return { text: points.length ? withPoints(text, points, images.filter((a) => !a.file).map((a) => a.id)) : text, images };
  }, []);
  const setPoints = (next: SetStateAction<Point[]>) => {
    commitPoints(pointed.current = typeof next === "function" ? next(pointed.current) : next);
    try { if (pointed.current.length) localStorage.setItem(pointsKey, JSON.stringify(pointed.current)); else localStorage.removeItem(pointsKey); } catch { /* a full store keeps them for this page only */ }
  };
  // Another message takes the box: the one in it goes to the shelf whole, its attachments and points too.
  const setAside = () => {
    const now = readDraft();
    if (now.text.trim() || now.images.length) {
      const id = crypto.randomUUID();
      setSendDraft(shelf, id, { id, ...now, queue: false, state: "parked" });
    }
    setText("");
    setImages([]);
    setPoints([]);
  };
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [sel, setSel] = useState(0);
  const [files, setFiles] = useState<{ path: string; dir: boolean }[]>([]);
  const [suggested, setSuggested] = useState<{ for: string; values: string[] }>({ for: "", values: [] });
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // The box takes the keyboard as its page or its session opens: once, and not from a control
  // the owner went to since (lib/self-focus.ts). It is drawn when its session and its chunks
  // are in, which may be long after; an autofocus attribute takes the keyboard whenever that is.
  const took = useRef(false);
  useLayoutEffect(() => {
    if (!autoFocus || took.current) return;
    took.current = true;
    openFocus(ref.current);
  }, []);
  const queueButton = useRef<HTMLButtonElement>(null);
  const enterSends = useUI((s) => s.enterSends);
  // Reading another branch from search: a reply would go to the session's own branch, so ask first.
  const previewEvent = useUI((s) => (session && s.preview?.session === session.id ? s.preview.event : null));
  // Read only while a version is previewed: the events change with every step of a turn.
  const sessionEvents = useStore((s) => (session && previewEvent ? s.events[session.id] : undefined));
  const head = useStore((s) => (session && previewEvent ? s.sessions[session.id]?.head ?? null : null));
  const offBranch = !!previewEvent && !!sessionEvents?.some((e) => e.id === previewEvent) && !lineage(sessionEvents!, head).some((e) => e.id === previewEvent);
  const modelSignal = useUI((s) => s.modelMenu);
  const [pickerSignal, setPickerSignal] = useState(0);
  const lastSignal = useRef(modelSignal);
  useEffect(() => {
    if (modelSignal !== lastSignal.current && focus) setPickerSignal((n) => n + 1);
    lastSignal.current = modelSignal;
  }, [modelSignal]);
  // The effort menu's key opens it in the box that has the focus, as the model's does.
  const effortSignal = useUI((s) => s.effortMenu);
  const [effortOpen, setEffortOpen] = useState(0);
  const lastEffort = useRef(effortSignal);
  useEffect(() => {
    if (effortSignal !== lastEffort.current && focus) setEffortOpen((n) => n + 1);
    lastEffort.current = effortSignal;
  }, [effortSignal]);
  // /permissions, or the word in the top bar, opens the mode menu in the box that has the focus; a phone's resting box shows its tools first.
  const modeSignal = useUI((s) => s.permMenu);
  const [modeOpen, setModeOpen] = useState(0);
  const lastMode = useRef(modeSignal);
  useEffect(() => {
    if (modeSignal !== lastMode.current && focus) { setTapped(true); setModeOpen((n) => n + 1); }
    lastMode.current = modeSignal;
  }, [modeSignal]);
  // The Point key turns the page into a picker for the box that has the focus; the row in the box's + does for its own.
  const pointSignal = useUI((s) => s.pointAsk);
  const lastPoint = useRef(pointSignal);
  const pointing = useRef(false);
  const point = async () => {
    if (pointing.current && !document.querySelector(".k-point-sheet")) return;
    pointing.current = true;
    try {
      const got = await (await import("../lib/point.ts")).pick();
      if (!got || !mounted.current) return;
      let image: string | undefined;
      await openingNew.current;
      if (!mounted.current) return;
      if (got.crop && room() > 0) {
        const a = await toAttachment(got.crop, sid);
        if (!mounted.current) return;
        setImages((cur) => [...cur, a]);
        void keep(a);
        image = a.id;
      }
      setPoints((cur) => [...cur, { id: crypto.randomUUID(), ...got.point, ...(image && { image }) }]);
      setTapped(true);
      ref.current?.focus();
    } catch (e) {
      setNotice("The element could not be read.");
      reportError(e, { kind: "point" });
    } finally {
      pointing.current = false;
    }
  };
  useEffect(() => {
    if (pointSignal !== lastPoint.current && focus) void point();
    lastPoint.current = pointSignal;
  }, [pointSignal]);
  const unpoint = (p: Point) => {
    setPoints((cur) => cur.filter((x) => x.id !== p.id));
    const a = draft.current.images.find((x) => x.id === p.image);
    if (!a) return;
    removeFile(a);
  };
  const lastEsc = useRef(0);
  const seed = useUI((s) => (s.composerSeed && s.composerSeed.session === session?.id ? s.composerSeed : null)); // only this box's
  const connected = useStore((s) => s.connected);
  // The desktop app's words for the daemon away, where its title bar says them (Stale.tsx).
  const appSays = useAppSays();
  const synced = useStore((s) => s.synced);
  const slashItems = useSlashItems();
  const [switching, setSwitching] = useState(false);
  const pick = useRef(onModel);
  pick.current = onModel;
  // One function for the box's life: the model list is not drawn again at every key.
  const pickModel = useMemo(() => (id: string, p?: ModelPick) => {
    const r = pick.current(id, p);
    if (!(r instanceof Promise)) return;
    setSwitching(true);
    r.finally(() => setSwitching(false));
  }, []);
  const info = useStore((s) => s.models.find((m) => m.id === model));

  // The session's server draft: files kept until sent, and whatever was put
  // in from outside (text is added to the box once, then emptied there).
  const have = useRef(new Set<string>()); // draft files already in the box
  // The server draft takes 20 attachments, including those of kept sends.
  const held = () => (sid ? savedAttachments(shelf) : 0);
  const room = () => MAX_FILES - draft.current.images.length - held();
  const keep = (a: Attachment) => {
    if (sid) have.current.add(a.id);
    const write = sid ? keepDraftFile(sid, a) : keepNewDraftFile(a).then(() => true, (error) => {
      reportError(error, { at: "new draft keep" });
      return false;
    });
    return write.then((saved) => {
      if (!saved && mounted.current && draft.current.images.some((item) => item.id === a.id)) setNotice(`${a.name} is attached in this window. Keel could not save it for a reload.`);
    });
  };
  const drop = async (files: Attachment[]) => {
    if (sid) await Promise.all(files.map((a) => dropDraftFile(sid, a.id)));
    else await dropNewDraftFiles(files.map((a) => a.id));
  };
  const removeFile = (a: Attachment) => {
    setImages((cur) => cur.filter((x) => x.id !== a.id));
    void drop([a]).catch((e) => {
      reportError(e, { at: "new draft drop" });
      if (mounted.current) setNotice(`Keel could not remove ${a.name} from the saved draft.`);
    });
  };
  useLayoutEffect(() => {
    if (sid) return;
    let live = true;
    const removed = new Set<string>();
    let opening = true;
    const off = onNewDraftDrop((ids) => {
      if (opening) for (const id of ids) removed.add(id);
      if (draft.current.images.some((a) => ids.includes(a.id))) setImages((cur) => cur.filter((a) => !ids.includes(a.id)));
      if (pointed.current.some((p) => p.image && ids.includes(p.image))) setPoints((cur) => cur.filter((p) => !p.image || !ids.includes(p.image)));
    });
    openingNew.current = newDraftFiles().then((files) => {
      if (live) setImages((cur) => {
        const existing = new Set(cur.map((a) => a.id));
        const restored = files.filter((a) => !removed.has(a.id) && !existing.has(a.id) && !hasSavedImage(shelf, a.id));
        return [...restored, ...cur];
      });
    }).catch((e) => {
      if (live) setNotice("Keel could not read the attachments saved with this draft.");
      reportError(e, { at: "new draft read" });
    }).finally(() => { opening = false; removed.clear(); if (live) setNewFilesReady(true); });
    return () => { live = false; off(); };
  }, [sid]);
  useEffect(() => {
    if (!sid) return;
    let live = true;
    let tookAt = 0; // the write whose text is in the box already: a repeat of it adds nothing
    let places = new Map<string, number>(); // the draft's latest file order, including uploads
    const take = async (d: Draft) => {
      if (!live) return;
      if (d.text && d.text_ms !== tookAt) {
        const add = d.text;
        tookAt = d.text_ms ?? 0;
        setText((cur) => (cur.trim() ? `${cur}${cur.endsWith("\n") ? "" : "\n"}${add}` : add));
        if (d.text_ms !== undefined) textTaken(sid, d.text_ms);
        setNotice(d.origin && d.origin !== "page" ? `Text added from ${d.origin}.` : "Text added from outside the page.");
      }
      const files = draftFiles(d);
      places = new Map(files.map((f, i) => [f.id, i]));
      const now = places;
      draftListed(now.keys());
      setImages((cur) => cur.filter((a) => (a.file && !d.uploads) || now.has(a.id) || isKeeping(a)));
      for (const f of files) {
        if (have.current.has(f.id) || hasSavedImage(shelf, f.id)) continue;
        have.current.add(f.id);
        try {
          const a = await fromServer(sid, f);
          // Gone meanwhile, or dropped by a newer update while it loaded: not added.
          // Another draft frame can restore a file reference while an older
          // picture is still downloading. Keep the owner's selection order.
          if (a && live && places.has(a.id) && !hasSavedImage(shelf, a.id)) setImages((cur) => cur.some((x) => x.id === a.id) ? cur
            : [...cur, a].sort((l, r) => (places.get(l.id) ?? Infinity) - (places.get(r.id) ?? Infinity)));
        } catch (e) {
          have.current.delete(f.id);
          reportError(e, { at: "draft image" });
        }
      }
    };
    // A read answered after a keep of this page started or finished may be from before the keep
    // (a fork puts a picture in a new box as the box reads its draft): it is read again, so the
    // draft taken is one asked for with every keep known. A picture was lost from the box that way.
    const read = async (): Promise<void> => {
      const at = keeps();
      const d = await getDraft(sid);
      return live && keeps() !== at ? read() : take(d);
    };
    // (Read as the page loads, once, at its socket's open; a box that mounts after reads at once.)
    const again = readAtOpen(() => (live ? read().catch(reportUnlessGone) : Promise.resolve()), "draft");
    const off = onFeature({
      frame: (f) => { if (f.name === "draft" && f.session_id === sid) take(f.data as Draft); },
      reconnect: again,
    });
    return () => { live = false; off(); have.current.clear(); };
  }, [sid]);

  // An image a kept send holds is that send's: it leaves this box. In the
  // page that sent it the box was emptied already; another tab on the session
  // learns of it here, when the shelf it shares takes the image, and would
  // else send it again with its own next message.
  useEffect(() => {
    if (draft.current.images.some((a) => hasSavedImage(shelf, a.id))) setImages((cur) => cur.filter((a) => !hasSavedImage(shelf, a.id)));
  }, [saved]);

  // After a reload the shelf knows its images by reference: read them from the
  // session's draft. One the draft no longer has is named on its item.
  // A read that failed (the daemon was away) is made again when the page
  // reconnects: until an image is read its item can be neither sent nor restored.
  const [reread, setReread] = useState(0);
  useEffect(() => onFeature({ reconnect: () => setReread((n) => n + 1) }), []);
  useEffect(() => {
    for (const d of saved) for (const a of d.images) {
      if (d.state === "done" || !unread(a) || reading.has(a.id)) continue;
      reading.add(a.id);
      const read = sid ? fromServer(sid, { id: a.id, name: a.name, mime: a.media_type, bytes: a.bytes, origin: null, added_ms: 0 }) : newDraftFile(a.id);
      read.then((got) => setSendImage(shelf, d.id, a.id, got))
        .catch((e) => reportError(e, { at: "kept image" }))
        .finally(() => reading.delete(a.id));
    }
  }, [saved, sid, reread]);
  // One live region, mounted before any item: it says each kept item once.
  const told = useRef(new Set<string>());
  const [said, setSaid] = useState("");
  useEffect(() => {
    const fresh = saved.filter((d) => shown(d) && !told.current.has(`${d.id} ${d.state}`));
    for (const d of fresh) told.current.add(`${d.id} ${d.state}`);
    const d = fresh.at(-1);
    if (d) setSaid([`${heading(d)}: ${d.text.trim() || "attachments only"}`, d.state !== "parked" && d.error].filter(Boolean).join(". "));
  }, [saved]);

  const heldText = useRef(false);
  useEffect(() => {
    storeDraft(draftKey(session?.id), text);
    // (An empty box takes the kept text out only when it held some in this page's life: a box
    // that starts empty has yet to ask for what was kept.)
    if (text || heldText.current) keepText(draftKey(session?.id), text);
    heldText.current = !!text;
  }, [text, session?.id]);
  // What was typed in the last seconds before the browser's own process ended is not in
  // localStorage yet: the box takes it from where it was kept durably (lib/drafts.ts).
  useEffect(() => {
    let live = true;
    let off: (() => void) | undefined;
    const restore = async () => {
      if (!localStorage.getItem(key)) {
        const was = await keptText(key);
        if (live && was && !draft.current.text && !localStorage.getItem(key)) setText(was);
      }
      if (live && sid) off = onPanelText(sid, (addition, inline) => {
        const next = appendDraftText(draft.current.text, addition, inline);
        storeDraft(key, next); // Keep the draft before acknowledging the addition, even if this window closes.
        setText(next);
      });
    };
    void restore();
    return () => { live = false; off?.(); };
  }, [key, sid]);
  const unsent = !!text.trim() || images.length > 0 || points.length > 0;
  const hasUnsent = unsent || saved.some((d) => d.state === "refused" || d.state === "parked" || d.state === "waiting");
  useEffect(() => (sid ? draftHere(sid, hasUnsent) : undefined), [hasUnsent, sid]);
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    const gone = () => draftGone(sid);
    addEventListener("pagehide", gone);
    return () => { removeEventListener("pagehide", gone); gone(); };
  }, [session?.id]);
  useEffect(() => {
    if (!seed || !newFilesReady) return;
    setUI({ composerSeed: null }); // consumed: another message box mounted later must not take it
    if (seed.replacing !== undefined) { setText((cur) => (cur === seed.replacing ? "" : cur)); return; }
    // Words the owner has not sent are not replaced: they are set aside. What a button put here goes with the next one.
    const last = seeded.current, now = draft.current;
    if (!seed.append && last && now.text === last.text && !pointed.current.length && now.images.every((a) => last.images.includes(a.id))) now.images.forEach(removeFile);
    else if (!seed.append && now.text.trim() && now.text !== seed.text) setAside();
    setText((cur) => seed.append ? appendDraftText(cur, seed.text, seed.append === "inline") : seed.text);
    if (seed.notice) setNotice(seed.notice);
    // Attachments in their order: a picture is kept in the server draft like a pasted one.
    const add = (seed.blocks ?? []).map(fromBlock).slice(0, Math.max(0, room()));
    // (An appended text joins the owner's, and one with a notice is what they typed.)
    seeded.current = seed.append || seed.notice ? null : { text: seed.text, images: add.map((a) => a.id) };
    if (add.length) {
      setImages((cur) => [...cur, ...add]);
      for (const a of add) void keep(a);
    }
    // (What the owner asked to have put in the box: the keyboard goes with it as theirs.)
    requestAnimationFrame(() => {
      const el = ref.current;
      if (el) { ownFocus(el, true); el.setSelectionRange(el.value.length, el.value.length); }
    });
  }, [seed, newFilesReady]);

  // The box grows with its text up to two fifths of the window, measured again
  // when the window or the text size changes; the pane's height can still
  // shrink it (see Tray).
  const scale = useUI((s) => s.scale);
  // A window few lines high (small, or large text): the tools take one row.
  // A phone's box keeps its tools to one row too: the conversation has the screen.
  const low = () => innerHeight < SHORT_REM * parseFloat(getComputedStyle(document.documentElement).fontSize) || !DESK.matches;
  const [short, setShort] = useState(low);
  // On a phone, in a conversation, the box rests as one line: its tools show
  // once it is tapped (or holds a draft, a file, a note to read, a running
  // turn's Stop) and go when the next tap lands outside it. A tap in a menu
  // the box opened (the model list) is inside.
  const boxEl = useRef<HTMLDivElement>(null);
  const [tapped, setTapped] = useState(false);
  const [narrow, setNarrow] = useState(!DESK.matches);
  useEffect(() => {
    const on = () => setNarrow(!DESK.matches);
    DESK.addEventListener("change", on);
    return () => DESK.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    if (!tapped) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      // A tap beside a menu the box opened (the model list's sheet) closes that menu: it is not a
      // tap away from the box. The tools stay, with the control the menu hangs from.
      if (boxEl.current?.querySelector('[aria-expanded="true"]')) return;
      // The tray and box share their pane's height. Keep the box still while its neighboring
      // card takes a press, so closing the box's tools does not move the target before click.
      if (boxEl.current && t?.closest(".k-tray") && t.closest(".k-compose-in")?.contains(boxEl.current)) return;
      // (The start box's own pickers are part of it: the folder's list opens from them while the box is open.)
      if (t && !boxEl.current?.contains(t) && !t.closest?.('[role="listbox"], [role="menu"], [role="dialog"], [data-base-ui-portal], [data-keeps-box]')) setTapped(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [tapped]);
  // What the box shows of a turn that runs (its hint, Stop, Queue): at once for a turn sent from this box
  // or while the box has the keyboard, and for one that started elsewhere (a report, a loop, another
  // device) once it has run SETTLE_MS, as the list shows it: a turn of a second came and went with the
  // box's tools moving twice.
  const sentHere = useRef(0);
  const [runShown, setRunShown] = useState(!!working);
  useEffect(() => {
    if (!working) return setRunShown(false);
    if (Date.now() - sentHere.current < 5000) return setRunShown(true);
    const t = setTimeout(() => setRunShown(true), SETTLE_MS);
    return () => clearTimeout(t);
  }, [working]);
  // Where a key would act on the turn (the box has the keyboard: Enter steers, Esc stops), Stop and Queue are there at once.
  const [keysHere, setKeysHere] = useState(false);
  // Whether something waits above the box (what the phone's style sheet reads as data-asking), and what the card
  // that holds the keyboard does with Enter: the box's hint says it, so Enter is never two things on one screen.
  const [asking, setAsking] = useState(false);
  const [cardKeys, setCardKeys] = useState<string | null>(null);
  useEffect(() => {
    const look = () => {
      const at = document.activeElement;
      const card = at?.closest("[data-ask-card]");
      const mine = !!card && !!boxEl.current?.closest(".k-session")?.contains(card);
      setCardKeys(mine ? cardEnter(at!, card!) : null);
    };
    // (A focus that leaves is read once the next one has landed.)
    const later = () => setTimeout(look, 0);
    document.addEventListener("focusin", look);
    document.addEventListener("focusout", later);
    return () => { document.removeEventListener("focusin", look); document.removeEventListener("focusout", later); };
  }, []);
  const busy = !!working && (runShown || keysHere);
  // A large text size on a phone leaves the hint room for two short words: the queue button names itself.
  const crowded = useCrowded();
  // (Whether the box rests follows the turn itself: it changes the box's height, which a turn that has begun to stream must not see change.)
  // Focus on a desk: the box is one line, the field with Send beside it; the mode, the model and the context are
  // behind its + (BoxMore, lib/focus.ts).
  // A phone's Focus: the box is one line too, the field with the plus, the queue, Stop and Send beside it, each a
  // line's icon (a finger's target round it). Attach and speech are behind the plus with the pickers.
  const phoneLine = usePhoneFocus() && !!session;
  // On a desk a session's box is one line in every view: the field and the few tools used while typing. What the
  // next turn runs with (mode, model, effort, context) is behind its +. The start page's box keeps them in sight.
  const desk = useDesk();
  const layoutOneLine = !!session && (desk || phoneLine);
  // Moving the picker between the row and the + menu unmounts its combobox.
  // Finish the open choice before moving it, including its closing animation.
  const [pickerLayout, setPickerLayout] = useState<boolean | null>(null);
  const oneLine = pickerLayout ?? layoutOneLine;
  const returnToPicker = useRef(false);
  const modelMenuActive = useCallback((active: boolean) => {
    if (active) { setPickerLayout((prior) => prior ?? layoutOneLine); return; }
    returnToPicker.current = pickerLayout !== null && pickerLayout !== layoutOneLine;
    setPickerLayout(null);
  }, [layoutOneLine, pickerLayout]);
  useLayoutEffect(() => {
    if (!returnToPicker.current || pickerLayout !== null) return;
    returnToPicker.current = false;
    if (document.activeElement === document.body) {
      boxEl.current?.querySelector<HTMLElement>(oneLine ? ".k-box-more" : ".k-model-pick")?.focus({ preventScroll: true });
    }
  }, [oneLine, pickerLayout]);
  const rest = narrow && (!!session || !!resting) && !tapped && !text && !images.length && !points.length && !working && !notice && synced;
  // Untouched and holding nothing, whatever runs: while a card waits above it on a phone, the box rests as its
  // one line then, Stop included, until a tap brings its tools (bridge.css).
  const calm = narrow && (!!session || !!resting) && !tapped && !text && !images.length && !points.length && !notice;
  // Whether the window is low changes with the window and the text size, never with what is
  // typed: it is not asked at every key (the question makes the browser style the whole page
  // on the spot, a reply that streams above included).
  const lowAt = useRef<number | null>(null);
  // What the box's least heights were measured for: a key that leaves it so (most keys: the
  // draft keeps its lines) measures the text alone, and the page is laid out once less.
  const shapeAt = useRef({ key: "", least: "" });
  const fit = (resized = false) => {
    if (resized || lowAt.current !== scale) { lowAt.current = scale; setShort(low()); }
    const el = ref.current;
    if (!el) return;
    const row = el.parentElement!, box = row.parentElement!;
    const line = box.hasAttribute("data-line");
    // The text is measured with the box held at the height it has: measured in a box left
    // free, a draft of several lines is one row high for that moment, the conversation
    // above takes the room, the browser moves its scroll up to fit, and it stays there
    // (a reply that streams then brings it back down, at every key).
    const width = el.clientWidth;
    box.style.height = `${box.getBoundingClientRect().height}px`;
    box.style.flex = "none";
    el.style.minHeight = "";
    el.style.height = "auto";
    const h = Math.min(el.scrollHeight, Math.round(innerHeight * 0.4));
    el.style.height = `${h}px`;
    const shape = `${resized}|${h}|${width}|${innerHeight}|${!!el.value}|${scale}|${short}|${images.length}|${points.length}|${notice}|${synced}|${info?.id}|${working}|${rest}|${line}`;
    if (!resized && shape === shapeAt.current.key) {
      el.style.minHeight = shapeAt.current.least;
      box.style.height = box.style.flex = "";
      return;
    }
    // What the pane's height cannot take from it: two lines of a draft that has them (one
    // of an empty box, whose hint may wrap), and from the box: those lines with what is
    // above and under them (the attachments, the tools), so the tools never leave the box.
    const cs = getComputedStyle(el);
    const least = Math.min(h, Math.ceil((el.value ? 2 : 1) * parseFloat(cs.lineHeight) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)));
    el.style.minHeight = `${least}px`;
    shapeAt.current = { key: shape, least: `${least}px` };
    box.style.height = box.style.flex = "";
    // In parts of a pixel, as they are laid out: whole pixels add up to more than the box is
    // high at a text size that makes its rows fractional, and the box would grow by the rest.
    let under = 0, rowMin = least;
    // (What lies over the box, like the resting box's tools button, takes no room under the text.)
    for (let x = el.nextElementSibling as HTMLElement | null; x; x = x.nextElementSibling as HTMLElement | null) {
      if (getComputedStyle(x).position === "absolute") continue;
      const height = x.getBoundingClientRect().height;
      if (line) rowMin = Math.max(rowMin, height);
      else under += height;
    }
    // The attachments give way to a long draft down to one row (it scrolls), so what is above
    // the text counts that row, not all of them.
    const strip = box.querySelector<HTMLElement>(':scope > [data-testid="attachments"]');
    const yields = strip ? strip.getBoundingClientRect().height - parseFloat(getComputedStyle(strip).minHeight) : 0;
    const above = (line ? row : el).getBoundingClientRect().top - box.getBoundingClientRect().top - Math.max(0, yields);
    box.style.minHeight = `${above + rowMin + under + parseFloat(getComputedStyle(box).borderBottomWidth)}px`;
  };
  const fitNow = useRef(fit);
  fitNow.current = fit;
  // Measured again only when what it measures changed: a turn that starts or ends changes the hint,
  // and a hint of the same length in a box of the same width is the same height (each measure writes the box's styles).
  const fitSig = useRef("");
  useEffect(() => {
    const el = ref.current;
    const sig = el ? `${el.value}|${el.placeholder}|${el.clientWidth}|${scale}|${short}|${images.length}|${points.length}|${notice}|${synced}|${rest}|${info?.id ?? ""}` : "";
    if (!el || sig !== fitSig.current) { fitSig.current = sig; fit(); }
    const resized = () => fit(true);
    addEventListener("resize", resized);
    return () => removeEventListener("resize", resized);
  }, [text, scale, short, images.length, points.length, notice, synced, info, busy, rest]);
  // A pane made wider or narrower (its divider, the list, a side panel) wraps the draft and
  // the tools anew with no resize of the window: measured again then, a frame later (a size
  // written inside the observer's own call would loop it), not at the next key.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0, width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitNow.current());
    });
    ro.observe(el);
    return () => { ro.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);
  useEffect(() => {
    if (!session?.id) return;
    const onRefusal = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== session.id) return;
      e.preventDefault();
      setNotice("Restore this session before working in it again.");
    };
    addEventListener("keel:archived-refusal", onRefusal);
    return () => removeEventListener("keel:archived-refusal", onRefusal);
  }, [session?.id]);

  const takeFiles = useRef((list: File[]) => {});
  takeFiles.current = (list: File[]) => void addFiles(list);
  const addFiles = async (list: File[]) => {
    if (!list.length) return;
    pendingFileBatches.current++;
    setAddingFiles(true);
    try {
      // Keep selection order on disk. Once the last file is in the box a send
      // can take it immediately: dropping a sent file already waits for its keep.
      let previous = openingNew.current;
      for (const f of list) {
        await previous;
        if (!mounted.current) return;
        try {
          const a = await toAttachment(f, sid);
          if (!mounted.current) return;
          if (room() <= 0) {
            setNotice(held() ? `Not attached: the draft takes ${MAX_FILES} files, counting the kept messages above. Send or discard one first.` : `Not attached: a message takes at most ${MAX_FILES} files.`);
            continue;
          }
          setImages((cur) => [...cur, a]);
          previous = keep(a);
        } catch (e) {
          setNotice(String((e as Error).message));
          reportError(e, { kind: "attach" });
        }
      }
    } finally {
      if (--pendingFileBatches.current === 0 && mounted.current) setAddingFiles(false);
    }
  };
  // What the desktop app read from the clipboard for a paste here: its pictures are attached.
  // One that did not come is said, not dropped in silence. True when the paste is taken.
  const fromApp = (got: Pasted | null): boolean => {
    if (!got || got.failed) {
      setNotice(got ? "The picture on the clipboard could not be read." : "The clipboard was not read in time. Paste again, or attach the picture as a file.");
      return true;
    }
    const files = pastedFiles(got.images);
    if (files.length) addFiles(files);
    return files.length > 0;
  };
  // The paste keys as the app hands them over (lib/paste-key.ts): a picture is this box's, as
  // it is in a paste event that carries one; text is put in at the caret by the sender.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = (e: Event) => { if (fromApp((e as CustomEvent<Pasted | null>).detail)) e.preventDefault(); };
    el.addEventListener(PASTED, on);
    return () => el.removeEventListener(PASTED, on);
  });

  // The menu under the caret: "/" at the start, "@" after a space. One closed
  // with Escape stays closed while the caret is in the same word.
  const closed = useRef<string | null>(null);
  const detect = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const sm = before.match(/^\/([\w:.-]*)$/);
    const fm = sm ? null : before.match(/(^|\s)@([^\s@]*)$/);
    // (Suggested once something is typed of it: an empty argument leaves Enter to send.)
    const am = sm ? null : promptArgAt(before, completedPrompt);
    const next: Menu | null = sm ? { kind: "slash", query: sm[1]!, start: 0 }
      : am && am.value && !/\s/.test(am.value.slice(0, 1)) ? { kind: "arg", query: am.value, ...am }
      : fm ? { kind: "file", query: fm[2]!, start: caret - fm[2]!.length - 1 } : null;
    if (!next || closed.current !== `${next.kind} ${next.start}`) closed.current = null;
    if (!next || closed.current) return setMenu(null);
    // (The servers' prompts and the agent's commands are read when the menu opens, not at each key typed in it.)
    if (next.kind === "slash" && menu?.kind !== "slash") { loadMcpPrompts(); if (sid) loadAgentCommands(sid); }
    setMenu(next);
  };

  useEffect(() => {
    if (menu?.kind !== "file" || !workspace) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/fs/files?path=${encodeURIComponent(workspace)}&q=${encodeURIComponent(menu.query)}`, { signal: ctl.signal })
        .then((r) => r.json())
        .then((r) => setFiles(r.hits ?? []))
        .catch((e) => e.name !== "AbortError" && reportError(e, { kind: "file-search" }));
    }, 60);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [menu?.kind, menu?.query, workspace]);

  // What the prompt's server suggests for the argument being typed, asked a moment after the last key.
  const argKey = menu?.kind === "arg" ? JSON.stringify([menu.server, menu.prompt, menu.arg, menu.query, menu.context]) : "";
  useEffect(() => {
    if (menu?.kind !== "arg") return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/mcp/servers/${encodeURIComponent(menu.server)}/complete`, { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: { type: "ref/prompt", name: menu.prompt }, argument: { name: menu.arg, value: menu.query }, context: menu.context }) })
        .then((r) => r.json())
        .then((r) => setSuggested({ for: argKey, values: Array.isArray(r.values) ? r.values : [] }))
        .catch((e) => e.name !== "AbortError" && reportError(e, { kind: "mcp-complete" }));
    }, 120);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [argKey]);

  // The session as it is when a command asks, not as it was when the box was drawn.
  const started = useRef<string>(undefined); // the session the running command made from the New box
  const ctx = {
    get session() { return sid ? getState().sessions[sid] : undefined; },
    setText,
    start: !sid && onStart ? async () => { const s = await onStart(); started.current = s.id; return getState().sessions[s.id] ?? (s as Session); } : undefined,
  };
  const runSlash = async (item: SlashItem, arg: string) => {
    if (!item.run) return setNotice(`/${item.id} is not available yet.`);
    // A command that prompts the model is held like a typed message while another branch is read.
    if (item.sends && offBranch) { setMenu(null); return setNotice(OFF_BRANCH); }
    setNotice(null);
    setText("");
    setMenu(null);
    started.current = undefined;
    try { await item.run(arg, ctx); } catch (e) {
      // Nothing ran: the command as typed comes back, unless something new was typed. One that
      // made a session has left this box for that session's.
      const typed = `/${item.id}${arg ? ` ${arg}` : ""}`, notice = String((e as Error).message);
      if (started.current) seedComposer(typed, started.current, { notice });
      else {
        setText((cur) => cur || typed);
        setNotice(notice);
      }
      if (!(e as { usage?: boolean }).usage) reportError(e, { kind: "slash", id: item.id }); // a mistyped argument is not a failure
    }
  };

  // While the command menu is open, what it offers follows the session as it changes.
  const listed = useStore((s) => (sid && menu?.kind === "slash" ? s.sessions[sid] : undefined));
  const options = useMemo<Option[]>(() => {
    if (!menu) return [];
    if (menu.kind === "slash") {
      return slashItems
        .filter((i) => !i.when || i.when(ctx))
        .map((i) => ({ i, s: fuzzy(menu.query, (i.word ?? i.id) + " " + i.label) }))
        .filter((x) => x.s > 0)
        // (In an agent's session its own commands come first: they are what it answers to.)
        .sort((a, b) => Number(!!b.i.run) - Number(!!a.i.run) || Number(!!b.i.typed) - Number(!!a.i.typed) || b.s - a.s)
        .map(({ i }) => ({
          key: i.id,
          icon: <Slash className="size-3.5" />,
          label: (
            <>
              <span className="font-medium text-fg">/{i.word ?? i.id}</span>
              {i.hint && <span className="ml-1.5 text-faint">{i.hint}</span>}
            </>
          ),
          detail: i.run ? i.label : "not available yet",
          disabled: !i.run,
          apply: () => {
            if (!i.run) return setNotice(`/${i.id} is not available yet.`);
            // An agent's command goes as typed: with an input to give, the box waits for it.
            if (i.typed) {
              setMenu(null);
              if (i.hint) { setText(`/${i.word ?? i.id} `); ref.current?.focus(); }
              else { setText(`/${i.word ?? i.id}`); submit(); }
              return;
            }
            // A command whose argument is optional ("[...]") runs when typed in full; otherwise the argument is asked for.
            if (i.hint && !(i.hint.startsWith("[") && menu.query === i.id)) { setText(`/${i.id} `); setMenu(null); ref.current?.focus(); }
            else runSlash(i, "");
          },
        }));
    }
    if (menu.kind === "arg") {
      if (suggested.for !== argKey) return [];
      // A value with a space fills only the last argument; what is typed already is nothing to suggest.
      return suggested.values.filter((v) => v !== menu.query && (menu.last || !/\s/.test(v))).map((v) => ({
        key: v,
        icon: <CornerDownRight className="size-3.5" />,
        label: <span className="font-mono text-caption text-fg">{v}</span>,
        detail: menu.arg,
        apply: () => {
          const el = ref.current!;
          const caret = el.selectionStart;
          const insert = menu.last ? v : `${v} `;
          const next = text.slice(0, menu.start) + insert + text.slice(caret);
          setText(next);
          const pos = menu.start + insert.length;
          // The last argument stays chosen: its menu does not open again on the same word.
          if (menu.last) closed.current = `arg ${menu.start}`;
          requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); detect(next, pos); });
          setMenu(null);
        },
      }));
    }
    // Another session named by its title (or a part of its id): a short pointer to it goes into the prompt, never its history.
    const sessions = menu.query ? Object.values(getState().sessions)
      .filter((o) => o.id !== sid && !o.archived)
      .map((o) => ({ o, s: Math.max(fuzzy(menu.query, o.title || ""), menu.query.length >= 6 && o.id.toLowerCase().includes(menu.query.toLowerCase()) ? 50 : 0) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.o.updated - a.o.updated)
      .slice(0, 4)
      .map(({ o }): Option => ({
        key: `session:${o.id}`,
        icon: <MessageSquare className="size-3.5" />,
        label: <span className="text-fg" data-testid="mention-session">{o.title || "Untitled"}</span>,
        detail: "session",
        apply: () => {
          const el = ref.current!;
          const caret = el.selectionStart;
          const start = menu.start;
          // The word stays closed while the pointer is on its way: the box's own select event reads the mention again.
          closed.current = `file ${start}`;
          setMenu(null);
          const mention = draft.current.text.slice(start, caret);
          api<{ pointer: string }>(`/api/sessions/${o.id}/pointer`).then((r) => {
            // The box as it is now: words typed since stay, and a mention that is gone (sent, edited) takes no pointer.
            const now = draft.current.text;
            if (!mounted.current || now.slice(start, caret) !== mention) return;
            const rest = now.slice(caret);
            const put = /^\s/.test(rest) ? r.pointer : `${r.pointer} `;
            const pos = Math.max(el.selectionStart, caret) + put.length - mention.length;
            setText(now.slice(0, start) + put + rest);
            requestAnimationFrame(() => el.setSelectionRange(pos, pos));
          }, (e) => { setNotice(`The session could not be named: ${(e as Error).message}`); reportError(e, { kind: "session-mention" }); });
        },
      })) : [];
    return [...sessions, ...files.map((f) => ({
      key: f.path,
      icon: f.dir ? <Folder className="size-3.5" /> : <FileIcon className="size-3.5" />,
      label: <span className="font-mono text-caption text-fg">{f.path}</span>,
      apply: () => {
        const el = ref.current!;
        const caret = el.selectionStart;
        const insert = `@${f.path}${f.dir ? "" : " "}`;
        const next = text.slice(0, menu.start) + insert + text.slice(caret);
        setText(next);
        const pos = menu.start + insert.length;
        requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); detect(next, pos); });
        if (!f.dir) setMenu(null);
      },
    }))];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, slashItems, files, text, listed, suggested, argKey]);

  useEffect(() => setSel(0), [menu?.kind, menu?.query]);
  // The list and its options have ids: the box, which keeps the focus, names
  // the list it controls and the option the arrows are on.
  const listId = useId();
  const optionId = (i: number) => `${listId}-${i}`;
  const popup = useRef<HTMLDivElement>(null);
  // The option the arrows are on stays in the popup's view (its own scroll only).
  useLayoutEffect(() => {
    const box = popup.current;
    const el = box && document.getElementById(optionId(sel));
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    if (r.top < view.top) box.scrollTop -= sel === 0 ? box.scrollTop : view.top - r.top;
    else if (r.bottom > view.bottom) box.scrollTop += sel === options.length - 1 ? box.scrollHeight : r.bottom - view.bottom;
  }, [sel, menu?.kind, menu?.query, options.length]);

  const named = namedSends(shelf);
  const blocked = (attachments: Attachment[]) => {
    if (offBranch) return OFF_BRANCH;
    // A message this page cannot send again by itself (a new session, a session of another machine) is not sent into a link that is down.
    if (!named && !getState().connected) return `Not sent: ${appSaysNow() ?? "Keel is not reachable"}. Send it again when it is back.`;
    if (switching) return "The model switch is not confirmed yet: nothing was sent.";
    if (hold) return hold;
    // A new screenshot for a model that says it reads none: nothing starts until
    // the owner switches model or removes the image to send the text alone.
    // Images already in the history are not this check's (the turn notes them).
    if (info?.images === false && attachments.some((a) => !a.file)) return "Not sent: switch model, or remove the screenshot to send the text alone.";
    return null;
  };

  const finish = async (entry: SendDraft) => {
    setSendDraft(shelf, entry.id, { ...entry, state: "done" });
    try {
      await drop(entry.images);
      setSendDraft(shelf, entry.id);
    } catch (e) {
      // A New shelf retains its completed item's refs until deletion commits.
      // Opening it again can finish the cleanup without resending anything.
      reportError(e, { at: "new draft release" });
    }
  };
  useEffect(() => {
    if (sid) return;
    for (const entry of sendDrafts(shelf)) if (entry.state === "done") void finish(entry);
  }, [sid]);

  const attempt = async (entry: SendDraft, fromBox: boolean) => {
    const { id, text, images, queue, background } = entry;
    // Keel is not heard: the message waits on its shelf at once and goes out by itself, once, when
    // it is back. (Sent into a link that says nothing, it was nowhere on the page until the link answered.)
    if (named && !getState().connected) {
      setSendDraft(shelf, id, { ...entry, state: "waiting", error: undefined });
      return sendWaitingSoon();
    }
    // Lock this snapshot before awaiting anything, including a rapid click
    // on Retry before React has disabled its button.
    setSendDraft(shelf, id, { ...entry, state: "sending" });
    try {
      // A named send whose request is out when Keel stops being heard is not waited for (a request
      // into a link that says nothing may hang as long as the link does): it waits on its shelf
      // like one sent after, and goes out again under its id, which Keel takes once.
      if (queue && onQueue) {
        // Queued prompts go one at a time, in the order they were queued: three queued in quick
        // succession are three requests, and the daemon keeps the order they arrive in, which is
        // not the order they were sent in once one of them waits for a connection.
        const before = outgoing.get(shelf);
        // (Behind a request the link lost it waits no longer than that one is waited for. The link is still
        // down then: it waits on its shelf, and is not also posted here.)
        const go = () => {
          if (named && !getState().connected) throw new TypeError("Failed to fetch: Keel stopped answering");
          return onQueue(text.trim(), images.map(toBlock), id);
        };
        const asked = before ? before.then(go) : Promise.resolve(go());
        const mine = named ? whileHeard(asked) : asked;
        const settled = mine.then(() => {}, () => {});
        outgoing.set(shelf, settled);
        void settled.then(() => { if (outgoing.get(shelf) === settled) outgoing.delete(shelf); });
        await mine;
      } else {
        const out = background && onSendBackground ? onSendBackground(text.trim(), images.map(toBlock), id) : onSend(text.trim(), images.map(toBlock), id);
        await (named ? whileHeard(Promise.resolve(out)) : out);
      }
    } catch (e) {
      // The daemon was away or restarting: the message waits on its shelf and
      // goes out by itself, once, when the daemon is back.
      if (named && daemonAway(e)) {
        setSendDraft(shelf, id, { ...entry, state: "waiting", error: undefined });
        return sendWaitingSoon();
      }
      // The New box sends through a create: its refusal is as certain as a message's.
      const refused = messageRefused(e, sid);
      const words = failed(e, { at: "send", ...(sid && { session_id: sid }) });
      // A request the network dropped has no words of the daemon's to show.
      const error = e instanceof TypeError ? "The daemon's answer did not arrive." : words;
      if (refused && fromBox && mounted.current && !draft.current.text.trim() && !draft.current.images.length && !pointed.current.length) {
        // Preserve the old quick repair when the entire box is still empty.
        // Never restore just one part or restore after unconfirmed delivery.
        setText(text);
        setImages(images);
        setNotice(error);
        setSendDraft(shelf, id);
      } else {
        setSendDraft(shelf, id, { ...entry, state: refused ? "refused" : "unconfirmed", error });
      }
      return;
    }
    // Both a sent message and an accepted queue entry count as success. The
    // stored copy goes now; these images stay out of draft broadcasts until
    // their individual deletes land.
    await finish(entry);
  };

  const submitDraft = (queue: boolean, background: boolean) => {
    if (pendingFileBatches.current) return;
    if (!newFilesReady) return setNotice("Keel is opening the saved attachments. Send when they are ready.");
    const { text, images } = readDraft();
    const t = text.trim();
    if (!t && !images.length) return;
    const cmd = t.match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
    if (cmd && !images.length && !pointed.current.length) {
      const typed = slashItems.find((i) => i.typed && (i.word ?? i.id) === cmd[1] && (!i.when || i.when(ctx)));
      const item = typed ?? slashItems.find((i) => i.id === cmd[1] && !i.typed);
      if (item && !item.typed) return runSlash(item, (cmd[2] ?? "").trim());
    }
    const why = blocked(images);
    if (why) return setNotice(why);
    setText("");
    setImages([]);
    setPoints([]);
    setMenu(null);
    setNotice(null);
    ref.current?.focus();
    void attempt({ id: crypto.randomUUID(), text, images, queue, ...(background && { background }), state: "sending" }, true);
  };
  const latestSubmit = useRef(submitDraft);
  useLayoutEffect(() => { latestSubmit.current = submitDraft; });
  const submit = (queue = false, background = false) => {
    sentHere.current = Date.now();
    const take = dictating.current;
    if (take) {
      if (!take.send) {
        const from = draftView();
        const unwatch = onUI(() => {
          if (draftView() === from) return;
          send.left = true;
          unwatch();
        });
        const send = { queue, background, images: draft.current.images, points: pointed.current, left: false, unwatch };
        take.send = send;
      }
      stopDictation(true);
      return;
    }
    submitDraft(queue, background);
  };

  // What the selection bar hands this box (lib/quote.ts): a comment goes at once as the owner's own message,
  // the way Enter sends (it steers a turn that works) or the queue key queues it; a quote is put in the draft.
  useEffect(() => {
    if (!sid) return;
    return registerBox(sid, {
      say: (text, queue) => {
        const why = blocked([]);
        if (why) return setNotice(why), false;
        void attempt({ id: crypto.randomUUID(), text, images: [], queue: queue && !!working && !!onQueue, state: "sending" }, false);
        return true;
      },
      quote: (selected) => {
        const next = withQuote(draft.current.text, selected);
        setText(next);
        setMenu(null);
        requestAnimationFrame(() => {
          const el = ref.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(next.length, next.length);
          el.scrollTop = el.scrollHeight;
        });
      },
    });
  });

  // Dictation (lib/dictation.ts) puts words at the caret as they are heard: what stood before and after the
  // caret when it began is kept, and each update is made from that, so the words replace each other.
  // Register once for this box's life; re-rendering or switching boxes cannot retarget a recording.
  useLayoutEffect(() => registerDictation(dictationBox, {
    holds: (el) => !!el && el === ref.current,
    begin: () => {
      const el = ref.current;
      const t = draft.current.text;
      const base = el ? { before: t.slice(0, el.selectionStart), after: t.slice(el.selectionEnd) } : { before: t, after: "" };
      dictating.current = { base, original: t, heard: "" };
      el?.focus();
    },
    show: (words) => {
      const take = dictating.current;
      if (!take) return;
      take.heard = words;
      if (mounted.current && !take.edited) writeText(words ? dictated(take.base, words).text : take.original);
    },
    end: (words) => {
      const take = dictating.current;
      dictating.current = null;
      if (!take) return;
      const send = take.send;
      send?.unwatch();
      if (!mounted.current || take.edited) {
        const spoken = words || take.heard;
        if (!spoken) return;
        const text = dictated(take.base, spoken).text;
        // A remounted box has its own draft now. Only update a draft no one reopened or changed.
        if (!mounted.current && !take.edited && draftView() !== dictationBox && !hasDictationBox(dictationBox)) {
          try {
            if ((localStorage.getItem(key) ?? "") === draft.current.text) {
              localStorage.setItem(key, text);
              keepText(key, text);
              return;
            }
          } catch { /* keep the words on the shelf instead */ }
        }
        // Keep only text here. The original attachments still belong to the box.
        const id = crypto.randomUUID();
        setSendDraft(shelf, id, { id, text, images: [], queue: false, state: "parked" });
        return;
      }
      if (words === null) return;
      const r = dictated(take.base, words);
      if (words.trim()) writeText(r.text);
      setMenu(null);
      if (send?.left) return;
      if (send && send.images === draft.current.images && send.points === pointed.current) {
        latestSubmit.current(send.queue, send.background);
        return;
      }
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el || !words.trim()) return;
        el.focus();
        el.setSelectionRange(r.caret, r.caret);
      });
    },
  }), [dictationBox]);

  const retry = (id: string) => {
    const entry = sendDrafts(shelf).find((d) => d.id === id);
    // A named send may go again whatever became of the first try: the daemon takes it once.
    if (!newFilesReady || !entry || !(entry.state === "refused" || (named && entry.state === "unconfirmed")) || entry.images.some(unread)) return;
    const why = blocked(entry.images);
    if (why) return setNotice(why);
    ref.current?.focus();
    void attempt(entry, false);
  };

  const restore = (id: string) => {
    const entry = sendDrafts(shelf).find((d) => d.id === id);
    if (!newFilesReady || !entry || !shown(entry) || entry.images.some(unread)) return;
    setAside();
    setText(entry.text);
    setImages(entry.images);
    setMenu(null);
    setNotice(entry.state === "unconfirmed" ? (sid ? "Check the conversation before sending this draft again." : "Check the session list before sending this draft again.") : null);
    setSendDraft(shelf, id);
    ref.current?.focus();
  };

  const discard = async (id: string) => {
    const entry = sendDrafts(shelf).find((d) => d.id === id);
    if (!entry || !shown(entry)) return;
    await finish(entry);
    ref.current?.focus();
  };

  const mentionName = workspace ? `Files in ${workspace.split("/").pop()} and sessions` : "Sessions";
  const open = menu && options.length > 0;
  const dictation = useDictation();
  const canSend = newFilesReady && !addingFiles && (!!text.trim() || images.length > 0 || points.length > 0 || (dictation.phase !== "idle" && dictation.box === dictationBox));
  // What the box says about itself: among the tools, or on a line of its own
  // above a one-row toolbar. Cut where the room ends, whole in its tip.
  const status = notice
    ? <span className={cn("min-w-0 truncate text-caption text-warn animate-in", short ? "block shrink-0 px-4 pb-1" : "ml-1")} title={notice} role="status" data-testid="composer-notice">{notice}</span>
    : addingFiles ? <span className={cn("truncate text-caption text-faint", short ? "block shrink-0 px-4 pb-1" : "ml-1")} role="status" data-testid="attachment-progress">Adding attachments…</span>
    : !synced ? <span className={cn("truncate text-caption text-faint", short ? "block shrink-0 px-4 pb-1" : "ml-1")} role="status" data-testid="sync-state">{connected ? "Catching up" : appSays ?? "Reconnecting"}</span> : null;
  const attach = (
    <button
      type="button"
      title="Attach images or files (or paste, or drop them here)"
      aria-label="Attach images or files"
      data-testid="attach"
      onClick={() => fileInput.current?.click()}
      className="k-attach grid size-8 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg"
    >
      <Paperclip className="size-4" />
    </button>
  );

  return (
    <>
    <Tray asks={asks} onAsking={setAsking}>
      {above}
      {sid && <QueuePanel sessionId={sid} />}
      {saved.some(shown) && (
        <div className="mb-2 flex flex-col gap-1.5" data-testid="saved-drafts">
          {saved.filter(shown).map((d) => {
            const waiting = d.images.some(unread);
            return (
              <div key={d.id} role="group" aria-label={`${heading(d)}: ${d.text.trim().slice(0, 80) || "attachments only"}`} data-testid="saved-draft" data-state={d.state} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-line bg-raised px-3 py-2 text-caption shadow-1">
                <div className="min-w-0 flex-1 basis-48">
                  <p className={d.state === "parked" ? "font-medium text-muted" : "font-medium text-fg"}>{d.state !== "parked" && <span aria-hidden className={cn("mr-1.5 inline-block size-1.5 rounded-full align-middle", d.state === "waiting" ? "bg-brass animate-pulse-dot" : "bg-warn")} />}{heading(d)}</p>
                  <p className="truncate text-fg" title={d.text}>{d.text.trim() || "Attachments only"}</p>
                  {!!d.images.length && <p className="truncate text-muted" title={d.images.map((a) => a.name).join(", ")}>{d.images.map((a) => a.name).join(", ")}</p>}
                  {!!d.lost?.length && <p className="break-words text-warn" data-testid="saved-lost">Not kept across the reload: {d.lost.join(", ")}</p>}
                  {d.state !== "parked" && d.error && <p className="break-words text-muted" data-testid="saved-reason">{d.error}</p>}
                  {d.state === "waiting" && <p className="text-muted" data-testid="saved-waiting">{connected ? "Keel takes no new work right now. This goes out by itself, once, when it does." : `${appSays ?? "Keel is not reachable"}. This goes out by itself, once, when it is back.`}</p>}
                  {d.state === "unconfirmed" && <p className="text-muted">{named ? "It may have arrived. Sending it again is safe: Keel takes it once." : sid ? "It may have arrived. Check before sending again." : "The session may have been made. Check the list before sending again."}</p>}
                </div>
                <div className="flex flex-wrap gap-1">
                  {(d.state === "refused" || (named && d.state === "unconfirmed")) && <button type="button" disabled={!newFilesReady || waiting} className={cn(draftButton, "bg-accent text-accent-fg hover:bg-accent-hover")} onClick={() => retry(d.id)}>{d.queue ? "Retry queue" : "Retry send"}</button>}
                  <button type="button" disabled={!newFilesReady || waiting} className={cn(draftButton, "border border-line text-fg hover:bg-hover")} title="Move this into the box without sending. The current draft is kept." onClick={() => restore(d.id)}>Restore draft</button>
                  <button type="button" className={cn(draftButton, "text-muted hover:bg-hover hover:text-fg")} onClick={() => void discard(d.id)}>Discard</button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Tray>
    <div
      className={cn(
        "k-composer-box k-box relative flex min-h-0 flex-col rounded-xl border bg-raised shadow-2 transition-[border-color,box-shadow]",
        "border-line-strong/70 focus-within:border-line-strong focus-within:shadow-[var(--shadow-2),0_0_0_3px_var(--accent-soft)]",
        dragging && "border-accent shadow-[var(--shadow-2),0_0_0_3px_var(--accent-soft)]",
      )}
      data-testid="composer-box"
      data-rest={rest || undefined}
      data-line={oneLine || undefined}
      data-calm={calm || undefined}
      ref={boxEl}
      onFocus={() => { setTapped(true); setKeysHere(true); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setKeysHere(false); }}
      // A tap in a box that kept the focus while it went to rest (a scroll drag outside) brings no
      // focus event. The tools open once the tap is over, on its click: opened when the finger
      // goes down, they would move under it and take the tap.
      onClick={() => setTapped(true)}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(false);
        addFiles([...e.dataTransfer.files]);
      }}
    >
      {open && (
        <div
          ref={popup}
          data-testid={menu.kind === "slash" ? "slash-menu" : menu.kind === "arg" ? "arg-menu" : "mention-menu"}
          className="absolute inset-x-0 bottom-[calc(100%+8px)] z-30 max-h-72 overflow-y-auto rounded-lg border border-line bg-raised p-1 shadow-3 animate-pop"
        >
          <div id={`${listId}-name`} className="px-2 pb-1 pt-1.5 k-label">{menu.kind === "slash" ? "Commands" : menu.kind === "arg" ? `${menu.arg} for /${menu.server}:${menu.prompt}, as ${menu.server} suggests` : mentionName}</div>
          <div role="listbox" id={listId} aria-labelledby={`${listId}-name`}>
            {options.map((o, i) => (
              <div
                key={o.key}
                id={optionId(i)}
                role="option"
                aria-selected={i === sel}
                aria-disabled={o.disabled}
                onMouseEnter={() => setSel(i)}
                onMouseDown={(e) => { e.preventDefault(); o.apply(); }}
                className={cn(
                  "flex h-8 items-center gap-2.5 rounded-md px-2 text-ui",
                  i === sel && "bg-hover",
                  o.disabled && "opacity-55",
                )}
              >
                <span className="text-faint">{o.icon}</span>
                <span className="min-w-0 truncate">{o.label}</span>
                {o.detail && <span className="ml-auto shrink-0 truncate pl-3 text-caption text-faint">{o.detail}</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      <p role="status" className="sr-only" data-testid="saved-status">{said}</p>
      {(images.length > 0 || points.length > 0) && (
        <div className={cn("k-attachments k-scroll-more flex max-h-[9.25rem] shrink-[99] flex-wrap content-start items-start gap-2 px-3 pt-3",
          points.length || images.some((a) => !a.file) ? "min-h-[4.75rem]" : "min-h-[3rem]")} data-testid="attachments">
          {/* What was pointed at: its name, where it is written and its size, with its picture. The whole note is its tip. */}
          {points.map((p) => {
            const a = images.find((x) => x.id === p.image);
            return (
              <div key={p.id} className="k-point-chip group/att animate-pop" data-testid="point-chip" title={pointNote(p)}>
                {a && <img src={a.url} alt="" data-testid="point-crop" />}
                <span className="k-point-chip-words">
                  <span className="k-point-chip-name" data-testid="point-name">{p.name}</span>
                  <span data-testid="point-from">{pointFrom(p)}</span>
                  <span>{pointSize(p)}</span>
                </span>
                <button type="button" disabled={!newFilesReady} aria-label={`Remove ${p.name}`} onClick={() => unpoint(p)} className="absolute right-1 top-1 grid size-5 place-items-center rounded-full bg-fg/75 text-bg opacity-0 transition-opacity group-hover/att:opacity-100 focus-visible:opacity-100 max-sm:opacity-100">
                  <X className="size-3" strokeWidth={2.5} />
                </button>
              </div>
            );
          })}
          {images.filter((a) => !points.some((p) => p.image === a.id)).map((a) => (
            <div key={a.id} className={cn("group/att relative rounded-md border border-line bg-sunken animate-pop",
              a.file ? "flex min-h-9 max-w-[min(100%,22rem)] items-center gap-1 py-0.5 pl-2 pr-1" : "size-16 overflow-hidden")} title={`${a.name}, ${fmtSize(a.bytes)}`}>
              {a.file ? (
                <div className="flex min-w-0 items-center gap-2" data-testid="attached-file">
                  <FileText aria-hidden className="size-4 shrink-0 text-muted" />
                  <bdi className="min-w-0 whitespace-pre-wrap wrap-anywhere text-ui text-fg">{a.name}</bdi>
                </div>
              ) : <img src={a.url} alt={a.name} className="size-full object-cover" />}
              <button
                type="button"
                aria-label={`Remove ${a.name}`}
                onClick={() => removeFile(a)}
                className={cn("grid shrink-0 place-items-center",
                  a.file ? "size-7 rounded-md text-muted hover:bg-hover hover:text-fg focus-visible:text-fg"
                    : "absolute right-1 top-1 size-5 rounded-full bg-fg/75 text-bg opacity-0 transition-opacity group-hover/att:opacity-100 focus-visible:opacity-100 max-sm:opacity-100")}
              >
                <X className="size-3" strokeWidth={2.5} />
              </button>
            </div>
          ))}
        </div>
      )}
      <SpeechBand sid={sid} />
      {info?.tools === false && (
        <div className="px-4 pt-1.5 text-caption text-warn" data-testid="model-no-tools" role="status">
          {info.name} cannot use tools{info.known_from?.tools ? ` (${TOOLS_FROM[info.known_from.tools]})` : ""}: it answers in text only, without reading files or running commands.
        </div>
      )}
      {images.length > 0 && info && <Capability info={info} local={!splitId(sid ?? "")?.machine} shots={images.filter((a) => !a.file).length} pdfs={images.some((a) => a.file?.media_type === "application/pdf")} onUse={pickModel} onChoose={() => setPickerSignal((n) => n + 1)} />}
      {short && oneLine && status}

      <div className="k-draft-row contents">
      <textarea
        ref={ref}
        data-testid="composer"
        rows={1}
        value={text}
        aria-label="Message"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && options[sel] ? optionId(sel) : undefined}
        placeholder={cardKeys && !TOUCH.matches ? `${cardKeys}; Tab to the box to steer` : busy ? (TOUCH.matches ? (calm && asking ? "Tap to steer the turn" : onQueue ? (crowded ? "Steer it" : "Steer or queue") : "Send steers the running turn") : `Enter steers, ${queueKeys} queues`) : rest ? (session ? "Reply" : "Start a session") : session ? (TOUCH.matches && short ? MIC_AWAY : "Reply, / for commands, @ for files and sessions") : "Describe the task, / for commands, @ for files and sessions"}
        onChange={(e) => { if (e.target.value && session?.id) typing(session.id); setText(e.target.value); detect(e.target.value, e.target.selectionStart); }}
        onSelect={(e) => detect(e.currentTarget.value, e.currentTarget.selectionStart)}
        onBlur={() => setTimeout(() => setMenu(null), 100)}
        onPaste={(e) => {
          const fs = [...e.clipboardData.files];
          if (fs.length) { e.preventDefault(); addFiles(fs); return; }
          // In the desktop app the engine hands a paste nothing at all for a copied picture.
          // There, on the owner's own paste, the app reads the clipboard and hands the picture
          // over (lib/shell.ts). A browser tab asks no clipboard for anything.
          if (shellClipboard && !e.clipboardData.types.length && e.nativeEvent.isTrusted) shellPaste(MAX_EDGE).then(fromApp).catch(() => {});
        }}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (open) {
            if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => (s + 1) % options.length); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => (s - 1 + options.length) % options.length); return; }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); options[sel]?.apply(); return; }
            // (The next Escape, within the settle time, is the same double press: it stops nothing and says how to.)
            if (e.key === "Escape") { e.preventDefault(); closed.current = `${menu.kind} ${menu.start}`; setMenu(null); if (session) menuClosed(session.id); return; }
          }
          const mod = e.metaKey || e.ctrlKey;
          // An empty box has no caret to move: End, Page Up and Page Down are the
          // conversation's there, as they are when nothing holds the keyboard.
          if (sid && !e.currentTarget.value && !mod && !e.altKey && !e.shiftKey && (e.key === "End" || e.key === "PageUp" || e.key === "PageDown")) {
            e.preventDefault();
            const view = e.currentTarget.closest(".k-session")?.querySelector<HTMLElement>(".k-reading");
            if (e.key === "End") dispatchEvent(new CustomEvent("keel:end", { detail: sid }));
            // A held key pages at once: a glide started again at each repeat would crawl.
            else view?.scrollBy({ top: (e.key === "PageUp" ? -0.9 : 0.9) * view.clientHeight, behavior: e.repeat ? "instant" : scrollMotion() });
            return;
          }
          // Up in an empty box opens the last prompt in its edit box (lib/edit-last.ts): the turn was
          // stopped, ended or failed, or its reply has not started. Otherwise Up does what it did.
          if (sid && e.key === "ArrowUp" && !e.currentTarget.value && !draft.current.images.length && !mod && !e.altKey && !e.shiftKey && !e.repeat) {
            const st = getState(), s = st.sessions[sid];
            const streaming = Object.values(st.drafts[sid] ?? {}).some((b) => b.text.trim() || b.kind !== "text");
            const event = s && !previewEvent ? promptToEdit(lineage(st.events[sid] ?? [], s.head ?? null), s.phase === "working", streaming) : null;
            if (event) { e.preventDefault(); setUI({ editPrompt: { session: sid, event } }); return; }
          }
          // Ctrl Shift Enter queues for after the running turn, whichever key sends; with no
          // turn running it sends (the turn may have ended a moment before the press).
          const queues = e.key === "Enter" && mod && e.shiftKey && !e.altKey;
          // Alt Enter is the pane's (focus it, or show all): not a send. In the start box it starts
          // the session without opening it.
          if (onSendBackground && e.key === "Enter" && e.altKey && !mod && !e.shiftKey) {
            e.preventDefault();
            if (e.repeat) return;
            const no = canSend ? boxRefused(e.currentTarget) : "";
            if (no) return setNotice(no);
            notePress("key:start-background");
            return submit(false, true);
          }
          if (queues || (e.key === "Enter" && !e.altKey && ((enterSends && !e.shiftKey && !mod) || (!enterSends && mod)))) {
            e.preventDefault();
            // A held Enter sends nothing: it may have gone down somewhere else (on an answer that was
            // given, and the keyboard came here). And Enter sends nothing from a box that code moved
            // the keyboard to from a card within the settle time, until the owner typed in it or
            // pressed it (lib/asks.ts): a second Enter after an answer does not send what this box holds.
            if (e.repeat) return;
            const no = canSend ? boxRefused(e.currentTarget) : "";
            if (no) return setNotice(no);
            // (The keys that send are a press the page records, as a button is: lib/presses.ts.)
            notePress(queues && !!working && !!onQueue ? "key:queue" : "key:send");
            submit(queues && !!working && !!onQueue);
          }
          // Tab with a draft while a turn runs goes to the queue button (Enter there queues),
          // and the key that queues from the box is said, once.
          if (e.key === "Tab" && !e.shiftKey && !mod && !e.altKey && busy && onQueue && canSend && queueButton.current) {
            e.preventDefault();
            queueButton.current.focus();
            if (!queueKeySaid) { queueKeySaid = true; setNotice(`${queueKeys} queues`); }
          }
          // Escape twice in an empty box, with no turn to stop, opens the rewind (Claude Code and Gemini CLI do
          // the same). With words in the box nothing happens: they are kept, not cleared into a history.
          if (e.key === "Escape" && sid && !working && !onEscape && !e.currentTarget.value && !draft.current.images.length && !e.repeat && getState().sessions[sid]?.head) {
            const now = Date.now();
            if (now - lastEsc.current < ESC_TWICE_MS) { lastEsc.current = 0; e.preventDefault(); e.stopPropagation(); void import("./RewindDialog.tsx").then((m) => m.openRewind({ sessionId: sid })); return; }
            lastEsc.current = now;
          }
          // (Escape right after the pane was uncovered, a look or the start page left, stops nothing: lib/looks.ts.)
          // (What is open goes first: a popup closes on this key by itself, the pane's panel is closed here, and the press after it
          // is the double press the settle time holds. Only with nothing open does Escape stop the turn or leave.)
          if (e.key === "Escape" && (onEscape || working)) {
            const over = overBox(boxEl.current);
            if (over) { if (over === "panel") { e.preventDefault(); savePref("panel", null); } if (session) menuClosed(session.id); return; }
            e.preventDefault();
            if (onEscape) onEscape(); else if (!session || !stopHeld(session.id)) onStop?.();
          }
        }}
        className={cn("block max-h-[40vh] w-full resize-none bg-transparent px-4 pt-2.5 text-base leading-normal outline-none max-md:text-read placeholder:text-faint max-md:pt-3 max-md:leading-relaxed", rest ? "k-rest-text pb-3 pr-2" : "pb-0.5 max-md:pb-2")}
      />
      {/* At rest a context that is nearly full still shows its ring: it is the one tool that warns. */}
      {rest && sid && <span className="k-rest-ring absolute right-11 top-1/2 -translate-y-1/2" data-testid="rest-meter"><ContextMeter sessionId={sid} above={REST_RING} readDraft={readDraft} /></span>}
      {/* At rest the tools are one tap away without raising the keyboard. */}
      {rest && (
        <button type="button" data-testid="composer-open" aria-label="Show the model and tools" onClick={() => setTapped(true)}
          className="k-rest-open absolute right-1.5 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg">
          <SlidersHorizontal className="size-4" />
        </button>
      )}
      {/* The tools wrap onto more rows in a narrow box. In a short window they keep one row: the ones on the left scroll sideways, Send and Stop stay. */}
      {short && !oneLine && status}
      <div className={cn("k-compose-tools flex shrink-0 items-center gap-x-0.5 gap-y-1 px-2 pb-1.5", !short && "flex-wrap", rest && "hidden")} data-short={short || undefined} data-busy={(narrow && busy && !phoneLine) || undefined} data-talk={session ? "" : undefined} data-testid="composer-tools">
        <div className={short ? "k-compose-scroll -my-1 flex min-w-0 flex-1 items-center gap-x-0.5 overflow-x-auto py-1 pr-4 [mask-image:linear-gradient(to_left,transparent,#000_1rem)] [scrollbar-width:none]" : "contents"}>
          <span className={cn("k-compose-lead flex items-center gap-x-0.5", short ? "shrink-0" : "min-w-0 max-w-full [&>[data-testid=model-picker]]:min-w-0")}>
            {!phoneLine && attach}
            <FileInput at={fileInput} take={takeFiles} />
            {!phoneLine && <SpeechButtons sid={sid} />}
            {/* The mode, the model, the effort and the context stand in one row: what the next turn may do is read where it is asked for. */}
            {/* (In a session on a desk they are behind the box's +: the box is one line.) */}
            {!oneLine && sid && <Pickers.Mode sessionId={sid} openSignal={modeOpen} />}
            {!oneLine && <Pickers.Model value={model} onChange={pickModel} openSignal={pickerSignal} onMenuActive={session ? modelMenuActive : undefined} machine={sid ? splitId(sid)?.machine : undefined} session={sid && !splitId(sid)?.machine ? sid : undefined} />}
            {oneLine && (
              <BoxMore asks={{ mode: modeOpen, model: pickerSignal, effort: effortOpen }}>
                {(asks) => (
                  <>
                    {phoneLine && <span className="flex items-center gap-x-0.5">{attach}<SpeechButtons sid={sid} /></span>}
                    {sid && <Pickers.Mode sessionId={sid} openSignal={asks.mode} />}
                    <Pickers.Model value={model} onChange={pickModel} openSignal={asks.model} onMenuActive={modelMenuActive} machine={sid ? splitId(sid)?.machine : undefined} session={sid && !splitId(sid)?.machine ? sid : undefined} />
                    {sid && <Pickers.Effort sessionId={sid} openSignal={asks.effort} />}
                    {sid && <Pickers.Speed sessionId={sid} />}
                    {sid && <Pickers.Fallback sessionId={sid} />}
                    {model && <Pickers.Limit model={model} />}
                    {sid && <Pickers.Meter sessionId={sid} readDraft={readDraft} />}
                    {/* The page as a picker (lib/point.ts): the row closes the popup and the next click names an element. */}
                    {!phoneLine && (
                      <Popover.Close data-testid="point" className="k-point-ask" title="Click an element of the page to name it in your message" onClick={() => void point()}>
                        <MousePointerClick className="size-4" />
                        <span>Point at the page</span>
                        <Kbd keys="alt+." className="ml-auto" />
                      </Popover.Close>
                    )}
                  </>
                )}
              </BoxMore>
            )}
          </span>
          {!oneLine && sid && <Pickers.Effort sessionId={sid} openSignal={effortOpen} />}
          {!oneLine && sid && <Pickers.Speed sessionId={sid} />}
          {!oneLine && sid && <Pickers.Fallback sessionId={sid} />}
          {!oneLine && model && <Pickers.Limit model={model} />}
          {!oneLine && short && !narrow && sid && <Pickers.Meter sessionId={sid} readDraft={readDraft} />}
          {!short && status}
        </div>
        <div className="k-compose-send ml-auto flex shrink-0 items-center gap-1.5">
          {/* On a phone the ring stands with Send, out of what scrolls. */}
          {!oneLine && (!short || narrow) && sid && <Pickers.Meter sessionId={sid} readDraft={readDraft} />}
          {busy && onQueue && (
            <button
              ref={queueButton}
              type="button"
              data-testid="queue-button"
              onClick={() => submit(true)}
              disabled={!canSend}
              title={`Queue for after this turn (${queueKeys})`}
              aria-label="Queue for after this turn"
              aria-keyshortcuts={isMac ? "Meta+Shift+Enter" : "Control+Shift+Enter"}
              className="k-queue grid size-8 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              <ListPlus className="size-4" />
            </button>
          )}
          {busy && (
            <button
              type="button"
              data-testid="stop"
              // The button goes away with the turn: the focus goes to the box, not to nowhere
              // (not on a phone, where that would raise the keyboard).
              // What it leaves going is said beside it as it is pressed, with where to stop that too.
              onClick={() => { onStop?.(); if (stopLeaves) setNotice(`${STATE_WORD.stop}; ${stopLeaves}. The turn's last line stops ${stopLeaves.startsWith("its agent ") ? "it" : "them"} too.`); if (DESK.matches) ref.current?.focus(); }}
              title={`${stopLabel ?? "Stop the turn"}${stopLeaves ? `: ${stopLeaves}` : ""}${onEscape ? "" : " (Esc)"}`}
              aria-label={stopLabel ?? "Stop the turn"}
              aria-description={stopLeaves}
              data-leaves={stopLeaves || undefined}
              className={cn("k-stop grid h-8 place-items-center rounded-full border border-line-strong text-fg hover:bg-hover", stopLabel ? "flex gap-1.5 px-3 text-caption font-medium" : "size-8")}
            >
              <Square className="size-3 fill-current" />
              {stopLabel && <span>{stopLabel}</span>}
            </button>
          )}
          {onSendBackground && !busy && (
            <Menu.Root>
              <Menu.Trigger aria-label="More ways to start" title="More ways to start" data-testid="send-menu" className={cn(iconButton, "size-6 -mr-0.5")}>
                <ChevronDown className="size-3.5" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
                  <Menu.Popup className={cn(popupClass, "w-64")} data-testid="send-menu-popup" aria-label="More ways to start" finalFocus={ref}>
                    <Menu.Item
                      className={itemClass}
                      data-testid="start-background"
                      disabled={!canSend}
                      onClick={() => {
                        const no = ref.current ? boxRefused(ref.current) : "";
                        if (no) return setNotice(no);
                        submit(false, true);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">Start in background</span>
                      <Kbd keys={BACKGROUND_KEYS} />
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          )}
          <button
            type="button"
            data-testid="send"
            onClick={() => submit()}
            disabled={!canSend}
            title={busy ? "Steer into the running turn" : `Send (${keyLabel(SEND_KEYS(enterSends).send).join(" ")})`}
            aria-label="Send"
            className={cn(
              "k-send grid size-8 place-items-center rounded-full bg-accent text-accent-fg transition-[background-color,opacity,transform]",
              "hover:bg-accent-hover active:scale-95 disabled:bg-line-strong disabled:text-raised disabled:opacity-70",
            )}
          >
            <ArrowUp className="size-4" strokeWidth={2.5} />
          </button>
        </div>
      </div>
      </div>
    </div>
    </>
  );
});

// The cards of the region above the box, by their test ids, at any depth.
const CARDS = ["approval", "question", "plan-card", "secret-request", "trust-card", "blocked", "held-message", "saved-draft", "queue-item", "dock-job", "live-source"].map((t) => `[data-testid="${t}"]`).join(",");

// What waits above the box: the session's cards, the queue, the messages kept
// after a send that did not go, and last, nearest the box, what waits on the
// owner's answer (`asks`). The pane's height is one budget: the box under this
// keeps its place with its buttons, and this region takes what is left and
// scrolls. It rests at its end, or, when what waits on the owner does not fit
// whole, at the oldest of those, until it is scrolled. A card that arrives out
// of view is brought into it, and whatever holds the focus here is in view:
// Enter never answers a card that is not shown. A request that arrives while the
// oldest one is in view moves nothing: the region keeps its height and its place
// (the new card is below, under the edge that fades), and goes to the next one
// when the one in view is answered.
export function Tray({ children, asks, onAsking }: { children?: ReactNode; asks?: ReactNode; onAsking?: (on: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const wait = useRef<HTMLDivElement>(null);
  const gauge = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // What the owner has in view as the oldest request, as the last look saw it: the card, where its top stood
  // and how tall the region was. `pin` holds the region's height while a request that came since waits below it.
  const look = useRef<{ card: HTMLElement; top: number; height: number } | null>(null);
  const pin = useRef<{ card: HTMLElement; height: number; count: number } | null>(null);
  // The requests that wait below the one kept in view, out of sight: how many, and the first of them.
  const [more, setMore] = useState(0);
  const next = useRef<HTMLElement | null>(null);
  // A press on the region, from its start until its click has been delivered: what was under the finger when it
  // came down is what the press lands on, so nothing here scrolls meanwhile (a browser under load delivers the
  // click a frame or more after the finger lifts, and puts it where the page stands then). What the region owes
  // the focus or an arrival is done the moment the press is over.
  const hand = useRef<{ over: () => void } | null>(null);
  const owed = useRef(false);
  const settleLater = useRef(() => {});
  const press = () => {
    if (hand.current) return;
    let done = 0;
    const over = () => {
      clearTimeout(done);
      removeEventListener("pointerup", lift, true);
      removeEventListener("pointercancel", lift, true);
      removeEventListener("click", lift, true);
      hand.current = null;
      // (Its click brings an answer, a focus, a new height: the region settles on that.)
      if (owed.current) { owed.current = false; requestAnimationFrame(() => requestAnimationFrame(() => settleLater.current())); }
    };
    // The click follows the lift by a moment; a press that ends in no click (a drag, a cancel) is over soon after it.
    const lift = (e: Event) => { clearTimeout(done); done = window.setTimeout(over, e.type === "click" ? 0 : 400); };
    addEventListener("pointerup", lift, true);
    addEventListener("pointercancel", lift, true);
    addEventListener("click", lift, true);
    // Whatever happens to the press, it does not hold the region for long.
    done = window.setTimeout(over, 5000);
    hand.current = { over };
  };
  const pad = () => parseFloat(getComputedStyle(ref.current!).paddingTop);
  const home = () => {
    const el = ref.current!;
    const w = wait.current!;
    const end = el.scrollHeight - el.clientHeight;
    return w.offsetHeight ? Math.max(0, Math.min(end, w.offsetTop - pad())) : end;
  };
  const mark = () => {
    const el = ref.current;
    if (!el) return;
    stick.current = Math.abs(el.scrollTop - home()) < 4;
    // Where cards are scrolled out of view, that edge fades (styles.css).
    el.dataset.more = [el.scrollTop > 1 && "up", el.scrollHeight - el.scrollTop - el.clientHeight > 1 && "down"].filter(Boolean).join(" ");
    // While a request is kept in view, those that came below it are said at the region's foot (the fade there gives way to it).
    const unseen = below();
    next.current = unseen[0] ?? null;
    el.toggleAttribute("data-cue", unseen.length > 0);
    setMore(unseen.length);
    if (!pin.current) watch();
  };
  const below = () => {
    const el = ref.current;
    const kept = pin.current?.card;
    if (!el || !kept?.isConnected) return [];
    const box = el.getBoundingClientRect();
    return [...wait.current!.querySelectorAll<HTMLElement>(CARDS)].filter((c) => {
      if (c === kept || kept.contains(c) || !(kept.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) || c.parentElement?.closest(CARDS)) return false;
      const r = c.getBoundingClientRect();
      // Less than half of it shows (or of the region, for a taller card).
      return r.bottom > box.bottom && box.bottom - r.top < Math.min(r.height, box.height) / 2;
    });
  };
  // The oldest request, when half of it (or of the region, for a taller card) is in view.
  const watch = () => {
    const el = ref.current;
    const card = wait.current?.querySelector<HTMLElement>(CARDS);
    if (!el || !card || !el.offsetHeight) return (look.current = null);
    const r = card.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const seen = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
    return (look.current = seen >= Math.min(r.height, box.height) / 2 ? { card, top: r.top, height: el.offsetHeight } : null);
  };
  // Into the region's view: whole when it fits, else from its top.
  const show = (t: Element) => {
    const el = ref.current!;
    const r = t.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    // A list of requests may keep its bar at the region's top while it is scrolled: its rows show under the bar.
    const bar = t.closest(".k-ask-list[data-bar-stays]")?.querySelector<HTMLElement>(":scope > .k-ask-bar");
    const top = box.top + (bar && !bar.contains(t) ? bar.offsetHeight : 0);
    // A waiting question keeps its Answer row at the region's lower edge while it is scrolled: its parts show over that row.
    const foot = t.closest('[data-testid="question"]')?.querySelector<HTMLElement>(':scope [data-testid="question-foot"]');
    const bottom = box.bottom - (foot && !foot.contains(t) && t !== foot.parentElement?.parentElement ? foot.offsetHeight : 0);
    if (r.top >= top && r.bottom <= bottom) return;
    // A whole pixel past the edge: a part of one would leave its last line cut.
    el.scrollTop += r.height > bottom - top || r.top < top ? Math.floor(r.top - top - pad()) : Math.ceil(r.bottom - bottom) + 1;
  };
  // What holds the focus here stays in view: its card, and the control itself first.
  const keepFocus = () => {
    const a = document.activeElement;
    if (!a || !ref.current?.contains(a)) return false;
    const card = a.closest(CARDS);
    // (A card taller than the region cannot show whole. Where the control that holds the keyboard
    // is in view already, as a card's answers are that stay at the region's foot, nothing moves:
    // the text stays where the owner is reading it.)
    const box = ref.current.getBoundingClientRect(), at = a.getBoundingClientRect();
    // (Nor where what holds the keyboard is itself taller than the region and shows in it, as a list
    // of requests read through does: the owner reads inside it, and it stays where they are.)
    if (at.height > box.height && at.top < box.bottom && at.bottom > box.top) return true;
    const stays = !!card && card.getBoundingClientRect().height > box.height && at.top >= box.top && at.bottom <= box.bottom;
    if (card && !stays) show(card);
    show(a);
    return true;
  };
  useLayoutEffect(() => {
    const el = ref.current!;
    const c = inner.current!;
    const w = wait.current!;
    let raf = 0;
    const unpin = () => { pin.current = null; el.style.maxHeight = ""; stick.current = true; };
    const settle = () => {
      // The cards keep as much as they need up to three tenths of the pane; a
      // long draft gives way to them down to its two lines, then they scroll.
      // While something waits on the owner the draft gives way first (styles.css).
      const pane = el.closest<HTMLElement>(".k-session");
      // A pin ends with the request it kept in view: answered, or gone with the cards that came after it.
      if (pin.current && (!pin.current.card.isConnected || w.querySelectorAll(CARDS).length < pin.current.count)) unpin();
      el.style.minHeight = pane && c.offsetHeight ? `${Math.min(Math.ceil(c.offsetHeight + pad()), Math.round(pane.clientHeight * 0.3), pin.current?.height ?? Infinity)}px` : "";
      el.toggleAttribute("data-asking", w.offsetHeight > 0);
      onAsking?.(w.offsetHeight > 0);
      // Said on the pane, which a phone's style sheet reads: an open question there takes the room of the session's tools row.
      el.closest(".k-station")?.toggleAttribute("data-question", w.offsetHeight > 0 && !!c.querySelector('.k-question[data-state="open"]'));
      // And any card that waits there takes the room of the tools row and of the line of the other sessions that wait.
      el.closest(".k-station")?.toggleAttribute("data-card", w.offsetHeight > 0);
      // The scroll bar sits in the column's side padding: the cards keep the box's edges.
      const bar = el.offsetWidth - el.clientWidth;
      el.style.marginRight = bar ? `calc(-0.25rem - ${bar}px)` : "";
      if (hand.current) owed.current = true;
      else if (!keepFocus() && stick.current && !pin.current) el.scrollTop = home();
      mark();
    };
    // Sizes are written a frame later: a write inside the observer's own call would loop it.
    // The region's own size is watched through a child that fills it: the transcript's
    // observer changes this column's width from inside its call, and an observer is told
    // of such a change in the same pass only for elements deeper than the one that made it.
    const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(settle); };
    settleLater.current = later;
    const ro = new ResizeObserver(later);
    ro.observe(gauge.current!);
    ro.observe(c);
    addEventListener("resize", later);
    const mo = new MutationObserver((list) => {
      const added = list.flatMap((m) => [...m.addedNodes]).filter((n): n is HTMLElement => n instanceof HTMLElement);
      // Something came below the request the owner has in view (another request, or the line of the agent that
      // asks it): the region keeps its height and its place, before that is drawn. Where it was drawn
      // already the region goes by the rules below.
      // (A row that joins the list the request stands in is the list's own growth, which shows its rows.)
      const seen = look.current;
      const same = seen?.card.closest(".k-ask-list");
      if (seen && !pin.current && seen.card.isConnected && added.some((n) => w.contains(n) && !seen.card.contains(n) && !n.contains(seen.card) && !same?.contains(n))) {
        pin.current = { card: seen.card, height: seen.height, count: w.querySelectorAll(CARDS).length };
        el.style.maxHeight = `${seen.height}px`;
        // Cards that came in before it would carry it down: the region follows it.
        const moved = seen.card.getBoundingClientRect().top - seen.top;
        if (Math.abs(moved) >= 0.5) el.scrollTop += moved;
        mark();
      }
      if (pin.current) return later();
      // New cards, at any depth: the node added is one, or holds one. A node added inside a
      // card that is already there (a list a control of the card opens) is not a new card,
      // and moves nothing.
      const cards = [...new Set(added.map((n) => (n.matches(CARDS) ? n : n.querySelector<HTMLElement>(CARDS))).filter((x): x is HTMLElement => !!x))];
      if (!cards.length) return;
      const held = cards.find((card) => card.contains(document.activeElement));
      if (!held && el.contains(document.activeElement)) return; // in use on another card: nothing moves under the hand
      requestAnimationFrame(() => requestAnimationFrame(() => {
        // The pane may be gone by now (the owner went on as the card came): nothing is left to place.
        if (!el.isConnected || !ref.current || pin.current) return;
        if (hand.current) { owed.current = true; return mark(); }
        if (keepFocus()) return mark();
        // A new request for the owner: the region goes to the oldest one waiting. Any other
        // new card is shown, unless a request waits: then the region stays on that.
        if (cards.some((card) => w.contains(card))) el.scrollTop = home();
        else if (!w.offsetHeight && cards.at(-1)!.isConnected) show(cards.at(-1)!);
        mark();
      }));
    });
    mo.observe(c, { childList: true, subtree: true });
    settle();
    return () => { cancelAnimationFrame(raf); ro.disconnect(); mo.disconnect(); removeEventListener("resize", later); hand.current?.over(); settleLater.current = () => {}; };
  }, []);
  return (
    <div
      ref={ref}
      data-testid="composer-tray"
      onScroll={mark}
      onPointerDownCapture={press}
      onFocus={() => requestAnimationFrame(() => { if (hand.current) owed.current = true; else if (keepFocus()) mark(); })}
      className="k-tray relative -mx-1 min-h-0 shrink-[99] overflow-y-auto px-1 pt-1"
    >
      <div ref={inner}>
        {children}
        <div ref={wait} className="k-asks" data-testid="composer-asks">{asks}</div>
        {/* Said while requests wait below the one in view; a press goes to the first of them. */}
        {more > 0 && (
          <div className="k-tray-cue">
            <button
              type="button"
              data-testid="tray-more-below"
              // The press does not take the focus to itself.
              onMouseDown={(e) => e.preventDefault()}
              // It goes to the request: the keyboard rests on it (the region keeps the card with the keyboard in view).
              onClick={() => { const c = next.current; if (!c?.isConnected) return; takeKeys(c, true, false); show(c); }}
              className="inline-flex items-center gap-1 text-micro leading-none text-muted hover:text-fg focus-visible:text-fg"
            >
              {more} more below
              <ChevronDown aria-hidden="true" className="size-3" />
            </button>
          </div>
        )}
      </div>
      {/* (Whoever else watches the region's size watches this too: see trayGauge.) */}
      <div ref={gauge} data-tray-gauge="" aria-hidden="true" className="pointer-events-none invisible absolute inset-0" />
    </div>
  );
}
// The element to watch for the size of the region above a message box: a child that fills
// it, not the region itself. The transcript's observer changes this column's width from
// inside its call, and an observer is told of that in the same pass only for an element
// deeper than the transcript's own; one on the region is left undelivered, which the
// browser reports as an error ("ResizeObserver loop completed with undelivered notifications").
export const trayGauge = (tray: HTMLElement | null | undefined): HTMLElement | null => tray?.querySelector<HTMLElement>(":scope > [data-tray-gauge]") ?? tray ?? null;
// Retry is the main action (filled), Restore the second (outlined), Discard the quiet one.
const draftButton = "h-7 rounded-md px-2 font-medium disabled:opacity-40";

// Who said a model takes no tools (an owner's "yes" wins over the rest).
const TOOLS_FROM = { owner: "you set it", probe: "the probe found it", listing: "its server says so", catalog: "the catalog says so" } as const;

// What the chosen model does with what is attached, before Send: a model that
// says yes, one that says no, and one whose listing says nothing are three
// different answers. Each says what becomes of the screenshot, and when the
// model is not known to read it, names one that does (or opens the picker).
function Capability({ info, local, shots, pdfs, onUse, onChoose }: { info: ListedModel; local: boolean; shots: number; pdfs: boolean; onUse: (id: string) => void; onChoose: () => void }) {
  const lines: { text: string; warn: boolean }[] = [];
  const many = shots > 1;
  if (shots) {
    lines.push(info.images === true ? { text: "Reads images", warn: false }
      : info.images === false ? { text: `${many ? "Screenshots" : "Screenshot"} will not be sent: ${info.name} does not read images`, warn: true }
      : { text: `${info.name} does not say it reads images: sent as ${many ? "they are" : "it is"}, left out with a note if refused`, warn: false });
  }
  if (pdfs) {
    lines.push(info.pdf === true ? { text: "Reads PDFs", warn: false }
      : info.pdf === false ? { text: `${info.name} does not read PDFs: the file goes as a saved path`, warn: true }
      : { text: "PDF support unverified; the file goes as a saved path, not inline", warn: false });
  }
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 px-4 pt-1.5 text-caption" data-testid="attach-capability" role="status">
      {lines.map((l, i) => (
        <span key={l.text} className={l.warn ? "text-warn" : "text-faint"}>
          {l.text}
          {i === 0 && shots > 0 && info.images !== true && <ImageReader current={info} local={local} onUse={onUse} onChoose={onChoose} />}
        </span>
      ))}
    </div>
  );
}

// The way to a model that reads images: one listed that says so (of the same
// provider first), else the model picker.
function ImageReader({ current, local, onUse, onChoose }: { current: ListedModel; local: boolean; onUse: (id: string) => void; onChoose: () => void }) {
  const models = useModels();
  const readers = local ? models.filter((m) => m.images === true && !m.hidden && m.id !== current.id) : [];
  const pick = readers.find((m) => m.provider === current.provider) ?? readers[0];
  const link = "ml-2 font-medium text-accent underline-offset-2 hover:underline focus-visible:underline";
  return pick
    ? <button type="button" data-testid="image-reader" className={link} title={`${pick.name} reads images`} onClick={() => onUse(pick.id)}>Use {pick.name}</button>
    : <button type="button" data-testid="image-reader" className={link} onClick={onChoose}>Choose a model that reads images</button>;
}
