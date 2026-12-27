/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Each hook below converts what
 * Pi is about to send to strings, redacts them, and puts them back.
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 *
 * TODO:
 * - context_with_system fails open: Pi catches errors thrown by the handler and
 *   sends the messages anyway, unmasked if the error came before the splice.
 * - Handle unhandled message roles properly instead of only throwing, e.g.
 *   warn the user that Pi has changed its internals.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Block = Exclude<
  Extract<AgentMessage, { content: unknown }>["content"],
  string
>[number];

// Masks one message, returning a new object and leaving the original untouched.
function maskAgentMessage(message: AgentMessage): AgentMessage {
  switch (message.role) {
    case "system":
      return {
        ...message,
        content: maskContent(message.content),
        ...(message.sections && { sections: maskStrings(message.sections) }),
        ...(message.toolsAdded && {
          toolsAdded: maskStrings(message.toolsAdded),
        }),
      };
    case "user":
      return { ...message, content: maskContent(message.content) };
    case "custom":
      return { ...message, content: maskContent(message.content) };
    case "toolResult":
      return { ...message, content: message.content.map(maskBlock) };
    case "assistant":
      return { ...message, content: message.content.map(maskBlock) };
    case "bashExecution":
      return {
        ...message,
        command: maskText(message.command),
        output: maskText(message.output),
      };
    case "branchSummary":
    case "compactionSummary":
      return { ...message, summary: maskText(message.summary) };
    default: {
      // `never` makes typecheck fail if Pi's types gain a role not listed above.
      const unhandled: never = message;
      const { role } = unhandled as { role: string };
      throw new Error(`pi-sealant: unhandled message role "${role}"`);
    }
  }
}

function maskContent<T extends Block>(content: string | T[]): string | T[] {
  return typeof content === "string"
    ? maskText(content)
    : content.map(maskBlock);
}

// Images pass through unchanged.
function maskBlock<T extends Block>(block: T): T {
  switch (block.type) {
    case "text":
      return { ...block, text: maskText(block.text) };
    case "thinking":
      return { ...block, thinking: maskText(block.thinking) };
    case "toolCall":
      return { ...block, arguments: maskStrings(block.arguments) };
    default:
      return block;
  }
}

// Masks every string value in a nested structure. Keys are left as they are.
function maskStrings<T>(value: T): T {
  if (typeof value === "string") return maskText(value) as T;
  if (Array.isArray(value)) return value.map(maskStrings) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, maskStrings(item)]),
    ) as T;
  }
  return value;
}

// Placeholder for plain strings. `undefined` stays `undefined`.
function maskText<T extends string | undefined>(text: T): T {
  return text;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    ctx.ui.notify("session_start", "info");
    return undefined;
  });

  // Relevant event fields:
  // - event.messages: system prompt and conversation.
  pi.on("context_with_system", async (event, ctx: ExtensionContext) => {
    ctx.ui.notify("context_with_system", "info");
    // ctx.ui.notify(JSON.stringify(event, null, 2), "info");

    const { messages } = event;

    // No clone needed: Pi already passes a copy to this hook.
    const masked = messages.map(maskAgentMessage);

    messages.splice(0, messages.length, ...masked);
    return undefined;
  });

  // Relevant event fields:
  // - event.preparation.messagesToSummarize: history being compacted.
  // - event.preparation.turnPrefixMessages: start of a split turn.
  // - event.preparation.previousSummary: summary from the last compaction.
  // - event.customInstructions: text after /compact.
  pi.on("session_before_compact", async (event, ctx: ExtensionContext) => {
    ctx.ui.notify("session_before_compact", "info");

    const { preparation } = event;

    // Clone first: these are your stored session messages.
    preparation.messagesToSummarize = structuredClone(
      preparation.messagesToSummarize,
    ).map(maskAgentMessage);
    preparation.turnPrefixMessages = structuredClone(
      preparation.turnPrefixMessages,
    ).map(maskAgentMessage);
    preparation.previousSummary = maskText(preparation.previousSummary);

    // Pi ignores edits to this one and offers no way to return a replacement.
    if (maskText(event.customInstructions) !== event.customInstructions) {
      return { cancel: true };
    }

    return undefined; // Pi runs its own summarizer on the edited preparation.
  });

  // Relevant event fields:
  // - event.preparation.entriesToSummarize: entries of the branch being left.
  // - event.preparation.customInstructions: extra summary instructions.
  pi.on("session_before_tree", async (event, ctx: ExtensionContext) => {
    ctx.ui.notify("session_before_tree", "info");

    const { preparation } = event;

    const masked = structuredClone(preparation.entriesToSummarize).map(
      (entry) => {
        if (entry.type === "message") {
          return {
            ...entry,
            message: maskAgentMessage(entry.message),
          };
        }
        if (entry.type === "branch_summary" || entry.type === "compaction") {
          return { ...entry, summary: maskText(entry.summary) };
        }
        if (entry.type === "custom_message") {
          // The content is either a string or a list of text and image blocks.
          const content =
            typeof entry.content === "string"
              ? maskText(entry.content)
              : entry.content.map((block) =>
                  block.type === "text"
                    ? { ...block, text: maskText(block.text) }
                    : block,
                );
          return { ...entry, content };
        }
        return entry;
      },
    );

    // Replace the contents, not the array: Pi holds its own reference to it.
    preparation.entriesToSummarize.splice(
      0,
      preparation.entriesToSummarize.length,
      ...masked,
    );

    // Returned, because Pi doesn't re-read this one from `preparation`.
    return { customInstructions: maskText(preparation.customInstructions) };
  });
}
