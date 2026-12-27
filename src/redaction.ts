/**
 * Finds the strings in Pi's messages and session entries, and redacts them.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionBeforeTreeEvent } from "@earendil-works/pi-coding-agent";
import {
  REPLACEMENT,
  runBetterleaks,
  runBetterleaksBatched,
} from "./betterleaks.ts";

/**
 * One element of a message's content array. Pi has this union, but doesn't
 * export it: see `Content` in `@earendil-works/pi-ai`, `src/utils/text.ts`.
 */
type Block = Exclude<Message["content"], string>[number];

/**
 * Collects the places that hold strings, then redacts them all with one
 * betterleaks run, writing the results back in place.
 */
class RedactionBatch {
  // Each location is one string, found at `parent[key]`.
  private stringLocations: { parent: any; key: PropertyKey }[] = [];

  /** Registers `parent[key]`. Anything but a string is ignored. */
  add<T extends object>(parent: T, key: keyof T): void {
    if (typeof parent[key] === "string") this.stringLocations.push({ parent, key });
  }

  /** Redacts every registered string. Returns how many secrets it replaced. */
  redactInPlace(): number {
    const texts = this.stringLocations.map(({ parent, key }) => parent[key]);
    const redacted = runBetterleaksBatched(texts);
    this.stringLocations.forEach(({ parent, key }, i) => {
      parent[key] = redacted[i];
    });
    return texts.reduce(
      (sum, text, i) => sum + countRedactions(text, redacted[i]),
      0,
    );
  }
}

/**
 * How many secrets were replaced in one string. The same secret twice counts as
 * two. Leaves out any REPLACEMENT that was already in the text.
 */
function countRedactions(before: string, after: string): number {
  if (before === after) return 0;
  const count = (text: string) => text.split(REPLACEMENT).length - 1;
  // At least 1, in case a match included a REPLACEMENT that was already there.
  return Math.max(1, count(after) - count(before));
}

/**
 * Returns a redacted copy of `items`, using one batch, and how many secrets
 * were replaced. `addStrings` registers the strings of one item. The originals
 * are left untouched.
 */
export function redactList<T>(
  items: T[],
  addStrings: (item: T, batch: RedactionBatch) => void,
): { items: T[]; redactedCount: number } {
  const copy = structuredClone(items);
  const batch = new RedactionBatch();
  for (const item of copy) addStrings(item, batch);
  const redactedCount = batch.redactInPlace();
  return { items: copy, redactedCount };
}

/** Redacts a single string. `undefined` stays `undefined`. */
export function redactString<T extends string | undefined>(text: T): T {
  return (text === undefined ? text : runBetterleaks(text)) as T;
}

/** Registers the strings of one message. */
export function addMessageStrings(message: AgentMessage, batch: RedactionBatch): void {
  switch (message.role) {
    case "system":
      addContentStrings(message, batch);
      addNestedStrings(message.sections, batch);
      addNestedStrings(message.toolsAdded, batch);
      break;
    case "user":
    case "custom":
    case "toolResult":
    case "assistant":
      addContentStrings(message, batch);
      break;
    case "bashExecution": {
      // Pi includes the last two in the prompt when the output is truncated.
      // Pi 0.87.0 doesn't declare `fullOutputError`, so widen the type.
      const bashMessage: typeof message & { fullOutputError?: string } = message;
      batch.add(bashMessage, "command");
      batch.add(bashMessage, "output");
      batch.add(bashMessage, "fullOutputPath");
      batch.add(bashMessage, "fullOutputError");
      break;
    }
    case "branchSummary":
    case "compactionSummary":
      batch.add(message, "summary");
      break;
    default: {
      // `never` makes typecheck fail if Pi's types gain a role not listed above.
      const unhandled: never = message;
      const { role } = unhandled as { role: string };
      throw new Error(`pi-sealant: unhandled message role "${role}"`);
    }
  }
}

/** Registers the strings of one session entry, for the /tree hook. */
export function addEntryStrings(
  entry: SessionBeforeTreeEvent["preparation"]["entriesToSummarize"][number],
  batch: RedactionBatch,
): void {
  switch (entry.type) {
    case "message":
      addMessageStrings(entry.message, batch);
      break;
    case "branch_summary":
    case "compaction":
      batch.add(entry, "summary");
      break;
    case "custom_message":
      addContentStrings(entry, batch);
      break;
    case "context_edit":
      // Null hides the target entry, so there is nothing to redact.
      if (entry.replacement) addContentStrings(entry.replacement, batch);
      break;
    // These hold nothing to summarize.
    case "thinking_level_change":
    case "model_change":
    case "usage":
    case "custom":
    case "label":
    case "session_info":
      break;
    default: {
      // As in `addMessageStrings`.
      const unhandled: never = entry;
      const { type } = unhandled as { type: string };
      throw new Error(`pi-sealant: unhandled session entry type "${type}"`);
    }
  }
}

/** Registers `content`, which is either a string or a list of blocks. */
function addContentStrings(
  message: { content: string | Block[] },
  batch: RedactionBatch,
): void {
  if (typeof message.content === "string") {
    batch.add(message, "content");
  } else {
    for (const block of message.content) addBlockStrings(block, batch);
  }
}

/** Images and thinking pass through unchanged. */
function addBlockStrings(block: Block, batch: RedactionBatch): void {
  switch (block.type) {
    case "text":
      batch.add(block, "text");
      break;
    case "toolCall":
      addNestedStrings(block.arguments, batch);
      break;
    case "image":
      break;
    case "thinking":
      // Providers may verify `thinkingSignature` against the text, so changing
      // the text can get the request rejected. A secret in it was already seen,
      // or made up, by a model.
      break;
    default: {
      // As in `addMessageStrings`.
      const unhandled: never = block;
      const { type } = unhandled as { type: string };
      throw new Error(`pi-sealant: unhandled content block type "${type}"`);
    }
  }
}

/** Registers every string value in a nested structure. Keys are left as they are. */
function addNestedStrings(value: unknown, batch: RedactionBatch): void {
  if (value === null || typeof value !== "object") return;

  // Works for arrays too: their keys are the indexes.
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    batch.add(object, key);
    addNestedStrings(object[key], batch);
  }
}
