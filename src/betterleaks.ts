/** Runs the betterleaks CLI. */
import { spawn } from "node:child_process";

export interface BetterleaksOptions {
  timeoutMs?: number;
  concurrency?: number;
}

const BIN = "betterleaks";
export const REPLACEMENT = "[REDACTED]";
const ARGS = ["redact", "--whole", "--no-color", "--replacement", REPLACEMENT];

function run(input: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, ARGS, { stdio: ["pipe", "pipe", "pipe"], signal, timeout: timeoutMs });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.stdin.on("error", () => {}); // surfaced via exit/error below
    child.on("error", (e: NodeJS.ErrnoException) => {
      const missing = "betterleaks not found on PATH, install it from https://github.com/betterleaks/betterleaks";
      reject(new Error(e.code === "ENOENT" ? missing : `cannot run ${BIN}: ${e.message}`));
    });
    child.on("close", (code, sig) => {
      if (code !== 0) {
        const detail = Buffer.concat(err).toString().trim().slice(0, 200);
        reject(new Error(`${BIN} exited with ${code ?? sig}${detail ? `: ${detail}` : ""}`));
        return;
      }
      resolve(Buffer.concat(out).toString());
    });
    child.stdin.end(input);
  });
}

/** Returns a function that redacts one input with one betterleaks process. */
export function createBetterleaks({ timeoutMs = 10_000, concurrency = 4 }: BetterleaksOptions = {}) {
  let active = 0;
  const waiting: Array<() => void> = [];

  // At most `concurrency` processes at a time; further scans wait their turn.
  const acquire = async () => {
    if (active >= concurrency) await new Promise<void>((r) => waiting.push(r));
    active++;
  };
  const release = () => {
    active--;
    waiting.shift()?.();
  };

  return async (input: string, signal?: AbortSignal): Promise<string> => {
    await acquire();
    try {
      const res = await run(input, timeoutMs, signal);
      // betterleaks must echo the input back; empty output for non-empty input is a failure.
      if (!res.trim()) throw new Error(`${BIN} returned no output`);
      return res;
    } finally {
      release();
    }
  };
}
