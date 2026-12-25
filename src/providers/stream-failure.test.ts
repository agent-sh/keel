// What a failure inside a stream is read as, by the first thing it says that decides. The names and bodies are
// from the providers' documentation and other harnesses' tests; none was captured here.
import { expect, test } from "bun:test";
import { accountState, classOfText } from "../admin/classes.ts";
import { errorText, overloaded, retryable } from "../engine/retry.ts";
import { refusedTool } from "./wires/schema-fit.ts";
import { requestTooLarge } from "./image-limits.ts";
import { streamFailure } from "./stream-failure.ts";

const said = "Provider returned error";
const tokens = "Too many tokens, please wait before trying again.";
const page = "See https://example.invalid/docs/rate-limits";
// A request over a whole minute's tokens: no wait makes it fit.
const tooLarge = { code: 413, message: said, metadata: { raw: JSON.stringify({ error: { message: "Request too large for model `x` on tokens per minute (TPM): Limit 6000, Requested 9921, please reduce your message size and try again.", type: "tokens", code: "rate_limit_exceeded" } }) } };
const ROWS: [unknown, { status?: unknown; errorType?: unknown } | undefined, string][] = [
  // An HTTP status, as a number or as text.
  [{ code: 502, message: said }, undefined, "server"],
  [{ code: "502", message: said }, undefined, "server"],
  [{ code: 503, message: said }, undefined, "overloaded"],
  [{ code: 429, message: said }, undefined, "rate"],
  [{ code: 408, message: said }, undefined, "server"],
  [{ code: 400, message: said }, undefined, "invalid"],
  [{ code: 402, message: said }, undefined, "quota"],
  [{ code: 401, message: said }, undefined, "auth"],
  [{ message: "busy" }, { status: 503 }, "overloaded"],
  // A name.
  [{ code: "server_error", message: "boom" }, undefined, "server"],
  [{ code: "processing_error", message: "boom" }, undefined, "server"],
  [{ code: "upstream_error", message: "boom" }, undefined, "server"],
  [{ code: "slow_down", message: "Slow down" }, undefined, "rate"],
  [{ code: "server_is_overloaded", message: "boom" }, undefined, "overloaded"],
  [{ code: "context_length_exceeded", message: "boom" }, undefined, "context"],
  [{ code: "credit_balance_exhausted", message: "boom" }, undefined, "quota"],
  [{ code: "usage_not_included", message: "boom" }, undefined, "quota"],
  [{ code: "websocket_connection_limit_reached", message: "boom" }, undefined, "network"],
  [{ code: "permission_denied", message: "boom" }, undefined, "invalid"],
  [{ code: "content_policy_violation", message: "boom" }, undefined, "invalid"],
  [{ type: "overloaded_error", message: "boom" }, undefined, "overloaded"],
  // A limit is a rate or a spent quota as in an HTTP answer (throttle.ts).
  [{ code: "rate_limit_exceeded", message: "You have reached your usage limit" }, undefined, "quota"],
  [{ type: "usage_limit_reached", message: "boom" }, { status: 429 }, "quota"],
  [{ code: 429, message: "You exceeded your current quota. Please retry in 9s." }, undefined, "rate"],
  // OpenRouter's stable name wins over a status that says otherwise.
  [{ code: 400, message: said, metadata: { error_type: "provider_unavailable" } }, undefined, "server"],
  [{ code: "invalid_prompt", message: said }, { errorType: "context_length_exceeded" }, "context"],
  // A gateway's cover name says less than the status or the words beside it.
  [{ code: "server_error", message: "boom" }, { status: 400 }, "invalid"],
  [{ code: "server_error", message: "prompt is too long: 9 tokens > 8 maximum" }, undefined, "context"],
  [{ type: "invalid_request_error", message: "Your credit balance is too low" }, undefined, "quota"],
  // Z.ai's codes are not statuses.
  [{ code: "1261", message: "Prompt too long" }, undefined, "context"],
  [{ code: "1308", message: "Limit" }, undefined, "quota"],
  [{ code: 1310, message: "Limit" }, undefined, "quota"],
  [{ code: "1311", message: "Plan" }, undefined, "invalid"],
  [{ code: "1302", message: "Rate limit reached for requests" }, undefined, "rate"],
  [{ code: "1234", message: "Network error, please try again later" }, undefined, "server"],
  // A throttle's words come before an overflow's, whatever name or status covers them.
  [{ code: "server_error", message: tokens }, undefined, "rate"],
  [{ type: "server_error", message: tokens }, undefined, "rate"],
  [{ type: "invalid_request_error", message: tokens }, undefined, "rate"],
  [{ code: 503, message: tokens }, undefined, "rate"],
  [{ code: 500, message: `ThrottlingException: ${tokens}` }, undefined, "rate"],
  [{ code: 400, type: "throttling_error", message: tokens }, undefined, "rate"],
  [{ code: 500, message: "Too many tokens per day, please wait before trying again." }, undefined, "quota"],
  // But not words that say what else it is.
  [{ code: 503, message: "The model is overloaded: too many requests" }, undefined, "overloaded"],
  [{ code: 402, message: "Free rate limit reached, payment required" }, undefined, "quota"],
  [{ code: 400, message: "Invalid schema for function 'set_rate_limit'" }, undefined, "invalid"],
  [{ message: "Invalid schema for function 'set_rate_limit'" }, undefined, "invalid"],
  [{ code: 400, message: "maximum context length is 8192 tokens, see /docs/rate-limits" }, undefined, "context"],
  [{ code: 400, message: `The input token count (1200000) exceeds the maximum number of tokens allowed (1048576). ${page}` }, undefined, "context"],
  [{ code: 400, message: `Input is too long for requested model. ${page}` }, undefined, "context"],
  [{ code: "server_error", message: `Input is too long for requested model. ${page}` }, undefined, "context"],
  [{ code: 400, message: "Input is too long. This is not a rate limit." }, undefined, "context"],
  [{ code: 400, message: `The request exceeds the token limit. ${page}` }, undefined, "context"],
  [{ code: 400, message: "Unknown parameter: rate_limit" }, undefined, "invalid"],
  [{ code: 401, message: "Invalid API key. Unauthenticated requests are throttled." }, undefined, "auth"],
  [{ code: 404, message: "model x-throttle not found" }, undefined, "invalid"],
  [{ code: "invalid_request_error", message: "model x-throttle not found" }, { status: 404 }, "invalid"],
  [tooLarge, undefined, "invalid"],
  [{ code: "rate_limit_exceeded", message: "Request too large for model `x` on tokens per minute (TPM): Limit 6000, Requested 9921" }, { status: 413 }, "invalid"],
  [{ code: 413, message: "Request too large", metadata: { error_type: "rate_limit_exceeded" } }, undefined, "invalid"],
  [{ message: "Request too large" }, { status: 413, errorType: "rate_limit_exceeded" }, "invalid"],
  [{ code: "rate_limit_exceeded", message: "boom" }, { status: 400 }, "rate"],
  [{ code: 400, message: "boom", metadata: { error_type: "rate_limit_exceeded" } }, undefined, "rate"],
  // An overflow's phrases about a minute, or a rate limit's own "exceeded", are a throttle's.
  [{ code: 400, message: "Rate limit: this exceeds the maximum number of tokens per minute" }, undefined, "rate"],
  [{ code: 400, message: "Rate limit exceeded: token limit 6000" }, undefined, "rate"],
  [{ code: 400, message: "Rate limit exceeded for long context requests" }, undefined, "rate"],
  [{ code: 403, message: `Rate limit exceeded. ${page}` }, undefined, "rate"],
  // Words alone, then nothing at all.
  ["Too many tokens, please wait before trying again.", undefined, "rate"],
  ["maximum context length is 8192 tokens", undefined, "context"],
  ["the model is overloaded", undefined, "overloaded"],
  ["something else", undefined, "server"],
  [{}, undefined, "server"],
  [undefined, undefined, "server"],
  // A broker's words inside an accepted request are no proof that it was not sent.
  [{ code: 502, message: "the broker could not reach api.example.invalid: ECONNREFUSED" }, undefined, "server"],
];

test("a failure inside a stream is typed by its name, its status or its words, and is the server's when it says nothing", () => {
  const kinds = (of: (r: (typeof ROWS)[number]) => string) => ROWS.map((r) => `${JSON.stringify(r.slice(0, 2))} ${of(r)}`);
  expect(kinds(([e, at]) => streamFailure(e, at).kind)).toEqual(kinds((r) => r[2]));
  const passing = ["server", "rate", "overloaded", "network"];
  expect(kinds(([e, at]) => `${retryable(streamFailure(e, at))} ${overloaded(streamFailure(e, at))}`)).toEqual(kinds((r) => `${passing.includes(r[2])} ${r[2] === "overloaded"}`));
});

test("a stream's failure keeps the wait, the words a repair reads, and no key", () => {
  expect(streamFailure({ code: "rate_limit_exceeded", message: "Please try again in 11.054s." }).retryAfterMs).toBe(11_054);
  expect(streamFailure({ code: "server_error", message: "Rate limit reached. Try again in 9s" }).retryAfterMs).toBe(9_000);
  // What the engine repairs is told from what it retries.
  const large = streamFailure({ message: "Request entity too large" });
  expect([large.kind, requestTooLarge(large)]).toEqual(["invalid", true]);
  const nested = streamFailure(tooLarge);
  expect([nested.status, requestTooLarge(nested)]).toEqual([413, true]);
  const schema = streamFailure({ message: "Invalid schema for function 'x': no" });
  expect([schema.kind, refusedTool(schema.message, [{ name: "x" }], "chat_completions" as any)]).toEqual(["invalid", "x"]);
  expect(streamFailure({ code: 500, message: "bad key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }).message).not.toContain("abcdefghijklmnop");
  expect(accountState(streamFailure({ code: "permission_denied", message: "Your account does not have access to the model x" }))).toBe("access");
});

test("a stream's failure reads back from its stored text", () => {
  const stored = (e: unknown, at?: { status?: unknown }) => { const t = errorText(streamFailure(e, at)); return [t, classOfText(t)]; };
  expect(stored({ code: 502, message: "boom" })).toEqual(["HTTP 502: boom", "server"]);
  expect(stored({ message: "boom" }, { status: 503 })).toEqual(["HTTP 503: boom", "server"]);
  expect(stored({ code: 429, message: "You exceeded your current quota. Please retry in 9s." })).toEqual(["HTTP 429: rate limit: You exceeded your current quota. Please retry in 9s.", "rate_limit"]);
  // The status it was contradicted on is left out: read back, it would be a bad request.
  expect(stored({ code: 400, message: "boom", metadata: { error_type: "provider_overloaded" } })).toEqual(["provider_overloaded: boom", "overloaded"]);
  // A rate is one whatever name or status it came under.
  const quota = "You exceeded your current quota. Please retry in 9s";
  expect(stored({ code: "RESOURCE_EXHAUSTED", message: quota })).toEqual([`rate limit: RESOURCE_EXHAUSTED: ${quota}`, "rate_limit"]);
  expect(stored({ code: "RESOURCE_EXHAUSTED", message: quota }, { status: 429 })).toEqual([`HTTP 429: rate limit: RESOURCE_EXHAUSTED: ${quota}`, "rate_limit"]);
  expect(stored({ code: "too_many_requests", message: quota })[1]).toBe("rate_limit");
  expect(stored({ code: "slow_down", message: "Slow down" })).toEqual(["rate limit: slow_down: Slow down", "rate_limit"]);
  expect(stored("Too many tokens per minute")).toEqual(["rate limit: error: Too many tokens per minute", "rate_limit"]);
  expect(stored({ code: "server_error", message: "Rate limit reached" }, { status: 500 })).toEqual(["server_error: Rate limit reached", "rate_limit"]);
  expect(stored({ code: 503, message: tokens })).toEqual([`rate limit: error: ${tokens}`, "rate_limit"]);
  expect(stored("boom")[0]).toBe("error: boom");
});
