import { test } from "node:test";
import assert from "node:assert/strict";

const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

async function load() {
  const mod = await import("../index.ts?" + Math.random());
  const handlers: Record<string, Function> = {};
  mod.default({ on: (e: string, h: Function) => (handlers[e] = h) });
  const calls = { notify: [] as string[], abort: 0 };
  const ctx = {
    signal: undefined,
    abort: () => calls.abort++,
    ui: { notify: (m: string) => calls.notify.push(m), setStatus() {} },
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
  const res = await handlers.context({ messages }, ctx);
  const json = JSON.stringify(res.messages);
  assert.equal(json.split(TOKEN).length - 1, 1); // only the thinking block keeps it
  assert.ok(res.messages[2].content[0].thinking.includes(TOKEN));
});

test("context hook returns nothing when there is nothing to redact", async () => {
  const { handlers, ctx } = await load();
  const res = await handlers.context({ messages: [{ role: "user", content: "hi there" }] }, ctx);
  assert.equal(res, undefined);
});

test("context hook blocks and never forwards originals when betterleaks fails", async () => {
  const { handlers, ctx, calls } = await load();
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  const res = await handlers.context({ messages: [{ role: "user", content: `x ${TOKEN}` }] }, ctx);
  process.env.PATH = path;
  assert.equal(calls.abort, 1);
  assert.ok(!JSON.stringify(res.messages).includes(TOKEN));
});
