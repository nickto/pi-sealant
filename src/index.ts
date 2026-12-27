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
 *   sends the messages anyway, unredacts if the error came before the splice.
 * - Handle unhandled message roles properly instead of only throwing, e.g.
 *   warn the user that Pi has changed its internals.
 */
import type {
  AgentMessage,
  CustomAgentMessages,
} from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  SystemMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeTreeEvent,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Block = Exclude<
  Extract<AgentMessage, { content: unknown }>["content"],
  string
>[number];

/**
 * Redacts one message, returning a new object and leaving the original untouched.
 */
function redactAgentMessage(message: AgentMessage): AgentMessage {
  switch (message.role) {
    case "system":
      return redactSystemMessage(message);
    case "user":
      return redactUserMessage(message);
    case "custom":
      return redactCustomMessage(message);
    case "toolResult":
      return redactToolResultMessage(message);
    case "assistant":
      return redactAssistantMessage(message);
    case "bashExecution":
      return redactBashExecutionMessage(message);
    case "branchSummary":
    case "compactionSummary":
      return redactSummaryMessage(message);
    default: {
      // `never` makes typecheck fail if Pi's types gain a role not listed above.
      const unhandled: never = message;
      const { role } = unhandled as { role: string };
      throw new Error(`pi-sealant: unhandled message role "${role}"`);
    }
  }
}

function redactSystemMessage(message: SystemMessage): SystemMessage {
  return {
    ...message,
    content: redactContent(message.content),
    ...(message.sections && { sections: redactStrings(message.sections) }),
    ...(message.toolsAdded && {
      toolsAdded: redactStrings(message.toolsAdded),
    }),
  };
}

function redactUserMessage(message: UserMessage): UserMessage {
  return { ...message, content: redactContent(message.content) };
}

function redactCustomMessage(
  message: CustomAgentMessages["custom"],
): CustomAgentMessages["custom"] {
  return { ...message, content: redactContent(message.content) };
}

function redactToolResultMessage(
  message: ToolResultMessage,
): ToolResultMessage {
  return { ...message, content: message.content.map(redactBlock) };
}

function redactAssistantMessage(message: AssistantMessage): AssistantMessage {
  return { ...message, content: message.content.map(redactBlock) };
}

function redactBashExecutionMessage(
  message: CustomAgentMessages["bashExecution"],
): CustomAgentMessages["bashExecution"] {
  return {
    ...message,
    command: redactText(message.command),
    output: redactText(message.output),
  };
}

/** Branch and compaction summaries both keep their text in `summary`. */
function redactSummaryMessage(
  message: CustomAgentMessages["branchSummary" | "compactionSummary"],
): CustomAgentMessages["branchSummary" | "compactionSummary"] {
  return { ...message, summary: redactText(message.summary) };
}

function redactContent<T extends Block>(content: string | T[]): string | T[] {
  return typeof content === "string"
    ? redactText(content)
    : content.map(redactBlock);
}

/** Images pass through unchanged. */
function redactBlock<T extends Block>(block: T): T {
  switch (block.type) {
    case "text":
      return { ...block, text: redactText(block.text) };
    case "thinking":
      return { ...block, thinking: redactText(block.thinking) };
    case "toolCall":
      return { ...block, arguments: redactStrings(block.arguments) };
    default:
      return block;
  }
}

/** Redacts every string value in a nested structure. Keys are left as they are. */
function redactStrings<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map(redactStrings) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactStrings(item)]),
    ) as T;
  }
  return value;
}

/** Placeholder for plain strings. `undefined` stays `undefined`. */
function redactText<T extends string | undefined>(text: T): T {
  return text;
}

async function sessionStartHook(
  _event: SessionStartEvent,
  ctx: ExtensionContext,
) {
  ctx.ui.notify("session_start", "info");
  return undefined;
}

async function contextWithSystemHook(
  event: ContextWithSystemEvent,
  ctx: ExtensionContext,
) {
  ctx.ui.notify("context_with_system", "info");
  // ctx.ui.notify(JSON.stringify(event, null, 2), "info");

  // Relevant event fields:
  // - event.messages: system prompt and conversation.
  const { messages } = event;

  // No clone needed: Pi already passes a copy to this hook.
  const redacted = messages.map(redactAgentMessage);

  messages.splice(0, messages.length, ...redacted);
  return undefined;
}


async function sessionBeforeCompactHook(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
) {
  ctx.ui.notify("session_before_compact", "info");

  // Relevant event fields:
  // - event.preparation.messagesToSummarize: history being compacted.
  // - event.preparation.turnPrefixMessages: start of a split turn.
  // - event.preparation.previousSummary: summary from the last compaction.
  // - event.customInstructions: text after /compact.
  const { preparation } = event;

  // No clone needed: refacting returns new objects.
  preparation.messagesToSummarize = preparation.messagesToSummarize.map(
    redactAgentMessage,
  );
  preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(
    redactAgentMessage,
  );
  preparation.previousSummary = redactText(preparation.previousSummary);

  // Pi ignores edits to this one and offers no way to return a replacement.
  if (redactText(event.customInstructions) !== event.customInstructions) {
    return { cancel: true };
  }

  return undefined; // Pi runs its own summarizer on the edited preparation.
}


async function sessionBeforeTreeHook(
  event: SessionBeforeTreeEvent,
  ctx: ExtensionContext,
) {
  ctx.ui.notify("session_before_tree", "info");

  // Relevant event fields:
  // - event.preparation.entriesToSummarize: entries of the branch being left.
  // - event.preparation.customInstructions: extra summary instructions.
  const { preparation } = event;

  const redacted = preparation.entriesToSummarize.map(
    (entry) => {
      if (entry.type === "message") {
        return {
          ...entry,
          message: redactAgentMessage(entry.message),
        };
      }
      if (entry.type === "branch_summary" || entry.type === "compaction") {
        return { ...entry, summary: redactText(entry.summary) };
      }
      if (entry.type === "custom_message") {
        // The content is either a string or a list of text and image blocks.
        const content =
          typeof entry.content === "string"
            ? redactText(entry.content)
            : entry.content.map((block) =>
                block.type === "text"
                  ? { ...block, text: redactText(block.text) }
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
    ...redacted,
  );

  // Returned, because Pi doesn't re-read this one from `preparation`.
  return { customInstructions: redactText(preparation.customInstructions) };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", sessionStartHook);
  pi.on("context_with_system", contextWithSystemHook);
  pi.on("session_before_compact", sessionBeforeCompactHook);
  pi.on("session_before_tree", sessionBeforeTreeHook);
}
