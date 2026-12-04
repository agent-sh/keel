import { useId, useLayoutEffect, useRef, useState } from "react";
import { hasSgr, stripSgr } from "../../../src/core/ansi.ts";
import { outputLineTop } from "../lib/error-scroll.ts";
import { Ansi } from "./Ansi.tsx";
import { Copyable } from "./CopyButton.tsx";

export function ToolOutputText({ text, failed, programReport, startAtEnd = false, startLine, testid }: { text: string; failed?: boolean; programReport?: boolean; startAtEnd?: boolean; startLine?: number; testid?: string }) {
  const box = useRef<HTMLPreElement>(null);
  const id = useId();
  const styled = programReport && hasSgr(text);
  const [position, setPosition] = useState<"beginning" | "middle" | "result" | "end" | null>(null);
  const [resultTop, setResultTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    let previousExtent = -1, previousWidth = -1;
    let follow: "result" | "end" | null = startLine ? "result" : startAtEnd ? "end" : null;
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
        if (follow === "result" && target !== null) el.scrollTop = target;
        else if (follow === "end") el.scrollTop = extent;
      }
      const atResult = target !== null && Math.abs(el.scrollTop - Math.min(target, extent)) <= 1;
      const atEnd = extent - el.scrollTop <= 1;
      follow = atResult ? "result" : atEnd ? "end" : null;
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
      <Copyable text={styled ? () => stripSgr(text) : text} label="Copy the output" testid="copy-output">
        <pre ref={box} id={id} data-testid={testid} tabIndex={position ? 0 : undefined}
          role={position ? "region" : undefined} aria-label={position ? "Tool output" : undefined}
          className={`k-out max-h-80 ${failed ? "text-danger" : "text-muted"}`}>{styled ? <Ansi text={text} mode="report" /> : text}</pre>
      </Copyable>
      {position && <div className="k-out-more">
        <div className="k-out-edges" role="group" aria-label="Navigate output">
          <button type="button" aria-label="Beginning of output" aria-controls={id} aria-current={position === "beginning" ? "location" : undefined}
            onClick={() => { if (box.current) box.current.scrollTop = 0; }}>Beginning</button>
          {resultTop !== null && <button type="button" aria-label="Start of program result" aria-controls={id} aria-current={position === "result" ? "location" : undefined}
            onClick={() => { if (box.current) box.current.scrollTop = resultTop; }}>Result</button>}
          <button type="button" aria-label="End of output" aria-controls={id} aria-current={position === "end" ? "location" : undefined}
            onClick={() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }}>End</button>
        </div>
      </div>}
    </div>
  );
}
