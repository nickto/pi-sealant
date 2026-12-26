import { createHash } from "node:crypto";
import { type BetterleaksOptions, createBetterleaks } from "./betterleaks.ts";

export type RedactorOptions = BetterleaksOptions;

export interface Redactor {
  /**
   * Redact secrets in `text`. Rejects if betterleaks fails (fail closed).
   * Successful results are cached, so repeated text is scanned only once.
   */
  redact(text: string, signal?: AbortSignal): Promise<string>;
  /** Like `redact` for many texts, in order, with clean ones sharing a betterleaks process. */
  redactMany(texts: string[], signal?: AbortSignal): Promise<string[]>;
}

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

function mustScanAlone(text: string): boolean {
  return text.length > BATCH_CHARS || SCAN_ALONE.test(text) || text.includes(SEPARATOR);
}

/** Split texts into groups that are at most BATCH_CHARS long when joined. */
function groupIntoBatches(texts: string[]): string[][] {
  const batches: string[][] = [];
  let size = 0;
  for (const text of texts) {
    const batch = batches.at(-1);
    if (batch && size + SEPARATOR.length + text.length <= BATCH_CHARS) {
      batch.push(text);
      size += SEPARATOR.length + text.length;
    } else {
      batches.push([text]);
      size = text.length;
    }
  }
  return batches;
}

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

export function createRedactor(opts: RedactorOptions = {}): Redactor {
  const scan = createBetterleaks(opts);

  // SHA-256 of the scanned text -> redacted text, or null if nothing was redacted.
  // Neither originals nor clean text are stored, so entries stay small and the
  // cache can live as long as the redactor. Failed scans are never cached.
  const cache = new Map<string, string | null>();

  const scanOne = async (text: string, signal?: AbortSignal) => {
    const res = await scan(text, signal);
    cache.set(hashOf(text), res === text ? null : res);
  };

  // A joined scan only tells which texts are clean: the others are scanned again on
  // their own, so a redaction is never taken from joined text.
  const scanBatch = async (batch: string[], signal?: AbortSignal) => {
    if (batch.length === 1) return scanOne(batch[0], signal);
    const parts = (await scan(batch.join(SEPARATOR), signal)).split(SEPARATOR);
    await Promise.all(
      batch.map(async (text, i) => {
        if (parts.length === batch.length && parts[i] === text) cache.set(hashOf(text), null);
        else await scanOne(text, signal);
      }),
    );
  };

  const redactMany = async (texts: string[], signal?: AbortSignal) => {
    // The separator is only checked against the default rules: a custom one may cross it
    // or be anchored to a whole text.
    const customRules = Boolean(process.env.BETTERLEAKS_CONFIG || process.env.BETTERLEAKS_CONFIG_TOML);
    // Blank texts are never scanned or cached.
    const unscanned = [...new Set(texts)].filter((text) => text.trim() && !cache.has(hashOf(text)));
    const alone = new Set(unscanned.filter((text) => customRules || mustScanAlone(text)));
    const batches = groupIntoBatches(unscanned.filter((text) => !alone.has(text)));
    await Promise.all([
      ...[...alone].map((text) => scanOne(text, signal)),
      ...batches.map((batch) => scanBatch(batch, signal)),
    ]);
    return texts.map((text) => cache.get(hashOf(text)) ?? text);
  };

  return {
    redactMany,
    redact: async (text, signal) => (await redactMany([text], signal))[0],
  };
}
