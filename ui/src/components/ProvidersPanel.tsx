// Settings > Providers: every provider with its listing state, the default
// model and the Grok plan sign-in; the plugins are linked to their own page.
import { ChevronDown, ChevronRight, ExternalLink, LogIn, Pencil, Plus, Puzzle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type Ref } from "react";
import { actions, api, reportError, useStore, type ProvidersReport, failed } from "../lib/store.ts";
import { ago, cn } from "../lib/utils.ts";
import { navigate, useUI } from "../lib/ui.ts";
import { AddProviderHost, openAddProvider } from "./AddProvider.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ProviderModels } from "./ProviderModels.tsx";
import { Empty, Group, Page, SettingRow } from "./settings/kit.tsx";
import { ProblemNote, RouteProblemNote, WindowMeter } from "./Limits.tsx";

type Row = ProvidersReport["providers"][number];

const WIRE: Record<string, string> = {
  anthropic_messages: "Messages",
  openai_responses: "Responses",
  chat_completions: "Chat",
  gemini_generate_content: "Gemini",
};

// A provider's mark. One that is well asks nothing: its dot is grey, as a well row of Health is. One that is not set up
// is a ring (its line says how to set it up; not having it is no warning). The colour is what is wrong.
function Dot({ tone }: { tone: "ok" | "warn" | "danger" | "off" }) {
  return <span className="k-set-dot mt-1.5" data-tone={tone} data-testid="provider-mark" />;
}

function tone(p: Row): "ok" | "warn" | "danger" | "off" {
  if (!p.available) return "off";
  if (p.problem) return p.problem.kind === "billing" ? "warn" : "danger";
  if (p.routes?.some((r) => !r.open)) return "warn";
  if (p.listing.state === "failed") return p.listing.models ? "warn" : "danger";
  return p.listing.models ? "ok" : "warn";
}

function GrokSignIn() {
  const [s, setS] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (s?.state !== "pending") return;
    const t = setInterval(async () => {
      const next = await actions.grokSignInState().catch((e) => (reportError(e, { at: "sign-in state" }), null));
      if (next && next.state !== "pending") { setS(next); actions.loadProviders(true).catch(reportError); }
    }, 3000);
    return () => clearInterval(t);
  }, [s?.state]);
  if (s?.state === "pending") {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-3 text-ui" data-testid="grok-sign-in-code">
        <span className="text-muted">Approve on xAI's page with the code</span>
        <code className="rounded-xs bg-code px-2 py-0.5 font-mono tracking-widest">{s.user_code}</code>
        <a className="inline-flex items-center gap-1 text-accent-ink hover:underline" href={s.verification_uri_complete ?? s.verification_uri} target="_blank" rel="noreferrer">
          Open <ExternalLink className="size-3" />
        </a>
      </div>
    );
  }
  return (
    <div className="mt-2 flex items-center gap-2">
      <button
        type="button"
        data-testid="grok-sign-in"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try { setS(await actions.grokSignIn()); } catch (e) { setS({ state: "failed", error: failed(e, { at: "ProvidersPanel" }) }); } finally { setBusy(false); }
        }}
        className="k-btn"
      >
        <LogIn className="size-3.5" /> Sign in
      </button>
      {s?.state === "failed" && <span className="text-caption text-danger">{s.error}</span>}
    </div>
  );
}

// An entry of the owner's providers.toml is read only here; moved to a file of
// its own (the entry stays there as comments), it can be edited.
function MoveOut({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const move = async () => {
    setBusy(true); setErr("");
    try { await api(`/api/providers/endpoints/${id}/move`, { method: "POST" }); await actions.loadProviders(); }
    catch (e) { setErr(failed(e, { at: "moving an endpoint to its own file" })); } finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" data-testid="provider-move-out" disabled={busy} onClick={move}
        title="Copies this entry to endpoints/ where it can be edited here; providers.toml keeps it as comments"
        className="rounded-md px-1.5 text-micro text-accent-ink hover:bg-hover disabled:opacity-50">
        {busy ? "Moving" : "Move to its own file"}
      </button>
      {err && <span className="text-micro text-danger" data-testid="provider-move-error">{err}</span>}
    </>
  );
}

function ProviderRow({ p, ref }: { p: Row; ref?: Ref<HTMLDivElement> }) {
  const l = p.listing;
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryResult, setRetryResult] = useState("");
  async function retry() {
    setRetrying(true);
    setRetryResult("");
    try {
      const report = await actions.loadProviders(p.id);
      const updated = report.providers.find((row) => row.id === p.id);
      if (updated?.available) setRetryResult(updated.listing.state === "ok" ? "Listing updated." : "Listing still unavailable.");
    } catch (e) {
      setRetryResult(failed(e, { at: "retrying a provider listing", provider: p.id }));
    } finally { setRetrying(false); }
  }
  // An endpoint written by Keel, or a preset (an edit writes its own file over it).
  const editable = p.kind === "endpoint" && (p.source === "endpoints" || p.source === "preset");
  const repairCredential = editable && p.problem?.kind === "auth";
  const all = useStore((s) => s.providers?.windows);
  const windows = useMemo(() => all?.filter((w) => w.provider === p.id) ?? [], [all, p.id]);
  // A refused credential found by the listing is said once, as the problem.
  const listingSaid = p.problem?.source === "listing" && p.problem.message === l.error;
  return (
    <div ref={ref} role="group" aria-label={p.label} tabIndex={-1} className="flex gap-3 border-b border-line py-3 outline-none last:border-0 focus:rounded-md focus:ring-2 focus:ring-ring" data-testid="provider-row" data-provider={p.id}>
      <Dot tone={tone(p)} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="k-truncate text-base font-medium">{p.label}</span>
          <span className="text-micro text-faint" data-testid="provider-wire">{WIRE[p.wire] ?? p.wire}</span>
          {p.kind !== "builtin" && <span className="text-micro text-faint">{p.server ?? p.kind}</span>}
          {p.source === "providers.toml" && <span className="text-micro text-faint">providers.toml</span>}
          {p.source === "providers.toml" && p.kind === "endpoint" && <MoveOut id={p.id} />}
          <span className="ml-auto flex shrink-0 items-center gap-1 text-caption tabular-nums text-muted">
            {p.available && l.models > 0 ? (
              <button type="button" data-testid="provider-models-toggle" aria-expanded={open} onClick={() => setOpen(!open)} className="inline-flex min-h-ctl-sm items-center gap-0.5 rounded-md px-1.5 hover:bg-hover hover:text-fg">
                {l.models} model{l.models === 1 ? "" : "s"} {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              </button>
            ) : p.available ? "0 models" : "not set up"}
            {editable && (
              <button type="button" data-testid="provider-edit" aria-label={`Edit ${p.label}`} onClick={() => openAddProvider(p.id)} className="grid size-6 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg"><Pencil className="size-3.5" /></button>
            )}
          </span>
        </div>
        {p.detail && <div className="k-truncate text-caption text-faint" title={p.detail}>{p.detail}{p.account ? ` · ${p.account}` : ""}</div>}
        {p.available && l.fetched_ms && l.state !== "failed" && <div className="text-micro text-faint">listed {ago(l.fetched_ms)}</div>}
        {p.available && p.problem && <ProblemNote p={p.problem} label={p.label} inSettings editable={editable} />}
        {p.available && p.routes?.map((r) => <RouteProblemNote key={r.route} p={r} provider={p.id} />)}
        {p.available && l.state === "failed" && !listingSaid && (
          <div className="mt-0.5 text-caption text-danger" data-testid="listing-error">
            {l.models ? "The listing failed; the last good list is kept: " : "The listing failed: "}
            <span className="break-words">{l.error}</span>
          </div>
        )}
        {p.available && (repairCredential || l.state === "failed" || retrying || retryResult) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            {repairCredential && <button type="button" className="k-btn" aria-label={`Update ${p.label} credential`} onClick={() => { setRetryResult(""); openAddProvider(p.id, true); }}>Update credential</button>}
            {(l.state === "failed" || retrying) && <button type="button" className="k-btn" disabled={retrying} onClick={retry} aria-label={`Retry ${p.label} listing`}>
              <RefreshCw className={cn("size-3.5", retrying && "animate-spin")} aria-hidden="true" /> {retrying ? "Checking…" : "Retry listing"}
            </button>}
            <span role="status" className="text-caption text-muted">{retryResult}</span>
          </div>
        )}
        {p.available && windows.length > 0 && <div className="mt-1.5" data-testid="provider-windows">{windows.map((w) => <WindowMeter key={w.id} w={w} />)}</div>}
        {p.sign_in?.command && !p.available && <div className="mt-1 text-caption text-muted">Run <code className="rounded-xs bg-code px-1 font-mono">{p.sign_in.command}</code> in a terminal, then refresh.</div>}
        {p.id === "grok" && !p.available && <GrokSignIn />}
        {open && <ProviderModels provider={p.id} editable={editable} />}
      </div>
    </div>
  );
}

// How long after an answer that said the keys were unread the page asks again.
const KEYS_AGAIN_MS = 3000;

export function ProvidersSettings() {
  const report = useStore((s) => s.providers);
  const route = useUI((s) => s.route);
  const target = route.name === "settings" ? route.provider : undefined;
  // A new visit can ask for the same row. Ordinary report updates must leave keyboard focus alone.
  const reveal = useCallback((row: HTMLDivElement | null) => {
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "center" });
    }
  }, [route]);
  const defaultModel = useStore((s) => s.defaultModel);
  const [busy, setBusy] = useState(false);
  useEffect(() => { actions.loadProviders().catch(reportError); }, []);
  // The daemon answers within a bound, also while a key is still being read
  // (a keyring that waits on an unlock, a helper that is slow): a provider
  // listed as set up may then be one nobody confirmed. The page says so and
  // reads again until the keys are read.
  const unread = report?.keys_read === false;
  useEffect(() => {
    if (!unread) return;
    const t = setTimeout(() => actions.loadProviders().catch(reportError), KEYS_AGAIN_MS);
    return () => clearTimeout(t);
  }, [unread, report]);
  const refresh = async () => {
    setBusy(true);
    try { await actions.loadProviders(true); } catch (e) { reportError(e); } finally { setBusy(false); }
  };
  const rows = report?.providers ?? [];
  const ready = rows.filter((p) => p.available);
  const idle = rows.filter((p) => !p.available);
  return (
    <>
      <AddProviderHost />
      <Page testid="providers-panel" className="k-set-column">
        <Group>
          <SettingRow label="New sessions start on" hint="Every model comes from its provider's own listing.">
            <ModelPicker value={report?.choices.default ?? defaultModel} onChange={(id) => actions.setDefaultModel(id).catch(reportError)} />
          </SettingRow>
          <SettingRow label="Add a provider" hint="Any OpenAI, Anthropic or Gemini compatible endpoint, a server on this machine, an aggregator. The key stays in a variable or the keyring.">
            <button type="button" data-testid="providers-add" data-ink onClick={() => openAddProvider()} className="k-btn k-btn-lg">
              <Plus className="size-3.5" /> Add a provider
            </button>
          </SettingRow>
          <SettingRow label="Listings" hint="A provider whose listing fails keeps its last good list.">
            <button
              type="button"
              data-testid="providers-refresh"
              onClick={refresh}
              disabled={busy}
              className="k-btn k-btn-lg"
            >
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} /> {busy ? "Reading" : "Read again"}
            </button>
          </SettingRow>
        </Group>
        {!report && <Empty>Reading the providers.</Empty>}
        {target && report && !unread && !rows.some((p) => p.id === target) && <Empty>Provider “{target}” is no longer configured.</Empty>}
        {unread && <p className="k-empty" role="status" data-testid="providers-keys-unread">Still reading the keys. A provider listed as set up may turn out to have none.</p>}
        {/* The providers in two groups of the kit, each with its count: what answers now, and what would after a key or a sign-in. */}
        {ready.length > 0 && <Group title="Set up" count={ready.length} testid="providers-ready">{ready.map((p) => <ProviderRow key={p.id} p={p} ref={target === p.id ? reveal : undefined} />)}</Group>}
        {idle.length > 0 && <Group title="Not set up" count={idle.length} testid="providers-idle">{idle.map((p) => <ProviderRow key={p.id} p={p} ref={target === p.id ? reveal : undefined} />)}</Group>}
        {!!report?.plugins.length && (
          // The plugins themselves (state, check, plugins.toml) are on their own page.
          <Group>
            <button type="button" className="-mx-5 flex w-[calc(100%+2.5rem)] items-center gap-3 px-5 py-3 text-left hover:bg-hover" data-testid="providers-plugins-link" onClick={() => navigate({ name: "customize", section: "plugins" })}>
              <Puzzle className="size-4 shrink-0 text-faint" aria-hidden="true" />
              <span className="min-w-0 flex-1 text-ui">
                <span className="text-fg">{report.plugins.length} provider plugin{report.plugins.length === 1 ? "" : "s"}</span>
                <span className="text-muted">, {report.plugins.filter((x) => x.state === "ready").length} ready. Their state, the conformance check and plugins.toml are in Plugins.</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden="true" />
            </button>
          </Group>
        )}
      </Page>
    </>
  );
}
