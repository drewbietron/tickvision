import { describe, expect, it } from "bun:test";
import { SimClock } from "../../core/clock";
import {
  extractJson,
  MemoryLedger,
  OpenRouterClient,
  validateAnswers,
  type JevQuestion,
  REASONING_ROOM,
} from "./index";

// No test here touches the network: fetch is always injected.

const NOW = Date.parse("2026-09-29T15:00:00Z");

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function mockFetch(
  responses: (Response | Error | (() => Response))[]
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      headers: init.headers as Record<string, string>,
    });
    const next = queue.shift();
    if (!next) throw new Error("mockFetch: no response queued");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function client(
  responses: (Response | Error | (() => Response))[],
  over: { daily?: number; monthly?: number; apiKey?: string } = {}
) {
  const clock = new SimClock(NOW);
  const ledger = new MemoryLedger();
  const { fetchImpl, calls } = mockFetch(responses);
  const c = new OpenRouterClient({
    apiKey: over.apiKey ?? "test-key",
    clock,
    ledger,
    dailyBudgetUsd: over.daily ?? 5,
    monthlyBudgetUsd: over.monthly ?? 75,
    fetchImpl,
    sleep: async () => {},
  });
  return { c, clock, ledger, calls };
}

const QUESTIONS = {
  win: { type: "noul", instructions: "Reaches target before stop." },
  regime: {
    type: "choice",
    instructions: "Which regime?",
    criteria: { trending: "Directional", ranging: "Chop" },
  },
  quality: {
    type: "score",
    instructions: "Rate the setup.",
    criteria: ["Poor", "Fair", "Good", "Excellent"],
  },
} satisfies Record<string, JevQuestion>;

// Shape taken from the OpenRouter Jev tutorial
const DECISION = {
  id: "gen-dec-1790015143-abc",
  model: "typesafe/jev-1.13-20260917",
  provider: "TypeSafe",
  answers: {
    win: { type: "noul", noul: 0.62 },
    regime: {
      type: "choice",
      choice: "trending",
      confidence: 0.67,
      probabilities: { trending: 0.78, ranging: 0.22 },
    },
    quality: {
      type: "score",
      score: 2.2,
      confidence: 0.8,
      probabilities: { "0": 0, "1": 0.1, "2": 0.6, "3": 0.3 },
      legend: { "0": "Poor", "1": "Fair", "2": "Good", "3": "Excellent" },
    },
  },
  usage: { input_tokens: 476, output_tokens: 70, cost: 0.000019992 },
};

describe("decide (Jev)", () => {
  it("posts state and questions to the Decisions API", async () => {
    const { c, calls } = client([json(DECISION)]);
    await c.decide({
      model: "typesafe/jev-1.13",
      state: { setup: "orb" },
      questions: QUESTIONS,
      purpose: "gate",
    });
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(calls[0]?.headers.Authorization).toBe("Bearer test-key");
    expect(calls[0]?.body).toEqual({
      model: "typesafe/jev-1.13",
      state: { setup: "orb" },
      questions: QUESTIONS,
    });
  });

  it("returns typed answers and records cost", async () => {
    const { c, ledger } = client([json(DECISION)]);
    const r = await c.decide({
      model: "typesafe/jev-1.13",
      state: {},
      questions: QUESTIONS,
      purpose: "gate",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.answers.win.noul).toBe(0.62);
    expect(r.value.answers.regime.choice).toBe("trending");
    expect(r.value.answers.quality.score).toBe(2.2);
    expect(r.value.usage.costUsd).toBeCloseTo(0.000019992, 12);
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.calls[0]).toMatchObject({
      kind: "jev",
      purpose: "gate",
      ok: true,
      inputTokens: 476,
    });
  });

  it("estimates cost from the price table when the response omits it", async () => {
    const noCost = { ...DECISION, usage: { input_tokens: 1_000_000, output_tokens: 5 } };
    const { c } = client([json(noCost)]);
    const r = await c.decide({
      model: "typesafe/jev-1.13",
      state: {},
      questions: QUESTIONS,
      purpose: "gate",
    });
    expect(r.ok && r.value.usage.costUsd).toBeCloseTo(0.042, 6);
  });

  it("rejects a response that is missing an answer", async () => {
    const partial = { ...DECISION, answers: { win: DECISION.answers.win } };
    const { c, ledger } = client([json(partial)]);
    const r = await c.decide({
      model: "m",
      state: {},
      questions: QUESTIONS,
      purpose: "gate",
    });
    expect(r.ok).toBe(false);
    expect(ledger.calls[0]?.ok).toBe(false);
  });
});

describe("validateAnswers", () => {
  const a = DECISION.answers;

  it("accepts the documented shapes", () => {
    expect(validateAnswers(QUESTIONS, a).ok).toBe(true);
  });

  it("rejects type mismatches, bad probabilities and unknown options", () => {
    const bad: [unknown, string][] = [
      [{ ...a, win: { type: "choice", choice: "x" } }, "expected noul"],
      [{ ...a, win: { type: "noul", noul: 1.4 } }, "no probability"],
      [{ ...a, win: { type: "noul" } }, "no probability"],
      [{ ...a, regime: { ...a.regime, choice: "sideways" } }, "unknown option"],
      [{ ...a, regime: { type: "choice", choice: "trending" } }, "missing probabilities"],
      [{ ...a, quality: { ...a.quality, score: 9 } }, "outside"],
      [null, "no answers"],
    ];
    for (const [input, expected] of bad) {
      const r = validateAnswers(QUESTIONS, input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(expected);
    }
  });
});

const CHAT = {
  model: "anthropic/claude-opus-5.5",
  choices: [
    { message: { content: '{"decision":"take","confidence":0.7}' }, finish_reason: "stop" },
  ],
  usage: { prompt_tokens: 3200, completion_tokens: 410, cost: 0.021 },
};

describe("chat", () => {
  it("sends a strict JSON schema and parses the reply", async () => {
    const { c, calls, ledger } = client([json(CHAT)]);
    const schema = { type: "object", properties: {} };
    const r = await c.chat({
      model: "anthropic/claude-opus-5.5",
      system: "You are an analyst.",
      user: "Evaluate.",
      purpose: "analyst",
      maxTokens: 800,
      jsonSchema: { name: "decision", schema },
    });
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]?.body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "decision", strict: true, schema },
    });
    expect(calls[0]?.body.usage).toEqual({ include: true });
    // temperature is unsupported by several models, so it is never sent
    expect(calls[0]?.body.temperature).toBeUndefined();

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.json).toEqual({ decision: "take", confidence: 0.7 });
    expect(r.value.usage).toMatchObject({ inputTokens: 3200, outputTokens: 410, costUsd: 0.021 });
    expect(ledger.calls[0]).toMatchObject({ kind: "llm", purpose: "analyst", ok: true });
  });

  it("fails cleanly on an empty completion", async () => {
    const empty = { ...CHAT, choices: [{ message: { content: "" }, finish_reason: "stop" }] };
    const { c } = client([json(empty)]);
    const r = await c.chat({ model: "m", system: "s", user: "u", purpose: "p", maxTokens: 10 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("no content");
  });

  it("leaves room for a model to reason before it answers", async () => {
    const { c, calls } = client([json(CHAT)]);
    await c.chat({ model: "m", system: "s", user: "u", purpose: "p", maxTokens: 1200 });
    expect(calls[0]?.body.max_tokens).toBe(1200 + REASONING_ROOM);
  });

  it("says a reply was cut off, rather than calling it malformed", async () => {
    const half = {
      ...CHAT,
      choices: [{ message: { content: '{"decision": "skip", "thesis": "Price is fall' }, finish_reason: "length" }],
    };
    const { c, ledger } = client([json(half)]);
    const r = await c.chat({
      model: "google/gemini-3.8-flash",
      system: "s",
      user: "u",
      purpose: "entry",
      maxTokens: 1200,
      jsonSchema: { name: "x", schema: {} },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`The reply was cut off at the limit of ${1200 + REASONING_ROOM} tokens`);
    // It was still paid for, and is recorded as a failure
    expect(ledger.calls[0]).toMatchObject({ ok: false, costUsd: 0.021 });
  });

  it("says so when the whole allowance went on reasoning and nothing was written", async () => {
    const none = { ...CHAT, choices: [{ message: { content: "" }, finish_reason: "length" }] };
    const { c } = client([json(none)]);
    const r = await c.chat({ model: "m", system: "s", user: "u", purpose: "p", maxTokens: 10 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("cut off");
  });

  it("accepts a complete reply that happened to end at the limit", async () => {
    const whole = {
      ...CHAT,
      choices: [{ message: { content: '{"decision":"take","confidence":0.7}' }, finish_reason: "length" }],
    };
    const { c } = client([json(whole)]);
    const r = await c.chat({
      model: "m", system: "s", user: "u", purpose: "p", maxTokens: 10,
      jsonSchema: { name: "x", schema: {} },
    });
    expect(r.ok).toBe(true);
  });

  it("fails when JSON was required but the reply is prose", async () => {
    const prose = { ...CHAT, choices: [{ message: { content: "I think you should buy." } }] };
    const { c } = client([json(prose)]);
    const r = await c.chat({
      model: "m",
      system: "s",
      user: "u",
      purpose: "p",
      maxTokens: 10,
      jsonSchema: { name: "x", schema: {} },
    });
    expect(r.ok).toBe(false);
  });
});

describe("extractJson", () => {
  it("handles bare JSON, code fences and surrounding prose", () => {
    expect(extractJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJson('Here you go: {"a":{"b":2}} hope it helps')).toEqual({
      ok: true,
      value: { a: { b: 2 } },
    });
    expect(extractJson("no json here").ok).toBe(false);
  });
});

describe("budget", () => {
  const ask = (c: OpenRouterClient) =>
    c.decide({ model: "typesafe/jev-1.13", state: {}, questions: QUESTIONS, purpose: "gate" });

  it("refuses to call once the daily budget is spent", async () => {
    const pricey = { ...DECISION, usage: { input_tokens: 1, output_tokens: 1, cost: 3 } };
    const { c, calls } = client([json(pricey), json(pricey), json(pricey)], { daily: 5 });
    expect((await ask(c)).ok).toBe(true);
    expect((await ask(c)).ok).toBe(true); // $6 spent
    const third = await ask(c);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.error).toContain("Daily AI budget");
    expect(calls).toHaveLength(2);
    expect(c.status().available).toBe(false);
  });

  it("resets the daily budget at midnight Central Time", async () => {
    const pricey = { ...DECISION, usage: { input_tokens: 1, output_tokens: 1, cost: 6 } };
    const { c, clock } = client([json(pricey), json(DECISION)], { daily: 5 });
    await ask(c);
    expect(c.status().available).toBe(false);
    // 10:00 CT -> 23:59 CT the same day is still blocked
    clock.set(Date.parse("2026-09-30T04:59:00Z"));
    expect(c.status().available).toBe(false);
    // 00:01 CT the next day
    clock.set(Date.parse("2026-09-30T05:01:00Z"));
    expect(c.status().available).toBe(true);
    expect((await ask(c)).ok).toBe(true);
  });

  it("enforces the monthly budget across days", async () => {
    const pricey = { ...DECISION, usage: { input_tokens: 1, output_tokens: 1, cost: 4 } };
    const { c, clock } = client([json(pricey), json(pricey), json(pricey)], {
      daily: 5,
      monthly: 7,
    });
    clock.set(Date.parse("2026-10-10T15:00:00Z"));
    await ask(c);
    clock.set(Date.parse("2026-10-11T15:00:00Z"));
    await ask(c); // $8 this month
    clock.set(Date.parse("2026-10-12T15:00:00Z"));
    const r = await ask(c);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("Monthly AI budget");
    // still blocked on the last day of the month
    clock.set(Date.parse("2026-10-31T15:00:00Z"));
    expect(c.status().available).toBe(false);
    // a new month clears it
    clock.set(Date.parse("2026-11-01T15:00:00Z"));
    expect(c.status().available).toBe(true);
  });

  it("reports unconfigured when there is no key, and never calls out", async () => {
    const { c, calls } = client([], { apiKey: "" });
    expect(c.status()).toMatchObject({ configured: false, available: false });
    expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("failure handling", () => {
  const ask = (c: OpenRouterClient) =>
    c.decide({ model: "typesafe/jev-1.13", state: {}, questions: QUESTIONS, purpose: "gate" });

  it("retries transient failures and then succeeds", async () => {
    const { c, calls } = client([
      json({ error: { message: "overloaded" } }, 503),
      new Error("socket hang up"),
      json(DECISION),
    ]);
    expect((await ask(c)).ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("does not ask again after a timeout, which may already have been paid for", async () => {
    const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const { c, calls } = client([abort, json(CHAT)]);
    const r = await c.chat({ model: "m", system: "s", user: "u", purpose: "p", maxTokens: 10, timeoutMs: 120_000 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("Timed out after 120 s");
    expect(calls).toHaveLength(1);
  });

  it("gives up after the retry limit", async () => {
    const { c, calls } = client([json({}, 500), json({}, 500), json({}, 500)]);
    expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it("pauses during an outage instead of failing once per request", async () => {
    const down = () => json({ error: { message: "overloaded" } }, 503);
    // maxRetries is 2, so each request makes three attempts
    const { c, calls, clock } = client([
      ...Array.from({ length: 9 }, down),
      down, down, down,
      json(DECISION),
      json(DECISION),
    ]);

    for (let i = 0; i < 3; i++) expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(9);

    // paused: further requests are refused without touching the network
    for (let i = 0; i < 20; i++) {
      const r = await ask(c);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("not responding");
    }
    expect(calls).toHaveLength(9);
    expect(c.status().available).toBe(false);

    // after the pause it tries again; still down, so the pause doubles
    clock.advance(61_000);
    expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(12);
    clock.advance(61_000);
    expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(12);

    // recovery clears it completely
    clock.advance(61_000);
    expect((await ask(c)).ok).toBe(true);
    expect(c.status().available).toBe(true);
    expect((await ask(c)).ok).toBe(true);
  });

  it("does not count a bad request as an outage", async () => {
    const bad = () => json({ error: { message: "bad questions" } }, 400);
    const { c, calls } = client([bad(), bad(), bad(), bad(), json(DECISION)]);
    for (let i = 0; i < 4; i++) expect((await ask(c)).ok).toBe(false);
    expect(c.status().available).toBe(true);
    expect((await ask(c)).ok).toBe(true);
    expect(calls).toHaveLength(5);
  });

  it("does not retry a bad request", async () => {
    const { c, calls } = client([json({ error: { message: "bad questions" } }, 400)]);
    const r = await ask(c);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("bad questions");
    expect(calls).toHaveLength(1);
  });

  it("stops calling for a while when the key is over its limit", async () => {
    const limit = json(
      {
        error: {
          message:
            "Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/abc123",
          code: 403,
        },
      },
      403
    );
    const { c, calls, clock } = client([limit, json(DECISION)]);
    const first = await ask(c);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error).toContain("Key limit exceeded");
      // the key-management URL must not leak into logs or the dashboard
      expect(first.error).not.toContain("http");
    }

    expect((await ask(c)).ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(c.status().reason).toContain("OpenRouter rejected the key");

    clock.advance(11 * 60_000);
    expect((await ask(c)).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("chatStream", () => {
  /** A server-sent event stream, delivered in awkwardly split pieces. */
  const sse = (events: string[], split = 7) => {
    const whole = events.join("");
    const pieces: string[] = [];
    for (let i = 0; i < whole.length; i += split) pieces.push(whole.slice(i, i + split));
    return new Response(
      new ReadableStream({
        start(c) {
          for (const p of pieces) c.enqueue(new TextEncoder().encode(p));
          c.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };
  const delta = (text: string) => `data: ${JSON.stringify({ model: "anthropic/claude-x", choices: [{ delta: { content: text } }] })}\n\n`;
  const REQ = {
    model: "anthropic/claude-x",
    messages: [{ role: "user" as const, content: "What are you looking at?" }],
    purpose: "ask",
    maxTokens: 200,
  };

  it("hands on each piece as it arrives and records the cost from the last chunk", async () => {
    const { c, ledger, calls } = client([
      sse([
        ": OPENROUTER PROCESSING\n\n",
        delta("Watching "),
        delta("MNQ near value."),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 12, cost: 0.0123 } })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    ]);
    const pieces: string[] = [];
    const r = await c.chatStream(REQ, (p) => pieces.push(p));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(pieces).toEqual(["Watching ", "MNQ near value."]);
    expect(r.value.text).toBe("Watching MNQ near value.");
    expect(r.value.usage.costUsd).toBe(0.0123);
    expect(calls[0]?.body.stream).toBe(true);
    expect(calls[0]?.body.messages).toEqual(REQ.messages);
    // No effort named, none sent: some models would start reasoning.
    expect(calls[0]?.body.reasoning).toBeUndefined();
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.calls[0]).toMatchObject({ kind: "llm", purpose: "ask", costUsd: 0.0123, ok: true });
  });

  it("asks for a reasoning effort only when one is named", async () => {
    const { c, calls } = client([sse([delta("Flat."), "data: [DONE]\n\n"])]);
    await c.chatStream({ ...REQ, reasoningEffort: "low" }, () => {});
    expect(calls[0]?.body.reasoning).toEqual({ effort: "low" });
  });

  it("refuses before calling once the budget is spent", async () => {
    const { c, calls } = client([], { daily: 1 });
    (c as unknown as { opts: { ledger: MemoryLedger } }).opts.ledger.record({
      t: NOW, kind: "llm", model: "m", purpose: "ask", inputTokens: 0, outputTokens: 0, costUsd: 1.5, latencyMs: 0, ok: true,
    });
    const r = await c.chatStream(REQ, () => {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("Daily AI budget");
    expect(calls).toHaveLength(0);
  });

  it("reports an error the stream carries", async () => {
    const { c, ledger } = client([sse([delta("Part"), `data: ${JSON.stringify({ error: { message: "Provider overloaded" } })}\n\n`])]);
    const r = await c.chatStream(REQ, () => {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("Provider overloaded");
    expect(ledger.calls[0]?.ok).toBe(false);
  });

  it("pauses asking after the key is rejected", async () => {
    const { c } = client([json({ error: { message: "Key limit exceeded" } }, 402)]);
    const r = await c.chatStream(REQ, () => {});
    expect(r.ok).toBe(false);
    expect(c.status().available).toBe(false);
  });
});
