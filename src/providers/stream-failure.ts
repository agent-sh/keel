// A failure inside a chat completions or Responses stream, after an accepted request, as a typed error.
// Hosts send it as an error's name, an HTTP status inside the event, plain words, or nothing at all. The
// first of these that says something decides, and one that says nothing is the server's fault, within the
// counted retries. Never `unreachable`: the request was accepted.
import { BILLING_WORDS } from "./account.ts";
import { CONTEXT_WORDS, OVERFLOW_WORDS, ProviderError, scrub, statusKind, type ErrorKind } from "./http.ts";
import { requestTooLarge } from "./image-limits.ts";
import { rateLead, read429 } from "./throttle.ts";

// (The numbers are Z.ai's codes: prompt too long, a plan without the model, a spent account or plan window.)
const NAMED: [RegExp, ErrorKind][] = [
  [/^(?:websocket_connection_limit_reached|network_error)$/, "network"],
  [/context_(?:length|window)|^1261$/, "context"],
  [/^(?:authentication_error|invalid_api_key|api_key_invalid)$/, "auth"],
  // A permission is a model's, not the sign-in's: `auth` with no status would shut the whole route (accountState).
  [/^permission_|^insufficient_permissions$|policy_violation|_policy$|^content_|moderation|^refusal$|^invalid_|^unsupported_|_not_found$|_not_enabled$|^request_too_large$|^inference_hook_denied$|^1311$/, "invalid"],
  [/rate_limit|^slow_down$|^too_many_|^token_quota_exceeded$|^resource_exhausted$|throttl/, "rate"],
  [/quota|usage_limit|spend_limit|insufficient|credit_balance|usage_not_included|billing|^payment_required$|^1113$|^13(?:08|09|10)$/, "quota"],
  [/overloaded/, "overloaded"],
  [/server_error|internal_error|^api_error$|^processing_error$|^upstream_|unavailable|timeout/, "server"],
];
const named = (x: unknown): ErrorKind | undefined => (typeof x === "string" || typeof x === "number" ? NAMED.find(([re]) => re.test(String(x).toLowerCase()))?.[1] : undefined);
const statusOf = (x: unknown): number | undefined => (/^[45]\d\d$/.test(String(x)) ? Number(x) : undefined);
const RATE_WORDS = /rate.?limit|too many requests|throttl|too many tokens(?:, please wait| per )/;
// What the engine repairs and sends again (refusedTool): a retry of the same request would only repeat it.
const REFUSED_SCHEMA = /invalid schema for function|input_schema|function_declarations\[/;
// Words that say what it is even beside a throttle's: a tool or a parameter can be named for a rate limit.
const NOT_THROTTLED = new RegExp(`${REFUSED_SCHEMA.source}|overloaded|(?:unknown|unrecognized|unsupported) parameter`);
// An overflow's phrase about a span of time is a throttle's.
const PER_TIME = /per.?(?:second|minute|hour|day)|\btpm\b/;
// Statuses that no throttle comes under: a sign-in, a payment, a missing model, and a request too large, which the engine shortens.
const OWN_STATUS = [401, 402, 404, 413];

// `status`: the event's own. `errorType`: OpenRouter's stable name for the failure where it stands beside the
// error (Responses); on a chat stream it is in the error's metadata.
export function streamFailure(error: unknown, at: { status?: unknown; errorType?: unknown } = {}): ProviderError {
  const e: any = error && typeof error === "object" ? error : { message: error || undefined };
  const type = e.metadata?.error_type ?? at.errorType;
  const status = statusOf(e.code) ?? statusOf(at.status) ?? statusOf(e.status);
  const said = typeof e.message === "string" && e.message ? e.message : error ? JSON.stringify(error) : "the provider reported a failure in the stream";
  const low = [e.code, e.type, said, e.metadata?.raw].filter((x) => typeof x === "string").join(" ").toLowerCase();

  // (A throttle counts tokens too, so its words come before an overflow's, and before a status that says otherwise.)
  // (Without links: an overflow can point to a page about rate limits.)
  const throttled = RATE_WORDS.test(low.replace(/\/[^\s"'\\]+/g, "")) && !NOT_THROTTLED.test(low)
    && !(OVERFLOW_WORDS.test(low) && !PER_TIME.test(low)) && !OWN_STATUS.includes(status!);
  const spoken = (): ErrorKind | undefined => (throttled ? "rate" : CONTEXT_WORDS.test(low) ? "context" : BILLING_WORDS.test(low) ? "rate" : undefined);
  // A name that says only whose fault it was leaves the words to say more ("server_error: prompt is too long").
  const byName = (x: unknown) => {
    const k = named(x);
    return k === "server" || /^invalid_request/i.test(String(x)) ? spoken() ?? k : k;
  };
  const decide = (): ErrorKind => {
    // (A rate's name is not believed under a status no throttle comes under, as in an HTTP answer.)
    const believed = (k?: ErrorKind) => (k === "rate" && OWN_STATUS.includes(status!) ? undefined : k);
    const typed = believed(byName(type));
    if (typed) return typed;
    // Gateways put `server_error` in place of a code they hide: a 4xx beside it says more.
    const hidden = named(e.code) === "server" && status !== undefined && status < 500;
    const code = hidden ? undefined : believed(byName(e.code));
    if (code) return code;
    if (status) return status === 429 || throttled ? "rate" : status === 408 || status === 409 ? "server" : statusKind(status, low, true);
    const kind = byName(e.type);
    if (kind && kind !== "server") return kind;
    return spoken() ?? (/overloaded|at capacity/.test(low) ? "overloaded"
      : REFUSED_SCHEMA.test(low) || requestTooLarge({ message: low }) ? "invalid" : "server");
  };
  const first = decide();
  // A limit of any kind but a named spent one: a rate that passes, or a quota that is spent, as in an HTTP answer.
  const { kind, waitMs } = first === "rate" ? read429(JSON.stringify({ error: e }), typeof type === "string" ? type : undefined) : { kind: first, waitMs: undefined };

  // A passing failure under a 4xx, or a rate under any status but its own: the status is wrong, and the stored text would be read by it (src/admin/classes.ts).
  const wrong = status !== undefined && (kind === "rate" ? status !== 429 : status < 500 && ![408, 409, 429].includes(status) && ["server", "overloaded", "network"].includes(kind));
  const names = [e.code, e.type === "error" ? undefined : e.type, type].filter((x) => (typeof x === "string" || typeof x === "number") && x !== "" && !statusOf(x));
  const name = wrong || !statusOf(e.code) ? names[0] : undefined;
  const text = `${name ?? "error"}: ${scrub(said).slice(0, 400)}`;
  // The marker goes before a name, where it follows the status that errorText (src/engine/retry.ts) puts in front.
  const lead = rateLead(kind, status === 429 || /rate.?limit|too many requests|throttl/i.test(text.slice(0, 200)) ? 429 : 0, said);
  return new ProviderError(kind, name === undefined && status && !wrong ? `HTTP ${status}: ${lead}${text.slice("error: ".length)}` : `${lead}${text}`, wrong ? undefined : status, waitMs);
}
