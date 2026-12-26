import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

async function load() {
  const mod = await import("../src/index.ts?" + Math.random());
  const handlers: Record<string, Function> = {};
  mod.default({ on: (e: string, h: Function) => (handlers[e] = h) });
  const calls = { notify: [] as string[], levels: [] as string[], status: [] as string[], abort: 0 };
  const ctx = {
    signal: undefined,
    abort: () => calls.abort++,
    ui: {
      notify: (m: string, level: string) => {
        calls.notify.push(m);
        calls.levels.push(level);
      },
      setStatus: (_key: string, s: string) => calls.status.push(s),
    },
  };
  return { handlers, ctx, calls };
}

test("context hook redacts all message roles but leaves thinking alone", async () => {
  const { handlers, ctx } = await load();
  const messages: any[] = [
    { role: "user", content: `token ${TOKEN}`, timestamp: 1 },
    { role: "toolResult", content: [{ type: "text", text: `KEY=${TOKEN}` }], isError: false },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `think ${TOKEN}` },
        { type: "toolCall", id: "1", name: "bash", arguments: { command: `echo ${TOKEN}` } },
      ],
    },
    { role: "bashExecution", command: "env", output: TOKEN },
  ];
  const res = await handlers.context_with_system({ messages }, ctx);
  const json = JSON.stringify(res.messages);
  assert.equal(json.split(TOKEN).length - 1, 1); // only the thinking block keeps it
  assert.ok(res.messages[2].content[0].thinking.includes(TOKEN));
});

test("the full output path and error of a truncated bash execution are redacted", async () => {
  const { handlers, ctx } = await load();
  const bash = { role: "bashExecution", command: "env", output: "ok", truncated: true };
  const messages = [
    { ...bash, fullOutputPath: `/tmp/${TOKEN}.log` },
    { ...bash, fullOutputError: `cannot write ${TOKEN}` },
    { ...bash },
  ];
  const res = await handlers.context_with_system({ messages }, ctx);
  assert.deepEqual(res.messages, [
    { ...bash, fullOutputPath: "/tmp/[REDACTED].log" },
    { ...bash, fullOutputError: "cannot write [REDACTED]" },
    bash,
  ]);
});

test("context hook returns nothing when there is nothing to redact", async () => {
  const { handlers, ctx } = await load();
  const res = await handlers.context_with_system({ messages: [{ role: "user", content: "hi there" }] }, ctx);
  assert.equal(res, undefined);
});

test("context hook blocks and never forwards originals when betterleaks fails", async () => {
  const { handlers, ctx, calls } = await load();
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  const res = await handlers.context_with_system({ messages: [{ role: "user", content: `x ${TOKEN}` }] }, ctx);
  process.env.PATH = path;
  assert.equal(calls.abort, 1);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
});

test("redacts the system prompt", async () => {
  const { handlers, ctx } = await load();
  const messages = [{ role: "system", content: `a ${TOKEN}`, sections: { agents: `b ${TOKEN}`, gone: null } }];
  const res = await handlers.context_with_system({ messages }, ctx);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
});

const preparation = () => {
  const stored = { role: "user", content: `token ${TOKEN}` };
  return {
    stored,
    preparation: {
      messagesToSummarize: [stored],
      turnPrefixMessages: [{ role: "toolResult", content: [{ type: "text", text: TOKEN }] }],
      previousSummary: `earlier ${TOKEN}`,
    },
  };
};

test("compaction input is redacted without changing stored messages", async () => {
  const { handlers, ctx } = await load();
  const { stored, preparation: prep } = preparation();
  assert.equal(await handlers.session_before_compact({ preparation: prep }, ctx), undefined);
  assert.ok(!JSON.stringify(prep).includes(TOKEN));
  assert.ok(stored.content.includes(TOKEN));
});

test("compaction is cancelled if the instructions contain a secret or the scan fails", async () => {
  const { handlers, ctx } = await load();
  const event = { preparation: preparation().preparation, customInstructions: `keep ${TOKEN}` };
  assert.deepEqual(await handlers.session_before_compact(event, ctx), { cancel: true });

  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  const res = await handlers.session_before_compact(
    { preparation: { messagesToSummarize: [{ role: "user", content: "unseen" }], turnPrefixMessages: [] } },
    ctx,
  );
  process.env.PATH = path;
  assert.deepEqual(res, { cancel: true });
});

test("branch summary input is redacted in the same array, stored entries unchanged", async () => {
  const { handlers, ctx } = await load();
  const stored = [
    { type: "message", message: { role: "user", content: TOKEN } },
    { type: "custom_message", content: TOKEN },
    { type: "branch_summary", summary: TOKEN },
    { type: "compaction", summary: TOKEN },
    { type: "context_edit", replacement: { content: TOKEN } },
    { type: "context_edit", replacement: null },
  ];
  const original = JSON.stringify(stored);
  const entriesToSummarize = [...stored];
  const prep = { userWantsSummary: true, entriesToSummarize, customInstructions: `focus ${TOKEN}` };
  const res = await handlers.session_before_tree({ preparation: prep }, ctx);
  assert.deepEqual(res, { customInstructions: "focus [REDACTED]" });
  assert.ok(!JSON.stringify(entriesToSummarize).includes(TOKEN));
  assert.equal(JSON.stringify(stored), original);
});

test("branch summary is cancelled if the scan fails", async () => {
  const { handlers, ctx } = await load();
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  const entriesToSummarize = [{ type: "branch_summary", summary: "unseen" }];
  const res = await handlers.session_before_tree({ preparation: { userWantsSummary: true, entriesToSummarize } }, ctx);
  process.env.PATH = path;
  assert.deepEqual(res, { cancel: true });
});

// Only betterleaks' keyword rules catch this: it needs a key such as "api_key".
const KEYED = "9f8b3c7d2e1a4f6b" + "8c0d5e7a9b1c3d5f";

const toolCall = (args: unknown) => ({
  role: "assistant",
  content: [{ type: "toolCall", id: "1", name: "custom", arguments: args }],
});

test("tool call arguments are scanned together with their key names", async () => {
  const { handlers, ctx } = await load();
  const args = {
    api_key: KEYED,
    nested: { api_key: KEYED, region: "eu-west-1", blank: "  ", retries: 3 },
    list: { api_key: [KEYED, [KEYED], { note: KEYED }] },
  };
  const res = await handlers.context_with_system({ messages: [toolCall(args)] }, ctx);
  assert.deepEqual(res.messages[0].content[0].arguments, {
    api_key: "[REDACTED]",
    nested: { api_key: "[REDACTED]", region: "eu-west-1", blank: "  ", retries: 3 },
    // Objects inside an array use their own keys.
    list: { api_key: ["[REDACTED]", ["[REDACTED]"], { note: KEYED }] },
  });
});

test("the same value without a telling key is left alone", async () => {
  const { handlers, ctx } = await load();
  const messages = [toolCall({ note: KEYED }), toolCall([KEYED]), { role: "system", sections: { api_key: KEYED } }];
  assert.equal(await handlers.context_with_system({ messages }, ctx), undefined);
});

test("an argument is fully redacted if its key prefix does not come back unchanged", async () => {
  const { handlers, ctx } = await load();
  const res = await handlers.context_with_system({ messages: [toolCall({ [TOKEN]: "some value" })] }, ctx);
  assert.deepEqual(res.messages[0].content[0].arguments, { [TOKEN]: "[REDACTED]" });
});

const RULE = `[[rules]]
id = "internal-token"
regex = '''internal-[0-9]{8}'''
`;

// Run `fn` with BETTERLEAKS_CONFIG pointing to a file with this content, or
// unset if there is none.
async function withConfig(toml: string | undefined, fn: () => Promise<void>) {
  const saved = process.env.BETTERLEAKS_CONFIG;
  const dir = await mkdtemp(join(tmpdir(), "sealant-"));
  try {
    delete process.env.BETTERLEAKS_CONFIG;
    if (toml !== undefined) {
      const file = join(dir, "config.toml");
      await writeFile(file, toml);
      process.env.BETTERLEAKS_CONFIG = file;
    }
    await fn();
  } finally {
    if (saved === undefined) delete process.env.BETTERLEAKS_CONFIG;
    else process.env.BETTERLEAKS_CONFIG = saved;
    await rm(dir, { recursive: true, force: true });
  }
}

test("warns, without blocking, when the config drops the default rules", async () => {
  await withConfig(RULE, async () => {
    const { handlers, ctx, calls } = await load();
    await handlers.session_start({}, ctx);
    assert.deepEqual(calls.levels, ["warning"]);
    assert.ok(!calls.notify[0].includes(TOKEN));
    assert.equal(calls.status.at(-1), "sealant: on (sample secret not redacted)");

    await handlers.context_with_system({ messages: [{ role: "user", content: "hi" }] }, ctx);
    assert.equal(calls.status.at(-1), "sealant: on (sample secret not redacted)");

    const res = await handlers.context_with_system({ messages: [{ role: "user", content: "internal-12345678" }] }, ctx);
    assert.equal(res.messages[0].content, "[REDACTED]");
    assert.equal(calls.status.at(-1), "sealant: redacted 1 message part(s) (sample secret not redacted)");
    assert.equal(calls.notify.length, 1);
    assert.equal(calls.abort, 0);
  });
});

test("no warning when the default rules are in use", async () => {
  for (const toml of [`[extend]\nuseDefault = true\n\n${RULE}`, undefined]) {
    await withConfig(toml, async () => {
      const { handlers, ctx, calls } = await load();
      await handlers.session_start({}, ctx);
      assert.deepEqual(calls.notify, []);
      assert.deepEqual(calls.status, ["sealant: on"]);
    });
  }
});

test("a smoke test that could not run stays in the status after requests succeed again", async () => {
  const { handlers, ctx, calls } = await load();
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await handlers.session_start({}, ctx);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(calls.levels, ["error"]);
  assert.equal(calls.status.at(-1), "sealant: BLOCKING (betterleaks unavailable)");

  await handlers.context_with_system({ messages: [{ role: "user", content: "hi" }] }, ctx);
  assert.equal(calls.status.at(-1), "sealant: on (smoke test failed)");

  // The next session runs the smoke test again.
  await handlers.session_start({}, ctx);
  assert.equal(calls.status.at(-1), "sealant: on");
});

test("the smoke test does not pass if the token is lost without being redacted", async () => {
  const path = process.env.PATH;
  const dir = await mkdtemp(join(tmpdir(), "sealant-"));
  try {
    await writeFile(join(dir, "betterleaks"), "#!/bin/sh\ncat >/dev/null\necho garbled\n", { mode: 0o755 });
    process.env.PATH = `${dir}:${path}`;
    const { handlers, ctx, calls } = await load();
    await handlers.session_start({}, ctx);
    assert.deepEqual(calls.levels, ["warning"]);
    assert.equal(calls.status.at(-1), "sealant: on (sample secret not redacted)");
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});

// Run `fn` with a stand-in betterleaks that is slow enough for "scanning…" to
// show, then echoes its input or fails.
async function withSlowScanner(end: "cat" | "exit 1", fn: () => Promise<void>) {
  const path = process.env.PATH;
  const dir = await mkdtemp(join(tmpdir(), "sealant-"));
  try {
    const bin = join(dir, "betterleaks");
    await writeFile(bin, `#!/bin/sh\nsleep 0.5\n${end}\n`);
    await chmod(bin, 0o755);
    process.env.PATH = `${dir}:${path}`;
    await fn();
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
}

const SCANNING = "sealant: scanning…";

test("a slow scan shows scanning, then the regular status", async () => {
  await withSlowScanner("cat", async () => {
    const { handlers, ctx, calls } = await load();
    await handlers.context_with_system({ messages: [{ role: "user", content: "slow" }] }, ctx);
    assert.deepEqual(calls.status, [SCANNING, undefined, "sealant: on"]);
  });
});

test("the previous status is restored after a slow compaction or branch summary", async () => {
  await withSlowScanner("cat", async () => {
    const { handlers, ctx, calls } = await load();
    await handlers.session_start({}, ctx);
    const status = "sealant: on (sample secret not redacted)";
    assert.deepEqual(calls.status, [status]);

    const prep = { messagesToSummarize: [{ role: "user", content: "compact me" }], turnPrefixMessages: [] };
    await handlers.session_before_compact({ preparation: prep }, ctx);
    assert.deepEqual(calls.status, [status, SCANNING, status]);

    const entriesToSummarize = [{ type: "branch_summary", summary: "summarize me" }];
    await handlers.session_before_tree({ preparation: { userWantsSummary: true, entriesToSummarize } }, ctx);
    assert.deepEqual(calls.status, [status, SCANNING, status, SCANNING, status]);
  });
});

test("a slow scan that fails still blocks and does not leave scanning in the status", async () => {
  await withSlowScanner("exit 1", async () => {
    const { handlers, ctx, calls } = await load();
    const res = await handlers.context_with_system({ messages: [{ role: "user", content: `x ${TOKEN}` }] }, ctx);
    assert.equal(calls.abort, 1);
    assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
    assert.deepEqual(calls.status, [SCANNING, undefined]);
  });
});

test("a scan served from the cache never shows scanning", async () => {
  const { handlers, ctx, calls } = await load();
  const event = () => ({ messages: [{ role: "user", content: `cached ${TOKEN}` }, { role: "user", content: " " }] });
  await handlers.context_with_system(event(), ctx);
  calls.status.length = 0;
  await handlers.context_with_system(event(), ctx);
  // Wait past the delay, to catch a timer that was not cleared.
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(calls.status, ["sealant: redacted 1 message part(s)"]);
});

test("strings in an unknown content block type are redacted", async () => {
  const { handlers, ctx } = await load();
  const block = { type: "document", text: `x ${TOKEN}`, nested: { note: TOKEN } };
  const res = await handlers.context_with_system({ messages: [{ role: "user", content: [null, block] }] }, ctx);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
});

test("a cancelled scan blocks without an error notification", async () => {
  const { handlers, ctx, calls } = await load();
  const signal = AbortSignal.abort();
  const messages = [{ role: "user", content: `cancelled ${TOKEN}` }];
  const res = await handlers.context_with_system({ messages }, { ...ctx, signal });
  assert.equal(calls.abort, 1);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));

  const compaction = { preparation: preparation().preparation, signal };
  assert.deepEqual(await handlers.session_before_compact(compaction, ctx), { cancel: true });

  const entriesToSummarize = [{ type: "branch_summary", summary: `cancelled ${TOKEN}` }];
  const tree = { preparation: { userWantsSummary: true, entriesToSummarize }, signal };
  assert.deepEqual(await handlers.session_before_tree(tree, ctx), { cancel: true });
  assert.deepEqual(calls.notify, []);
});

test("a failed scan still notifies when ctx.abort() aborts the signal", async () => {
  const { handlers, ctx, calls } = await load();
  const controller = new AbortController();
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  await handlers.context_with_system(
    { messages: [{ role: "user", content: "unscanned" }] },
    { ...ctx, signal: controller.signal, abort: () => controller.abort() },
  );
  process.env.PATH = path;
  assert.equal(calls.notify.length, 1);
});

test("a lone surrogate is not counted as a redaction", async () => {
  const { handlers, ctx, calls } = await load();
  const clean = { messages: [{ role: "user", content: "cut \ud83d end" }] };
  assert.equal(await handlers.context_with_system(clean, ctx), undefined);
  assert.equal(calls.status.at(-1), "sealant: on");

  const messages = [{ role: "user", content: `cut \ud83d end ${TOKEN}` }];
  const res = await handlers.context_with_system({ messages }, ctx);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
  assert.equal(calls.status.at(-1), "sealant: redacted 1 message part(s)");
});

test("unrecognized roles and block types are scanned, with one warning each", async () => {
  const { handlers, ctx, calls } = await load();
  const event = () => ({
    messages: [
      { role: "futureRole", payload: { api_key: KEYED } },
      { role: "user", content: [{ type: "futureBlock", note: "clean" }] },
    ],
  });
  const res = await handlers.context_with_system(event(), ctx);
  assert.deepEqual(res.messages[0], { role: "futureRole", payload: { api_key: "[REDACTED]" } });
  await handlers.context_with_system(event(), ctx);
  assert.deepEqual(calls.levels, ["warning", "warning"]);
  assert.match(calls.notify[0], /message role "futureRole"/);
  assert.match(calls.notify[1], /content block type "futureBlock"/);
  assert.ok(!calls.notify.join().includes(KEYED));
});

test("unrecognized session entry types are scanned and warned about", async () => {
  const { handlers, ctx, calls } = await load();
  const entriesToSummarize = [{ type: "future_entry", api_key: KEYED }];
  await handlers.session_before_tree({ preparation: { userWantsSummary: true, entriesToSummarize } }, ctx);
  assert.deepEqual(entriesToSummarize, [{ type: "future_entry", api_key: "[REDACTED]" }]);
  assert.match(calls.notify[0], /session entry type "future_entry"/);
});

test("unrecognized roles in compaction input are warned about", async () => {
  const { handlers, ctx, calls } = await load();
  const prep = { messagesToSummarize: [{ role: "futureRole", text: TOKEN }], turnPrefixMessages: [] };
  await handlers.session_before_compact({ preparation: prep }, ctx);
  assert.ok(!JSON.stringify(prep).includes(TOKEN));
  assert.match(calls.notify[0], /message role "futureRole"/);
});
