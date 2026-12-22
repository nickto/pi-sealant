# pi-sealant

A minimal [pi](https://github.com/earendil-works/pi) extension that scans everything sent to the LLM with
[betterleaks](https://github.com/betterleaks/betterleaks) and replaces detected secrets with `[REDACTED]`.

## Install

Requires `betterleaks` on `PATH`.

```sh
mkdir -p ~/.pi/agent/extensions && ln -s "$PWD" ~/.pi/agent/extensions/pi-sealant
# or try it once:
pi -e ./index.ts
```

## How it works

A `context` hook runs before every model request on a copy of the conversation. Text in user messages,
tool results, assistant text and tool-call arguments, bash executions and summaries is piped through
`betterleaks redact`. Nothing is cached, so the whole conversation is rescanned on every request and the delay grows with its length.
The status line shows how many message parts were redacted.

- **Fail closed:** if betterleaks is missing, times out or errors, the run is aborted and nothing is sent.
- **Stored session is untouched:** only the outgoing request is redacted.
- The replacement is a fixed `[REDACTED]`, so earlier messages stay byte-identical between turns (prompt cache friendly).

## Configuration

The extension has no settings of its own. Betterleaks reads its usual environment variables:

| Env var | Purpose |
|---|---|
| `BETTERLEAKS_CONFIG` | Path to a config file |
| `BETTERLEAKS_CONFIG_TOML` | Config file content, used if `BETTERLEAKS_CONFIG` is unset |

A custom config replaces the built-in rules. To add to them instead, include:

```toml
[extend]
useDefault = true
```

## Limits

- The system prompt and AGENTS.md are **not** scanned. Keep secrets out of them.
- Thinking blocks and images are not scanned (providers validate thinking signatures).
- Only secrets matched by betterleaks' rules are caught.
- The model can see that something was redacted.

## Tests

`npm test` (Node >= 22.6, needs `betterleaks` installed).
