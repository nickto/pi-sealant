import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export interface RedactorOptions {
  timeoutMs?: number;
  concurrency?: number;
}

export interface Redactor {
  /**
   * Redact secrets in `text`. Rejects if betterleaks fails (fail closed).
   * Successful results are cached, so repeated text is scanned only once.
   */
  redact(text: string, signal?: AbortSignal): Promise<string>;
  /** Like `redact` for many texts, in order, with clean ones sharing a betterleaks process. */
  redactMany(texts: string[], signal?: AbortSignal): Promise<string[]>;
}

const BIN = "betterleaks";
export const REPLACEMENT = "[REDACTED]";

// Scan time grows faster than linearly, so a joined scan is limited to about this.
const BATCH_CHARS = 1_000_000;
// Keeps a rule from matching from one text into the next: the brackets and quotes end
// negated classes such as [^}]+ and "[^"]+", the newlines end line-bounded repeats and
// context windows, and the filler outlasts .{0,300}. KEY----- ends a private key match
// that an unclosed BEGIN line (possibly base64-encoded) would carry into the next text.
// Starting with a newline ends a token just as the end of the input does.
export const SEPARATOR = `\n)]}{"}{'<>;,&|${"\n".repeat(16)}${"#".repeat(400)}KEY-----${"\n".repeat(16)}`;
// The exception: the Sidekiq URL rule accepts the end of the input but not a newline, so
// texts naming that host, or ending in something betterleaks may decode, are not joined.
const SCAN_ALONE = /contribsys\.com|(?:[\w+\/=-]{40}|%[\da-f]{2}|\\u[\da-f]{4})$/i;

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

  // SHA-256 of the scanned text -> redacted text, or null if nothing was redacted.
  // Neither originals nor clean text are stored, so entries stay small and the
  // cache can live as long as the redactor. Failed scans are never cached.
  const cache = new Map<string, string | null>();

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

  const keyOf = (text: string) => createHash("sha256").update(text).digest("hex");

  const scan = async (input: string, signal?: AbortSignal) => {
    await acquire();
    try {
      const res = await run(args, input, timeoutMs, signal);
      // betterleaks must echo the input back; empty output for non-empty input is a failure.
      if (!res.trim()) throw new Error(`${BIN} returned no output`);
      return res;
    } finally {
      release();
    }
  };

  const scanOne = async (text: string, signal?: AbortSignal) => {
    const res = await scan(text, signal);
    cache.set(keyOf(text), res === text ? null : res);
  };

  // A joined scan only tells which texts are clean: the others are scanned again on
  // their own, so a redaction is never taken from joined text.
  const scanBatch = async (batch: string[], signal?: AbortSignal) => {
    if (batch.length === 1) return scanOne(batch[0], signal);
    const parts = (await scan(batch.join(SEPARATOR), signal)).split(SEPARATOR);
    await Promise.all(
      batch.map(async (text, i) => {
        if (parts.length === batch.length && parts[i] === text) cache.set(keyOf(text), null);
        else await scanOne(text, signal);
      }),
    );
  };

  const redactMany = async (texts: string[], signal?: AbortSignal) => {
    // The separator is only checked against the default rules: a custom one may cross it
    // or be anchored to a whole text.
    const customRules = Boolean(process.env.BETTERLEAKS_CONFIG || process.env.BETTERLEAKS_CONFIG_TOML);
    const scans: Promise<void>[] = [];
    let batch: string[] = [];
    let size = 0;
    for (const text of new Set(texts)) {
      if (!text.trim() || cache.has(keyOf(text))) continue;
      if (customRules || text.length > BATCH_CHARS || SCAN_ALONE.test(text) || text.includes(SEPARATOR)) {
        scans.push(scanOne(text, signal));
        continue;
      }
      if (batch.length && size + SEPARATOR.length + text.length > BATCH_CHARS) {
        scans.push(scanBatch(batch, signal));
        batch = [];
        size = 0;
      }
      size += (batch.length ? SEPARATOR.length : 0) + text.length;
      batch.push(text);
    }
    if (batch.length) scans.push(scanBatch(batch, signal));
    await Promise.all(scans);
    // Blank texts are never cached.
    return texts.map((text) => cache.get(keyOf(text)) ?? text);
  };

  return {
    redactMany,
    redact: async (text, signal) => (await redactMany([text], signal))[0],
  };
}
