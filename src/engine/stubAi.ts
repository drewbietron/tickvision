/**
 * Stand-in for OpenRouter, for simulated runs only.
 *
 * It lets the whole pipeline run end to end on synthetic data without
 * spending money: every request is answered locally, in the real wire format,
 * so the real client, parsers and cost ledger are exercised.
 *
 * Its answers are arbitrary. They are derived from a hash of the request, so
 * they are repeatable, but they carry no information about markets. Every
 * piece of text it produces is marked [SIMULATED]. The engine refuses to use
 * this outside FEED=sim.
 *
 * Token counts and costs are estimated from the real request sizes and the
 * published prices, which makes a simulated run a fair preview of what the
 * same call volume would cost for real.
 */

import { hashString, seededRng } from "../core/random";

/** USD per million tokens; openrouter.ai/api/v1/models on 2026-09-29 */
const PRICES: Record<string, { input: number; output: number }> = {
  "typesafe/jev-1.13": { input: 0.042, output: 0 },
  "anthropic/claude-fable-5.1": { input: 10, output: 50 },
  "anthropic/claude-opus-5.5": { input: 4, output: 20 },
  "anthropic/claude-sonnet-5.5": { input: 2, output: 10 },
  "openai/gpt-5.6-sol": { input: 2, output: 10 },
  "google/gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "openai/gpt-5.6-luna": { input: 0.2, output: 1.2 },
};

const tokens = (text: string) => Math.ceil(text.length / 3.6);

function cost(model: string, input: number, output: number): number {
  const p = PRICES[model] ?? { input: 3, output: 15 };
  return (input * p.input + output * p.output) / 1e6;
}

interface Question {
  type: "noul" | "choice" | "score";
  criteria?: Record<string, string> | string[];
}

function decide(body: Record<string, unknown>, raw: string): Record<string, unknown> {
  const rng = seededRng(hashString(JSON.stringify(body.state ?? "")));
  const answers: Record<string, unknown> = {};

  for (const [key, q] of Object.entries((body.questions ?? {}) as Record<string, Question>)) {
    if (q.type === "noul") {
      // Centered a little under one half, like a skeptical screen
      answers[key] = { type: "noul", noul: Number((0.2 + rng() * 0.6).toFixed(3)) };
    } else if (q.type === "choice") {
      const options = Object.keys((q.criteria ?? {}) as Record<string, string>);
      const pick = options[Math.floor(rng() * options.length)] ?? "";
      const probabilities: Record<string, number> = {};
      for (const o of options) probabilities[o] = o === pick ? 0.7 : 0.3 / Math.max(options.length - 1, 1);
      answers[key] = { type: "choice", choice: pick, confidence: 0.6, probabilities };
    } else {
      const levels = ((q.criteria ?? []) as string[]).length;
      const score = Number((rng() * Math.max(levels - 1, 1)).toFixed(2));
      answers[key] = { type: "score", score, confidence: 0.6, probabilities: {} };
    }
  }

  const model = String(body.model ?? "typesafe/jev-1.13");
  const input = tokens(raw);
  return {
    id: "sim-decision",
    model,
    provider: "simulated",
    answers,
    usage: { input_tokens: input, output_tokens: 40, cost: cost(model, input, 0) },
  };
}

function chat(body: Record<string, unknown>, raw: string): Record<string, unknown> {
  // Seeded from the question alone, not the system prompt, so rewording a
  // prompt does not reshuffle every arbitrary answer.
  const messages = Array.isArray(body.messages) ? (body.messages as { role?: string }[]) : [];
  const asked = messages.filter((m) => m.role !== "system");
  const rng = seededRng(hashString(asked.length ? JSON.stringify(asked) : raw));
  const format = body.response_format as
    | { json_schema?: { name?: string } }
    | undefined;
  const name = format?.json_schema?.name ?? "";
  let content: unknown;

  switch (name) {
    case "entry_decision": {
      const take = rng() < 0.5;
      content = {
        decision: take ? "take" : "skip",
        confidence: Number((0.45 + rng() * 0.35).toFixed(2)),
        size_factor: Number((0.5 + rng() * 0.5).toFixed(2)),
        thesis:
          "[SIMULATED] This text was produced by the offline stand-in, not by a language model. It carries no market analysis.",
        risks: ["[SIMULATED] No real risks were assessed."],
        invalidation: "[SIMULATED]",
        management: { breakeven_at_r: 1, trail_atr_mult: null, max_hold_bars: null },
      };
      break;
    }
    case "position_review":
      content = { action: "hold", reason: "[SIMULATED] No real review was performed." };
      break;
    case "reflection":
      content = {
        assessment: "[SIMULATED] No real review was performed.",
        error: "none",
        lesson: null,
        lesson_tags: [],
      };
      break;
    case "briefing":
      content = {
        summary:
          "[SIMULATED] Session briefings are written by the language model in a real run. This one is a placeholder from the offline stand-in.",
        instruments: [],
        risks: [],
      };
      break;
    default:
      content = { strategies: [] };
  }

  const text = JSON.stringify(content);
  const model = String(body.model ?? "");
  const input = tokens(raw);
  // Real replies run longer than these placeholders; budget for a typical one.
  const output = Math.max(tokens(text), name === "entry_decision" ? 450 : 250);
  return {
    id: "sim-chat",
    model,
    provider: "simulated",
    choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: input, completion_tokens: output, cost: cost(model, input, output) },
  };
}

/** A fetch implementation that answers OpenRouter requests locally. */
export const stubFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const raw = String(init?.body ?? "{}");
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
  }
  const reply = String(url).includes("/alpha/decisions") ? decide(body, raw) : chat(body, raw);
  return new Response(JSON.stringify(reply), { status: 200 });
}) as unknown as typeof fetch;
