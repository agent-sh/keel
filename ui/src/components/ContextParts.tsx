// The context popup's account of what the next request carries: the system
// prompt by its blocks, every tool definition by its source, and the messages
// by where they came from. Sizes are estimates scaled to the provider's count
// (src/engine/context-parts.ts), so each carries a "~".
import { ChevronRight } from "lucide-react";
import type { ContextParts } from "../lib/store.ts";
import { cn, fmtTokens } from "../lib/utils.ts";

const tok = (n: number) => (n ? `~${fmtTokens(n)}` : "0");

function Section({ id, title, tokens, open, children }: { id: string; title: string; tokens: number; open?: boolean; children: React.ReactNode }) {
  return (
    <details open={open} className="group" data-testid="context-part" data-part={id}>
      <summary className="flex cursor-default list-none items-center gap-1 rounded-md py-0.5 text-caption focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 shrink-0 text-faint transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg max-md:whitespace-normal">{title}</span>
        <span className="tabular-nums text-fg group-data-[hide-values]/parts:invisible" data-testid="context-part-tokens">{tok(tokens)}</span>
      </summary>
      <div className="ml-4 mt-0.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 text-caption tabular-nums group-data-[hide-values]/parts:invisible">{children}</div>
    </details>
  );
}

const Row = ({ label, tokens, id }: { label: string; tokens: number; id: string }) => (
  <div className="contents" data-testid="context-row" data-row={id}>
    <span className="truncate text-muted max-md:whitespace-normal max-md:break-words" title={label}>{label}</span>
    <span className="text-right">{tok(tokens)}</span>
  </div>
);

export function ContextPartsView({ parts, measured, status, hideValues }: { parts: ContextParts; measured: number; status: React.ReactNode; hideValues: boolean }) {
  const estimated = Math.max(0, parts.total_tokens - measured);
  const { system, tools, messages } = parts;
  const deferred = tools.groups.filter((g) => g.kind !== "builtin" && !g.carried);
  const live = tools.groups.filter((g) => g.kind === "builtin" || g.carried > 0);
  return (
    <div className="group/parts mt-3 flex flex-col gap-1" data-testid="context-parts" data-hide-values={hideValues || undefined}>
      {status && <p className="text-caption font-medium text-muted" data-testid="context-read-status">{status}</p>}
      <Section id="system" title="System prompt" tokens={system.tokens}>
        {system.blocks.map((b) => <Row key={b.key} id={`system:${b.key}`} label={b.label} tokens={b.tokens} />)}
      </Section>
      <Section id="tools" title="Tool definitions" tokens={tools.tokens} open>
        {live.map((g) => (
          <div key={g.key} className="contents" data-testid="tools-group" data-group={g.key}>
            <span className="truncate text-muted max-md:whitespace-normal max-md:break-words" title={g.label}>
              {g.label} <span className="text-muted">{g.carried === g.tools ? g.carried : `${g.carried} of ${g.tools}`}</span>
            </span>
            <span className="text-right">{tok(g.tokens)}</span>
            {g.save && <span className={cn("col-span-2 -mt-0.5 mb-0.5 text-faint")} data-testid="tools-save">{g.save}</span>}
          </div>
        ))}
        {/* Sources with nothing in the request are one line, not a row each: tool search or mcp_call brings a tool in only when the model asks for it. */}
        {deferred.length > 0 && (
          <span className="col-span-2 truncate text-faint max-md:whitespace-normal max-md:break-words" data-testid="tools-deferred" title={`${deferred.map((g) => `${g.label} (${g.tools})`).join(", ")}. A source with none loaded costs nothing: a tool comes in only when the model asks for it.`}>
            Deferred: {deferred.length} {deferred.length === 1 ? "group" : "groups"}, none in the request
          </span>
        )}
      </Section>
      <Section id="messages" title="Messages" tokens={messages.tokens} open>
        {messages.rows.map((r) => <Row key={r.key} id={`message:${r.key}`} label={r.label} tokens={r.tokens} />)}
      </Section>
      <p className="mt-1 text-caption text-faint group-data-[hide-values]/parts:invisible" data-testid="context-parts-note">
        {parts.measured
          ? estimated
            ? `Estimates per part include ${fmtTokens(measured)} measured tokens and about ${fmtTokens(estimated)} added since the last measurement.`
            : `Estimates per part add up to the ${fmtTokens(parts.total_tokens)} tokens the provider counted.`
          : "Estimated from the request contents until the provider reports a token count."}
      </p>
    </div>
  );
}
