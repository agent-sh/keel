import { errorLine } from "../../../src/core/error-line.ts";

// Scrolls a box of a command's output so the first line that says the error
// (src/core/error-line.ts) stands near its top, with `context` lines above it.
// The box's text is what it shows (no color codes); false when no line says it.
export function scrollToError(box: HTMLElement, context = 2): boolean {
  const i = errorLine((box.textContent ?? "").split("\n"));
  const top = i >= 0 ? outputLineTop(box, i + 1, context) : null;
  if (top === null) return false;
  box.scrollTop = top;
  return true;
}

// Use the rendered character's position so a wrapped line or colored span above
// the target doesn't change which part of the report opens in view.
export function outputLineTop(box: HTMLElement, lineNumber: number, context = 0): number | null {
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let line = 1;
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = (node as Text).data;
    let offset = 0;
    while (line < lineNumber) {
      const end = text.indexOf("\n", offset);
      if (end < 0) break;
      offset = end + 1;
      line++;
    }
    if (line !== lineNumber || offset === text.length) continue;
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const top = range.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop;
    const lineHeight = parseFloat(getComputedStyle(box).lineHeight) || 16;
    return Math.max(0, box.scrollTop + top - context * lineHeight);
  }
  return null;
}
