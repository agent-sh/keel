// The Settings kit: the few parts every section is made of, so that thirty
// sections built by different hands read as one page. Styles in bridge.css
// ("The Settings kit").
//
//   Page     the section's column: an intro line, then its groups, one gap apart.
//   Group    a group's head (its name, a count, a line of what it is, its actions)
//            over one framed box. `bare` keeps the head and drops the box (figures
//            that frame themselves, a chart).
//   Card     the framed box alone.
//   SettingRow  a setting: its label and hint on the left, its control on the right
//            (`stack`: a wide control under them).
//   List, Item  a list with actions: a mark, a name and its line, figures, a status, the
//            actions. Narrow, what is beside the name goes under it.
//   NumberField  a whole number, saved when the field is left or Enter is pressed.
//   More     the "show all" line under a list cut short.
//   Status   a status in a chip: one of six tones, a word of the vocabulary
//            (src/core/state-words.ts) where it has one.
//   Help     the explanation of a setting or a group behind a small mark beside its name: a page
//            opens on what it holds, not on paragraphs.
//   Disclosure  more words behind one line.
//   Empty    nothing to show, where the rows would be.
//   Notice   what the page cannot do or see, with its tone.
//   Table    a table that drops its minor columns when narrow and never scrolls the page.
//   Row      a row of a Table: its name (a button that opens the row when it has a detail), its
//            cells, and when open the columns a narrow box dropped, then the detail.
//
// A section uses these and draws no box, group head, status tag or empty line of
// its own (src/ui-conventions.test.ts holds it to that).
import { Popover } from "@base-ui/react/popover";
import { CircleHelp } from "lucide-react";
import { Children, Fragment, createContext, isValidElement, useContext, useState, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { composing } from "../../lib/keys.ts";
import { reportError } from "../../lib/store.ts";
import { cn } from "../../lib/utils.ts";

type Data = Record<`data-${string}`, string | number | boolean | undefined>;

export function Page({ intro, children, testid, className, ...data }: { intro?: ReactNode; children: ReactNode; testid?: string; className?: string } & Data) {
  return (
    <div className={cn("k-set-page", className)} data-testid={testid} {...data}>
      {intro && <p className="k-set-intro">{intro}</p>}
      {children}
    </div>
  );
}

// `title` is the group's name; a search for it finds the group (lib/settings-find.macro.ts reads it).
export function Group({ title, count, hint, help, actions, children, bare, pad, testid, className, ...data }: {
  title?: ReactNode; count?: ReactNode; hint?: ReactNode; help?: ReactNode; actions?: ReactNode; children?: ReactNode;
  bare?: boolean; pad?: boolean; testid?: string; className?: string;
} & Data) {
  const head = title !== undefined || hint !== undefined || actions !== undefined;
  return (
    <section className={cn("k-set-group", className)} data-testid={testid} {...data}>
      {head && (
        <div className="k-set-head">
          <div>
            {title !== undefined && <div className="k-set-title"><h3>{title}</h3>{count !== undefined && <span className="k-set-count">{count}</span>}{help && <Help label={title}>{help}</Help>}</div>}
            {hint && <div className="k-set-hint">{hint}</div>}
          </div>
          {actions && <div className="k-set-actions">{actions}</div>}
        </div>
      )}
      {children !== undefined && (bare ? children : <div className="k-set-box" data-pad={pad || undefined}>{children}</div>)}
    </section>
  );
}

// (A card of setting rows, as sections drew it before the kit: a Group's box without its head.)
export function Card({ children }: { children: ReactNode }) {
  return <div className="k-card rounded-lg border border-line bg-raised px-5 shadow-1">{children}</div>;
}

// `stack`: a control as wide as the row (a text box, a list with a field to add to it) goes under the words.
export function SettingRow({ label, hint, help, children, stack, testid, ...data }: { label: ReactNode; testid?: string; hint?: ReactNode; help?: ReactNode; stack?: boolean; children: ReactNode } & Data) {
  return (
    <div data-testid={testid} {...data} data-stack={stack || undefined} className={cn("k-setting flex flex-col gap-3 border-b border-line py-4 last:border-0", !stack && "sm:flex-row sm:items-center sm:gap-8")}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-base font-medium">{label}{help && <Help label={label}>{help}</Help>}</div>
        {hint && <div className="mt-0.5 text-ui text-muted">{hint}</div>}
      </div>
      <div className={stack ? "min-w-0" : "shrink-0"}>{children}</div>
    </div>
  );
}

// What is typed is the field's own until it is left: a number on the way to another is never saved, an empty field
// goes back to the saved number, and one that could not be saved stays to be tried again.
export function NumberField({ value, min, max, step, onSave, label, testid, className }: { value: number | null; min: number; max: number; step?: number; onSave: (v: number) => unknown; label: string; testid: string; className?: string }) {
  const [text, setText] = useState<string | null>(null);
  const save = async () => {
    if (text === null) return;
    const v = Math.min(max, Math.max(min, Math.round(Number(text))));
    if (text.trim() !== "" && Number.isFinite(v) && v !== value) {
      try { await onSave(v); } catch (e) { return reportError(e); }
    }
    setText((t) => (t === text ? null : t));
  };
  return (
    <input
      type="number" min={min} max={max} step={step} aria-label={label} data-testid={testid} className={className}
      value={text ?? value ?? ""} onChange={(e) => setText(e.target.value)} onBlur={() => void save()}
      onKeyDown={(e) => { if (e.key === "Enter" && !composing(e)) e.currentTarget.blur(); }}
    />
  );
}

// The words behind a name, opened by its mark. `label` names what it explains, for a screen reader.
export function Help({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger className="k-set-help" aria-label={`About ${typeof label === "string" ? label.toLowerCase() : "this"}`} data-testid="set-help"><CircleHelp aria-hidden /></Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="start" collisionPadding={8}>
          <Popover.Popup className="k-set-helptip" data-testid="set-help-text">{children}</Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

// `dense`: many short rows (figures, names) in a tighter row.
export function List({ children, testid, label, dense }: { children: ReactNode; testid?: string; label?: string; dense?: boolean }) {
  return <ul className="k-set-list" aria-label={label} data-dense={dense || undefined} data-testid={testid}>{children}</ul>;
}

// `name` is the item's own words; `sub` its second line; `meta` its figures (each a span);
// `status` a <Status>; `actions` its buttons. `open` marks the item whose detail is shown.
// `clip` keeps the second line to one line, its whole words in its title. The name is always whole:
// names alike in their first characters (paths, branches, controls) are told apart by their end.
export function Item({ lead, name, mono, title, sub, clip, meta, status, actions, open, onOpen, children, testid, className, ...data }: {
  lead?: ReactNode; name: ReactNode; mono?: boolean; title?: string; sub?: ReactNode; clip?: boolean; meta?: ReactNode; status?: ReactNode; actions?: ReactNode;
  open?: boolean; onOpen?: () => void; children?: ReactNode; testid?: string; className?: string;
} & Data) {
  return (
    <li className={cn("k-set-item", className)} data-lead={lead !== undefined || undefined} data-open={open || undefined} data-testid={testid} {...data}>
      {lead !== undefined && <span className="k-set-lead">{lead}</span>}
      <div className="k-set-main">
        {onOpen
          ? <button type="button" className={cn("k-set-name k-link max-w-full text-left hover:underline", mono && "font-mono")} data-mono={mono || undefined} title={title} aria-expanded={!!open} onClick={onOpen}>{name}</button>
          : <span className={cn("k-set-name", mono && "font-mono")} data-mono={mono || undefined} title={title}>{name}</span>}
        {sub && <div className="k-set-sub" data-clip={clip || undefined} title={clip && typeof sub === "string" ? sub : undefined}>{sub}</div>}
      </div>
      <div className="k-set-meta">{meta}</div>
      {status}
      <div className="k-set-act">{actions}</div>
      {/* The detail of an open item is part of it: a row of its own across the item. */}
      {open && children !== undefined && <div className="k-set-detail">{children}</div>}
    </li>
  );
}

export function More({ children }: { children: ReactNode }) {
  return <li className="k-set-more">{children}</li>;
}

export type Tone = "ok" | "warn" | "broken" | "new" | "info" | "quiet";
export function Status({ tone = "quiet", bare, children, title, testid, ...data }: { tone?: Tone; bare?: boolean; children: ReactNode; title?: string; testid?: string } & Data) {
  return <span className="k-set-status" data-tone={tone} data-bare={bare ? "" : undefined} title={title} data-testid={testid} {...data}>{children}</span>;
}

// More words behind one line: what a reader asks for, not what the page owes at first sight.
export function Disclosure({ summary, children, testid }: { summary: ReactNode; children: ReactNode; testid?: string }) {
  return (
    <details className="k-set-disclosure" data-testid={testid}>
      <summary>{summary}</summary>
      <div>{children}</div>
    </details>
  );
}

export function Empty({ children, testid }: { children: ReactNode; testid?: string }) {
  return <p className="k-empty k-set-empty" data-testid={testid}>{children}</p>;
}

export function Notice({ tone, title, children, testid }: { tone?: "warn" | "broken"; title?: ReactNode; children: ReactNode; testid?: string }) {
  return (
    <div className="k-set-notice" data-tone={tone} role={tone ? "status" : undefined} data-testid={testid}>
      {title && <b>{title}</b>}
      {children}
    </div>
  );
}

// A column: its head, and how it lays out. `grow` takes what is left and cuts its words short;
// `end` aligns right (figures); `minor` goes when the box is narrow (a Row lists it in its open area).
// `wide`: a minor column of words; dropped under its row, it takes the area's whole width.
export type Col = { head: ReactNode; grow?: boolean; end?: boolean; minor?: boolean; wide?: boolean };
const Cols = createContext<Col[]>([]);
export function Table({ cols, children, testid, label }: { cols: Col[]; children: ReactNode; testid?: string; label?: string }) {
  return (
    <div className="k-set-table-wrap">
      <table className="k-set-table" aria-label={label} data-testid={testid}>
        <thead>
          <tr>{cols.map((c, i) => <th key={i} data-end={c.end || undefined} data-minor={c.minor || undefined}>{c.head}</th>)}</tr>
        </thead>
        <tbody><Cols.Provider value={cols}>{children}</Cols.Provider></tbody>
      </table>
    </div>
  );
}
type CellProps = { col: Col; children?: ReactNode; title?: string; className?: string };
// A cell of a Table: the same layout marks as its column.
export function Cell({ col, children, title, className }: CellProps) {
  return <td className={className} title={title} data-grow={col.grow || undefined} data-end={col.end || undefined} data-minor={col.minor || undefined}>{children}</td>;
}

// A row of a Table. `name` fills the first column; with `onOpen` it is a button (aria-expanded) and a
// click anywhere else on the row opens it too. A row with no `onOpen` has nothing to open: the figures its
// narrow box dropped are listed under it, always. `children` are the cells after the first, in column order.
// Open (or, with no `onOpen`, always), the row has an area of its own across the table: first the figures of the columns a narrow box
// dropped (each with its head), then `detail`. `after` sits beside the name, outside its button.
export function Row({ name, after, title, open, onOpen, detail, detailTestid, children, testid, ...data }: {
  name: ReactNode; after?: ReactNode; title?: string; open?: boolean; onOpen?: () => void; detail?: ReactNode; detailTestid?: string;
  children?: ReactNode; testid?: string;
} & Data) {
  const cols = useContext(Cols);
  const cells = Children.toArray(children).filter((c): c is ReactElement<CellProps> => isValidElement(c) && (c.props as CellProps).col !== undefined);
  const dropped = cells.filter((c) => c.props.col.minor && c.props.children !== undefined && c.props.children !== null && c.props.children !== false);
  const first = cols[0] ?? { head: "" };
  const click = (e: MouseEvent) => {
    // Only the name's own button and the row's bare space open it: another button or link in a cell acts for itself.
    const hit = (e.target as Element).closest("a, button, input, select, textarea");
    if (!hit || hit.hasAttribute("data-set-opener")) onOpen?.();
  };
  // A row that opens shows its area open; a row that does not has nothing to open, so its area is always there.
  const area = (onOpen ? !!open : true) && (dropped.length > 0 || detail !== undefined);
  return (
    <Fragment>
      <tr data-act={onOpen ? "" : undefined} data-open={open || undefined} data-fig={(area && !onOpen) || undefined} onClick={onOpen ? click : undefined} data-testid={testid} {...data}>
        <Cell col={first} title={title}>
          {onOpen
            ? <button type="button" data-set-opener="" className="k-link max-w-full truncate text-left hover:underline" aria-expanded={!!open}>{name}</button>
            : name}
          {after}
        </Cell>
        {children}
      </tr>
      {area && (
        <tr className="k-set-open" data-open={onOpen ? "" : undefined} data-bare={detail === undefined || undefined} data-testid={detailTestid}>
          <td colSpan={Math.max(cols.length, 1)}>
            {dropped.length > 0 && (
              <dl className="k-set-dropped">
                {dropped.map((c, i) => (
                  <div key={i} data-wide={c.props.col.wide || undefined}>
                    <dt>{c.props.col.head}</dt>
                    <dd className={c.props.className?.split(" ").filter((x) => !/^(max-w-|k-truncate$|truncate$)/.test(x)).join(" ") || undefined}>{c.props.children}</dd>
                  </div>
                ))}
              </dl>
            )}
            {detail}
          </td>
        </tr>
      )}
    </Fragment>
  );
}
