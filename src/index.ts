/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Each hook below converts what
 * Pi is about to send to strings, redacts them, and puts them back.
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import { type ContextWithSystemEvent, type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Messages = ContextWithSystemEvent["messages"];

// Placeholder: returns the same messages. Put your masking here later.
function mask(messages: Messages): Messages {
  return messages;
}

// Placeholder for plain strings. `undefined` stays `undefined`.
function maskText<T extends string | undefined>(text: T): T {
  return text;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.notify("session_start", "info");
    return undefined;
  });

  // Relevant event fields:
  // - event.messages: system prompt and conversation.
  pi.on("context_with_system", async (event, ctx) => {
    ctx.ui.notify("context_with_system", "info");
    ctx.ui.notify(JSON.stringify(event, null, 2), "info");

    const { messages } = event;

    // No clone needed: Pi already passes a copy to this hook.
    const masked = mask(messages);

    // Replace the contents, as in session_before_tree.
    messages.splice(0, messages.length, ...masked);

    return undefined;
  });

  // Relevant event fields:
  // - event.preparation.messagesToSummarize: history being compacted.
  // - event.preparation.turnPrefixMessages: start of a split turn.
  // - event.preparation.previousSummary: summary from the last compaction.
  // - event.customInstructions: text after /compact.
  pi.on("session_before_compact", async (event, ctx) => {
    ctx.ui.notify("session_before_compact", "info");

    const { preparation } = event;

    // Clone first: these are your stored session messages.
    preparation.messagesToSummarize = mask(structuredClone(preparation.messagesToSummarize));
    preparation.turnPrefixMessages = mask(structuredClone(preparation.turnPrefixMessages));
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
  pi.on("session_before_tree", async (event, ctx) => {
    ctx.ui.notify("session_before_tree", "info");

    const { preparation } = event;

    const masked = structuredClone(preparation.entriesToSummarize).map((entry) => {
      if (entry.type === "message") {
        return { ...entry, message: mask([entry.message])[0] };
      }
      if (entry.type === "branch_summary" || entry.type === "compaction") {
        return { ...entry, summary: maskText(entry.summary) };
      }
      if (entry.type === "custom_message") {
        // The content is either a string or a list of text and image blocks.
        const content =
          typeof entry.content === "string"
            ? maskText(entry.content)
            : entry.content.map((block) => (block.type === "text" ? { ...block, text: maskText(block.text) } : block));
        return { ...entry, content };
      }
      return entry;
    });

    // Replace the contents, not the array: Pi holds its own reference to it.
    preparation.entriesToSummarize.splice(0, preparation.entriesToSummarize.length, ...masked);

    // Returned, because Pi doesn't re-read this one from `preparation`.
    return { customInstructions: maskText(preparation.customInstructions) };
  });

}
