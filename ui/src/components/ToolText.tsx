import { useId, useLayoutEffect, useRef, useState } from "react";
import { hasSgr, stripSgr } from "../../../src/core/ansi.ts";
import { outputLineTop } from "../lib/error-scroll.ts";
import { Ansi } from "./Ansi.tsx";
import { Copyable } from "./CopyButton.tsx";

type Edge = "beginning" | "result" | "end";

type Props = {
  text: string;
  kind?: "source" | "output" | "report";
  failed?: boolean;
  startAtEnd?: boolean;
  startLine?: number;
  testid?: string;
};

export function ToolText({ text, kind = "output", failed, startAtEnd = false, startLine, testid }: Props) {
  const box = useRef<HTMLPreElement>(null);
  const id = useId();
  const source = kind === "source";
  const subject = source ? "program source" : "output";
  const styled = kind === "report" && hasSgr(text);
  const appearance = source ? "max-h-72 text-fg" : `max-h-80 ${failed ? "text-danger" : "text-muted"}`;
  const [position, setPosition] = useState<"beginning" | "middle" | "result" | "end" | null>(null);
  const [resultTop, setResultTop] = useState<number | null>(null);
  const follow = useRef<Edge | null>(null);
  const jump = (edge: Edge) => {
    const el = box.current;
    if (!el) return;
    // A resize can arrive before the scroll event from this button.
    follow.current = edge;
    el.scrollTop = edge === "beginning" ? 0 : edge === "end" ? el.scrollHeight : resultTop ?? 0;
  };
  useLayoutEffect(() => {
    const el = box.current!;
    let previousExtent = -1, previousWidth = -1;
    follow.current = startLine ? "result" : startAtEnd ? "end" : null;
    let target: number | null = null;
    const measure = () => {
      const extent = el.scrollHeight - el.clientHeight;
      if (!el.clientHeight || extent <= 1) {
        previousExtent = -1;
        setPosition(null);
        return;
      }
      // Resolve the report's wrapped position once per layout. A normal scroll
      // away from it releases the anchor until the reader comes back.
      if (extent !== previousExtent || el.clientWidth !== previousWidth) {
        previousExtent = extent;
        previousWidth = el.clientWidth;
        target = startLine ? outputLineTop(el, startLine, 1) : null;
        setResultTop(target !== null && target > 1 && target < extent - 1 ? target : null);
        if (follow.current === "result" && target !== null) el.scrollTop = target;
        else if (follow.current === "end") el.scrollTop = extent;
        else if (follow.current === "beginning") el.scrollTop = 0;
      }
      const atResult = target !== null && Math.abs(el.scrollTop - Math.min(target, extent)) <= 1;
      const atEnd = extent - el.scrollTop <= 1;
      follow.current = atResult && (!atEnd || follow.current === "result") ? "result" : atEnd ? "end" : el.scrollTop <= 1 ? "beginning" : null;
      setPosition(atEnd ? "end" : el.scrollTop <= 1 ? "beginning" : atResult ? "result" : "middle");
    };
    measure();
    // Wrapping changes how many lines fit when the owner resizes a window or panel.
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); el.removeEventListener("scroll", measure); };
  }, [text, startAtEnd, startLine]);
  return (
    <div className="k-tool-output overflow-hidden rounded-sm border border-line bg-code">
      <Copyable text={styled ? () => stripSgr(text) : text} label={source ? "Copy program source" : "Copy the output"} testid={source ? "copy-program" : "copy-output"}>
        <pre ref={box} id={id} data-testid={testid} tabIndex={position ? 0 : undefined}
          role={position ? "region" : undefined} aria-label={position ? (source ? "Program source" : "Tool output") : undefined}
          className={`k-out ${appearance}`}>{styled ? <Ansi text={text} mode="report" /> : text}</pre>
      </Copyable>
      {position && <div className="k-out-more">
        <div className="k-out-edges" role="group" aria-label={`Navigate ${subject}`}>
          <button type="button" aria-label={`Beginning of ${subject}`} aria-controls={id} aria-current={position === "beginning" ? "location" : undefined}
            onClick={() => jump("beginning")}>Beginning</button>
          {resultTop !== null && <button type="button" aria-label="Start of program result" aria-controls={id} aria-current={position === "result" ? "location" : undefined}
            onClick={() => jump("result")}>Result</button>}
          <button type="button" aria-label={`End of ${subject}`} aria-controls={id} aria-current={position === "end" ? "location" : undefined}
            onClick={() => jump("end")}>End</button>
        </div>
      </div>}
    </div>
  );
}
