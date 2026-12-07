/**
 * Credentials come from `.env`, whatever the shell has exported.
 *
 * A variable exported in a shell normally wins over the same name in
 * `.env`. For credentials that is a trap: the background service reads only
 * `.env`, so a stale key left in a shell profile makes the engine use one
 * key when started by hand and another when started as a service. Here the
 * file wins for the names below, and only for those, so that settings given
 * on a command line still work.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CREDENTIALS = [
  "TOPSTEP_USERNAME",
  "TOPSTEP_API_KEY",
  "OPENROUTER_API_KEY",
  "DATABENTO_API_KEY",
] as const;

type Env = Record<string, string | undefined>;

/** Parse the text of a `.env` file. Values may be quoted; `#` starts a comment. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1] as string;
    let value = (m[2] as string).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    } else {
      // Unquoted: a comment may follow the value.
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[key] = value;
  }
  return out;
}

export interface CredentialSource {
  env: Env;
  /** Names that were exported in the shell with a different value, and were not used */
  overridden: string[];
}

/** The environment to load configuration from, with credentials taken from the file. */
export function withFileCredentials(env: Env, fileText: string | null): CredentialSource {
  if (fileText === null) return { env, overridden: [] };
  const file = parseEnvFile(fileText);
  const next: Env = { ...env };
  const overridden: string[] = [];
  for (const name of CREDENTIALS) {
    const inFile = file[name];
    if (inFile === undefined || inFile === "") continue;
    if (env[name] !== undefined && env[name] !== "" && env[name] !== inFile) {
      overridden.push(name);
    }
    next[name] = inFile;
  }
  return { env: next, overridden };
}

export function readEnvFile(dir = process.cwd()): string | null {
  const path = join(dir, ".env");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * The text of a `.env` file with some values set. A name already in the file
 * is changed where it stands, keeping every other line, comment and order;
 * a new name is added at the end. Values are written quoted.
 */
export function setEnvValues(text: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values));
  const lines = text.split(/\r?\n/).map((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const name = m?.[1];
    if (name === undefined || !pending.has(name)) return line;
    const value = pending.get(name) as string;
    pending.delete(name);
    return `${name}=${JSON.stringify(value)}`;
  });
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const [name, value] of pending) lines.push(`${name}=${JSON.stringify(value)}`);
  return lines.join("\n") + "\n";
}
