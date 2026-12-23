/**
 * pi-sealant: a pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Scanning is done by
 * betterleaks (see ./redact.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type {
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createRedactor, REPLACEMENT } from "./redact.ts";

// A dummy GitHub token for the self-test, split so secret scanners don't flag it.
const TEST_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

// Show "scanning…" only for slow scans, such as when resuming a session. A normal
// turn takes tens of ms, and showing it then would make the status flicker.
const SCANNING_DELAY_MS = 200;

/**
 * One string found in a message: its current value, context that is scanned
 * along with it, and a setter that writes a replacement back to where the string
 * came from.
 */
type Task = { text: string; prefix: string; set: (v: string) => void };

// Pi's message and content types. The switches over them end in `satisfies never`,
// so that a role or block type added by pi fails the type check.
type Message = ContextWithSystemEvent["messages"][number];
type Content = Extract<Message, { content: unknown }>["content"];

// Session entries and lone strings viewed as messages: only what collect() reads.
type MessageView =
  | { role: "user" | "custom"; content: Content }
  | { role: "branchSummary" | "compactionSummary"; summary: string | undefined };

/**
 * Collect every redactable string in a message (thinking blocks and images are
 * left untouched).
 *
 * @param msg - A message from the context. Unknown roles are ignored.
 * @param tasks - Output list, appended to. Calling a task's `set` mutates `msg`.
 */
function collect(msg: Message | MessageView | null | undefined, tasks: Task[]): void {
  if (!msg) return;
  // Queue o[k] if it is a string.
  const str = <K extends string>(o: Partial<Record<K, string>>, k: K, prefix = "") => {
    if (typeof o[k] !== "string") return;
    // A lone surrogate becomes U+FFFD in the pipe, which would count as a redaction.
    tasks.push({ text: o[k].toWellFormed(), prefix: prefix.toWellFormed(), set: (v) => (o[k] = v) });
  };
  // Queue the strings in an array of content blocks.
  const blocks = (arr: Content) => {
    if (!Array.isArray(arr)) return;
    for (const b of arr) {
      switch (b?.type) {
        case "text":
          str(b, "text");
          break;
        case "toolCall":
          walk(b.arguments, true);
          break;
        case "thinking":
        case "image":
          break;
        default:
          b satisfies never;
          walk(b); // A block type added by a newer pi.
      }
    }
  };
  // Queue every string nested anywhere inside an object or array. With
  // `withKeys`, each is scanned as `key: value`, because many betterleaks rules
  // need a nearby word such as "password". Array items use the enclosing key.
  const walk = (v: unknown, withKeys = false, parent?: string) => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>; // Arrays are indexed by their keys too.
    for (const k of Object.keys(o)) {
      const key = Array.isArray(o) ? parent : k;
      if (typeof o[k] !== "string") walk(o[k], withKeys, key);
      else str(o as Record<string, string>, k, withKeys && key !== undefined ? `${key}: ` : "");
    }
  };

  switch (msg.role) {
    case "system":
      walk(msg.sections); // Named parts of the system prompt.
    // falls through
    case "user":
    case "custom":
    case "toolResult":
    case "assistant":
      // The cast only narrows `content`, which was just checked to be a string.
      if (typeof msg.content === "string") str(msg as { content: string }, "content");
      else blocks(msg.content);
      break;
    // These roles keep their text in dedicated fields instead of `content`.
    case "bashExecution": {
      // Pi includes the last two in the text when the output is truncated. The
      // type adds fullOutputError, which pi 0.87.0 does not declare.
      const bash: typeof msg & { fullOutputError?: string } = msg;
      str(bash, "command");
      str(bash, "output");
      str(bash, "fullOutputPath");
      str(bash, "fullOutputError");
      break;
    }
    case "branchSummary":
    case "compactionSummary":
      str(msg, "summary");
      break;
    default:
      msg satisfies never;
  }
}

/**
 * View a session entry as a message that collect() understands. Mutates the
 * entry, so pass a clone.
 */
function asMessage(entry: SessionEntry): Message | MessageView | null | undefined {
  switch (entry.type) {
    case "message":
      return entry.message;
    case "custom_message":
      return Object.assign(entry, { role: "custom" as const });
    case "branch_summary":
    case "compaction":
      return Object.assign(entry, { role: "branchSummary" as const });
    case "context_edit":
      return entry.replacement && Object.assign(entry.replacement, { role: "user" as const });
    // These hold nothing that is summarized.
    case "thinking_level_change":
    case "model_change":
    case "usage":
    case "custom":
    case "label":
    case "session_info":
      return;
    default:
      entry satisfies never;
  }
}

/**
 * Extension entry point: creates the redactor and registers the event handlers.
 */
export default function (pi: ExtensionAPI) {
  const redactor = createRedactor();
  // Appended to the status, so that later requests don't hide a failed self-test.
  let statusSuffix = "";
  // The last status that was set, to put back after "scanning…".
  let lastStatus: string | undefined;
  const setStatus = (ctx: ExtensionContext, status: string) => {
    lastStatus = status;
    ctx.ui.setStatus("sealant", status);
  };

  // Redact the messages in place. Returns how many strings were changed.
  const redactAll = async (
    ctx: ExtensionContext,
    messages: (Message | MessageView | null | undefined)[],
    signal?: AbortSignal,
  ) => {
    const tasks: Task[] = [];
    for (const m of messages) collect(m, tasks);
    let scanning = false;
    const timer = setTimeout(() => {
      scanning = true;
      ctx.ui.setStatus("sealant", "sealant: scanning…");
    }, SCANNING_DELAY_MS);
    let results: string[];
    try {
      // Blank values are not scanned: a prefix alone holds nothing to redact.
      const inputs = tasks.map((t) => (t.text.trim() ? t.prefix + t.text : ""));
      results = (await redactor.redactMany(inputs, signal)).map((res, i) => {
        const { text, prefix } = tasks[i];
        if (!text.trim()) return text;
        // If the prefix was altered, we cannot tell which part is the value, so
        // drop all of it rather than corrupt it or let the original through.
        return res.startsWith(prefix) ? res.slice(prefix.length) : REPLACEMENT;
      });
    } finally {
      clearTimeout(timer);
      // Also after a failed or aborted scan, so "scanning…" never gets stuck.
      if (scanning) ctx.ui.setStatus("sealant", lastStatus);
    }

    let changed = 0;
    tasks.forEach((t, i) => {
      if (results[i] !== t.text) {
        t.set(results[i]);
        changed++;
      }
    });
    return changed;
  };

  // Check that betterleaks is available and detects a dummy token: with some
  // configs it runs fine but has none of the default rules.
  pi.on("session_start", async (_event, ctx) => {
    statusSuffix = "";
    try {
      const res = await redactor.redact(`sealant self-test ${TEST_TOKEN}`);
      // Only warn, as a narrow config can be deliberate.
      if (res.includes(TEST_TOKEN)) {
        statusSuffix = " (test secret not detected)";
        ctx.ui.notify(
          "sealant: betterleaks did not detect a test GitHub token, so secrets may reach the model. " +
            "If BETTERLEAKS_CONFIG is meant to add to the default rules, set `useDefault = true` under `[extend]`.",
          "warning",
        );
      }
      setStatus(ctx, `sealant: on${statusSuffix}`);
    } catch (e) {
      setStatus(ctx, "sealant: BLOCKING (betterleaks unavailable)");
      ctx.ui.notify(`sealant: ${(e as Error).message}. All requests will be blocked.`, "error");
    }
  });

  // "context_with_system" is fired before each model call with a deep copy of the
  // system prompt and messages, which can be modified before they are sent.
  pi.on("context_with_system", async (event, ctx) => {
    try {
      const changed = await redactAll(ctx, event.messages, ctx.signal);
      const status = changed > 0 ? `sealant: redacted ${changed} message part(s)` : "sealant: on";
      setStatus(ctx, status + statusSuffix);

      // Returning undefined leaves the context as it is.
      return changed > 0 ? { messages: event.messages } : undefined;
    } catch (e) {
      // Fail closed: stop the run and make sure nothing original can be sent.
      // No error if the user cancelled.
      if (!ctx.signal?.aborted) ctx.ui.notify(`sealant: request blocked: ${(e as Error).message}`, "error");
      ctx.abort();

      // Just in case the abort doesn't work (it should), these are sent instead
      // of the original messages. Pi expects a system message first.
      const timestamp = Date.now();
      return {
        messages: [
          { role: "system", content: "", timestamp },
          { role: "user", content: "[sealant: request blocked because secret scanning failed]", timestamp },
        ],
      };
    }
  });

  // Compaction and branch summaries call the model without the hook above, so
  // their input is redacted here. Cancelling is the only way to fail closed: pi
  // ignores errors thrown by handlers.
  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const prep = event.preparation;
      // Clone, as these are the stored session messages.
      prep.messagesToSummarize = structuredClone(prep.messagesToSummarize);
      prep.turnPrefixMessages = structuredClone(prep.turnPrefixMessages);
      const previous = { role: "compactionSummary" as const, summary: prep.previousSummary };
      const instructions = { role: "compactionSummary" as const, summary: event.customInstructions };
      await redactAll(
        ctx,
        [...prep.messagesToSummarize, ...prep.turnPrefixMessages, previous, instructions],
        event.signal,
      );
      // The /compact instructions cannot be replaced.
      if (instructions.summary !== event.customInstructions) throw new Error("instructions contain a secret");
      prep.previousSummary = previous.summary;
    } catch (e) {
      // No error if the user cancelled.
      if (!event.signal?.aborted) ctx.ui.notify(`sealant: compaction blocked: ${(e as Error).message}`, "error");
      return { cancel: true };
    }
  });

  pi.on("session_before_tree", async (event, ctx) => {
    const prep = event.preparation;
    if (!prep.userWantsSummary) return;
    try {
      const entries = structuredClone(prep.entriesToSummarize);
      const instructions = { role: "compactionSummary" as const, summary: prep.customInstructions };
      await redactAll(ctx, [...entries.map(asMessage), instructions], event.signal);
      // Pi keeps a reference to this array, so replace its contents, not the array.
      prep.entriesToSummarize.splice(0, entries.length, ...entries);
      return { customInstructions: instructions.summary };
    } catch (e) {
      // No error if the user cancelled.
      if (!event.signal?.aborted) ctx.ui.notify(`sealant: branch summary blocked: ${(e as Error).message}`, "error");
      return { cancel: true };
    }
  });
}
