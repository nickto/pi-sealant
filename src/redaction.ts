/**
 * Finds the strings in Pi's messages and session entries, and redacts them.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionBeforeTreeEvent } from "@earendil-works/pi-coding-agent";
import { redact, redactAll } from "./betterleaks.ts";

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
  // Each slot is one string, found at `parent[key]`.
  private slots: { parent: any; key: PropertyKey }[] = [];

  /** Registers `parent[key]`. Anything but a string is ignored. */
  add<T extends object>(parent: T, key: keyof T): void {
    if (typeof parent[key] === "string") this.slots.push({ parent, key });
  }

  /** Redacts every registered string. */
  run(): void {
    const texts = this.slots.map(({ parent, key }) => parent[key]);
    const redacted = redactAll(texts);
    this.slots.forEach(({ parent, key }, i) => {
      parent[key] = redacted[i];
    });
  }
}

/**
 * Returns a redacted copy of `items`, using one batch. `collect` registers the
 * strings of one item. The originals are left untouched.
 */
export function redactList<T>(
  items: T[],
  collect: (item: T, batch: RedactionBatch) => void,
): T[] {
  const copy = structuredClone(items);
  const batch = new RedactionBatch();
  for (const item of copy) collect(item, batch);
  batch.run();
  return copy;
}

/** Redacts a single string. `undefined` stays `undefined`. */
export function redactString<T extends string | undefined>(text: T): T {
  return (text === undefined ? text : redact(text)) as T;
}

/** Registers the strings of one message. */
export function collectMessage(message: AgentMessage, batch: RedactionBatch): void {
  switch (message.role) {
    case "system":
      collectContent(message, batch);
      collectNested(message.sections, batch);
      collectNested(message.toolsAdded, batch);
      break;
    case "user":
    case "custom":
    case "toolResult":
    case "assistant":
      collectContent(message, batch);
      break;
    case "bashExecution":
      batch.add(message, "command");
      batch.add(message, "output");
      break;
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
export function collectEntry(
  entry: SessionBeforeTreeEvent["preparation"]["entriesToSummarize"][number],
  batch: RedactionBatch,
): void {
  if (entry.type === "message") {
    collectMessage(entry.message, batch);
  } else if (entry.type === "branch_summary" || entry.type === "compaction") {
    batch.add(entry, "summary");
  } else if (entry.type === "custom_message") {
    collectContent(entry, batch);
  }
}

/** Registers `content`, which is either a string or a list of blocks. */
function collectContent(
  message: { content: string | Block[] },
  batch: RedactionBatch,
): void {
  if (typeof message.content === "string") {
    batch.add(message, "content");
  } else {
    for (const block of message.content) collectBlock(block, batch);
  }
}

/** Images pass through unchanged. */
function collectBlock(block: Block, batch: RedactionBatch): void {
  switch (block.type) {
    case "text":
      batch.add(block, "text");
      break;
    case "thinking":
      batch.add(block, "thinking");
      break;
    case "toolCall":
      collectNested(block.arguments, batch);
      break;
  }
}

/** Registers every string value in a nested structure. Keys are left as they are. */
function collectNested(value: unknown, batch: RedactionBatch): void {
  if (value === null || typeof value !== "object") return;

  // Works for arrays too: their keys are the indexes.
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    batch.add(object, key);
    collectNested(object[key], batch);
  }
}
