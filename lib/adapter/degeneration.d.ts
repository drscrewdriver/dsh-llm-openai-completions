/**
 * In-stream degeneration guard: stop a model that has fallen into a repetition
 * loop instead of letting it burn the whole token budget on gibberish.
 *
 * Why this module exists — the observed failure. A local quantized route
 * (`local-35/Qwen4-35B-A3B`, NVFP4) occasionally degenerates mid-generation
 * into a *prefix amplification* loop: it re-emits an ever-growing prefix of
 * its own sentence, so the text reads
 *
 *     NowNow I INowNow I understand theNow I understand theNow I understand...
 *
 * For 1230 characters that sample keeps one sentence and keeps re-saying it
 * with a shifted seam; the longest single session record found in this
 * workspace degenerated to **1.66 MB** of `NowNow I INow...` in one turn.
 * Nothing rejects it today: every HTTP call succeeded, the stream ended with
 * a normal `stop`, so no transport-level retry policy can ever see it. The
 * only place that can is the code reading the token stream while it arrives.
 *
 * Two measured signals, and why these two. Every candidate signal was scored
 * against the real sample and against legitimate repetitive output a model is
 * ALLOWED to produce (a table repeated five times, a bulleted checklist
 * repeated four times, 60 near-identical log lines, `package-lock.json`,
 * a JSON payload). Values are `deflate(bytes)/chars` and the fraction of
 * 5-gram positions that repeat inside the trailing window:
 *
 * | sample                    | zip   | repeat |
 * | ------------------------- | ----- | ------ |
 * | degenerate (this bug)     | 0.104 | 0.915  |
 * | degenerate @ 800 chars    | 0.134 | 0.878  |
 * | degenerate @ 600 chars    | 0.157 | 0.849  |
 * | table repeated 5x         | 0.218 | 0.804  |
 * | checklist repeated 4x     | 0.259 | 0.817  |
 * | 60 similar log lines      | 0.213 | 0.639  |
 * | package-lock.json slice   | 0.335 | 0.614  |
 * | README / CHANGELOG prose  | 0.558 | 0.197  |
 *
 * The thresholds below (`zip <= 0.16` AND `repeat >= 0.85`, only after 800
 * chars) fire on the degenerate samples from ~800 chars on. They do NOT
 * separate a loop from a template on their own, and the earlier version of
 * this module claimed they did: the "legitimate" fixtures it was calibrated
 * against were 640 and 508 chars — shorter than `minChars`, so they were never
 * judged at all and the zero-false-positive claim was an empty test. Measured
 * again at a length the guard actually sees (>= 1024 chars, trailing 1200-char
 * window):
 *
 * | sample                            | zip   | repeat | period | unit lines | verdict               |
 * | --------------------------------- | ----- | ------ | ------ | ---------- | --------------------- |
 * | degenerate (this bug)             | 0.097 | 0.920  | none   | —          | prefix-amplification  |
 * | table repeated 8x                 | 0.123 | 0.877  | 128    | 4          | structured-template   |
 * | checklist repeated 8x             | 0.080 | 0.926  | 127    | 5          | structured-template   |
 * | `'{"k":"v"},'` repeated 60x        | 0.032 | 0.983  | 10     | 1          | short-loop            |
 * | `'I will keep going. '` repeated    | 0.027 | 0.984  | 19     | 1          | short-loop            |
 * | `'### Step 1\nRead...'` repeated    | 0.046 | 0.967  | 41     | 4          | short-loop            |
 * | `'const a = 1\nconst b = 2\n'`      | 0.028 | 0.982  | 24     | 2          | short-loop            |
 *
 * The table is *less* compressible and *more* repetitive than the degenerate
 * sample at the same time, so no threshold on these two signals can admit the
 * table and reject the loop — the numbers overlap. What actually separates
 * them is structure: the loop has no exact repeat period at all (it re-enters
 * its sentence at a shifting seam), while every legitimate repetition is
 * exactly p-periodic for some period p, and a template's unit spans several
 * non-empty lines. {@link shortestPeriod} measures that, and
 * {@link classifyWindow} is the five-step verdict built on it.
 *
 * Two rules the implementation keeps:
 *
 * 1. **No verdict before enough evidence.** Degeneration is only meaningful
 *    over a window; the first 800 chars of every block are never judged.
 * 2. **Cheap on the hot path.** Deltas arrive per token; the metrics are
 *    recomputed only after 128 new chars, so a healthy 5000-token answer pays
 *    roughly forty `deflate` calls of 1200 chars — microseconds each.
 * 3. **Structure decides, not thresholds.** Once both signals trip, the
 *    window is judged by its exact repeat period and that period's line count.
 *    Tool-call arguments (`argumentsDelta`) are a channel of their own: a loop
 *    inside a function's JSON renders nothing, so only this layer can see it.
 * @module dsh-llm-openai-completions/adapter/degeneration
 */
/**
 * Which content channel a chunk belongs to. `arguments` is the tool-call
 * channel: `tool-call-delta.argumentsDelta`, i.e. the JSON a model streams as
 * a function's arguments. It degenerates exactly like text does (a quantized
 * route can emit `{"path":"a"},{"path":"a"},...` for the whole budget), and
 * because nothing renders it the damage only surfaces at assembly time.
 */
export type DegenerationChannel = 'text' | 'reasoning' | 'arguments';
/** Live policy for the guard (all fields settled by {@link resolveDegeneration}). */
export interface DegenerationPolicy {
    /** Switch the guard off entirely (zero cost, no buffering). */
    enabled: boolean;
    /** Trailing chars the two metrics are computed over. */
    windowChars: number;
    /** Minimum chars in a channel before any verdict is issued. */
    minChars: number;
    /**
     * How many trailing chars are held back from the consumer. A verdict cannot
     * fire before `minChars`, so a hold equal to it guarantees the loop never
     * reaches the transcript; clamped to `minChars` by the transport.
     */
    holdChars: number;
    /** `deflate(bytes)/chars` at or below this counts as "highly compressible". */
    maxZip: number;
    /** Repeat-5-gram fraction at or above this counts as "self-repeating". */
    minRepeat: number;
    /**
     * A repeat unit shorter than this is a short loop, never a template. The
     * shortest legitimate structural unit measured here is a one-line JSON record
     * at 57 chars; every real loop unit measured is <= 41.
     */
    minPeriodChars: number;
    /**
     * Non-empty lines a repeat unit needs before it counts as a structured
     * template (a table row, a checklist item, a JSON record). A one- or two-line
     * unit repeated verbatim is the loop, not a template.
     */
    minUnitLines: number;
    /** Hard ceiling for one block; exceed it and the block is degenerate by size alone. */
    maxBlockChars: number;
}
/**
 * Defaults, calibrated on the measurements in the module docstring. They are
 * deliberately the same numbers the tests pin: a change here without a new
 * measurement is a guess, and this plugin does not guess.
 */
export declare const DEFAULT_DEGENERATION: DegenerationPolicy;
/** One verdict: which channel tripped, on what numbers. */
export interface DegenerationEvidence {
    channel: DegenerationChannel;
    /** Chars seen in this channel when the verdict was issued. */
    chars: number;
    /** `deflate(bytes)/chars` of the trailing window. */
    zip: number;
    /** Repeat-5-gram fraction of the trailing window. */
    repeat: number;
    /** Exact shortest period of the scored window (its length when there is none). */
    period: number;
    /** Non-empty lines in that period's unit (0 when the window has no period). */
    unitLines: number;
    /** Which structural rule fired; `oversize` = the block ceiling alone. */
    reason: DegenerationTripReason;
}
/**
 * Why a window is rejected. `prefix-amplification` is the observed bug (an
 * ever-growing prefix has no repeat unit at all), `short-loop` is a word or a
 * sentence on repeat, `verbatim-unit-loop` is one or two lines copied as-is,
 * `oversize` is the block ceiling firing regardless of shape.
 */
export type DegenerationTripReason = 'prefix-amplification' | 'short-loop' | 'verbatim-unit-loop' | 'oversize';
/**
 * `deflate(bytes)/chars` for one string — the compressibility signal. A
 * degenerate loop is nearly a single repeated phrase, so it compresses far
 * below ordinary prose (0.10 against 0.56 for a README slice).
 * @param text - the window to score.
 * @returns the ratio; `1` for an empty string (no signal).
 */
export declare function deflateRatio(text: string): number;
/**
 * Fraction of n-gram *positions* whose n-gram occurs more than once in the
 * window. Degenerate text repeats most of its own 5-grams (0.92); prose
 * repeats almost none (0.20); a legitimately repeated table sits in between
 * (0.80) — which is why this signal is never used alone.
 * @param text - the window to score.
 * @param n - n-gram length (5 by default).
 * @returns the fraction in `[0, 1)`.
 */
export declare function repeatFraction(text: string, n?: number): number;
/** The one place both signals are computed, so the verdict and the log agree. */
export interface DegenerationMetrics {
    chars: number;
    zip: number;
    repeat: number;
}
/**
 * Score one text window with both signals.
 * @param text - the trailing window.
 * @returns the metrics a verdict is built from.
 */
export declare function measureWindow(text: string): DegenerationMetrics;
/**
 * Decide whether one window is degenerate. Both signals must trip: either
 * alone has a legitimate counterexample in the table above.
 * @param metrics - a window's metrics.
 * @param policy - the settled policy.
 * @returns true when the window should be rejected.
 */
export declare function isDegenerate(metrics: DegenerationMetrics, policy: DegenerationPolicy): boolean;
/**
 * Exact shortest period of a string, or its length when it has none.
 *
 * A string is p-periodic when `text[i] === text[i - p]` for every `i >= p`;
 * the period is exact (zero mismatch), which is what separates a template from
 * a loop that merely looks repetitive. Candidates come from the KMP prefix
 * function's border chain (`n - border`, ascending) and the first one that
 * verifies wins.
 *
 * Why not "smallest p with a high repeat fraction": the degenerate sample
 * repeats at ~0.92 while a legitimately repeated table repeats at ~0.88 — a
 * 0.04 gap that no threshold can carry. Periodicity is structural, so it needs
 * no threshold at all: the amplification loop has NO exact period (it returns
 * the window length), and every legitimate repeat does.
 * @param text - the window to measure.
 * @returns the shortest exact period, or `text.length` when there is none.
 */
export declare function shortestPeriod(text: string): number;
/**
 * The verdict for one window: pass, or the structural reason it is rejected.
 *
 * Five steps, in order — the first that applies wins:
 *
 * | # | condition                                | verdict                          |
 * | - | ---------------------------------------- | -------------------------------- |
 * | 1 | `zip > maxZip` or `repeat < minRepeat`   | pass (not enough signal)         |
 * | 2 | no exact period                          | TRIP `prefix-amplification`      |
 * | 3 | period < `minPeriodChars`                | TRIP `short-loop`                |
 * | 4 | unit has >= `minUnitLines` non-empty lines | pass `structured-template`      |
 * | 5 | otherwise                                | TRIP `verbatim-unit-loop`        |
 *
 * Steps 2-5 exist because the two metrics alone cannot tell a loop from a
 * template: a table repeated eight times scores 0.123/0.877 against the
 * degenerate sample's 0.097/0.920, i.e. the table is *less* compressible but
 * more repetitive than the prose baseline, and the thresholds that catch the
 * loop also catch the table. Structure is the discriminator.
 * @param text - the text to judge; only its trailing `windowChars` are scored.
 * @param policy - the settled policy.
 * @returns `{ trip: false }` with the numbers, or `{ trip: true, reason }`.
 */
export declare function classifyWindow(text: string, policy: DegenerationPolicy): {
    trip: false;
    reason: 'signal' | 'structured-template';
    period: number;
    unitLines: number;
} | {
    trip: true;
    reason: Exclude<DegenerationTripReason, 'oversize'>;
    period: number;
    unitLines: number;
};
/**
 * The stateful half: one instance per stream, one buffer per channel.
 *
 * It is fed every delta and answers `undefined` (nothing to say yet) or an
 * {@link DegenerationEvidence} the caller turns into an abort. It never
 * yields corrected text — rewriting output would be a guess, and the honest
 * move is to fail the attempt and let the retry policy (or the user) decide.
 */
export declare class DegenerationGuard {
    private readonly policy;
    private readonly buffers;
    private readonly totals;
    private readonly sinceCheck;
    constructor(policy?: DegenerationPolicy);
    /**
     * Feed one delta and ask for a verdict.
     * @param channel - which block the delta belongs to.
     * @param delta - the newly arrived text (may be empty).
     * @returns evidence when this delta pushed the channel over a threshold.
     */
    observe(channel: DegenerationChannel, delta: string): DegenerationEvidence | undefined;
    /** Total chars seen in one channel (for the failure message). */
    total(channel: DegenerationChannel): number;
    private windowOf;
}
/**
 * Settle a configured policy against the defaults: numbers are taken only
 * when finite, `enabled` only when explicitly boolean, so a partially written
 * settings row can never silently disable the guard or zero a threshold.
 * @param raw - the section's `degeneration` value, if any.
 * @returns a complete, frozen policy.
 */
export declare function resolveDegeneration(raw: Partial<DegenerationPolicy> | undefined): DegenerationPolicy;
