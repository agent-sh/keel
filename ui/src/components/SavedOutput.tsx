import { Download } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { savedAt } from "../../../src/tools/spill-note.ts";
import { api } from "../lib/store.ts";

type Output = { name: string; download: string };
type Status = { removed: string[]; outputs?: Output[] };

// Older command results name their logs in prose. Grok's compact search result names its full JSON in result_file.
function outputPaths(text: string, tool: string): string[] {
  const paths = new Set<string>();
  const saved = savedAt(text);
  if (saved) paths.add(saved);
  if (tool === "search_tool" && text.includes('"result_file"')) {
    try {
      const file = JSON.parse(text)?.result_file;
      if (typeof file === "string") paths.add(file);
    } catch { /* a clipped search result is a text preview */ }
  }
  for (const m of text.matchAll(/saved to:? (\/\S+?\.(?:txt|log|md))/g)) paths.add(m[1]!);
  return [...paths];
}

// The daemon confirms which files this session still has. Their bodies are fetched only on the owner's click.
export function SavedOutput({ sessionId, tool, text }: { sessionId?: string; tool: string; text: string }) {
  const paths = useMemo(() => outputPaths(text, tool), [text, tool]);
  const [status, setStatus] = useState<{ sessionId: string; paths: string[]; data: Status }>();
  useEffect(() => {
    if (!sessionId || !paths.length) return;
    let live = true;
    api<Status>("/api/storage/retention/removed", { method: "POST", body: JSON.stringify({ session_id: sessionId, paths }) })
      .then((data) => { if (live) setStatus({ sessionId, paths, data }); }, () => {});
    return () => { live = false; };
  }, [sessionId, paths]);
  if (!status || status.sessionId !== sessionId || status.paths !== paths) return null;
  const outputs = status.data.outputs ?? [];
  const label = tool === "run_code" ? "Save program output" : "Save full output";
  return <>
    {outputs.map(({ name, download }) => <a key={name} href={`/api/sessions/${sessionId}/output/${encodeURIComponent(name)}`} download={download}
      className="k-btn inline-flex w-fit items-center gap-1.5" aria-label={outputs.length > 1 ? `Save ${download}` : undefined}>
      <Download className="size-3.5" aria-hidden="true" /> {outputs.length > 1 ? `Save ${download}` : label}
    </a>)}
    {status.data.removed.length > 0 && <p className="text-caption text-faint" data-testid="spill-removed">The full output this result names was removed by the storage retention. Run the command again to get it.</p>}
  </>;
}
