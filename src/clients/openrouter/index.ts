/**
 * OpenRouter client.
 *
 * Two surfaces, one API key:
 *  - `decide()`  Jev, TypeSafe's structured decision model, via the Decisions
 *                API. Returns typed answers with probabilities. Fast and very
 *                cheap, so it screens every opportunity.
 *  - `chat()`    A chat LLM, for the judgment calls that survive the screen
 *                and for anything that needs an explanation.
 *
 * Every call is written to a cost ledger and checked against daily and
 * monthly budgets before it is sent.
 *
 * @see https://openrouter.ai/docs/guides/community/jev
 */

import type { Clock } from "../../core/clock";
import { ctDateString } from "../../core/time";
import { err, ok, type Result } from "../../core/types";

// ---------------------------------------------------------------------------
// Jev (Decisions API)
// ---------------------------------------------------------------------------

export interface NoulQuestion {
  type: "noul";
  /** A proposition that is either true or false */
  instructions: string;
  criteria?: { true: string; false: string };
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  /** Option key to description; up to 255 options */
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  /** 2 to 10 levels, ordered from least to most */
  criteria: string[];
}

export type JevQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
  type: "noul";
  /** Probability the proposition is true */
  noul: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ScoreAnswer {
  type: "score";
  /** Probability-weighted average of level indices */
  score: number;
  confidence: number;
  probabilities: Record<string, number>;
}

export type JevAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

type AnswerFor<Q extends JevQuestion> = Q extends NoulQuestion
  ? NoulAnswer
  : Q extends ChoiceQuestion
    ? ChoiceAnswer
    : ScoreAnswer;

export type JevAnswers<Q extends Record<string, JevQuestion>> = {
  [K in keyof Q]: AnswerFor<Q[K]>;
};

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface DecideRequest<Q extends Record<string, JevQuestion>> {
  model: string;
  /** What is being judged. Field names are free-form. */
  state: unknown;
  questions: Q;
  /** Label for the cost ledger, e.g. "gate" or "news" */
  purpose: string;
}

export interface DecideResponse<Q extends Record<string, JevQuestion>> {
  answers: JevAnswers<Q>;
  usage: Usage;
  model: string;
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export interface ChatRequest {
  model: string;
  system: string;
  user: string;
  purpose: string;
  /**
   * Room for the answer itself. Some models think before they answer and
   * count that against the same limit, so room for it is added on top.
   */
  maxTokens: number;
  /** When set, the model must return JSON matching this schema */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /**
   * Parse the reply as JSON without constraining it to a schema. For shapes
   * strict schemas cannot express, such as recursive structures.
   */
  expectJson?: boolean;
  /**
   * How long to wait. A long reply from a slow model takes minutes; the
   * default suits a trade decision, which is no use once it is late.
   */
  timeoutMs?: number;
}

export interface ChatResponse {
  text: string;
  /** Parsed JSON when a schema was requested */
  json?: unknown;
  usage: Usage;
  model: string;
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export interface AiCallRecord {
  t: number;
  /** Speech is priced by character: its inputTokens are characters */
  kind: "jev" | "llm" | "tts";
  model: string;
  purpose: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  ok: boolean;
  error?: string;
}

export interface AiLedger {
  record(call: AiCallRecord): void;
  /** Dollars spent at or after `since` */
  spentSince(since: number): number;
}

/** Ledger that only lives in memory; the engine uses a database-backed one. */
export class MemoryLedger implements AiLedger {
  readonly calls: AiCallRecord[] = [];

  record(call: AiCallRecord): void {
    this.calls.push(call);
  }

  spentSince(since: number): number {
    return this.calls
      .filter((c) => c.t >= since)
      .reduce((a, c) => a + c.costUsd, 0);
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * USD per million tokens, used only when a response omits its cost.
 * Snapshot of openrouter.ai/api/v1/models on 2026-09-29.
 */
/**
 * Tokens allowed on top of the answer, for models that reason before they
 * answer. Measured on 2026-09-29: Gemini 3.8 Flash spent 468 tokens
 * reasoning about a trade before writing a 228-token answer, and with no
 * room for it the answer was cut off part-way. Only tokens used are billed.
 */
export const REASONING_ROOM = 4000;

export const FALLBACK_PRICES: Record<string, { input: number; output: number }> = {
  "typesafe/jev-1.13": { input: 0.042, output: 0 },
  "anthropic/claude-fable-5.1": { input: 10, output: 50 },
  "anthropic/claude-opus-5.5": { input: 4, output: 20 },
  "anthropic/claude-sonnet-5.5": { input: 2, output: 10 },
  "openai/gpt-5.6-sol": { input: 2, output: 10 },
  "google/gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "openai/gpt-5.6-luna": { input: 0.2, output: 1.2 },
};

/**
 * What a call is expected to cost at published prices. Used to rank models
 * by price before any have been called. Unknown models are assumed dear, so
 * they are not preferred on price by default.
 */
export function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
  const price = FALLBACK_PRICES[model] ?? { input: 10, output: 50 };
  return (inputTokens * price.input + outputTokens * price.output) / 1e6;
}

export interface OpenRouterOptions {
  apiKey: string;
  baseUrl?: string;
  clock: Clock;
  ledger: AiLedger;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  timeoutMs?: number;
  maxRetries?: number;
  /** Injected in tests */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface AiStatus {
  configured: boolean;
  available: boolean;
  reason: string | null;
  spentToday: number;
  spentMonth: number;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  blockedUntil: number | null;
}

interface HttpFailure {
  status: number;
  message: string;
  retryable: boolean;
  /** Account-level problem: stop calling for a while instead of hammering */
  trip: boolean;
}

/** Pause after the key is rejected: spending limit, bad key, no credit */
const BREAKER_MS = 10 * 60_000;
/** Consecutive failed requests before calls are paused */
const FAILURES_BEFORE_PAUSE = 3;
const PAUSE_BASE_MS = 60_000;
const PAUSE_MAX_MS = 10 * 60_000;

export class OpenRouterClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private blockedUntil = 0;
  private blockedReason: string | null = null;
  private consecutiveFailures = 0;

  constructor(private opts: OpenRouterOptions) {
    this.baseUrl = (opts.baseUrl ?? "https://openrouter.ai/api").replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.maxRetries = opts.maxRetries ?? 2;
  }

  // -- budget ---------------------------------------------------------------

  private dayStart(now: number): number {
    // Midnight Central Time, found by walking back from now in whole hours.
    const today = ctDateString(now);
    let t = Math.floor(now / 3_600_000) * 3_600_000;
    while (ctDateString(t - 1) === today) t -= 3_600_000;
    return t;
  }

  private monthStart(now: number): number {
    const month = ctDateString(now).slice(0, 7);
    let t = this.dayStart(now);
    while (ctDateString(t - 1).slice(0, 7) === month) t -= 24 * 3_600_000;
    return this.dayStart(t + 12 * 3_600_000);
  }

  status(): AiStatus {
    const now = this.opts.clock.now();
    const spentToday = this.opts.ledger.spentSince(this.dayStart(now));
    const spentMonth = this.opts.ledger.spentSince(this.monthStart(now));
    const configured = this.opts.apiKey.length > 0;

    let reason: string | null = null;
    if (!configured) reason = "OPENROUTER_API_KEY is not set";
    else if (now < this.blockedUntil) reason = this.blockedReason;
    else if (spentToday >= this.opts.dailyBudgetUsd) {
      reason = `Daily AI budget of $${this.opts.dailyBudgetUsd} reached`;
    } else if (spentMonth >= this.opts.monthlyBudgetUsd) {
      reason = `Monthly AI budget of $${this.opts.monthlyBudgetUsd} reached`;
    }

    return {
      configured,
      available: reason === null,
      reason,
      spentToday,
      spentMonth,
      dailyBudgetUsd: this.opts.dailyBudgetUsd,
      monthlyBudgetUsd: this.opts.monthlyBudgetUsd,
      blockedUntil: now < this.blockedUntil ? this.blockedUntil : null,
    };
  }

  // -- transport ------------------------------------------------------------

  private classify(status: number, body: string): HttpFailure {
    let message = body.slice(0, 300);
    try {
      const parsed = JSON.parse(body) as { error?: { message?: string } };
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      // keep the raw body
    }
    // Key-management links are not useful downstream and identify the key.
    message = message.replace(/https?:\/\/\S+/g, "").trim();

    if (status === 401 || status === 402 || status === 403) {
      return { status, message, retryable: false, trip: true };
    }
    if (status === 408 || status === 429 || status >= 500) {
      return { status, message, retryable: true, trip: false };
    }
    return { status, message, retryable: false, trip: false };
  }

  private async post(
    path: string,
    body: unknown,
    timeoutMs = this.timeoutMs
  ): Promise<Result<{ json: Record<string, unknown>; latencyMs: number }>> {
    const gate = this.status();
    if (!gate.available) return err(gate.reason ?? "AI unavailable");

    let lastError = "Unknown error";
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) await this.sleep(500 * 2 ** (attempt - 1));

      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.opts.apiKey}`,
            "Content-Type": "application/json",
            "X-Title": "tickvision",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await res.text();
        const latencyMs = Date.now() - started;

        if (!res.ok) {
          const failure = this.classify(res.status, text);
          lastError = `HTTP ${failure.status}: ${failure.message}`;
          if (failure.trip) {
            this.blockedUntil = this.opts.clock.now() + BREAKER_MS;
            this.blockedReason = `OpenRouter rejected the key (${lastError})`;
            return err(lastError);
          }
          if (failure.retryable) continue;
          // The service answered; the request itself was at fault.
          this.consecutiveFailures = 0;
          return err(lastError);
        }

        try {
          const json = JSON.parse(text) as Record<string, unknown>;
          this.consecutiveFailures = 0;
          return ok({ json, latencyMs });
        } catch {
          lastError = "Response was not valid JSON";
          continue;
        }
      } catch (e) {
        const timedOut = e instanceof Error && e.name === "AbortError";
        lastError = timedOut
          ? `Timed out after ${Math.round(timeoutMs / 1000)} s`
          : e instanceof Error
            ? e.message
            : String(e);
        // The request may have been carried out, and paid for. Asking again
        // would pay twice for an answer that is late either way.
        if (timedOut) break;
      } finally {
        clearTimeout(timer);
      }
    }

    // During an outage, pause rather than fail once per request. The pause
    // lengthens while the outage lasts and clears on the first success.
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= FAILURES_BEFORE_PAUSE) {
      const doublings = this.consecutiveFailures - FAILURES_BEFORE_PAUSE;
      const pause = Math.min(PAUSE_BASE_MS * 2 ** doublings, PAUSE_MAX_MS);
      this.blockedUntil = this.opts.clock.now() + pause;
      this.blockedReason = `OpenRouter is not responding (${lastError}); retrying in ${Math.round(pause / 60_000)} min`;
    }
    return err(lastError);
  }

  private usageFrom(
    raw: unknown,
    model: string,
    latencyMs: number
  ): Usage {
    const u = (raw ?? {}) as Record<string, unknown>;
    const inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0;
    const outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0;
    let costUsd = Number(u.cost);
    if (!Number.isFinite(costUsd)) {
      const price = FALLBACK_PRICES[model];
      costUsd = price
        ? (inputTokens * price.input + outputTokens * price.output) / 1e6
        : 0;
    }
    return { inputTokens, outputTokens, costUsd, latencyMs };
  }

  private log(
    kind: "jev" | "llm",
    model: string,
    purpose: string,
    usage: Usage | null,
    error?: string
  ): void {
    this.opts.ledger.record({
      t: this.opts.clock.now(),
      kind,
      model,
      purpose,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      costUsd: usage?.costUsd ?? 0,
      latencyMs: usage?.latencyMs ?? 0,
      ok: error === undefined,
      error,
    });
  }

  // -- Jev ------------------------------------------------------------------

  async decide<Q extends Record<string, JevQuestion>>(
    req: DecideRequest<Q>
  ): Promise<Result<DecideResponse<Q>>> {
    const res = await this.post("/alpha/decisions", {
      model: req.model,
      state: req.state,
      questions: req.questions,
    });
    if (!res.ok) {
      this.log("jev", req.model, req.purpose, null, res.error);
      return res;
    }

    const { json, latencyMs } = res.value;
    const usage = this.usageFrom(json.usage, req.model, latencyMs);
    const checked = validateAnswers(req.questions, json.answers);
    if (!checked.ok) {
      this.log("jev", req.model, req.purpose, usage, checked.error);
      return checked;
    }

    this.log("jev", req.model, req.purpose, usage);
    return ok({
      answers: checked.value,
      usage,
      model: typeof json.model === "string" ? json.model : req.model,
    });
  }

  // -- chat -----------------------------------------------------------------

  async chat(req: ChatRequest): Promise<Result<ChatResponse>> {
    const limit = req.maxTokens + REASONING_ROOM;
    const body: Record<string, unknown> = {
      model: req.model,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
      max_tokens: limit,
      usage: { include: true },
    };
    if (req.jsonSchema) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: req.jsonSchema.name,
          strict: true,
          schema: req.jsonSchema.schema,
        },
      };
    }

    const res = await this.post("/v1/chat/completions", body, req.timeoutMs);
    if (!res.ok) {
      this.log("llm", req.model, req.purpose, null, res.error);
      return res;
    }

    const { json, latencyMs } = res.value;
    const usage = this.usageFrom(json.usage, req.model, latencyMs);
    const choices = json.choices as
      | { message?: { content?: unknown }; finish_reason?: string }[]
      | undefined;
    const content = choices?.[0]?.message?.content;
    const text = typeof content === "string" ? content : "";
    const cutOff = choices?.[0]?.finish_reason === "length";
    const cutOffError = `The reply was cut off at the limit of ${limit} tokens`;

    if (!text) {
      const reason = cutOff ? cutOffError : `Model returned no content (${choices?.[0]?.finish_reason ?? "no content"})`;
      this.log("llm", req.model, req.purpose, usage, reason);
      return err(reason);
    }

    let parsed: unknown;
    if (req.jsonSchema || req.expectJson) {
      const extracted = extractJson(text);
      if (!extracted.ok) {
        // Half a reply is not a malformed one. Say which it was.
        const reason = cutOff ? cutOffError : extracted.error;
        this.log("llm", req.model, req.purpose, usage, reason);
        return err(reason);
      }
      parsed = extracted.value;
    }

    this.log("llm", req.model, req.purpose, usage);
    return ok({
      text,
      json: parsed,
      usage,
      model: typeof json.model === "string" ? json.model : req.model,
    });
  }

  // -- streamed chat ----------------------------------------------------------

  /**
   * A reply streamed as the model writes it; `onText` gets each piece. The
   * budget, the pause after failures and the ledger are those of every other
   * call. Nothing is retried once text has arrived: that would pay twice.
   */
  async chatStream(
    req: StreamRequest,
    onText: (piece: string) => void,
    signal?: AbortSignal
  ): Promise<Result<ChatResponse>> {
    const gate = this.status();
    if (!gate.available) return err(gate.reason ?? "AI unavailable");

    const started = Date.now();
    const controller = new AbortController();
    const timeoutMs = req.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop);
    const fail = (reason: string, usage: Usage | null = null): Result<ChatResponse> => {
      this.log("llm", req.model, req.purpose, usage, reason);
      return err(reason);
    };

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.opts.apiKey}`,
            "Content-Type": "application/json",
            "X-Title": "tickvision",
          },
          body: JSON.stringify({
            model: req.model,
            messages: req.messages,
            max_tokens: req.maxTokens + REASONING_ROOM,
            stream: true,
            usage: { include: true },
            ...(req.reasoningEffort ? { reasoning: { effort: req.reasoningEffort } } : {}),
          }),
          signal: controller.signal,
        });
      } catch (e) {
        return fail(signal?.aborted ? "Cancelled" : controller.signal.aborted ? `Timed out after ${Math.round(timeoutMs / 1000)} s` : errorText(e));
      }
      if (!res.ok || !res.body) {
        const failure = this.classify(res.status, await res.text());
        const reason = `HTTP ${failure.status}: ${failure.message}`;
        if (failure.trip) {
          this.blockedUntil = this.opts.clock.now() + BREAKER_MS;
          this.blockedReason = `OpenRouter rejected the key (${reason})`;
        }
        return fail(reason);
      }

      const parsed = await readStream(res.body, onText);
      const usage = this.usageFrom(parsed.usage, req.model, Date.now() - started);
      if (parsed.error) return fail(parsed.error, usage);
      if (!parsed.text) return fail(`Model returned no content (${parsed.finish ?? "no content"})`, usage);
      this.consecutiveFailures = 0;
      this.log("llm", req.model, req.purpose, usage);
      return ok({ text: parsed.text, usage, model: parsed.model ?? req.model });
    } catch (e) {
      return fail(signal?.aborted ? "Cancelled" : controller.signal.aborted ? `Timed out after ${Math.round(timeoutMs / 1000)} s` : errorText(e));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }
}

export interface StreamRequest {
  model: string;
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  purpose: string;
  /** Room for the answer; room for reasoning is added on top */
  maxTokens: number;
  /** OpenRouter's reasoning effort; left to the model when unset */
  reasoningEffort?: string | null;
  timeoutMs?: number;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Read an OpenAI-style server-sent event stream: `data: {json}` lines, with
 * `: comment` keep-alives and a final `data: [DONE]`. The usage and cost
 * arrive in the last chunk.
 */
export async function readStream(
  body: ReadableStream<Uint8Array>,
  onText: (piece: string) => void
): Promise<{ text: string; usage: unknown; model?: string; finish?: string; error?: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let usage: unknown;
  let model: string | undefined;
  let finish: string | undefined;
  let error: string | undefined;

  const line = (raw: string): boolean => {
    const l = raw.trim();
    if (!l.startsWith("data:")) return false;
    const data = l.slice(5).trim();
    if (data === "[DONE]") return true;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return false;
    }
    const e = chunk.error as { message?: string } | undefined;
    if (e) error = e.message ?? "The stream reported an error";
    if (typeof chunk.model === "string") model = chunk.model;
    if (chunk.usage) usage = chunk.usage;
    const choice = (chunk.choices as { delta?: { content?: unknown }; finish_reason?: string | null }[] | undefined)?.[0];
    const piece = choice?.delta?.content;
    if (typeof piece === "string" && piece.length > 0) {
      text += piece;
      onText(piece);
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
    return false;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      if (line(buffer.slice(0, nl))) {
        await reader.cancel().catch(() => {});
        return { text, usage, model, finish, error };
      }
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
    if (done) break;
  }
  if (buffer) line(buffer);
  return { text, usage, model, finish, error };
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

const isProbability = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;

function isProbabilityMap(x: unknown): x is Record<string, number> {
  return (
    typeof x === "object" &&
    x !== null &&
    Object.values(x).every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

/** Check that every question got an answer of the declared type and shape. */
export function validateAnswers<Q extends Record<string, JevQuestion>>(
  questions: Q,
  raw: unknown
): Result<JevAnswers<Q>> {
  if (typeof raw !== "object" || raw === null) {
    return err("Decision response had no answers");
  }
  const answers = raw as Record<string, Record<string, unknown>>;

  for (const [key, question] of Object.entries(questions)) {
    const a = answers[key];
    if (!a || typeof a !== "object") return err(`No answer for "${key}"`);
    if (a.type !== question.type) {
      return err(`Answer "${key}" is ${String(a.type)}, expected ${question.type}`);
    }

    if (question.type === "noul") {
      if (!isProbability(a.noul)) return err(`Answer "${key}" has no probability`);
    } else if (question.type === "choice") {
      if (typeof a.choice !== "string" || !(a.choice in question.criteria)) {
        return err(`Answer "${key}" chose an unknown option`);
      }
      if (!isProbabilityMap(a.probabilities) || !isProbability(a.confidence)) {
        return err(`Answer "${key}" is missing probabilities`);
      }
    } else {
      const max = question.criteria.length - 1;
      if (
        typeof a.score !== "number" ||
        !Number.isFinite(a.score) ||
        a.score < 0 ||
        a.score > max + 1e-6
      ) {
        return err(`Answer "${key}" has a score outside 0..${max}`);
      }
      if (!isProbabilityMap(a.probabilities) || !isProbability(a.confidence)) {
        return err(`Answer "${key}" is missing probabilities`);
      }
    }
  }
  return ok(answers as unknown as JevAnswers<Q>);
}

/** Pull a JSON value out of model text, tolerating code fences and preamble. */
export function extractJson(text: string): Result<unknown> {
  const trimmed = text.trim();
  const candidates = [trimmed];

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) candidates.push(fence[1].trim());

  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const c of candidates) {
    try {
      return ok(JSON.parse(c));
    } catch {
      // try the next candidate
    }
  }
  return err("Model output was not valid JSON");
}
