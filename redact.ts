import { spawn } from "node:child_process";

export interface RedactorOptions {
  timeoutMs?: number;
  concurrency?: number;
}

export interface Redactor {
  /** Redact secrets in `text`. Rejects if betterleaks fails (fail closed). */
  redact(text: string, signal?: AbortSignal): Promise<string>;
}

const BIN = "betterleaks";
const REPLACEMENT = "[REDACTED]";

function run(args: string[], input: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { stdio: ["pipe", "pipe", "pipe"], signal, timeout: timeoutMs });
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

export function createRedactor(opts: RedactorOptions = {}): Redactor {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const limit = opts.concurrency ?? 4;
  const args = ["redact", "--whole", "--no-color", "--replacement", REPLACEMENT];

  let active = 0;
  const waiting: Array<() => void> = [];

  // At most `limit` betterleaks processes at a time; further scans wait their turn.
  const acquire = async () => {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    active++;
  };
  const release = () => {
    active--;
    waiting.shift()?.();
  };

  return {
    async redact(text, signal) {
      if (!text.trim()) return text;
      await acquire();
      try {
        const res = await run(args, text, timeoutMs, signal);
        // betterleaks must echo the input back; empty output for non-empty input is a failure.
        if (!res.trim()) throw new Error(`${BIN} returned no output`);
        return res;
      } finally {
        release();
      }
    },
  };
}
