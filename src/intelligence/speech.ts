/**
 * Spoken answers, by a text-to-speech model through OpenRouter's
 * /audio/speech endpoint.
 *
 * The answer is cut into sentences as the language model writes it, and
 * each sentence goes to the speech model at once. The audio comes back as
 * one MP3 stream, sentence after sentence in order, so speaking starts about
 * as soon as the first sentence is written.
 *
 * Measured 2026-09-30 on a two-sentence answer (about 7 s of speech), time
 * to the first audio: Deepgram Aura-2 0.22 s, Grok Voice 0.42 s, MiniMax
 * Speech 2.8 Turbo 0.46 s, MAI-Voice-2 Flash 0.93 s, Voxtral 1.75 s,
 * Gemini Flash TTS 3.4 s, Orpheus 6.2 s, Kokoro 24 s, Sesame timed out.
 * The four fastest are offered; which sounds best is a matter of ear.
 */

import type { AiLedger } from "../clients/openrouter";
import type { Clock } from "../core/clock";
import { ASK_PURPOSE } from "./ask";

export interface Voice {
  /** "model|voice", as the console names it */
  id: string;
  model: string;
  voice: string;
  label: string;
  group: string;
  /** Published price, dollars per million characters */
  usdPerMChar: number;
}

const voices = (model: string, group: string, usdPerMChar: number, list: [string, string][]): Voice[] =>
  list.map(([voice, label]) => ({ id: `${model}|${voice}`, model, voice, label, group, usdPerMChar }));

export const VOICES: Voice[] = [
  ...voices("deepgram/aura-2", "Deepgram Aura-2", 30, [
    ["aura-2-thalia-en", "Thalia"],
    ["aura-2-andromeda-en", "Andromeda"],
    ["aura-2-helena-en", "Helena"],
    ["aura-2-luna-en", "Luna"],
    ["aura-2-asteria-en", "Asteria"],
    ["aura-2-apollo-en", "Apollo"],
    ["aura-2-arcas-en", "Arcas"],
    ["aura-2-orion-en", "Orion"],
    ["aura-2-odysseus-en", "Odysseus"],
    ["aura-2-zeus-en", "Zeus"],
  ]),
  ...voices("x-ai/grok-voice-tts-1.0", "Grok Voice", 15, [
    ["eve", "Eve"],
    ["ara", "Ara"],
    ["rex", "Rex"],
    ["sal", "Sal"],
    ["leo", "Leo"],
  ]),
  ...voices("minimax/speech-2.8-turbo", "MiniMax Speech Turbo", 60, [
    ["English_FriendlyPerson", "Friendly"],
    ["English_CalmWoman", "Calm woman"],
    ["English_ConfidentWoman", "Confident woman"],
    ["English_SereneWoman", "Serene woman"],
    ["English_Trustworth_Man", "Trustworthy man"],
    ["English_Steadymentor", "Steady mentor"],
    ["English_DecentYoungMan", "Young man"],
    ["English_Gentle-voiced_man", "Gentle man"],
  ]),
  ...voices("microsoft/mai-voice-2-flash", "Microsoft MAI-Voice-2", 15, [["en-US-Harper:MAI-Voice-2", "Harper"]]),
];

export const DEFAULT_VOICE = "deepgram/aura-2|aura-2-thalia-en";

export const findVoice = (id: string | undefined): Voice | undefined => VOICES.find((v) => v.id === id);

// Tickers read aloud letter by letter are hard to follow.
const SPOKEN: Record<string, string> = {
  // Markets, named by their full-size contract
  NQ: "Nasdaq",
  ES: "S and P",
  YM: "Dow",
  RTY: "Russell",
  NKD: "Nikkei",
  CL: "crude",
  NG: "natural gas",
  HO: "heating oil",
  RB: "gasoline",
  GC: "gold",
  SI: "silver",
  HG: "copper",
  PL: "platinum",
  BTC: "bitcoin",
  ETH: "ether",
  ZN: "ten year note",
  ZB: "thirty year bond",
  ZF: "five year note",
  ZT: "two year note",
  UB: "ultra bond",
  TN: "ultra ten year note",
  "6E": "euro",
  "6B": "pound",
  "6A": "Aussie dollar",
  "6J": "yen",
  "6C": "Canadian dollar",
  "6S": "Swiss franc",
  "6M": "peso",
  "6N": "kiwi dollar",
  // Their smaller contract sizes
  MNQ: "micro Nasdaq",
  MES: "micro S and P",
  MYM: "micro Dow",
  M2K: "micro Russell",
  MCL: "micro crude",
  MNG: "micro natural gas",
  MGC: "micro gold",
  SIL: "micro silver",
  MHG: "micro copper",
  MBT: "micro bitcoin",
  MET: "micro ether",
  "S&P": "S and P",
  RTH: "regular hours",
  VWAP: "V-wap",
  POC: "P-O-C",
  VAH: "value area high",
  VAL: "value area low",
  IB: "initial balance",
};

const SPOKEN_PATTERN = new RegExp(
  `\\b(${Object.keys(SPOKEN)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace("&", "\\&"))
    .join("|")})\\b`,
  "g"
);

/** Text as it should be said. */
export function speakable(text: string): string {
  return text
    .replace(SPOKEN_PATTERN, (m) => SPOKEN[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Take the complete sentences off the front of streamed text. A full stop
 * inside a number (30,587.50) is not the end of a sentence. With
 * `clauseAfter`, and no whole sentence yet, a clause of at least that many
 * characters is taken at a comma or semicolon, so speaking can start sooner.
 */
export function takeSentences(text: string, clauseAfter?: number): { sentences: string[]; rest: string } {
  const re = /[.!?]+["')\]]?(?=\s)/g;
  const sentences: string[] = [];
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    const s = text.slice(start, end).trim();
    if (s) sentences.push(s);
    start = end;
  }
  if (sentences.length === 0 && clauseAfter !== undefined) {
    const clause = /[,;:]["')\]]?(?=\s)/g;
    let cut = -1;
    while ((m = clause.exec(text))) {
      if (m.index + 1 >= clauseAfter && !/\d$/.test(text.slice(0, m.index)) ) cut = m.index + m[0].length;
    }
    if (cut > 0) return { sentences: [text.slice(0, cut).trim()], rest: text.slice(cut) };
  }
  return { sentences, rest: text.slice(start) };
}

export interface SpeechOptions {
  apiKey: string;
  baseUrl: string;
  voice: Voice;
  ledger: AiLedger;
  clock: Clock;
  /** Whether the budget allows another call */
  allowed: () => boolean;
  fetchImpl?: typeof fetch;
  onError?: (message: string) => void;
}

/**
 * Speech for one answer. `push` each piece of text to be said, in order,
 * then `end`. `open` gives the MP3 audio of all of it, in order, as it is
 * made; it can be opened more than once (a browser's media player may ask
 * twice), and each reader gets it all from the start.
 */
export class SpeechStream {
  private readonly parts: Promise<Response | null>[] = [];
  private readonly chunks: Uint8Array[] = [];
  private readonly readers = new Set<() => void>();
  private readonly abort = new AbortController();
  private ended = false;
  private finished = false;
  private cancelled = false;
  private notify: () => void = () => {};
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: SpeechOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    void this.pump();
  }

  push(text: string): void {
    if (this.ended || this.cancelled) return;
    const said = speakable(text);
    if (!said) return;
    // Asked for at once, so later sentences are ready when their turn comes.
    this.parts.push(this.request(said));
    this.notify();
  }

  end(): void {
    this.ended = true;
    this.notify();
  }

  cancel(): void {
    this.cancelled = true;
    this.abort.abort();
    this.notify();
  }

  /** The audio so far and as it comes, from the start. */
  open(): ReadableStream<Uint8Array> {
    let next = 0;
    let wake: () => void = () => {};
    const listener = () => wake();
    return new ReadableStream<Uint8Array>({
      start: () => {
        this.readers.add(listener);
      },
      pull: async (c) => {
        for (;;) {
          const chunk = this.chunks[next];
          if (chunk) {
            next++;
            c.enqueue(chunk);
            return;
          }
          if (this.finished) {
            this.readers.delete(listener);
            c.close();
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            if (next < this.chunks.length || this.finished) resolve();
          });
        }
      },
      cancel: () => {
        this.readers.delete(listener);
      },
    });
  }

  private wakeReaders(): void {
    for (const r of this.readers) r();
  }

  private async pump(): Promise<void> {
    let next = 0;
    try {
      for (;;) {
        if (this.cancelled) break;
        if (next < this.parts.length) {
          const res = await this.parts[next++];
          if (!res?.body) continue;
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (this.cancelled) {
              await reader.cancel().catch(() => {});
              break;
            }
            this.chunks.push(value);
            this.wakeReaders();
          }
          continue;
        }
        if (this.ended) break;
        await new Promise<void>((resolve) => {
          this.notify = resolve;
          if (next < this.parts.length || this.ended || this.cancelled) resolve();
        });
      }
    } catch (e) {
      if (!this.cancelled) this.opts.onError?.(e instanceof Error ? e.message : String(e));
    } finally {
      this.finished = true;
      this.wakeReaders();
    }
  }

  private async request(text: string): Promise<Response | null> {
    const { voice } = this.opts;
    if (!this.opts.allowed()) return null;
    const started = Date.now();
    const record = (ok: boolean, error?: string) =>
      this.opts.ledger.record({
        t: this.opts.clock.now(),
        kind: "tts",
        model: voice.model,
        purpose: ASK_PURPOSE,
        // Characters, which is what speech is priced by
        inputTokens: text.length,
        outputTokens: 0,
        costUsd: ok ? (text.length * voice.usdPerMChar) / 1e6 : 0,
        latencyMs: Date.now() - started,
        ok,
        error,
      });
    try {
      const res = await this.fetchImpl(`${this.opts.baseUrl}/v1/audio/speech`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          "Content-Type": "application/json",
          "X-Title": "tickvision",
        },
        body: JSON.stringify({ model: voice.model, input: text, voice: voice.voice, response_format: "mp3" }),
        signal: this.abort.signal,
      });
      if (!res.ok) {
        const why = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
        record(false, why);
        this.opts.onError?.(why);
        return null;
      }
      record(true);
      return res;
    } catch (e) {
      if (!this.cancelled) {
        const why = e instanceof Error ? e.message : String(e);
        record(false, why);
        this.opts.onError?.(why);
      }
      return null;
    }
  }
}
