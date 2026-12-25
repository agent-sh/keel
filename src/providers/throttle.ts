// What a 429 says: a rate that passes, a quota that is spent, or a model the plan does not include,
// and the wait it states. The one place that tells them apart, for an HTTP answer (classify in
// src/providers/http.ts) and for a failure inside a stream. A context overflow is never one of them:
// a throttle's "too many tokens" is about time, not the window.
import { SPENT_WORDS } from "./account.ts";
import { goDuration } from "./limits.ts";

// A stated wait up to this is a rate's; a longer one says nothing by itself (a plan's window has one too).
const SHORT_WAIT_MS = 5 * 60_000;
const SPENT_CODE = /^(?:usage_limit_reached|usage_not_included|insufficient_g1_credits_balance)$/i;
// A period or a cap that no wait within a turn outlasts. Not in SPENT_WORDS: they shut no route.
const SPENT_PERIOD = /too many tokens per day|\bspend(?:ing)? (?:cap|limit)\b|used all available credits|(?<!rate[-_\s]?)\blimit:\s*0(?!\d|\.\d)/i;
export const NO_ACCESS = /(does not|doesn't) (yet )?include access|not (available|included) (on|in|with) your (current )?(subscription|plan)/i;
const PLAN_WORDS = /usage limit|plan limit|(?<!rate[-_\s]?)limit exhausted/i;
// Anthropic's `rate_limit_error` is not here: gateways send it for a spent plan too, and the words decide.
const RATE_CODE = /^(?:rate_limit_exceeded|token_quota_exceeded|too_many_tokens_error|slow_down|too_?many_?requests(?:_?exception)?|throttling(?:_?exception)?)$/i;
// Gemini's bare throttle, in its exact words: xAI opens a spent balance with "Some resource has been exhausted".
const BARE_THROTTLE = /resource has been exhausted \(e\.g\. check quota\)/i;

const SPAN = String.raw`(\d+(?:\.\d+)?)\s*(ms|milliseconds?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])`;
const SAID = new RegExp(String.raw`(?:try again|retry) in\s+((?:${SPAN}\s*)+)`, "gi");
// The longest wait a message or a body states ("try again in 6m50.832s", Google's RetryInfo), in ms.
export function statedWait(text: string): number | undefined {
  const said = [...text.matchAll(SAID), ...text.matchAll(/retryDelay\\*"\s*:\s*\\*"([\d.]+m?s)/g)].map((m) =>
    goDuration([...m[1]!.matchAll(new RegExp(SPAN, "gi"))].map(([, n, u]) => n + (/^m(?:s|illi)/i.test(u!) ? "ms" : u![0]!.toLowerCase())).join("")) ?? 0);
  // (Rounded up to a ms past the noise of the multiplication: 11.054 s is 11054.)
  return Math.ceil(Math.max(0, ...said) - 1e-6) || undefined;
}

// What a rate opens with when it is said in the words of a quota, or under another status: its stored text
// then reads back as a rate (src/admin/classes.ts).
export const rateLead = (kind: string, status: number, said: string) => (kind === "rate" && (status !== 429 || /quota|credit|balance/i.test(said)) ? "rate limit: " : "");

// `type`: the error's name when it came beside the body (AWS's header, OpenRouter's error_type). `headerMs`: the wait a header states, which wins.
export function read429(body: string, type?: string, headerMs?: number): { kind: "rate" | "quota" | "invalid"; waitMs?: number } {
  let j: any;
  try { j = JSON.parse(body); } catch {}
  if (Array.isArray(j)) j = j[0];
  const e = j?.error && typeof j.error === "object" ? j.error : j;
  const reasons = Array.isArray(e?.details) ? e.details.map((d: any) => d?.reason) : [];
  // (AWS writes a type as "com.amazon#ThrottlingException:http://...".)
  const codes = [e?.code, e?.type, j?.code, j?.type, j?.__type, type, ...reasons].filter((c) => typeof c === "string").map((c: string) => c.replace(/^.*#/, "").replace(/:.*$/, ""));
  // Google's quota names; in a string too, as a gateway nests the answer it got.
  const quotas = [...body.matchAll(/(?:quotaId|quota_limit)\\*"\s*:\s*\\*"([^"\\]+)/g)].map((m) => m[1]!);
  // A daily quota can state a short wait that does not hold (Google's RetryInfo): only a header's is kept.
  const spent = { kind: "quota" as const, waitMs: headerMs };
  if (codes.some((c) => SPENT_CODE.test(c)) || SPENT_WORDS.test(body)) return spent;
  // Before the codes: Google's RATE_LIMIT_EXCEEDED can name a daily quota.
  if (quotas.some((q) => /PerDay|Daily/.test(q)) || SPENT_PERIOD.test(body)) return spent;
  if (NO_ACCESS.test(body)) return { kind: "invalid" };
  const waitMs = headerMs ?? statedWait(body);
  const rate = { kind: "rate" as const, waitMs };
  if (quotas.some((q) => /PerMinute|PerSecond/.test(q))) return rate;
  // Before the codes: a gateway sends a plan's window under a rate limit's code.
  if (PLAN_WORDS.test(body)) return spent;
  if (codes.some((c) => RATE_CODE.test(c)) || (waitMs && waitMs <= SHORT_WAIT_MS) || BARE_THROTTLE.test(body)) return rate;
  return /quota|billing|credit|balance/i.test(body) ? spent : rate;
}
