<h1 align="center">omp-langfuse</h1>

<p align="center"><strong>Every OMP agent run as one Langfuse trace</strong> — agent, turns, generations and tool calls, with the cost OMP doesn't report.</p>

<p align="center">Part of the <a href="https://github.com/nathanpt/langfuse-plugins">Langfuse plugin family</a> — one tracing plugin per coding agent, sharing one set of conventions.</p>

<p align="center">
  <a href="https://github.com/nathanpt/omp-langfuse/releases"><img src="https://img.shields.io/github/v/release/nathanpt/omp-langfuse?label=release" alt="Latest release"></a>
  <a href="https://github.com/nathanpt/omp-langfuse/actions"><img src="https://img.shields.io/github/actions/workflow/status/nathanpt/omp-langfuse/ci.yml?label=CI" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/nathanpt/omp-langfuse" alt="License"></a>
</p>

```bash
omp install github:nathanpt/omp-langfuse#v0.5.3
```

![Waterfall of one real OMP run in Langfuse: a root agent observation holding four turns, each with a priced generation and a bash tool call, one of them flagged as an error, followed by the trace scores](docs/assets/trace-waterfall.svg)

## What lands in Langfuse

One trace per run, shaped like the waterfall above:

| Observation | Type | One per | Carries |
| --- | --- | --- | --- |
| `omp-agent` | agent | agent run | Root: user prompt in, final assistant response out |
| `turn` | span | agent turn | Wraps that turn's generations and tool calls |
| `llm-generation` | generation | provider request | Token usage and self-computed cost |
| *(tool name)* | tool | tool call | `level=ERROR` / `isError=true` on failure, non-zero bash exits included |
| `session_compact` | span | context compaction | Recorded when the context window compacts |

Every trace also gets five scores — `tool_call_count`, `turn_count`, `total_tool_errors`,
`tool_success_rate`, `session_had_errors` — and repo metadata (`repo_identity`, `git_branch`,
`git_commit`, …) so runs can be sliced by project. It lands in a Langfuse environment — `default`
unless `LANGFUSE_TRACING_ENVIRONMENT` is set — and can carry `LANGFUSE_RELEASE` as its release.
[Full reference →](docs/tracing.md)

## Why it's worth installing

- **Cost OMP doesn't report.** OMP zeroes host `usage.cost` for subscription and free-tier models, so omp-langfuse never trusts it: every generation is priced from its own token counts and its own model's rate — your override first, then OMP's live catalog, then a bundled table. [How prices resolve →](docs/pricing.md)
- **Advisor calls are told apart.** Advisor requests land as `llm-generation:advisor` with `metadata.role` and their true model, priced from that model's own rate, with `advisor_*` trace scores for per-role cost.
- **Subagents stay attached.** `task` and eval subagent traces are named `omp-agent:<taskId>`, carry `parent_trace_id`, and share the parent run's Langfuse session — one session filter shows the whole tree.
- **Scheduled runs keep their own environment.** Set `LANGFUSE_TRACING_ENVIRONMENT=scheduled` in a cron/systemd unit and those traces land in a separate Langfuse environment filter — same project and keys, no plugin config. [Environments →](docs/tracing.md#environments-and-releases)
- **Secrets don't leave the machine.** Four privacy presets, and a redactor that scrubs private keys, provider API tokens, credential assignments in any syntax and local paths from every payload whatever the preset — while leaving counters like `TOTAL_TOKENS=` readable. [Presets and redaction →](docs/privacy.md)
- **Self-hosted works.** OTel ingestion, with a REST fallback for instances where OTel alone doesn't materialize traces.

## Install

GitHub-source installs run a bun-based step, so [`bun`](https://bun.sh) must be in `$PATH`:

```bash
curl -fsSL https://bun.sh/install | bash
omp install github:nathanpt/omp-langfuse#v0.5.3
```

The bundle ships prebuilt, so nothing compiles at runtime — bun is only needed for the install step.
Pin a tag from the [releases](https://github.com/nathanpt/omp-langfuse/releases) page, or drop
`#tag` to track the default branch. A local clone symlinks and needs no bun:

```bash
omp install ./omp-langfuse
```

Confirm it loaded with `omp -p '/extensions'`; uninstall with `omp remove omp-langfuse`. OMP's
install surface has no npm source, so Git is the distribution path.

## First trace

1. Start OMP. On first run the extension prompts for your Langfuse keys and writes
   `~/.omp/agent/omp-langfuse/config.json` (dir `0700`, file `0600`); `/langfuse-setup` re-runs that
   prompt. Headless? Set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL`
   instead.
2. Run anything. `📊 Langfuse: Tracing enabled → <host>` at startup means it loaded.
3. `/langfuse-test` sends a standalone trace if you want to confirm ingestion before a real run.

## Configure

Credentials resolve config file first, then environment variables. The default host is
`https://cloud.langfuse.com`; set `host` to your own instance for self-hosted Langfuse.

```jsonc
{
  "publicKey": "pk-lf-...",
  "secretKey": "sk-lf-...",
  "host": "https://cloud.langfuse.com",

  // Optional: privacy preset persisted to this file
  "privacyPreset": "full-debug",

  // Optional: per-model pricing overrides (USD per 1M tokens)
  "pricing": {
    "glm-5.2": { "input": 1.4, "output": 4.4, "cacheRead": 0.26 }
  }
}
```

## Privacy

| Preset | inputs | outputs | tool IO | system prompt | cwd |
| --- | --- | --- | --- | --- | --- |
| `metadata-only` | off | off | off | off | off |
| `prompts-only` | on | off | off | off | off |
| `conversations` | on | on | off | off | off |
| `full-debug` *(default)* | on | on | on | on | on |

Switch with `/langfuse-privacy`, `LANGFUSE_PRIVACY_PRESET`, or `privacyPreset` in the config file;
`LANGFUSE_CAPTURE_*` env vars override individual fields. Redaction runs on every payload regardless
of preset. [Details →](docs/privacy.md)

## Commands

| Command | Description |
| --- | --- |
| `/langfuse-setup` | Prompt for API keys and save them to the config file. |
| `/langfuse-status` | Show configuration source, host, masked public key, privacy preset, capture flags, pricing-override count, active-run state, and last runtime error. |
| `/langfuse-test` | Send a test trace to Langfuse to verify connectivity and ingestion. |
| `/langfuse-privacy [preset=...]` | View or set the privacy preset. |

## Troubleshooting

- **No traces:** run `/langfuse-status`, then `/langfuse-test`; for self-hosted, confirm the host is reachable and OTel ingestion is on.
- **Cost 0 or missing:** the model has no resolvable price — add a `config.pricing` entry. Host cost is always 0 for subscription models; that is exactly why cost is recomputed.
- **Tool failures not flagged:** error level comes from the tool result, not the captured IO.
- **"Waiting for first-run setup":** no config file and no `LANGFUSE_*` env vars — run `/langfuse-setup`.

[More →](docs/troubleshooting.md)

## Compatibility

- OMP `@oh-my-pi/pi-coding-agent >=16.0.0`. The SDK is types-only; the bundle ships no `@oh-my-pi` code.
- Typechecked against OMP 19.0.0; runtime-verified on 18.22.2 and 19.4.9.
- `@langfuse/*` is pinned at 5.9.1 by the lockfile on purpose: 5.10.x clients fail against older self-hosted servers.

[Details →](docs/compatibility.md)

## Development

```bash
npm install
npm run typecheck                          # tsc --noEmit against OMP types
npm test                                   # unit tests
npm run build                              # esbuild bundle -> dist/index.js (committed)
omp -e ./dist/index.js -p "your prompt"    # one-shot run without installing
```

Layout: `index.ts` (entry), `src/handlers/` (trace path), `dist/index.js` (committed bundle).
Release history: [CHANGELOG.md](./CHANGELOG.md). Ported from
[`pi-langfuse`](https://github.com/gooyoung/pi-langfuse) v1.5.6 and adapted to OMP's Bun runtime.

## License

MIT.
