// A model's bytes of request content per token. Apart from compact.ts: the page's
// store sets it from the start, and the context estimate is not needed for that.
//
// UTF-8 bytes of request content per token, for the part of a context no
// provider has counted yet (an imported history, the events since the last
// reply). Measured replies of long tool-heavy sessions sit between 2.1 and 3.0
// bytes a token across Claude and Gemini models (JSON, code and paths split
// finer than prose), so the 4 bytes a token of English prose undercounts by up
// to half. A model's own ratio is learned from what its provider reports.
export const BYTES_PER_TOKEN = 2.5;
const RATIO_MIN = 1;
// The most bytes a token a model is taken to have: prose runs near 4, a
// learned ratio comes from tool-heavy sessions and sits far lower. A context
// counted from bytes alone holds at least its bytes over this.
export const RATIO_MAX = 5;
const RATIO_RATE = 0.2; // each new reply moves the learned ratio a fifth of the way (Gemini CLI's adaptive estimate)
// Below this many counted tokens a request says little about the ratio.
const RATIO_SAMPLE_TOKENS = 2_000;
const ratios = new Map<string, number>();

export const bytesPerToken = (model?: string): number => (model && ratios.get(model)) || BYTES_PER_TOKEN;

// A reply's request: the bytes Keel counted for it and the input tokens the
// provider reported. Returns the model's ratio when the sample moved it.
export function learnRatio(model: string, bytes: number, tokens: number): number | undefined {
  if (tokens < RATIO_SAMPLE_TOKENS || bytes <= 0) return undefined;
  const sample = Math.min(RATIO_MAX, Math.max(RATIO_MIN, bytes / tokens));
  // A first reply moves the default by the same rate: one small or odd request
  // (a context of many wrappers Keel does not count) cannot set the ratio alone.
  const have = ratios.get(model) ?? BYTES_PER_TOKEN;
  const next = have + (sample - have) * RATIO_RATE;
  ratios.set(model, next);
  return next;
}
// A request the provider refused as over its window held more than `window`
// tokens in `bytes` bytes: a ratio that counted it under the window comes down
// to what the refusal proves, less a tenth. Returns the ratio when it changed.
export function capRatio(model: string, bytes: number, window: number): number | undefined {
  if (bytes <= 0 || window <= 0) return undefined;
  const cap = Math.max(RATIO_MIN, (bytes / window) * 0.9);
  if (cap >= bytesPerToken(model)) return undefined;
  ratios.set(model, cap);
  return cap;
}
export function setRatio(model: string, ratio: number) {
  if (ratio >= RATIO_MIN && ratio <= RATIO_MAX) ratios.set(model, ratio);
}
