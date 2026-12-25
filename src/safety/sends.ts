// Whether a line visibly sends data out of this machine: what Auto's judge reads also when a sandbox holds the command
// (policy.ts). A sandbox limits what a command can read, not where it sends what it read.
//
// A send: curl, wget and httpie with a body, an upload or a writing method, or with an address a substitution writes
// into; nc and socat to another machine; scp, sftp, rclone and rsync to a remote; ssh fed on its input; git push; the
// gh calls that write; code given inline that posts, or that runs one of these. No send: a plain fetch (also into a
// file), a clone, a pull, an install, anything to this machine's own loopback.
//
// It reads the words of the line, the scripts it hands a shell and the code it hands an interpreter. A send inside a
// script file, a make target or a test is not seen, nor one whose program or address is made as it runs: a check on
// the plain case, not a wall.
import { gitAt, ghWrites } from "./accounts.ts";
import { loopbackHost } from "./egress-count.ts";
import { familyOf, readCode } from "./interp-code.ts";
import { CURL_VALUED, longOf } from "./outputs.ts";
import { codeGiven, laid, type Laid } from "./risk.ts";
import { RSYNC_VALUED, SOCAT_NET, SSH_VALUED } from "./risk-reach.ts";
import { INTERPRETERS, name, valuesOf, type Values } from "./risk-words.ts";
import { docOf, splitCommand, type Simple } from "./shell.ts";

const WRITING = /^(?!(?:GET|HEAD|OPTIONS)$)/i; // a method that is not one of these writes
const NC_VALUED = /^-[a-zA-Z]*[GIMOPTVWXegimopqswx]$/;
const SCP_VALUED = /^-[cDFiJloPSX]$/;
const SFTP_VALUED = /^-[BbcDFiJloPRSsX]$/;
const RCLONE_SENDS = /^(copy|sync|move|copyto|moveto|bisync|rcat)$/;
// HOST:PATH, also with a host an expansion makes, or an address of the program's own.
const REMOTE = /^[^/:]+:(?!\/\/)|^(?:scp|rsync|sftp|ssh):\/\//;
// curl's long flags with no value that stand before an address; the word after any other long option may be its value.
const CURL_FLAG = /^--(url|silent|show-error|location|fail|fail-with-body|compressed|insecure|include|verbose|get|head|globoff|remote-name|no-progress-meter)$/;
// What posts in the code of python, node, perl, ruby and php, where the code also opens a connection. (`data` is a body
// as an argument or on a request; a variable of that name holds what was fetched.)
const POSTS = /\.(?:post|put|patch|sendall|sendmail|send_message|storbinary|sendBeacon)\b|(?:->|::)(?:post|put|patch)\b|\bmethod\b["']?\s*(?:[:=]|=>)\s*["'`](?:POST|PUT|PATCH|DELETE)\b|\(\s*["'`](?:POST|PUT|PATCH|DELETE)["'`]|[(,]\s*data\s*=(?![=>])|\breq(?:uest)?\.data\s*=(?!=)|\bCURLOPT_(?:POST|UPLOAD)|\bNet::HTTP::(?:Post|Put|Patch)\b|\bpost_form\b/i;

// The host of an address: no scheme, user, port or path.
const hostOf = (a: string) => a.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#\\]/)[0]!.replace(/^.*@/, "");
// This machine, also as a short address (127.1); a host with an expansion in it is not known.
const local = (a: string) => {
  const at = hostOf(a), h = URL.canParse(`http://${at}`) ? new URL(`http://${at}`).hostname : at;
  return /^[\w.:[\]-]+$/.test(at) && (loopbackHost(h) || h === "0.0.0.0");
};
// (httpie writes this machine as :3000/path.)
const localHttpie = (a: string) => /^:\d*(\/|$)/.test(a) || local(a);

function operands(args: string[], valued: RegExp): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") return [...out, ...args.slice(i + 1)];
    if (valued.test(args[i]!)) i++;
    else if (!args[i]!.startsWith("-") || args[i] === "-") out.push(args[i]!);
  }
  return out;
}

// curl and wget. `made(k)`: whether a substitution writes into argument k.
function fetcherSends(p: string, args: string[], made: (k: number) => boolean): boolean {
  const curl = p === "curl";
  const addresses: string[] = [];
  let sends = false, elsewhere = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a.startsWith("--") && a.length > 2) {
      const value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[k + 1] ?? "";
      if (longOf(a, curl ? ["request"] : ["method"])) sends ||= WRITING.test(value);
      else if (longOf(a, curl ? ["data", "data-raw", "data-binary", "data-ascii", "data-urlencode", "json", "form", "form-string", "upload-file"] : ["post-data", "post-file", "body-data", "body-file"])) sends = true;
      else if (curl && longOf(a, ["proxy", "preproxy", "socks4", "socks4a", "socks5", "socks5-hostname", "connect-to", "resolve"])) elsewhere = true;
      if (longOf(a, ["url"]) && a.includes("=")) { addresses.push(value); sends ||= made(k); }
      continue;
    }
    if (curl && a.startsWith("-") && a !== "-") {
      const at = [...a].findIndex((c, j) => j > 0 && CURL_VALUED.includes(c));
      const c = a[at];
      if (c === "d" || c === "F" || c === "T") sends = true;
      else if (c === "X") sends ||= WRITING.test(a.slice(at + 1) || (args[k + 1] ?? ""));
      else if (c === "x") elsewhere = true;
      if (at === a.length - 1) k++; // (its value is the next word)
      continue;
    }
    const before = args[k - 1] ?? "";
    if (a.startsWith("-") || (!/^[a-z][a-z0-9+.-]*:\/\//i.test(a) && before.startsWith("--") && before !== "--" && !before.includes("=") && !(curl && CURL_FLAG.test(before)))) continue;
    addresses.push(a);
    sends ||= made(k);
  }
  return sends && (elsewhere || !addresses.length || !addresses.every(local));
}

// httpie (http, https, xh): [METHOD] ADDRESS [ITEM...], where name=value, name:=json and name@file are the body.
function httpieSends(args: string[], made: (k: number) => boolean, fed: boolean): boolean {
  const words = args.map((a, k) => ({ a, k })).filter(({ a }) => !a.startsWith("-"));
  const method = /^[A-Za-z]+$/.test(words[0]?.a ?? "") && words.length > 1 && !local(words[0]!.a) ? words.shift()!.a : undefined;
  const address = words.shift();
  if (!address || localHttpie(address.a)) return false;
  return (method !== undefined && WRITING.test(method)) || fed || made(address.k) || args.some((a) => /^--raw(=|$)/.test(a)) || words.some(({ a }) => /^[^=:@]+(:?=(?!=)|@)/.test(a));
}

// Code given to an interpreter: it posts to another machine, or runs a line that sends.
function codeSends(prog: string, code: string, home: string, depth: number): boolean {
  const r = readCode(code, familyOf(prog));
  const places = r.text.flatMap((t) => [...t.matchAll(/\b(?:https?|wss?):\/\/[^\s"'`)<>]+/gi)].map((m) => m[0]));
  if (r.net && r.text.some((t) => POSTS.test(t)) && !(places.length && places.every(local))) return true;
  return depth < 2 && r.lines.some((line) => { const parts = splitCommand(line); return !!parts && sendsAt(parts, laid(parts, null, home), home, depth + 1).size > 0; });
}

// The parts of a line that send, by where they stand in it.
export function sendsAt(parts: Simple[], pre: Laid, home: string, depth = 0): Set<number> {
  const out = new Set<number>();
  let vals: Values | undefined;
  let piped = { top: false, nested: false }; // whether the part before this one prints into it
  for (const [i, s] of parts.entries()) {
    if (s.heredoc) continue;
    const level = s.nested ? "nested" : "top", fromPipe = piped[level];
    piped = { ...piped, [level]: s.sep === "|" || s.sep === "|&" };
    const run = pre.runs[i]!, p = name(run.words[0]);
    if (!p) continue;
    const how = (k: number) => s.how?.[s.dyn?.indexOf(run.at + 1 + k) ?? -1];
    const known = (v: string) => { const x = (vals ??= valuesOf(parts, pre.runs, home)).get(v); return x && x.at < i ? x : undefined; };
    // A variable the line filled from a substitution is that substitution; one it gave a written-out value is that value.
    const made = (k: number) => { const m = how(k); return !!m && (m.subs.length > 0 || m.vars.some((v) => !!known(v.name)?.from)); };
    const args = run.words.slice(1).map((a, k) => (how(k)?.vars.length ? a.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, v: string) => known(v)?.text ?? all) : a));
    const fed = fromPipe || s.here !== undefined || docOf(s) !== "none" || !!s.inputs?.some((f) => f !== "/dev/null");
    const doc = () => { const next = parts[i + 1]; return next?.heredoc ? next.doc : undefined; };
    const sends = (): boolean => {
      if (p === "curl" || p === "wget") return fetcherSends(p, args, made);
      if (/^(https?|xhs?)$/.test(p)) return httpieSends(args, made, fed);
      if (/^(nc|ncat|netcat)$/.test(p)) { const to = operands(args, NC_VALUED)[0]; return !!to && !local(to) && !args.some((a) => /^-[a-zA-Z]*[lzU]|^--listen$/.test(a)); }
      if (p === "socat") return args.some((a) => SOCAT_NET.test(a) && !local(/^[^:]*:(\[[^\]]*\]|[^:,]*)/.exec(a)![1]!));
      if (p === "scp" || p === "rsync") { const to = operands(args, p === "scp" ? SCP_VALUED : RSYNC_VALUED).at(-1) ?? ""; return REMOTE.test(to) && !local(to.replace(/^([^/:]+):(?!\/\/).*$/, "$1")); }
      if (p === "sftp") { const to = operands(args, SFTP_VALUED)[0]; return !!to && !local(to.replace(/^([^/:]+):(?!\/\/).*$/, "$1")); }
      if (p === "rclone") { const at = args.findIndex((a) => RCLONE_SENDS.test(a)); return at >= 0 && args.slice(at + (/^(rcat|bisync)$/.test(args[at]!) ? 1 : 2)).some((a) => REMOTE.test(a)); }
      if (p === "ssh" || p === "autossh") { const to = operands(args, SSH_VALUED)[0]; return fed && !!to && !local(to) && !args.includes("-n"); }
      if (p === "git") return run.words[gitAt(run.words, { dir: null }).at] === "push";
      if (p === "gh") return ghWrites(args);
      if (INTERPRETERS.test(p)) { const code = codeGiven(run) ?? (args.every((a) => a.startsWith("-")) ? s.here ?? doc() : undefined); return !!code && codeSends(p, code, home, depth); }
      return false;
    };
    if (sends()) out.add(i);
  }
  return out;
}
