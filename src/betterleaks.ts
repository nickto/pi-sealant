import { execFileSync } from "node:child_process";

export const REPLACEMENT = "[REDACTED]";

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
 * Whether `redact` removes a known fake secret. Catches a misconfiguration, such
 * as BETTERLEAKS_CONFIG pointing at a config that misses it.
 */
export function isRedactionWorking(): boolean {
  // A fake GitHub token, split so that secret scanners don't flag this file.
  const fakeToken = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";
  try {
    const redacted = redact(`sealant test with fake token ${fakeToken}.`);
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
export function redact(text: string): string {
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
