// What a 429 is read as. The bodies are copied from providers' documentation, user reports and other
// harnesses' tests, or written in a provider's reported words where a row says so; none was captured here.
import { expect, test } from "bun:test";
import { accountState, classOfText } from "../admin/classes.ts";
import { errorText } from "../engine/retry.ts";
import { classify } from "./http.ts";
import { statedWait } from "./throttle.ts";

// Gemini CLI's googleQuotaErrors.test.ts and the Gemini API's rate limit page.
const gemini = (quotaId?: string, limit = "5", delay = "22s") => ({
  error: {
    code: 429, status: "RESOURCE_EXHAUSTED",
    message: `You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/usage?tab=rate-limit. \n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: ${limit}, model: gemini-x\nPlease retry in 22.9s.`,
    details: quotaId && [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay },
    ],
  },
});
const MINUTE = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier";
const DAY = "GenerateRequestsPerDayPerProjectPerModel-FreeTier";
const throttled = { "x-amzn-errortype": "ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/" };

// name, body, "kind / wait / account state / class of the stored text", headers, status (429)
const ROWS: [string, unknown, string, Record<string, string>?, number?][] = [
  ["Gemini, a minute's limit", gemini(MINUTE), "rate / 22900 / - / rate_limit"],
  ["Gemini, the same as a list", [gemini(MINUTE)], "rate / 22900 / - / rate_limit"],
  ["Gemini, the same nested in a gateway's message", { error: { message: JSON.stringify(gemini(MINUTE)) } }, "rate / 22900 / - / rate_limit"],
  ["Gemini, the words alone", gemini(), "rate / 22900 / - / rate_limit"],
  ["Gemini, a day's quota with a short wait that does not hold", gemini(DAY), "quota / - / billing / quota"],
  ["Gemini, a limit of 0", gemini(MINUTE, "0"), "quota / - / billing / quota"],
  ["Gemini, its bare throttle", { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." } }, "rate / - / - / rate_limit"],
  ["Gemini, a spending cap", { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Your project has exceeded its monthly spending cap." } }, "quota / - / - / quota"],
  // (In Google's ErrorInfo shape.)
  ["Google, a rate limit's reason with a day's quota", { error: { code: 429, message: "Quota exceeded for quota metric 'Requests'", details: [{ reason: "RATE_LIMIT_EXCEEDED", metadata: { quota_limit: "RequestsPerDayPerProject" } }] } }, "quota / - / - / quota"],
  // (xAI's and OpenRouter's in reported words.)
  ["xAI, spent credits", { code: "Some resource has been exhausted", error: "Your team has either used all available credits or reached its monthly spending limit." }, "quota / - / - / quota"],
  ["OpenRouter, the free models' day", { error: { code: 429, message: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day" } }, "quota / - / - / quota"],
  // OpenCode's provider-error.test.ts. (Its stored text says no more than "limit": read back as a rate, as before.)
  ["Z.ai, a week's window", { error: { code: "1310", message: "Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-30 10:00:00" } }, "quota / - / - / rate_limit"],
  ["Z.ai, 5 hours' window", { error: { code: "1308", message: "Usage limit reached for 5 hour. Your limit will reset at 2026-12-24 20:00:00" } }, "quota / - / - / rate_limit"],
  ["a request rate said to be exhausted", { error: { message: "User 10s request rate limit exhausted" } }, "rate / - / - / rate_limit"],
  ["Cerebras, tokens a minute", { message: "Tokens per minute limit exceeded - too many tokens processed.", type: "too_many_tokens_error", param: "quota", code: "token_quota_exceeded" }, "rate / - / - / rate_limit"],
  ["Bedrock, a minute's tokens", { message: "Too many tokens, please wait before trying again." }, "rate / - / - / rate_limit", throttled],
  ["Bedrock, the same as a 400", { message: "Too many tokens, please wait before trying again." }, "rate / - / - / rate_limit", throttled, 400],
  ["Bedrock, the same named in the body", { __type: "com.amazon.coral#ThrottlingException", message: "Too many tokens, please wait before trying again." }, "rate / - / - / rate_limit", {}, 400],
  ["Bedrock, a day's tokens", { message: "Too many tokens per day, please wait before trying again." }, "quota / - / - / quota", throttled],
  ["Bedrock, a real overflow", { message: "Input is too long for requested model." }, "context / - / - / context_overflow", { "x-amzn-errortype": "ValidationException" }, 400],
  ["OpenAI, a spent quota, with a wait", { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } }, "quota / 20000 / billing / quota", { "retry-after": "20" }],
  ["OpenAI, tokens a minute", { error: { type: "tokens", code: "rate_limit_exceeded", message: "Rate limit reached for gpt-x on tokens per min (TPM): Limit 30000. Please try again in 11.054s." } }, "rate / 11054 / - / rate_limit"],
  ["Groq, tokens a day", { error: { type: "tokens", code: "rate_limit_exceeded", message: "Rate limit reached for model x on tokens per day (TPD): Limit 200000, Used 193487. Please try again in 6m50.832s. Need more tokens? Visit https://console.groq.com/settings/billing" } }, "rate / 410832 / - / rate_limit"],
  ["Anthropic", { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your organization's rate limit of 30,000 input tokens per minute" } }, "rate / 12000 / - / rate_limit", { "retry-after": "12" }],
  ["a header's wait before the body's", { error: { message: "Rate limit reached. Please try again in 40s" } }, "rate / 7000 / - / rate_limit", { "retry-after": "7" }],
  ["the ChatGPT plan's window", { error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 7200 } }, "quota / - / - / rate_limit"],
  ["a plan's window under a rate limit's code", { error: { code: "rate_limit_exceeded", message: "You have reached your usage limit" } }, "quota / - / - / rate_limit"],
  ["a plan without the model", { error: { message: "Your current subscription plan does not yet include access to GLM-X" } }, "invalid / - / - / rate_limit"],
  ["credits spent, with a wait", { error: { message: "You are out of credits" } }, "quota / 30000 / billing / quota", { "retry-after": "30" }],
  ["quota words that say nothing else, a retry-after of 0", { error: { message: "Quota exceeded" } }, "quota / 0 / - / quota", { "retry-after": "0" }],
  ["an overflow's own code", { error: { code: "context_length_exceeded", message: "This model's maximum context length is 8192 tokens" } }, "context / - / - / rate_limit"],
  ["an overflow", { error: { message: "prompt is too long: 215000 tokens > 200000 maximum" } }, "context / - / - / context_overflow", {}, 400],
  // (Written here: a rate limit of 0 left is not Gemini's limit of 0.)
  ["a rate limit with nothing left, and a wait", { error: { message: "Rate limit: 0 requests remaining. Retry in 5s" } }, "rate / 5000 / - / rate_limit"],
  ["no JSON", "<html>slow down</html>", "rate / - / - / rate_limit"],
  ["fields of the wrong type", { error: { code: 5, type: {}, details: { reason: 1 } }, __type: 3 }, "rate / - / - / rate_limit"],
];

test("a 429 is a rate that passes, a spent quota or a refused model, by what its body says", () => {
  const got = ROWS.map(([name, body, , headers = {}, status = 429]) => {
    const e = classify("P", status, new Headers(headers), typeof body === "string" ? body : JSON.stringify(body));
    return `${name}: ${e.kind} / ${e.retryAfterMs ?? "-"} / ${accountState(e) ?? "-"} / ${classOfText(errorText(e))}`;
  });
  expect(got).toEqual(ROWS.map(([name, , want]) => `${name}: ${want}`));
});

test("a wait is read from a message's words, the longest of them", () => {
  const waits = { "try again in 6m50.832s": 410_832, "Please retry in 900.2ms.": 901, "try again in 20 seconds": 20_000, "Try again in 1 minute": 60_000, "try again in 1 hour 5 min": 3_900_000,
    "retry in 5s, or try again in 9s": 9_000, "retry in 0s": undefined, "try again in 3 days": undefined, "try again in 2 months": undefined, "try again later": undefined };
  expect(Object.fromEntries(Object.keys(waits).map((t) => [t, statedWait(t)]))).toEqual(waits);
});
