import { test } from "node:test";
import assert from "node:assert/strict";
import extension from "../src/index.ts";

// A fake GitHub token, split so that secret scanners don't flag this file.
const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

// Register the extension with a fake Pi that only remembers the hooks.
const hooks: Record<string, any> = {};
extension({
  on: (name: string, hook: unknown) => (hooks[name] = hook),
} as any);

const ctx = { ui: { notify: () => {} } };

/** Runs one message through the context hook and returns what would be sent. */
async function redactMessage(message: object) {
  const messages = [message];
  await hooks.context_with_system({ messages }, ctx);
  return messages[0];
}

// Each message role

test("redacts a system message, including its sections and added tools", async () => {
  const result = await redactMessage({
    role: "system",
    content: `prompt ${TOKEN}`,
    sections: { agents: `section ${TOKEN}` },
    toolsAdded: [{ name: "deploy", description: `tool ${TOKEN}` }],
  });

  assert.deepEqual(result, {
    role: "system",
    content: "prompt [REDACTED]",
    sections: { agents: "section [REDACTED]" },
    toolsAdded: [{ name: "deploy", description: "tool [REDACTED]" }],
  });
});

test("redacts a user message with string content", async () => {
  const result = await redactMessage({
    role: "user",
    content: `token ${TOKEN}`,
  });

  assert.deepEqual(result, { role: "user", content: "token [REDACTED]" });
});

test("redacts text blocks in a user message and leaves images alone", async () => {
  const image = { type: "image", data: "abc", mimeType: "image/png" };

  const result = await redactMessage({
    role: "user",
    content: [{ type: "text", text: `token ${TOKEN}` }, image],
  });

  assert.deepEqual(result, {
    role: "user",
    content: [{ type: "text", text: "token [REDACTED]" }, image],
  });
});

test("redacts a block in a custom message", async () => {
  const result = await redactMessage({
    role: "custom",
    customType: "note",
    content: [{ type: "text", text: `token ${TOKEN}` }],
  });

  assert.deepEqual(result, {
    role: "custom",
    customType: "note",
    content: [{ type: "text", text: "token [REDACTED]" }],
  });
});

test("redacts a tool result", async () => {
  const result = await redactMessage({
    role: "toolResult",
    toolName: "read",
    content: [{ type: "text", text: `KEY=${TOKEN}` }],
  });

  assert.deepEqual(result, {
    role: "toolResult",
    toolName: "read",
    content: [{ type: "text", text: "KEY=[REDACTED]" }],
  });
});

test("redacts text, thinking and tool call blocks in an assistant message", async () => {
  const result = await redactMessage({
    role: "assistant",
    content: [
      { type: "text", text: `text ${TOKEN}` },
      { type: "thinking", thinking: `thought ${TOKEN}` },
      { type: "toolCall", name: "bash", arguments: { command: `echo ${TOKEN}` } },
    ],
  });

  assert.deepEqual(result, {
    role: "assistant",
    content: [
      { type: "text", text: "text [REDACTED]" },
      { type: "thinking", thinking: "thought [REDACTED]" },
      { type: "toolCall", name: "bash", arguments: { command: "echo [REDACTED]" } },
    ],
  });
});

test("redacts deeply nested tool call arguments and keeps other values", async () => {
  const result = await redactMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        name: "deploy",
        arguments: { env: [{ value: TOKEN }], retries: 3, force: true, tag: null },
      },
    ],
  });

  assert.deepEqual(result, {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        name: "deploy",
        arguments: { env: [{ value: "[REDACTED]" }], retries: 3, force: true, tag: null },
      },
    ],
  });
});

test("redacts the command and output of a bash execution", async () => {
  const result = await redactMessage({
    role: "bashExecution",
    command: `echo ${TOKEN}`,
    output: `${TOKEN}\n`,
  });

  assert.deepEqual(result, {
    role: "bashExecution",
    command: "echo [REDACTED]",
    output: "[REDACTED]\n",
  });
});

test("redacts branch and compaction summaries", async () => {
  for (const role of ["branchSummary", "compactionSummary"]) {
    const result = await redactMessage({ role, summary: `saw ${TOKEN}` });

    assert.deepEqual(result, { role, summary: "saw [REDACTED]" });
  }
});

test("does not change the original message", async () => {
  const original = { role: "user", content: `token ${TOKEN}` };

  await redactMessage(original);

  assert.equal(original.content, `token ${TOKEN}`);
});

// Compaction

test("redacts everything that goes into compaction", async () => {
  const preparation = {
    messagesToSummarize: [{ role: "user", content: `old ${TOKEN}` }],
    turnPrefixMessages: [{ role: "user", content: `recent ${TOKEN}` }],
    previousSummary: `summary ${TOKEN}`,
  };

  const result = await hooks.session_before_compact({ preparation }, ctx);

  assert.equal(result, undefined); // Compaction goes ahead.
  assert.deepEqual(preparation, {
    messagesToSummarize: [{ role: "user", content: "old [REDACTED]" }],
    turnPrefixMessages: [{ role: "user", content: "recent [REDACTED]" }],
    previousSummary: "summary [REDACTED]",
  });
});

test("cancels compaction if the custom instructions contain a secret", async () => {
  const event = {
    preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
    customInstructions: `remember ${TOKEN}`,
  };

  const result = await hooks.session_before_compact(event, ctx);

  assert.deepEqual(result, { cancel: true });
});

// Branch summary (/tree)

test("redacts every kind of entry that goes into a branch summary", async () => {
  const preparation = {
    entriesToSummarize: [
      { type: "message", message: { role: "user", content: `a ${TOKEN}` } },
      { type: "custom_message", content: `b ${TOKEN}` },
      { type: "branch_summary", summary: `c ${TOKEN}` },
      { type: "compaction", summary: `d ${TOKEN}` },
    ],
    customInstructions: `focus on ${TOKEN}`,
  };

  const result = await hooks.session_before_tree({ preparation }, ctx);

  assert.deepEqual(result, { customInstructions: "focus on [REDACTED]" });
  assert.deepEqual(preparation.entriesToSummarize, [
    { type: "message", message: { role: "user", content: "a [REDACTED]" } },
    { type: "custom_message", content: "b [REDACTED]" },
    { type: "branch_summary", summary: "c [REDACTED]" },
    { type: "compaction", summary: "d [REDACTED]" },
  ]);
});
