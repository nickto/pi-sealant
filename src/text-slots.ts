/**
 * Converts Pi's messages and session entries to a list of strings, and writes the
 * redacted strings back to where they came from. Thinking blocks and images are
 * left untouched.
 */
import type { ContextWithSystemEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { REPLACEMENT } from "./redact.ts";

/**
 * One string found in a message: its current value, context that is scanned
 * along with it, and a setter that writes a replacement back to where the string
 * came from. `unrecognizedType` names the role or type of an enclosing object that
 * we don't know, such as `message role "x"`.
 */
export type TextSlot = { text: string; prefix: string; set: (v: string) => void; unrecognizedType?: string };

// Pi's message and content types. The switches over them end in `satisfies never`,
// so that a role or block type added by Pi fails the type check.
type Message = ContextWithSystemEvent["messages"][number];
type Content = Extract<Message, { content: unknown }>["content"];

/** The slot for `holder[key]`, or nothing if that is not a string. */
export function slotInField<K extends string>(holder: Partial<Record<K, string>>, key: K, prefix = ""): TextSlot[] {
  const value = holder[key];
  if (typeof value !== "string") return [];
  // A lone surrogate becomes U+FFFD in the pipe, which would count as a redaction.
  return [{ text: value.toWellFormed(), prefix: prefix.toWellFormed(), set: (v) => (holder[key] = v) }];
}

/**
 * Every string nested anywhere inside an object or array. With `withKeys`, each
 * is scanned as `key: value`, because many betterleaks rules need a nearby word
 * such as "password". Array items use the enclosing key.
 */
function slotsInNestedValues(value: unknown, withKeys = false, parent?: string): TextSlot[] {
  if (!value || typeof value !== "object") return [];
  const o = value as Record<string, unknown>; // Arrays are indexed by their keys too.
  return Object.keys(o).flatMap((k) => {
    const key = Array.isArray(o) ? parent : k;
    if (typeof o[k] !== "string") return slotsInNestedValues(o[k], withKeys, key);
    return slotInField(o as Record<string, string>, k, withKeys && key !== undefined ? `${key}: ` : "");
  });
}

/**
 * For a role or type added by a newer Pi: every string in it, as we don't know
 * which of them reach the model.
 */
function slotsInUnrecognized(value: unknown, unrecognizedType: string, withKeys: boolean): TextSlot[] {
  return slotsInNestedValues(value, withKeys).map((slot) => ({ ...slot, unrecognizedType }));
}

function slotsInBlock(block: Exclude<Content, string>[number]): TextSlot[] {
  switch (block?.type) {
    case "text":
      return slotInField(block, "text");
    case "toolCall":
      return slotsInNestedValues(block.arguments, true);
    case "thinking":
    case "image":
      return [];
    default:
      block satisfies never;
      return slotsInUnrecognized(block, `content block type "${(block as { type: string } | null)?.type}"`, false);
  }
}

/** The strings in `content`, which is either a string or an array of blocks. */
function slotsInContent(holder: { content: Content }): TextSlot[] {
  const { content } = holder;
  // The cast only narrows `content`, which was just checked to be a string.
  if (typeof content === "string") return slotInField(holder as { content: string }, "content");
  return Array.isArray(content) ? content.flatMap(slotsInBlock) : [];
}

export function slotsInMessage(msg: Message | null | undefined): TextSlot[] {
  if (!msg) return [];
  switch (msg.role) {
    case "system":
      // `sections` are the named parts of the system prompt.
      return [...slotsInNestedValues(msg.sections), ...slotsInContent(msg)];
    case "user":
    case "custom":
    case "toolResult":
    case "assistant":
      return slotsInContent(msg);
    // These roles keep their text in dedicated fields instead of `content`.
    case "bashExecution": {
      // Pi includes the last two in the text when the output is truncated. The
      // type adds fullOutputError, which Pi 0.87.0 does not declare.
      const bash: typeof msg & { fullOutputError?: string } = msg;
      return [
        ...slotInField(bash, "command"),
        ...slotInField(bash, "output"),
        ...slotInField(bash, "fullOutputPath"),
        ...slotInField(bash, "fullOutputError"),
      ];
    }
    case "branchSummary":
    case "compactionSummary":
      return slotInField(msg, "summary");
    default:
      msg satisfies never;
      return slotsInUnrecognized(msg, `message role "${(msg as { role: string }).role}"`, true);
  }
}

export function slotsInEntry(entry: SessionEntry): TextSlot[] {
  switch (entry.type) {
    case "message":
      return slotsInMessage(entry.message);
    case "custom_message":
      return slotsInContent(entry);
    case "branch_summary":
    case "compaction":
      return slotInField(entry, "summary");
    case "context_edit":
      return entry.replacement ? slotsInContent(entry.replacement) : [];
    // These hold nothing that is summarized.
    case "thinking_level_change":
    case "model_change":
    case "usage":
    case "custom":
    case "label":
    case "session_info":
      return [];
    default:
      entry satisfies never;
      return slotsInUnrecognized(entry, `session entry type "${(entry as { type: string }).type}"`, true);
  }
}

/** The strings to redact, one per slot. */
export function textsOf(slots: TextSlot[]): string[] {
  // Blank values are not scanned: a prefix alone holds nothing to redact.
  return slots.map(({ text, prefix }) => (text.trim() ? prefix + text : ""));
}

/** Writes the redacted `textsOf(slots)` back in place. Returns how many were changed. */
export function putBack(slots: TextSlot[], redactedTexts: string[]): number {
  let changed = 0;
  slots.forEach(({ text, prefix, set }, i) => {
    if (!text.trim()) return;
    // If the prefix was altered, we cannot tell which part is the value, so
    // drop all of it rather than corrupt it or let the original through.
    const redacted = redactedTexts[i].startsWith(prefix) ? redactedTexts[i].slice(prefix.length) : REPLACEMENT;
    if (redacted === text) return;
    set(redacted);
    changed++;
  });
  return changed;
}
