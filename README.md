# pi-sealant

A minimal [Pi](https://github.com/earendil-works/pi) extension that scans the
system prompt, messages and tool output with
[betterleaks](https://github.com/betterleaks/betterleaks) before they reach the
LLM and replaces detected secrets with `[REDACTED]`.

It is deliberately just a thin wrapper around betterleaks. It catches secrets
that end up in the context by accident; it will not stop a model that is trying
to get around it.

> [!WARNING]
> Work in progress: the extension is being rewritten.

## Install

Requires Pi 0.87.0 or newer, and
[betterleaks](https://github.com/betterleaks/betterleaks) on `PATH`; it is not
installed automatically.

```sh
pi install npm:pi-sealant
# or try it once:
pi -e npm:pi-sealant
```

## How it works

- **Startup** (`session_start`): checks that betterleaks runs, and shuts Pi down
  if it doesn't. Then redacts a fake GitHub token as a test, and shows a warning
  if that fails.
- **Every agent request** (`context_with_system`): redacts the system prompt and
  added tools, user and custom messages, tool results, assistant text and
  tool-call arguments, bash executions and summaries. The stored session is not
  changed.
- **Compaction** (`session_before_compact`): redacts the history and previous
  summary. Custom `/compact` instructions cannot be rewritten, so if they
  contain a secret, the compaction is cancelled with a warning.
- **`/tree` branch summaries** (`session_before_tree`): redacts the entries
  being summarized and the custom instructions. Nothing is scanned if no summary
  was requested.

If a scan fails (betterleaks is missing, errors or takes more than 10 seconds),
Sealant shows an error and aborts the run; compaction and branch summaries are
also cancelled. The unredacted text is not sent.

Secrets become `[REDACTED]`. Everything is scanned again on each request. To keep
this fast, the strings are joined with a delimiter and scanned by a single
`betterleaks` process, then split again. If they can't be split reliably (a string
already contains the delimiter, or a match spans several strings), each string is
scanned by its own process, which is much slower in long sessions.

## Configuration

The extension has no settings of its own. To configure betterleaks, point
`BETTERLEAKS_CONFIG` to a config file.

A config that defines its own rules replaces the default ones. To keep the
defaults and add to them, set `useDefault = true`:

```toml
[extend]
useDefault = true

[[rules]]
id = "internal-token"
regex = '''internal-[0-9]{8}'''
```

## Limitations

- Only secrets matched by betterleaks' rules are caught. Strings are scanned
  without their object keys, so a rule that needs a key name such as `password`
  may miss a value in tool-call arguments.
- Not scanned: images, thinking blocks, object keys, and anything another
  extension adds or changes after the scan. Thinking is left as is because
  providers may reject it if it no longer matches its signature. This means that
  a secret in thinking from before Sealant was installed, or that another
  provider saw before a switch, is sent.

### Working bypasses

A transformed secret can slip through unless betterleaks' built-in decoders
recognize the encoding. The model may then decode it on its own.

| Tested form                                                                             | Observed result |
| --------------------------------------------------------------------------------------- | --------------- |
| Reversed text (`rev`) and interleaved characters (`fold -w1`, spaces, `sed 's/./& /g'`) | Not redacted    |
| `xxd`, `hexdump -C`, and `od` (default, `-c`, `-An -tx1`)                               | Not redacted    |
| Multiline hex, including default wrapped `xxd -p`                                       | Not redacted    |
| Base64 with interior line wraps                                                         | Not redacted    |
| Base32, octal escapes, ROT13, and numeric byte representations                          | Not redacted    |
| A token split across separate scans/messages                                            | Not redacted    |
| Plaintext                                                                               | Redacted        |
| Single-line contiguous hex, including `xxd -p -c 256`                                   | Redacted        |
| Base64, including double-encoded base64                                                 | Redacted        |
| Percent-encoding and Unicode escapes                                                    | Redacted        |

This list is not exhaustive: other transformations can get through too.

These manual checks used betterleaks 2.0.3 and a dummy GitHub PAT, with Sealant
disabled and the same `betterleaks redact --whole --replacement
'[REDACTED]'` arguments as the extension.

## Development

To install from a local checkout:

```sh
pi install .
# or try it once:
pi -e ./src/index.ts
```

### Tests

`npm test` (Node >= 22.19, needs `betterleaks` installed). The encoding
observations above were manual checks and are not currently part of the
automated test suite.

`npm run typecheck` checks the types against Pi's (run `npm install` first).

CI runs `npm test` and `npm run typecheck` against Pi 0.87.0 and the latest
version.
