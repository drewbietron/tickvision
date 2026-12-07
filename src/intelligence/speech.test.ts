import { describe, expect, it } from "bun:test";
import { MemoryLedger } from "../clients/openrouter";
import { SimClock } from "../core/clock";
import { ASK_PURPOSE } from "./ask";
import { DEFAULT_VOICE, SpeechStream, VOICES, findVoice, speakable, takeSentences } from "./speech";

describe("takeSentences", () => {
  it("takes whole sentences and leaves the rest for later", () => {
    expect(takeSentences("You're flat. Nasdaq is up")).toEqual({ sentences: ["You're flat."], rest: " Nasdaq is up" });
    expect(takeSentences("Nothing yet")).toEqual({ sentences: [], rest: "Nothing yet" });
  });

  it("does not end a sentence inside a price", () => {
    const r = takeSentences("Gold is near 4,202.50 and falling. Crude is ");
    expect(r.sentences).toEqual(["Gold is near 4,202.50 and falling."]);
  });

  it("can start on a clause, when asked, before any sentence is whole", () => {
    expect(takeSentences("Gold's trending down, near the", 15)).toEqual({ sentences: ["Gold's trending down,"], rest: " near the" });
    // Too short a clause, or a comma inside a number, is not a place to stop.
    expect(takeSentences("Flat, and", 15).sentences).toEqual([]);
    expect(takeSentences("Micro Nasdaq is near 30, 850", 15).sentences).toEqual([]);
    // Without asking, only whole sentences.
    expect(takeSentences("Gold's trending down, near the").sentences).toEqual([]);
  });

  it("waits for the space after a full stop, since more may follow", () => {
    expect(takeSentences("Up 1.").sentences).toEqual([]);
    expect(takeSentences("Is it open? No! ").sentences).toEqual(["Is it open?", "No!"]);
  });
});

describe("speakable", () => {
  it("says markets and terms by name", () => {
    expect(speakable("MNQ is above the POC; S&P  trending.")).toBe("micro Nasdaq is above the P-O-C; S and P trending.");
    expect(speakable("MESSAGE stays")).toBe("MESSAGE stays");
  });
});

describe("voices", () => {
  it("has the default, and ids that name model and voice", () => {
    expect(findVoice(DEFAULT_VOICE)?.model).toBe("deepgram/aura-2");
    for (const v of VOICES) expect(v.id).toBe(`${v.model}|${v.voice}`);
    expect(findVoice("nobody|nothing")).toBeUndefined();
  });
});

describe("SpeechStream", () => {
  const voice = findVoice(DEFAULT_VOICE)!;
  const audio = (bytes: number[], delayMs: number) =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(new Uint8Array(bytes))), delayMs));

  function speech(responses: (() => Promise<Response>)[], allowed = () => true) {
    const ledger = new MemoryLedger();
    const bodies: Record<string, unknown>[] = [];
    let i = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return (responses[i++] as () => Promise<Response>)();
    }) as unknown as typeof fetch;
    const s = new SpeechStream({ apiKey: "k", baseUrl: "https://x/api", voice, ledger, clock: new SimClock(0), allowed, fetchImpl });
    return { s, ledger, bodies };
  }
  const collect = async (stream: ReadableStream<Uint8Array>) => [...new Uint8Array(await new Response(stream).arrayBuffer())];

  it("keeps the audio in the order the sentences were said", async () => {
    // The second sentence's audio comes back first.
    const { s, bodies } = speech([() => audio([1, 1], 30), () => audio([2, 2], 5)]);
    s.push("First.");
    s.push("Then MNQ.");
    s.end();
    expect(await collect(s.open())).toEqual([1, 1, 2, 2]);
    expect(bodies.map((b) => b.input)).toEqual(["First.", "Then micro Nasdaq."]);
    expect(bodies[0]).toMatchObject({ model: "deepgram/aura-2", voice: "aura-2-thalia-en", response_format: "mp3" });
  });

  it("gives all of it to each reader, from the start", async () => {
    const { s } = speech([() => audio([1], 5), () => audio([2], 5)]);
    const early = s.open();
    s.push("One.");
    s.push("Two.");
    s.end();
    expect(await collect(early)).toEqual([1, 2]);
    // A second request, as a browser's media player may make, gets the same.
    expect(await collect(s.open())).toEqual([1, 2]);
  });

  it("records speech against the questions' budget, by the character", async () => {
    const { s, ledger } = speech([() => audio([9], 0)]);
    s.push("Twelve chars");
    s.end();
    await collect(s.open());
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.calls[0]).toMatchObject({ kind: "tts", purpose: ASK_PURPOSE, inputTokens: 12, ok: true });
    expect(ledger.calls[0]?.costUsd).toBeCloseTo((12 * 30) / 1e6, 12);
  });

  it("asks for nothing once the budget is spent", async () => {
    const { s, bodies } = speech([() => audio([9], 0)], () => false);
    s.push("Hello.");
    s.end();
    expect(await collect(s.open())).toEqual([]);
    expect(bodies).toHaveLength(0);
  });

  it("goes on past a sentence that failed", async () => {
    const { s, ledger } = speech([() => Promise.resolve(new Response("busy", { status: 503 })), () => audio([7], 0)]);
    s.push("One.");
    s.push("Two.");
    s.end();
    expect(await collect(s.open())).toEqual([7]);
    expect(ledger.calls.map((c) => c.ok)).toEqual([false, true]);
  });
});
