import { useId, useLayoutEffect, useRef, useState } from "react";
import { hasSgr, stripSgr } from "../../../src/core/ansi.ts";
import { Ansi } from "./Ansi.tsx";
import { Copyable } from "./CopyButton.tsx";

export function ToolOutputText({ text, failed, programReport, startAtEnd = false, testid }: { text: string; failed?: boolean; programReport?: boolean; startAtEnd?: boolean; testid?: string }) {
  const box = useRef<HTMLPreElement>(null);
  const id = useId();
  const styled = programReport && hasSgr(text);
  const [position, setPosition] = useState<"beginning" | "middle" | "end" | null>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    let previousExtent = el.scrollHeight - el.clientHeight;
    let atEnd = startAtEnd;
    if (startAtEnd) el.scrollTop = previousExtent;
    const measure = () => {
      const extent = el.scrollHeight - el.clientHeight;
      // Keep the last lines in view across a rewrap. A normal scroll away from
      // the end releases them, so resizing never pulls a reader out of the middle.
      if (atEnd && extent !== previousExtent && el.clientHeight) el.scrollTop = extent;
      previousExtent = extent;
      if (!el.clientHeight || extent <= 1) setPosition(null);
      else {
        atEnd = extent - el.scrollTop <= 1;
        setPosition(atEnd ? "end" : el.scrollTop <= 1 ? "beginning" : "middle");
      }
    };
    measure();
    // Wrapping changes how many lines fit when the owner resizes a window or panel.
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); el.removeEventListener("scroll", measure); };
  }, [text, startAtEnd]);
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
          <button type="button" aria-label="End of output" aria-controls={id} aria-current={position === "end" ? "location" : undefined}
            onClick={() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }}>End</button>
        </div>
      </div>}
    </div>
  );
}
