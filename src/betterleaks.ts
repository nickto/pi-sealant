import { execFileSync } from "node:child_process";

export const REPLACEMENT = "[REDACTED]";

// Built from pieces so that reading this file doesn't put the marker into the
// conversation, which would turn off batching (see `runBetterleaksBatched`).
const MARKER = "_".repeat(3) + "SEALANT_DELIMITER" + "_".repeat(3);

// The newlines matter: without them a secret next to the marker can be missed.
const DELIMITER = `\n${MARKER}\n`;

/** Whether the betterleaks CLI can be run. */
export function isBetterleaksAvailable(): boolean {
  try {
    execFileSync("betterleaks", ["--version"], {
      stdio: "ignore",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `runBetterleaks` removes a known fake secret. Catches a misconfiguration, such
 * as BETTERLEAKS_CONFIG pointing at a config that misses it.
 */
export function isRedactionWorking(): boolean {
  // A fake GitHub token, split so that secret scanners don't flag this file.
  const fakeToken = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
  try {
    const redacted = runBetterleaks(`sealant test with fake token ${fakeToken}.`);
    return redacted === `sealant test with fake token ${REPLACEMENT}.`;
  } catch {
    return false;
  }
}

/** betterleaks could not redact. The underlying error is in `cause`. */
export class BetterleaksError extends Error {
  override name = "BetterleaksError";
}

/**
 * Returns `text` with secrets replaced by REPLACEMENT, using the betterleaks
 * CLI. Throws BetterleaksError if betterleaks cannot be run, times out or exits
 * with an error.
 */
export function runBetterleaks(text: string): string {
  // --whole matches secrets across betterleaks' internal chunk boundaries.
  const args = ["redact", "--whole", "--replacement", REPLACEMENT];
  try {
    return execFileSync("betterleaks", args, {
      input: text,
      encoding: "utf8", // Return a string rather than a Buffer.
      stdio: "pipe", // Keep betterleaks' logs out of Pi's terminal.
      maxBuffer: Infinity, // The default throws on output over 1 MB.
      timeout: 10_000, // Milliseconds, per call. Throws when exceeded.
      killSignal: "SIGKILL", // The default, SIGTERM, can be ignored by the child.
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BetterleaksError(`betterleaks failed: ${reason}`, {
      cause: error,
    });
  }
}

/**
 * Redacts many strings with as few betterleaks runs as possible: joins them,
 * redacts once and splits the result. The results are in the same order as
 * `texts`.
 *
 * Falls back to one run per string if the result cannot be split reliably:
 * a string already contains the marker, or a match swallowed a delimiter (for
 * example, a private key that starts in one string and ends in another).
 */
export function runBetterleaksBatched(texts: string[]): string[] {
  if (texts.length === 0) return [];

  if (!texts.some((text) => text.includes(MARKER))) {
    const parts = runBetterleaks(texts.join(DELIMITER)).split(DELIMITER);
    if (parts.length === texts.length) return parts;
  }

  return texts.map(runBetterleaks);
}
