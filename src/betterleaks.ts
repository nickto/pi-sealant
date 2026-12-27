import { execFileSync } from "node:child_process";

export const REPLACEMENT = "[REDACTED]";

/**
 * Returns `text` with secrets replaced by REPLACEMENT, using the betterleaks
 * CLI. Throws if betterleaks cannot be run or exits with an error.
 */
export function redact(text: string): string {
  // --whole matches secrets across betterleaks' internal chunk boundaries.
  const args = ["redact", "--whole", "--replacement", REPLACEMENT];
  return execFileSync("betterleaks", args, {
    input: text,
    encoding: "utf8", // Return a string rather than a Buffer.
    stdio: "pipe", // Keep betterleaks' logs out of Pi's terminal.
    maxBuffer: Infinity, // The default throws on output over 1 MB.
    timeout: 10_000, // Milliseconds, per call. Throws when exceeded.
    killSignal: "SIGKILL", // The default, SIGTERM, can be ignored by the child.
  });
}
