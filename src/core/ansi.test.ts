import { expect, test } from "bun:test";
import { parseAnsi, stripAnsiText } from "./ansi.ts";
import { stripSgr } from "./sgr.ts";

test("colors, weight and reset become runs", () => {
  expect(parseAnsi("a\x1b[1;31mred\x1b[0m b")).toEqual([
    { text: "a" },
    { text: "red", bold: true, fg: "var(--danger-ink)" },
    { text: " b" },
  ]);
  expect(parseAnsi("\x1b[38;5;196mx\x1b[39m\x1b[48;2;1;2;3my")).toEqual([
    { text: "x", fg: "rgb(255, 0, 0)" },
    { text: "y", bg: "rgb(1, 2, 3)" },
  ]);
  expect(parseAnsi("\x1b[91;43mx\x1b[38;5;9;48;5;3my")).toEqual([
    { text: "xy", fg: "var(--danger-ink)", bg: "var(--warn)" },
  ]);
});

test("other escapes go, progress redraws keep their last frame", () => {
  expect(stripAnsiText("\x1b]0;title\x07\x1b[2K 10%\r 50%\r100%\ndone\x1b[?25h")).toBe("100%\ndone");
  expect(stripAnsiText("line\r\nnext")).toBe("line\nnext");
});

test("extended color fields stay inside their attribute", () => {
  for (const mode of ["terminal", "report"] as const) {
    for (const fg of ["38;2;220;160;4", "38:2::220:160:4", "38:2:0:220:160:4", "38:2:220:160:4", "38;2:220:160:4"]) {
      expect(parseAnsi(`\x1b[1;${fg};48:2::10:20:0mGauge`, mode)).toEqual([
        { text: "Gauge", bold: true, fg: "rgb(220, 160, 4)", bg: "rgb(10, 20, 0)" },
      ]);
    }
    expect(parseAnsi("\x1b[38:5:1;4:3mA\x1b[4:0;58;2;4;2;0;38:2::999:1:3;0:2mB", mode)).toEqual([
      { text: "A", fg: "var(--danger-ink)", underline: true },
      { text: "B", fg: "var(--danger-ink)" },
    ]);
    expect(parseAnsi("\x1b[38;48:2::10:20:0mA", mode)).toEqual([{ text: "A", bg: "rgb(10, 20, 0)" }]);
  }
  expect(parseAnsi("\x1b[32mA\x1b[<0;2;4mB")).toEqual([{ text: "AB", fg: "var(--ok-ink)" }]);
});

test("a Code Mode report keeps carriage returns, other controls and literal escape notation", () => {
  const data = "first\rsecond\x1b[2K\n\\x1b[32m";
  const report = `\x1b[1m${data}\x1b[0m`;
  expect(parseAnsi(report, "report")).toEqual([{ text: data, bold: true }]);
  expect(stripSgr(report)).toBe(data);
});
