// Terminal output as styled runs: SGR color and weight codes become segments,
// every other escape sequence is dropped and carriage-return redraws keep
// their last frame. The 16 named colors map to the theme's tokens; 256-color
// and true-color codes keep the color the program asked for.

export type Seg = { text: string; fg?: string; bg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean };

// Black, red, green, yellow, blue, magenta, cyan, white; bright ones share them.
const NAMED = ["var(--muted)", "var(--danger)", "var(--ok)", "var(--warn)", "var(--syn-function)", "var(--syn-keyword)", "var(--syn-type)", "var(--fg)"];
const NAMED_INK = [NAMED[0], "var(--danger-ink)", "var(--ok-ink)", "var(--warn-ink)", ...NAMED.slice(4)];

// A palette index or the three decimal RGB channels separated by semicolons.
type Color = number | string;
type Style = Omit<Seg, "text" | "fg" | "bg"> & { fg?: Color; bg?: Color };

function cssColor(n: Color, foreground: boolean): string {
  if (typeof n === "string") return `rgb(${n.replaceAll(";", ", ")})`;
  if (n < 16) return (foreground ? NAMED_INK : NAMED)[n % 8]!;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v}, ${v}, ${v})`;
  }
  const i = n - 16;
  const c = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${c(Math.floor(i / 36))}, ${c(Math.floor(i / 6) % 6)}, ${c(i % 6)})`;
}

function extendedColor(fields: string[]): Color | undefined {
  const mode = Number(fields[0]);
  if (mode === 5 && fields.length === 2) {
    const n = Number(fields[1]);
    if (Number.isInteger(n) && n >= 0 && n <= 255) return n;
  }
  // Colon RGB may reserve a color-space slot before the three channels.
  if (mode !== 2 || (fields.length !== 4 && fields.length !== 5)) return;
  const rgb = fields.slice(-3).map(Number);
  if (rgb.every(v => Number.isInteger(v) && v >= 0 && v <= 255)) return rgb.join(";");
}

function apply(s: Style, sequence: string): Style {
  const params = sequence.split(";");
  for (let i = 0; i < params.length; i++) {
    const param = params[i]!;
    const group = param.includes(":") ? param.split(":") : undefined;
    const p = Number(group ? group[0] : param);
    if (p === 38 || p === 48 || p === 58) {
      let fields: string[];
      if (group) fields = group.slice(1);
      else {
        const next = params[i + 1];
        if (!next) continue;
        if (next.includes(":")) {
          fields = next.split(":");
          const mode = Number(fields[0]);
          if (mode !== 2 && mode !== 5) continue;
          i++;
        } else {
          const mode = Number(next);
          if (mode !== 2 && mode !== 5) continue;
          const count = mode === 2 ? 4 : 2;
          fields = params.slice(i + 1, i + 1 + count);
          i += count;
        }
      }
      // Keel draws underlines in the text color. Consume their color fields as a unit.
      if (p === 58) continue;
      const color = extendedColor(fields);
      if (color !== undefined) s[p === 38 ? "fg" : "bg"] = color;
      continue;
    }
    if (group) {
      if (p === 4 && group.length === 2) {
        const variant = Number(group[1]);
        if (variant === 0) delete s.underline;
        else if (variant > 0 && variant <= 5) s.underline = true;
      }
      continue;
    }
    if (p === 0) s = {};
    else if (p === 1) s.bold = true;
    else if (p === 2) s.dim = true;
    else if (p === 3) s.italic = true;
    else if (p === 4) s.underline = true;
    else if (p === 22) { delete s.bold; delete s.dim; }
    else if (p === 23) delete s.italic;
    else if (p === 24) delete s.underline;
    else if (p >= 30 && p <= 37) s.fg = p - 30;
    else if (p >= 90 && p <= 97) s.fg = p - 90 + 8;
    else if (p >= 40 && p <= 47) s.bg = p - 40;
    else if (p >= 100 && p <= 107) s.bg = p - 100 + 8;
    else if (p === 39) delete s.fg;
    else if (p === 49) delete s.bg;
  }
  return s;
}

const same = (a: Seg, b: Seg) => a.fg === b.fg && a.bg === b.bg && !!a.bold === !!b.bold && !!a.dim === !!b.dim && !!a.italic === !!b.italic && !!a.underline === !!b.underline;

// Carriage returns inside a line: what a progress bar drew last.
function lastFrames(s: string): string {
  if (!s.includes("\r")) return s;
  return s.replace(/\r\n/g, "\n").split("\n").map((l) => {
    const t = l.replace(/\r+$/, "");
    const i = t.lastIndexOf("\r");
    return i < 0 ? t : t.slice(i + 1);
  }).join("\n");
}

// Program reports can contain literal control data. Interpret only color and style there.
const SGR = /\x1b\[([0-9;:]*)(m)/g;
export const hasSgr = (text: string) => text.search(SGR) >= 0;
export const stripSgr = (text: string) => text.replace(SGR, "");

function terminalText(input: string): string {
  return lastFrames(input)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC (titles, links)
    .replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMNOc]/g, "");
}

// Resume a trimmed terminal stream with one SGR containing only the active attributes.
export function terminalStylePrefix(discarded: string): string {
  if (!discarded.includes("\x1b[")) return "";
  const text = terminalText(discarded);
  const reset = Math.max(text.lastIndexOf("\x1b[0m"), text.lastIndexOf("\x1b[m"));
  const sgr = /\x1b\[([0-9;:]*)m/g;
  sgr.lastIndex = Math.max(0, reset);
  let style: Style = {};
  for (let m = sgr.exec(text); m; m = sgr.exec(text)) style = apply(style, m[1]!);
  const params: Array<number | string> = [];
  if (style.bold) params.push(1);
  if (style.dim) params.push(2);
  if (style.italic) params.push(3);
  if (style.underline) params.push(4);
  for (const [color, code] of [[style.fg, 38], [style.bg, 48]] as const) {
    if (color !== undefined) params.push(code, typeof color === "number" ? 5 : 2, color);
  }
  return params.length ? `\x1b[${params.join(";")}m` : "";
}

export function parseAnsi(input: string, mode: "terminal" | "report" = "terminal"): Seg[] {
  const s = mode === "report" ? input : terminalText(input);
  const out: Seg[] = [];
  let st: Style = {};
  const push = (text: string) => {
    if (!text) return;
    const clean = mode === "report" ? text : text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
    if (!clean) return;
    const last = out[out.length - 1];
    const { fg, bg, ...flags } = st;
    const seg: Seg = { text: clean, ...flags };
    if (fg !== undefined) seg.fg = cssColor(fg, true);
    if (bg !== undefined) seg.bg = cssColor(bg, false);
    if (last && same(last, seg)) last.text += clean;
    else out.push(seg);
  };
  const re = mode === "report" ? SGR : /\x1b\[([0-?]*)[ -/]*([@-~])/g;
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    push(s.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[2] !== "m") continue; // cursor moves, erases: dropped
    if (/[<=>?]/.test(m[1]!)) continue; // private CSI, including mouse reports
    st = apply(st, m[1]!);
  }
  push(s.slice(at));
  return out;
}

export const stripAnsiText = (s: string) => parseAnsi(s).map((x) => x.text).join("");
