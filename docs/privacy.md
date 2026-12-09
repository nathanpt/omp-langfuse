# Privacy and redaction

What gets captured into Langfuse, and what is scrubbed regardless. See the
[README](../README.md) for install and quickstart.

## Presets

Defaults to `full-debug` when no preset is set.

| Preset | inputs | outputs | tool IO | system prompt | cwd |
| --- | --- | --- | --- | --- | --- |
| `metadata-only` | off | off | off | off | off |
| `prompts-only` | on | off | off | off | off |
| `conversations` | on | on | off | off | off |
| `full-debug` *(default)* | on | on | on | on | on |

Set via env var (`LANGFUSE_PRIVACY_PRESET=conversations`), `/langfuse-privacy`, or
`privacyPreset` in the config file. Individual flags can also be overridden with env vars, which
take precedence over the preset:

- `LANGFUSE_CAPTURE_INPUTS`
- `LANGFUSE_CAPTURE_OUTPUTS`
- `LANGFUSE_CAPTURE_TOOL_IO`
- `LANGFUSE_CAPTURE_SYSTEM_PROMPT`
- `LANGFUSE_CAPTURE_CWD`

Accepts `1/true/yes/on` and `0/false/no/off`.

## Redaction

Regardless of preset, all payloads are run through a redactor that scrubs:

- private keys (`-----BEGIN … PRIVATE KEY-----`, PGP included, also when JSON-escaped or cut by
  truncation)
- token formats: OpenAI, Anthropic, Langfuse, DeepSeek, OpenRouter, xAI, Groq, Google, GitHub,
  GitLab, npm, PyPI, Hugging Face, Stripe, Slack, SendGrid, Mailgun, Telegram, Shopify,
  DigitalOcean, Zhipu, AWS key ids, JWTs, age keys, Slack and Discord webhook URLs
- `Bearer …` and `Basic …` credentials, `scheme://user:password@host` passwords, credential query
  parameters (`?api_key=`, `?sig=`, …), `mysql -p<password>`, `--password <value>`
- credential assignments in any syntax (`API_KEY=…`, `"client_secret": "…"`, `password: …`). The
  key is judged by whole words, so counters and lookalikes (`TOKENS=`, `TOTAL_TOKENS`,
  `AUTHOR=`, `PASSES=`, `always-auth`) and type annotations (`token: string`, `api_key = None`)
  stay readable
- credential-named object fields (`authorization`, `accessToken`, `clientSecret`, `password`,
  `cookie`, …) under the same rule, so `tokenCount`, `publicKey` and `sessionId` are kept
- local absolute paths (`/home/user/…`, `/Users/…`, `C:\Users\…`) — hashed, not the raw path

## Payload limits

Strings are capped at 12 KB, tool payloads at 24 KB, nesting at depth 6, arrays at 50 items, and
objects at 80 keys.
