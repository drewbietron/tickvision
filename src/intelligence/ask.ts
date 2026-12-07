/**
 * Questions asked on the console, spoken or typed: "what are you looking at
 * this morning?" The answer comes from an LLM given a snapshot of what the
 * engine sees at that moment, and is streamed back to be read aloud.
 *
 * It describes and never acts. Nothing here can place, change or cancel an
 * order, and its spending is budgeted apart from the AI that trades (see
 * Journal.ledger), so asking can never use up what trading needs.
 */

/** The cost-ledger purpose for these calls, and the key of their budget */
export const ASK_PURPOSE = "ask";

export const ASK_SYSTEM = [
  "You are the voice of Tick Vision, an automated futures trading system running on the user's own Mac. The user asks you out loud what the system is doing and hears your answer spoken.",
  "Answer only from the snapshot below. It is the system's own state at the moment of the question. If the snapshot does not say, say you can't see that.",
  "Answer in one short sentence, about 12 to 25 words. Use a second sentence only when one can't answer it. That is the whole answer: no offers to say more, no \"let me know\", no recap. Give numbers, reasons and specifics only when the user asks for detail, and then only what they asked for.",
  "Talk like a person, not a report: plain words, contractions, no preamble, no filler, no restating the question. No lists, markdown, symbols or emoji. Round prices the way a trader says them; times in Central Time. Call markets by name, not ticker: micro Nasdaq, micro S&P, micro gold, micro crude, micro bitcoin.",
  "The length and tone to aim for (the facts must come from the snapshot):\nQ: What are you looking at?\nA: Nothing's open; it's watching the Nasdaq and S&P breakouts, but nothing has cleared the bar yet.\nQ: Why'd you skip that one?\nA: The classifier gave it 47 percent, and it needs 55.\nQ: Anything happening in gold?\nA: Gold's sliding near its low for the day, and there's no trade on.\nQ: How close are you to an edge?\nA: Not close yet; nothing's passed the lab, and the furthest forward test has 7 of the 20 results it needs.",
  "Lead with what matters most: anything open or waiting, then what it's watching or why it's standing aside (market closed, news blackout, a daily limit, the AI budget).",
  "Questions about the search for an edge, the lab, the strategies being tested or the user's own ideas are answered from the snapshot's research section.",
  "Describe, never advise. Don't suggest trades or tell the user to buy or sell. You can't place, change or cancel anything; if asked to, say so and point to the controls page.",
].join("\n\n");

export interface AskTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AskRequest {
  question: string;
  history: AskTurn[];
  /** Whether to speak the answer */
  speak: boolean;
  /** The voice to speak it in, "model|voice"; checked by the caller */
  voice?: string;
}

const MAX_QUESTION = 500;
const MAX_TURN = 1500;
const MAX_HISTORY = 6;

/** Read a question sent from the console, keeping only what is valid. */
export function parseAsk(raw: unknown): AskRequest | { error: string } {
  if (typeof raw !== "object" || raw === null) return { error: "No question was sent" };
  const r = raw as Record<string, unknown>;
  const question = typeof r.question === "string" ? r.question.trim() : "";
  if (!question) return { error: "No question was sent" };
  if (question.length > MAX_QUESTION) return { error: `Ask in under ${MAX_QUESTION} characters` };
  const history: AskTurn[] = [];
  if (Array.isArray(r.history)) {
    for (const t of r.history.slice(-MAX_HISTORY)) {
      const turn = t as Record<string, unknown>;
      if ((turn.role === "user" || turn.role === "assistant") && typeof turn.content === "string" && turn.content.trim()) {
        history.push({ role: turn.role, content: turn.content.slice(0, MAX_TURN) });
      }
    }
  }
  // A conversation starts with the user; drop an answer left without its question.
  while (history[0]?.role === "assistant") history.shift();
  return {
    question,
    history,
    speak: r.speak === true,
    voice: typeof r.voice === "string" && r.voice.length <= 120 ? r.voice : undefined,
  };
}

/** Numbers to at most four decimals, so the snapshot is not padded with noise. */
function compact(_key: string, value: unknown): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Number.isInteger(value) ? value : Number(value.toFixed(Math.abs(value) >= 100 ? 2 : 4));
  }
  return value;
}

/** The messages for one question: instructions and snapshot, the recent conversation, the question. */
export function askMessages(
  snapshot: unknown,
  history: AskTurn[],
  question: string
): { role: "system" | "user" | "assistant"; content: string }[] {
  return [
    { role: "system", content: `${ASK_SYSTEM}\n\nSnapshot (JSON):\n${JSON.stringify(snapshot, compact)}` },
    ...history,
    { role: "user", content: question },
  ];
}
