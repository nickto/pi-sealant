import { execFileSync } from "node:child_process";

/**
 * Returns `text` with secrets replaced by "[REDACTED]", using the betterleaks
 * CLI. Throws if betterleaks cannot be run or exits with an error.
 */
export function redact(text: string): string {
  // --whole matches secrets across betterleaks' internal chunk boundaries.
  return execFileSync("betterleaks", ["redact", "--whole"], {
    input: text,
    encoding: "utf8", // Return a string rather than a Buffer.
    stdio: "pipe", // Keep betterleaks' logs out of Pi's terminal.
    maxBuffer: Infinity, // The default throws on output over 1 MB.
    timeout: 10_000, // Milliseconds, per call. Throws when exceeded.
    killSignal: "SIGKILL", // The default, SIGTERM, can be ignored by the child.
  });
}
