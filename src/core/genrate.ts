/**
 * Generation-rate accounting for a turn. Pure so it is unit-testable and
 * browser-safe.
 *
 * Why this is not just (tokens / wall-clock):
 *
 * An agentic turn is not one continuous stream. It is bursts of generation
 * separated by tool execution (file reads, shell commands) and per-step prompt
 * reprocessing, during which the model emits nothing. Dividing tokens by total
 * wall-clock counts all that dead air as generation time, so a turn with a few
 * tool calls reports a rate far below what the model actually sustains.
 *
 * Instead we accumulate only the gaps BETWEEN consecutive deltas, discarding any
 * gap longer than IDLE_GAP_MS — those are tool calls or step boundaries, not
 * slow tokens. What's left is time the model was demonstrably producing output.
 *
 * Token counts: LM Studio does report real usage now (it did not when the
 * original estimate was written), and OpenCode surfaces it on the assistant
 * message as { input, output, reasoning, cache }. We prefer those exact numbers
 * and fall back to a chars/4 estimate mid-stream, before the totals land.
 */
import { formatTokens, promptTokens, type UsageLike } from './context';

/**
 * Longest gap between two deltas still counted as generation time. Local models
 * typically emit every 10–100ms; anything beyond a second is a tool call or a
 * step boundary, not a slow token. Deliberately generous so a genuinely slow
 * model on loaded hardware isn't penalized.
 */
export const IDLE_GAP_MS = 2000;

/** Rough chars-per-token for the pre-usage estimate. */
const CHARS_PER_TOKEN = 4;

export interface TurnRate {
  /** Accumulated active generation time, ms (excludes tool/step gaps). */
  activeMs: number;
  /** Wall-clock from first to last delta, ms (includes the gaps). */
  wallMs: number;
  /** Streamed chars, split by kind. */
  textChars: number;
  reasoningChars: number;
  /** Exact counts from the assistant message, when they've arrived. */
  tokens?: { input?: number; output?: number; reasoning?: number; total?: number };
  /**
   * Usage of each finished step of the turn, by step id. An agentic turn is
   * many steps (one model request each), and the turn-level message only ever
   * carries the latest step's usage (#20).
   */
  steps?: Record<string, UsageLike>;
  /** The step reported last, whose prompt is the turn's current prompt size. */
  lastStep?: string;
  /** Which agent ran the turn, from AssistantMessage.agent. */
  agent?: string;
  /** Timestamp of the previous delta, for gap math. */
  lastDeltaAt: number;
  firstDeltaAt: number;
  /** Explicit, because a timestamp of 0 is falsy and would restart the turn. */
  started: boolean;
}

export function newTurnRate(): TurnRate {
  return {
    activeMs: 0,
    wallMs: 0,
    textChars: 0,
    reasoningChars: 0,
    lastDeltaAt: 0,
    firstDeltaAt: 0,
    started: false,
  };
}

/**
 * Record a streamed delta. `now` is injected so this stays pure and testable.
 * Gaps longer than IDLE_GAP_MS are treated as dead air and excluded from
 * `activeMs`, which is what makes the resulting rate reflect generation rather
 * than the turn's total duration.
 */
export function recordDelta(
  rate: TurnRate,
  kind: 'text' | 'reasoning',
  chars: number,
  now: number,
): TurnRate {
  if (chars <= 0) {
    return rate;
  }
  if (kind === 'reasoning') {
    rate.reasoningChars += chars;
  } else {
    rate.textChars += chars;
  }
  if (!rate.started) {
    rate.started = true;
    rate.firstDeltaAt = now;
  } else {
    const gap = now - rate.lastDeltaAt;
    // A gap at or under the threshold is time the model spent producing this
    // delta. A longer one is a tool call / step boundary — drop it entirely
    // rather than attributing it to generation.
    if (gap > 0 && gap <= IDLE_GAP_MS) {
      rate.activeMs += gap;
    }
    rate.wallMs = now - rate.firstDeltaAt;
  }
  rate.lastDeltaAt = now;
  return rate;
}

/**
 * Attach exact usage from the assistant message once it arrives. Once steps
 * have reported their own usage (recordStepTokens), they win: the message
 * carries only the latest step's numbers.
 */
export function recordTokens(
  rate: TurnRate,
  tokens: (UsageLike & { total?: number }) | undefined,
): TurnRate {
  if (rate.steps && Object.keys(rate.steps).length) {
    return rate;
  }
  // Guard against a zeroed/absent usage block overwriting a good estimate.
  if (tokens && ((tokens.output ?? 0) > 0 || (tokens.reasoning ?? 0) > 0)) {
    const input = promptTokens(tokens);
    rate.tokens = {
      input: input || tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      // A total that left out the cached share would undercount; let
      // summarize() add the parts instead.
      total: input > (tokens.input ?? 0) ? undefined : tokens.total,
    };
  }
  return rate;
}

/**
 * Record one finished step's usage. The turn's output is the sum over its
 * steps; its prompt size is the latest step's prompt, cached part included.
 * Reading only the turn message's usage counted just the last step's output
 * against the whole turn's generation time, so a turn with a few tool calls
 * showed "1 tok/s" on a model doing 70 (#20).
 */
export function recordStepTokens(rate: TurnRate, stepId: string, tokens: UsageLike | undefined): TurnRate {
  if (!tokens) {
    return rate;
  }
  rate.steps ??= {};
  rate.steps[stepId] = tokens;
  rate.lastStep = stepId;
  let output = 0;
  let reasoning = 0;
  for (const t of Object.values(rate.steps)) {
    output += t.output ?? 0;
    reasoning += t.reasoning ?? 0;
  }
  if (output > 0 || reasoning > 0) {
    rate.tokens = { input: promptTokens(tokens), output, reasoning };
  }
  return rate;
}

/** Remember which agent produced the turn, so the stat line can name it. */
export function recordAgent(rate: TurnRate, agent: string | undefined): TurnRate {
  if (agent) {
    rate.agent = agent;
  }
  return rate;
}

export interface RateSummary {
  /** Output tokens (answer + reasoning). */
  total: number;
  /** Prompt tokens sent for this turn — 0 when not reported. */
  input: number;
  /** input + output: everything the turn cost. 0 when input is unknown. */
  grandTotal: number;
  /** Agent that ran the turn, when known. */
  agent?: string;
  /** Reasoning tokens, when known separately. */
  reasoning: number;
  /** Seconds of active generation. */
  seconds: number;
  /** Tokens per second over active generation time. */
  tps: number;
  /** True when `total`/`reasoning` are exact rather than chars/4 estimates. */
  exact: boolean;
}

/**
 * Collapse a turn's accounting into a displayable summary, or null when there
 * is nothing measurable (e.g. a tool-only turn that streamed no text).
 *
 * Whether the provider's `output` already includes its reasoning tokens is
 * decided per turn against what actually streamed — see exactOutput.
 */
/**
 * Output tokens for the turn, with thinking counted exactly once.
 *
 * Whether a provider's `output` already contains its `reasoning` count is not
 * something the numbers can tell you on their own. OpenAI-style APIs fold
 * reasoning into `completion_tokens` and then report it again as a subset;
 * others report the two side by side. This used to assume the first
 * unconditionally, which silently dropped every thinking token from the total —
 * and from tok/s — on any provider that does the second. Assuming the other way
 * would double-count them instead.
 *
 * But we watched the stream, so we do not have to assume. `textChars` and
 * `reasoningChars` are what actually arrived; whichever reading of `output`
 * lands closer to the characters we saw is the one the provider meant.
 */
function exactOutput(rate: TurnRate): number {
  const output = rate.tokens!.output!;
  const reasoning = rate.tokens!.reasoning ?? 0;
  if (reasoning <= 0) {
    return output; // nothing to double count
  }
  const answerOnly = rate.textChars / CHARS_PER_TOKEN;
  const withThinking = (rate.textChars + rate.reasoningChars) / CHARS_PER_TOKEN;
  if (withThinking <= 0) {
    // Nothing streamed past us — a turn restored from history. Fall back to the
    // common convention rather than risk inflating the count.
    return output;
  }
  return Math.abs(output - answerOnly) < Math.abs(output - withThinking)
    ? output + reasoning
    : output;
}

export function summarize(rate: TurnRate): RateSummary | null {
  const exact = !!rate.tokens && (rate.tokens.output ?? 0) > 0;
  const reasoning = exact
    ? (rate.tokens!.reasoning ?? 0)
    : Math.round(rate.reasoningChars / CHARS_PER_TOKEN);
  const total = exact
    ? exactOutput(rate)
    : Math.round((rate.textChars + rate.reasoningChars) / CHARS_PER_TOKEN);
  if (total < 1) {
    return null;
  }
  // Single-delta turns have no measurable gap; fall back to wall time so a
  // short reply still reports something rather than dividing by zero.
  const ms = rate.activeMs > 0 ? rate.activeMs : rate.wallMs;
  if (ms <= 0) {
    return null;
  }
  const seconds = ms / 1000;
  const input = exact ? (rate.tokens!.input ?? 0) : 0;
  // Prefer the provider's own total when present; otherwise add the parts we
  // have. Rate stays output-per-second — prompt tokens are prefill, not
  // generation, and folding them in would inflate the number.
  const grandTotal = input > 0 ? (rate.tokens!.total ?? input + total) : 0;
  return { total, input, grandTotal, agent: rate.agent, reasoning, seconds, tps: total / seconds, exact };
}

/**
 * The one-line stat shown under a finished turn, trimmed to four fields:
 * "68K in · 233 out · 80.9s · 3 tok/s". The agent name, grand total and the
 * thinking share belong in the caller's tooltip — on prompt-heavy agentic
 * turns "total" rounds to the same figure as "in", and tok/s is already the
 * out/seconds pair restated, so the extra fields were noise on the line.
 */
export function formatRate(s: RateSummary): string {
  const approx = s.exact ? '' : '~';
  const bits: string[] = [];
  // Prompt size first — on a 32k local model it's usually the dominant cost and
  // the thing that decides when you have to compact.
  if (s.input > 0) {
    bits.push(`${compact(s.input)} in`);
  }
  bits.push(`${approx}${compact(s.total)} out`);
  bits.push(`${s.seconds.toFixed(1)}s`);
  bits.push(`${approx}${Math.round(s.tps)} tok/s`);
  return bits.join(' · ');
}

/**
 * Same 1024 base as the context meter (context.ts formatTokens), so one token
 * count never renders as two different numbers in the two surfaces (the old
 * bug: "67K context" and "68k total" for the same value). Values under 10K
 * keep one decimal — "7.8K" — where formatTokens' whole-K rounding would be
 * too coarse for a stat line.
 */
function compact(n: number): string {
  if (n >= 10240) {
    return formatTokens(n);
  }
  if (n >= 1024) {
    return (n / 1024).toFixed(1).replace(/\.0$/, '') + 'K';
  }
  return String(Math.round(n));
}

/** "Thought for 12.4s" / "Thought for 1m 03s" — the collapsed reasoning summary. */
export function formatThinkingLabel(ms: number, tokens: number, exact: boolean): string {
  const secs = ms / 1000;
  const time = secs >= 60 ? `${Math.floor(secs / 60)}m ${String(Math.round(secs % 60)).padStart(2, '0')}s` : `${secs.toFixed(1)}s`;
  if (tokens > 0) {
    return `Thought for ${time} · ${exact ? '' : '~'}${tokens} tokens`;
  }
  return `Thought for ${time}`;
}


/**
 * Running totals for the whole session, so the UI can show what a conversation
 * has cost end to end rather than only what the last turn did.
 *
 * Kept separate from the context meter on purpose: the meter shows what is
 * currently IN the window, which compaction resets and which never counts a
 * turn twice. These totals only ever go up, and survive compaction — they are
 * what you actually spent.
 */
export interface SessionTotals {
  /** Assistant turns folded in. */
  turns: number;
  /** Prompt tokens across the session. */
  input: number;
  /** Output tokens (answer + thinking) across the session. */
  output: number;
  /** Thinking tokens, where the provider broke them out. */
  reasoning: number;
  /** Active generation time, ms — the same tool-gap-excluding clock as a turn. */
  activeMs: number;
  /** False once any turn folded in was a chars/4 estimate. */
  exact: boolean;
}

export function newSessionTotals(): SessionTotals {
  return { turns: 0, input: 0, output: 0, reasoning: 0, activeMs: 0, exact: true };
}

/** Fold one finished turn into the session totals. */
export function addTurn(totals: SessionTotals, turn: RateSummary): SessionTotals {
  totals.turns += 1;
  totals.input += turn.input;
  totals.output += turn.total;
  totals.reasoning += turn.reasoning;
  totals.activeMs += Math.round(turn.seconds * 1000);
  if (!turn.exact) {
    totals.exact = false;
  }
  return totals;
}

/** "1h 04m" / "18m 20s" / "42s" — coarse enough to read at a glance. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) {
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  }
  if (s >= 60) {
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }
  return `${s}s`;
}

/**
 * "412K tokens · 18m 20s" — the session line. Null before anything has been
 * measured, so the caller can leave the space empty rather than print zeroes.
 */
export function formatTotals(totals: SessionTotals): string | null {
  if (totals.turns < 1) {
    return null;
  }
  const tokens = totals.input + totals.output;
  if (tokens < 1 && totals.activeMs < 1000) {
    return null;
  }
  const approx = totals.exact ? '' : '~';
  return `${approx}${compact(tokens)} tokens · ${formatDuration(totals.activeMs)}`;
}
