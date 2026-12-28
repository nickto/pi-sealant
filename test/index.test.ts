import { test } from "node:test";
import assert from "node:assert/strict";
import extension from "../src/index.ts";
import { REPLACEMENT } from "../src/betterleaks.ts";

// A fake GitHub token, split so that secret scanners don't flag this file.
const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

// Register the extension with a fake Pi that only remembers the hooks.
const hooks: Record<string, any> = {};
extension({
  on: (name: string, hook: unknown) => (hooks[name] = hook),
} as any);

const ctx = { ui: { notify: () => {}, setStatus: () => {} } };

/** Runs one message through the context hook and returns what would be sent. */
async function redactMessage(message: object) {
  const result = await hooks.context_with_system({ messages: [message] }, ctx);
  return result.messages[0];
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
    content: `prompt ${REPLACEMENT}`,
    sections: { agents: `section ${REPLACEMENT}` },
    toolsAdded: [{ name: "deploy", description: `tool ${REPLACEMENT}` }],
  });
});

test("redacts a user message with string content", async () => {
  const result = await redactMessage({
    role: "user",
    content: `token ${TOKEN}`,
  });

  assert.deepEqual(result, { role: "user", content: `token ${REPLACEMENT}` });
});

test("redacts text blocks in a user message and leaves images alone", async () => {
  const image = { type: "image", data: "abc", mimeType: "image/png" };

  const result = await redactMessage({
    role: "user",
    content: [{ type: "text", text: `token ${TOKEN}` }, image],
  });

  assert.deepEqual(result, {
    role: "user",
    content: [{ type: "text", text: `token ${REPLACEMENT}` }, image],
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
    content: [{ type: "text", text: `token ${REPLACEMENT}` }],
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
    content: [{ type: "text", text: `KEY=${REPLACEMENT}` }],
  });
});

test("redacts text and tool calls in an assistant message, but not thinking", async () => {
  const result = await redactMessage({
    role: "assistant",
    content: [
      { type: "text", text: `text ${TOKEN}` },
      { type: "thinking", thinking: `thought ${TOKEN}`, thinkingSignature: "signature" },
      { type: "toolCall", name: "bash", arguments: { command: `echo ${TOKEN}` } },
    ],
  });

  assert.deepEqual(result, {
    role: "assistant",
    content: [
      { type: "text", text: `text ${REPLACEMENT}` },
      { type: "thinking", thinking: `thought ${TOKEN}`, thinkingSignature: "signature" },
      { type: "toolCall", name: "bash", arguments: { command: `echo ${REPLACEMENT}` } },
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
        arguments: { env: [{ value: REPLACEMENT }], retries: 3, force: true, tag: null },
      },
    ],
  });
});

test("redacts every string of a bash execution that reaches the prompt", async () => {
  const result = await redactMessage({
    role: "bashExecution",
    command: `echo ${TOKEN}`,
    output: `${TOKEN}\n`,
    fullOutputPath: `/tmp/${TOKEN}.log`,
    fullOutputError: `could not write ${TOKEN}`,
  });

  assert.deepEqual(result, {
    role: "bashExecution",
    command: `echo ${REPLACEMENT}`,
    output: `${REPLACEMENT}\n`,
    fullOutputPath: `/tmp/${REPLACEMENT}.log`,
    fullOutputError: `could not write ${REPLACEMENT}`,
  });
});

test("redacts branch and compaction summaries", async () => {
  for (const role of ["branchSummary", "compactionSummary"]) {
    const result = await redactMessage({ role, summary: `saw ${TOKEN}` });

    assert.deepEqual(result, { role, summary: `saw ${REPLACEMENT}` });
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
    messagesToSummarize: [{ role: "user", content: `old ${REPLACEMENT}` }],
    turnPrefixMessages: [{ role: "user", content: `recent ${REPLACEMENT}` }],
    previousSummary: `summary ${REPLACEMENT}`,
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
    userWantsSummary: true,
    entriesToSummarize: [
      { type: "message", message: { role: "user", content: `a ${TOKEN}` } },
      { type: "custom_message", content: `b ${TOKEN}` },
      { type: "branch_summary", summary: `c ${TOKEN}` },
      { type: "compaction", summary: `d ${TOKEN}` },
      { type: "context_edit", replacement: { content: `e ${TOKEN}` } },
      { type: "context_edit", replacement: null },
    ],
    customInstructions: `focus on ${TOKEN}`,
  };

  const result = await hooks.session_before_tree({ preparation }, ctx);

  assert.deepEqual(result, { customInstructions: `focus on ${REPLACEMENT}` });
  assert.deepEqual(preparation.entriesToSummarize, [
    { type: "message", message: { role: "user", content: `a ${REPLACEMENT}` } },
    { type: "custom_message", content: `b ${REPLACEMENT}` },
    { type: "branch_summary", summary: `c ${REPLACEMENT}` },
    { type: "compaction", summary: `d ${REPLACEMENT}` },
    { type: "context_edit", replacement: { content: `e ${REPLACEMENT}` } },
    { type: "context_edit", replacement: null },
  ]);
});

test("accepts entries that hold nothing to summarize", async () => {
  const types = [
    "thinking_level_change",
    "model_change",
    "usage",
    "custom",
    "label",
    "session_info",
  ];
  const preparation = {
    userWantsSummary: true,
    entriesToSummarize: types.map((type) => ({ type })),
  };

  const result = await hooks.session_before_tree({ preparation }, ctx);

  assert.deepEqual(result, { customInstructions: undefined });
  assert.deepEqual(
    preparation.entriesToSummarize,
    types.map((type) => ({ type })),
  );
});

test("skips the scan if no branch summary was requested", async () => {
  const spy = abortSpy();
  const preparation = {
    userWantsSummary: false,
    entriesToSummarize: [{ type: "message", message: unredactable }],
  };

  const result = await hooks.session_before_tree({ preparation }, spy);

  assert.equal(result, undefined); // Navigation goes ahead.
  assert.equal(spy.aborted, false);
});

// Failures

/** A ctx that records whether the hook aborted. */
function abortSpy() {
  const spy = { aborted: false, ui: ctx.ui, abort: () => {} };
  spy.abort = () => (spy.aborted = true);
  return spy;
}

// An unknown role makes redaction throw.
const unredactable = { role: "unknown" };

test("aborts the run if a message cannot be redacted", async () => {
  const spy = abortSpy();

  const messages = [{ role: "user", content: `token ${TOKEN}` }, unredactable];

  const result = await hooks.context_with_system({ messages }, spy);

  assert.equal(spy.aborted, true);
  // Only the placeholders, nothing from the original.
  const { timestamp } = result.messages[0];
  assert.equal(typeof timestamp, "number");
  assert.deepEqual(result, {
    messages: [
      { role: "system", content: "", timestamp },
      {
        role: "user",
        content: "[sealant: request blocked because secret scanning failed]",
        timestamp,
      },
    ],
  });
});

test("aborts and cancels compaction if redaction fails", async () => {
  const spy = abortSpy();
  const preparation = {
    messagesToSummarize: [unredactable],
    turnPrefixMessages: [],
  };

  const result = await hooks.session_before_compact({ preparation }, spy);

  assert.deepEqual(result, { cancel: true });
  assert.equal(spy.aborted, true);
});

test("aborts and cancels the branch summary if redaction fails", async () => {
  const spy = abortSpy();
  const preparation = {
    userWantsSummary: true,
    entriesToSummarize: [{ type: "message", message: unredactable }],
  };

  const result = await hooks.session_before_tree({ preparation }, spy);

  assert.deepEqual(result, { cancel: true });
  assert.equal(spy.aborted, true);
});

test("aborts the run on an unknown content block", async () => {
  const spy = abortSpy();
  const message = { role: "user", content: [{ type: "unknown" }] };

  await hooks.context_with_system({ messages: [message] }, spy);

  assert.equal(spy.aborted, true);
});

test("aborts and cancels the branch summary on an unknown entry", async () => {
  const spy = abortSpy();
  const preparation = {
    userWantsSummary: true,
    entriesToSummarize: [{ type: "unknown" }],
  };

  const result = await hooks.session_before_tree({ preparation }, spy);

  assert.deepEqual(result, { cancel: true });
  assert.equal(spy.aborted, true);
});

// Status

test("shows a status while scanning, then restores the previous one", async () => {
  const statuses: string[] = [];
  const ui = {
    notify: () => {},
    setStatus: (_key: string, text: string) => statuses.push(text),
  };
  const uiCtx = { hasUI: true, ui, abort: () => {} };
  await hooks.session_start({}, uiCtx);

  await hooks.context_with_system({ messages: [] }, uiCtx);
  assert.deepEqual(statuses, ["🪠 sealant: on", "🪠 sealant: scanning…", "🪠 sealant: on"]);

  statuses.length = 0;
  await hooks.context_with_system({ messages: [unredactable] }, uiCtx);
  assert.equal(statuses[0], "🪠 sealant: scanning…");
  assert.equal(statuses.at(-1), "🪠 sealant: ERROR");
});

test("shows how many secrets were redacted in the last request", async () => {
  let shown: string | undefined;
  const ui = {
    notify: () => {},
    setStatus: (_key: string, text: string) => (shown = text),
  };
  const uiCtx = { ui, abort: () => {} };
  const secret = { role: "user", content: `${REPLACEMENT} ${TOKEN} and ${TOKEN}` };
  const single = { role: "user", content: `token ${TOKEN}` };
  const harmless = { role: "user", content: `already ${REPLACEMENT}` };
  await hooks.session_start({}, uiCtx);

  // The same conversation again doesn't add up.
  for (let i = 0; i < 2; i++) {
    await hooks.context_with_system({ messages: [secret, harmless, secret] }, uiCtx);
    assert.equal(shown, "🪠 sealant: 4 secrets redacted");
  }

  await hooks.context_with_system({ messages: [single] }, uiCtx);
  assert.equal(shown, "🪠 sealant: 1 secret redacted");

  await hooks.context_with_system({ messages: [harmless] }, uiCtx);
  assert.equal(shown, "🪠 sealant: on");
});
