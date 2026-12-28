/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Each hook below converts what
 * Pi is about to send to strings, redacts them, and puts them back.
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent. Pi catches errors thrown by a
 * hook and carries on, so `failClosed` catches them and cancels instead.
 */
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
  REPLACEMENT,
  isBetterleaksAvailable,
  isRedactionWorking,
} from "./betterleaks.ts";
import {
  addEntryStrings,
  addMessageStrings,
  redactList,
  redactString,
} from "./redaction.ts";

// Pi draws at most this long after a status change (`MAX_RENDER_INTERVAL_MS` in
// pi-tui), plus some slack.
const RENDER_WAIT_MS = 120;

const STATUS_PREFIX = "🪠 sealant:";
const STATUS_ON = `${STATUS_PREFIX} on`;

// The status to go back to after a scan.
let status: string | undefined;

// How many secrets were redacted in the last request. Not a running total: every
// request scans the whole conversation again.
let lastRedactedCount = 0;

function setStatus(ctx: ExtensionContext, text: string): void {
  status = text;
  lastRedactedCount = 0;
  showStatus(ctx);
}

function showStatus(ctx: ExtensionContext): void {
  let text = status;
  if (text && lastRedactedCount > 0) {
    const noun = lastRedactedCount === 1 ? "secret" : "secrets";
    const redacted = `${lastRedactedCount} ${noun} redacted`;
    // The count alone shows that Sealant is on.
    text =
      text === STATUS_ON
        ? `${STATUS_PREFIX} ${redacted}`
        : `${text}, ${redacted}`;
  }
  ctx.ui.setStatus("sealant", text);
}

/**
 * Shows that a scan is running, until `failClosed` restores the status. Scans
 * block Pi's UI, so this waits for the status to be drawn first.
 */
async function showScanning(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) return;
  ctx.ui.setStatus("sealant", "🪠 sealant: scanning…");
  await new Promise((resolve) => setTimeout(resolve, RENDER_WAIT_MS));
}

function runStartupSmokeTest(ctx: ExtensionContext): void {
  if (!isBetterleaksAvailable()) {
    ctx.ui.notify(
      "Sealant is not working: betterleaks not found or not runnable. " +
        "Pi will be shut down immediately to prevent any leaks. " +
        "To continue, disable pi-sealant extension and relaunch.",
      "error",
    );
    setStatus(ctx, "🪠 sealant: ERROR");
    ctx.shutdown();
  } else if (!isRedactionWorking()) {
    // Only warn: we test just a GitHub token, and a user's config may allow
    // those on purpose.
    ctx.ui.notify(
      "Sealant is not working as expected: betterleaks runs but doesn't redact. " +
        "Check BETTERLEAKS_CONFIG.",
      "warning",
    );
    setStatus(
      ctx,
      "🪠 sealant: does not pass smoke test, check BETTERLEAKS_CONFIG",
    );
  } else {
    setStatus(ctx, STATUS_ON);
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
  await showScanning(ctx);
  const { items, redactedCount } = redactList(
    event.messages,
    addMessageStrings,
  );
  lastRedactedCount = redactedCount; // Shown by `failClosed`.
  return { messages: items };
}

async function sessionBeforeCompactHook(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
) {
  // Relevant event fields:
  // - event.preparation.messagesToSummarize: history being compacted.
  // - event.preparation.turnPrefixMessages: start of a split turn.
  // - event.preparation.previousSummary: summary from the last compaction.
  // - event.customInstructions: text after /compact.
  const { preparation } = event;

  await showScanning(ctx);

  preparation.messagesToSummarize = redactList(
    preparation.messagesToSummarize,
    addMessageStrings,
  ).items;
  preparation.turnPrefixMessages = redactList(
    preparation.turnPrefixMessages,
    addMessageStrings,
  ).items;
  preparation.previousSummary = redactString(preparation.previousSummary);

  // Pi ignores edits to this one and offers no way to return a replacement.
  if (redactString(event.customInstructions) !== event.customInstructions) {
    ctx.ui.notify(
      "Compaction cancelled because secrets detected in custom instructions.",
      "warning",
    );
    return { cancel: true };
  }

  return undefined; // Pi runs its own summarizer on the edited preparation.
}

async function sessionBeforeTreeHook(
  event: SessionBeforeTreeEvent,
  ctx: ExtensionContext,
) {
  // Relevant event fields:
  // - event.preparation.userWantsSummary: whether anything goes to a model.
  // - event.preparation.entriesToSummarize: entries of the branch being left.
  // - event.preparation.customInstructions: extra summary instructions.
  const { preparation } = event;

  // Pi fires this on every navigation. Without a summary, nothing is sent.
  if (!preparation.userWantsSummary) return undefined;

  await showScanning(ctx);

  const { items: redacted } = redactList(
    preparation.entriesToSummarize,
    addEntryStrings,
  );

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
 * What to send instead of the conversation if it can't be redacted. Pi doesn't
 * check for an abort before calling the provider, so keeping the original
 * messages would rely on the provider code alone to stop them.
 */
function blockedContext(): Pick<ContextWithSystemEvent, "messages"> {
  const timestamp = Date.now();
  return {
    messages: [
      // Pi expects a system message first.
      { role: "system", content: "", timestamp },
      {
        role: "user",
        content: "[sealant: request blocked because secret scanning failed]",
        timestamp,
      },
    ],
  };
}

/**
 * Wraps a hook so that, if it throws, the run is aborted and the result of
 * `onFailure` is returned to Pi. Also restores the status after the scan.
 */
function failClosed<E, R, F>(
  hook: (event: E, ctx: ExtensionContext) => Promise<R>,
  onFailure: () => F,
) {
  return async (event: E, ctx: ExtensionContext): Promise<R | F> => {
    try {
      return await hook(event, ctx); // Without `await`, rejections slip past.
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Sealant aborted, could not redact: ${reason}`, "error");
      setStatus(ctx, "🪠 sealant: ERROR");
      ctx.abort();
      return onFailure();
    } finally {
      showStatus(ctx); // Replaces "scanning…".
    }
  };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", sessionStartHook);
  pi.on(
    "context_with_system",
    failClosed(contextWithSystemHook, blockedContext),
  );
  pi.on(
    "session_before_compact",
    failClosed(sessionBeforeCompactHook, () => ({ cancel: true })),
  );
  pi.on(
    "session_before_tree",
    failClosed(sessionBeforeTreeHook, () => ({ cancel: true })),
  );
}
