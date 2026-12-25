// TeX in replies: $$...$$ and \[...\] as display math, \(...\) and $...$ inline.
// An inline $ follows Pandoc's rule, so prices and shell variables stay text:
// the opening $ has a non-space after it, the closing one a non-space before
// it and no digit after it. The page turns each into MathML (lib/math.ts).
import type { TokenizerAndRendererExtension } from "marked";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const mathHtml = (tex: string, display: boolean) =>
  `<${display ? "div" : "span"} class="math" data-tex="${esc(tex)}"${display ? " data-display" : ""}>${esc(tex)}</${display ? "div" : "span"}>`;

// The inline math at the start of `src`, if any: [raw, tex, display].
export function inlineMath(src: string): [string, string, boolean] | undefined {
  let m = /^\$\$(?!\$)([^\n]+?)\$\$/.exec(src);
  if (m) return [m[0], m[1]!.trim(), true];
  m = /^\\\(([^\n]+?)\\\)/.exec(src);
  if (m) return [m[0], m[1]!.trim(), false];
  m = /^\$(?![\s$])((?:\\.|[^\\\n$])*?[^\s\\])\$(?!\d)/.exec(src);
  if (m) return [m[0], m[1]!, false];
  m = /^\$([^\s$\\])\$(?!\d)/.exec(src);
  if (m) return [m[0], m[1]!, false];
  return undefined;
}

// Where the last closing mark that ends its line stands, or -1.
const lastClose = (src: string, mark: string) => {
  for (let i = src.lastIndexOf(mark); i >= 0; i = i ? src.lastIndexOf(mark, i - 1) : -1) {
    let end = i + 2;
    while (src[end] === " ") end++;
    if (end === src.length || src[end] === "\n") return i;
  }
  return -1;
};
// Where the first block of display math that is closed begins. A mark nothing closes is no start: marked
// cuts the paragraph at every start, and a few thousand such lines held the page for a minute.
function mathStart(src: string): number | undefined {
  const ends: Record<string, number> = { "$$": lastClose(src, "$$"), "\\[": lastClose(src, "\\]") };
  if (ends["$$"]! < 0 && ends["\\["]! < 0) return;
  for (const m of src.matchAll(/^ {0,3}(\$\$|\\\[)/gm)) if (ends[m[1]!]! > m.index + m[0].length) return m.index;
}

export const mathExtensions: TokenizerAndRendererExtension[] = [
  {
    name: "mathBlock",
    level: "block",
    start: mathStart,
    tokenizer(src) {
      const m = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]) *(?:\n+|$)/.exec(src);
      if (m) return { type: "mathBlock", raw: m[0], text: (m[1] ?? m[2])!.trim() };
    },
    renderer: (t) => mathHtml(t.text, true),
  },
  {
    name: "mathInline",
    level: "inline",
    start: (src) => { const i = src.search(/\$|\\\(/); return i < 0 ? undefined : i; },
    tokenizer(src) {
      const m = inlineMath(src);
      if (m) return { type: "mathInline", raw: m[0], text: m[1], display: m[2] };
    },
    renderer: (t) => mathHtml(t.text, t.display),
  },
];
