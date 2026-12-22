/**
 * pi-sealant: a pi extension that redacts secrets from the conversation before
 * it is sent to the model. Scanning is done by betterleaks (see ./redact.ts).
 *
 * It fails closed: if a scan fails, the run is aborted and the original
 * messages are not sent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRedactor } from "./redact.ts";

/**
 * One string found in a message: its current value, and a setter that writes a
 * replacement back to where the string came from.
 */
type Task = { text: string; set: (v: string) => void };

/**
 * Collect every redactable string in a message (thinking blocks and images are
 * left untouched).
 *
 * @param msg - A message from the context. Unknown roles are ignored.
 * @param tasks - Output list, appended to. Calling a task's `set` mutates `msg`.
 */
function collect(msg: any, tasks: Task[]): void {
  // Queue o[k] if it is a string.
  const str = (o: any, k: string) => {
    if (typeof o?.[k] === "string") tasks.push({ text: o[k], set: (v) => (o[k] = v) });
  };
  // Queue the strings in an array of content blocks.
  const blocks = (arr: any) => {
    if (!Array.isArray(arr)) return;
    for (const b of arr) {
      if (b?.type === "text") str(b, "text");
      else if (b?.type === "toolCall") walk(b.arguments);
    }
  };
  // Queue every string nested anywhere inside an object or array (tool call arguments).
  const walk = (v: any) => {
    if (!v || typeof v !== "object") return;
    for (const k of Object.keys(v)) {
      if (typeof v[k] === "string") str(v, k);
      else walk(v[k]);
    }
  };

  switch (msg?.role) {
    case "user":
    case "custom":
    case "toolResult":
    case "assistant":
      if (typeof msg.content === "string") str(msg, "content");
      else blocks(msg.content);
      break;
    // These roles keep their text in dedicated fields instead of `content`.
    case "bashExecution":
      str(msg, "command");
      str(msg, "output");
      break;
    case "branchSummary":
    case "compactionSummary":
      str(msg, "summary");
      break;
  }
}

/**
 * Extension entry point: creates the redactor and registers the event handlers.
 */
export default function (pi: ExtensionAPI) {
  const redactor = createRedactor();

  // Test with a dummy string to check if betterleaks is available.
  pi.on("session_start", async (_event, ctx) => {
    try {
      await redactor.redact("sealant self-test");
      ctx.ui.setStatus("sealant", "sealant: on");
    } catch (e) {
      ctx.ui.setStatus("sealant", "sealant: BLOCKING (betterleaks unavailable)");
      ctx.ui.notify(`sealant: ${(e as Error).message}. All requests will be blocked.`, "error");
    }
  });

  // Register for "context" events: they are fired before each model call, contain
  // a deep copy of messages, and can modify them before they are sent to the model.
  pi.on("context", async (event, ctx) => {
    const tasks: Task[] = [];
    for (const m of event.messages) collect(m, tasks);

    try {
      const results = await Promise.all(tasks.map((t) => redactor.redact(t.text, ctx.signal)));
      
      // Count how many strings were changed.
      let changed = 0;
      tasks.forEach((t, i) => {
        if (results[i] !== t.text) {
          t.set(results[i]);
          changed++;
        }
      });
      ctx.ui.setStatus("sealant", changed > 0 ? `sealant: redacted ${changed} message part(s)` : "sealant: on");

      // Returning undefined leaves the context as it is.
      return changed > 0 ? { messages: event.messages } : undefined;
    } catch (e) {
      // Fail closed: stop the run and make sure nothing original can be sent.
      ctx.ui.notify(`sealant: request blocked: ${(e as Error).message}`, "error");
      ctx.abort();

      // Just in case the abort doesn't work (it should), return a single message that will be sent 
      // instead of the original messages.
      return {
        messages: [
          {
            role: "user",
            content: "[sealant: request blocked because secret scanning failed]",
            timestamp: Date.now(),
          },
        ],
      };
    }
  });
}
