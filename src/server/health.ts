/**
 * Whether the engine is fit to be left alone. Answered by /api/health for
 * the watchdog, which restarts the service when the answer is no for two
 * checks running. A restart is cheap (open positions are re-adopted and
 * their stops rest at the broker), so this errs toward "no" whenever the
 * engine cannot see the market during the session.
 */

export interface HealthInput {
  now: number;
  startedAt: number;
  /** How long the venue has been open at `now`; null when it is closed */
  sessionOpenForMs: number | null;
  feed: { connected: boolean; streaming: boolean; lastBarAt: Record<string, number> };
  broker: { connected: boolean };
}

export interface Health {
  ok: boolean;
  problems: string[];
  warnings: string[];
}

/** Bars are polled every minute. This long without one, in session, means the engine is blind. */
export const BARS_STALE_MS = 10 * 60_000;
/** A fresh engine gets this long to load history and connect before it is judged. */
export const GRACE_MS = 10 * 60_000;

export function healthOf(i: HealthInput): Health {
  const problems: string[] = [];
  const warnings: string[] = [];
  const settled = i.now - i.startedAt >= GRACE_MS;

  if (settled && !i.feed.connected) problems.push("Feed disconnected");
  if (settled && !i.broker.connected) problems.push("Broker disconnected");

  // Bars stop at the close and take a few minutes to resume at the open, so
  // only a session that has been open a while is expected to have them.
  if (settled && i.sessionOpenForMs !== null && i.sessionOpenForMs > BARS_STALE_MS) {
    const times = Object.values(i.feed.lastBarAt);
    const newest = times.length ? Math.max(...times) : 0;
    if (newest === 0) problems.push("No bars received during the session");
    else if (i.now - newest > BARS_STALE_MS) {
      problems.push(`No bars for ${Math.round((i.now - newest) / 60_000)} minutes during the session`);
    }
  }

  if (!i.feed.streaming) warnings.push("Quote stream down; running on one-minute bars");
  return { ok: problems.length === 0, problems, warnings };
}
