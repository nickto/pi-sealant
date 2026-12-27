/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Each hook below converts what
 * Pi is about to send to strings, redacts them, and puts them back.
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent. Pi catches errors thrown by a
 * hook and carries on, so `failClosed` catches them and cancels instead.
 *
 * TODO:
 * - Handle unhandled message roles properly instead of only throwing, e.g.
 *   warn the user that Pi has changed its internals.
 */
import type {
  AgentMessage,
  CustomAgentMessages,
} from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  Message,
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
import {
  redact,
  REPLACEMENT,
  isBetterleaksAvailable,
  isRedactionWorking,
} from "./betterleaks.ts";

/**
 * One element of a message's content array. Pi has this union, but doesn't
 * export it: see `Content` in `@earendil-works/pi-ai`, `src/utils/text.ts`.
 */
type Block = Exclude<Message["content"], string>[number];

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
    ...(message.sections && { sections: redactNested(message.sections) }),
    ...(message.toolsAdded && {
      toolsAdded: redactNested(message.toolsAdded),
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
    command: redactString(message.command),
    output: redactString(message.output),
  };
}

/** Branch and compaction summaries both keep their text in `summary`. */
function redactSummaryMessage(
  message: CustomAgentMessages["branchSummary" | "compactionSummary"],
): CustomAgentMessages["branchSummary" | "compactionSummary"] {
  return { ...message, summary: redactString(message.summary) };
}

function redactContent<T extends Block>(content: string | T[]): string | T[] {
  return typeof content === "string"
    ? redactString(content)
    : content.map(redactBlock);
}

/** Images pass through unchanged. */
function redactBlock<T extends Block>(block: T): T {
  switch (block.type) {
    case "text":
      return { ...block, text: redactString(block.text) };
    case "thinking":
      return { ...block, thinking: redactString(block.thinking) };
    case "toolCall":
      return { ...block, arguments: redactNested(block.arguments) };
    default:
      return block;
  }
}

/** Redacts every string value in a nested structure. Keys are left as they are. */
function redactNested<T>(value: T): T {
  if (typeof value === "string") return redactString(value) as T;
  if (Array.isArray(value)) return value.map(redactNested) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactNested(item)]),
    ) as T;
  }
  return value;
}

/** Redacts a plain string. `undefined` stays `undefined`. */
function redactString<T extends string | undefined>(text: T): T {
  return (text === undefined ? text : redact(text)) as T;
}

function runStartupSmokeTest(ctx: ExtensionContext): void {
  if (!isBetterleaksAvailable()) {
    ctx.ui.notify(
      "Sealant is not working: betterleaks not found or not runnable. " +
        "Pi will be shut down immediately to prevent any leaks. " +
        "To continue, disable pi-sealant extension and relaunch.",
      "error",
    );
    ctx.ui.setStatus("sealant", undefined); // Clear
    ctx.ui.setStatus("sealant", "Sealant: ERROR");
    ctx.shutdown();
  } else if (!isRedactionWorking()) {
    // Only warn: we test just a GitHub token, and a user's config may allow
    // those on purpose.
    ctx.ui.notify(
      "Sealant is not working as expected: betterleaks runs but doesn't redact. " +
        "Check BETTERLEAKS_CONFIG.",
      "warning",
    );
    ctx.ui.setStatus(
      "sealant",
      "Sealant: does not pass smoke test, check BETTERLEAKS_CONFIG",
    );
  } else {
    ctx.ui.setStatus("sealant", "Sealant: on");
  }
}

async function sessionStartHook(
  _event: SessionStartEvent,
  ctx: ExtensionContext,
) {
  runStartupSmokeTest(ctx);
  return undefined;
}

async function contextWithSystemHook(
  event: ContextWithSystemEvent,
  ctx: ExtensionContext,
) {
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
  preparation.messagesToSummarize =
    preparation.messagesToSummarize.map(redactAgentMessage);
  preparation.turnPrefixMessages =
    preparation.turnPrefixMessages.map(redactAgentMessage);
  preparation.previousSummary = redactString(preparation.previousSummary);

  // Pi ignores edits to this one and offers no way to return a replacement.
  if (redactString(event.customInstructions) !== event.customInstructions) {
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

  const redacted = preparation.entriesToSummarize.map((entry) => {
    if (entry.type === "message") {
      return {
        ...entry,
        message: redactAgentMessage(entry.message),
      };
    }
    if (entry.type === "branch_summary" || entry.type === "compaction") {
      return { ...entry, summary: redactString(entry.summary) };
    }
    if (entry.type === "custom_message") {
      return { ...entry, content: redactContent(entry.content) };
    }
    return entry;
  });

  // Replace the contents, not the array: Pi holds its own reference to it.
  preparation.entriesToSummarize.splice(
    0,
    preparation.entriesToSummarize.length,
    ...redacted,
  );

  // Returned, because Pi doesn't re-read this one from `preparation`.
  return { customInstructions: redactString(preparation.customInstructions) };
}

/**
 * Wraps a hook so that, if it throws, the run is aborted and `onFailure` is
 * returned to Pi.
 */
function failClosed<E, R, F>(
  hook: (event: E, ctx: ExtensionContext) => Promise<R>,
  onFailure: F,
) {
  return async (event: E, ctx: ExtensionContext): Promise<R | F> => {
    try {
      return await hook(event, ctx); // Without `await`, rejections slip past.
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Sealant aborted, could not redact: ${reason}`, "error");
      ctx.ui.setStatus("sealant", "Sealant: ERROR");
      ctx.abort();
      return onFailure;
    }
  };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", sessionStartHook);
  pi.on("context_with_system", failClosed(contextWithSystemHook, undefined));
  pi.on(
    "session_before_compact",
    failClosed(sessionBeforeCompactHook, { cancel: true }),
  );
  pi.on(
    "session_before_tree",
    failClosed(sessionBeforeTreeHook, { cancel: true }),
  );
}
