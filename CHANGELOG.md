# Changelog

All notable changes to **omp-langfuse** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.3] - 2026-12-10

### Fixed
- **REST-fallback traces keep their Langfuse environment and release.** The fallback ingestion path
  builds its `trace-create` and observation payloads by hand and omitted both fields, so a trace
  rescued after a failed OTel visibility check landed in `default` even when the process ran with
  `LANGFUSE_TRACING_ENVIRONMENT=scheduled`. The runtime now snapshots both variables once, passes
  them to the span processor and the fallback store, and stamps them onto fallback trace and
  observation events.

## [0.5.2] - 2026-12-08

### Fixed
- **Advisor generations are now priced from their own model's catalog rate.** Only the primary
  session model's rate was ever captured (`ctx.model.cost` at agent start), so an advisor whose
  model differs from the primary's fell through to the bundled table — and when the table has no
  entry for it (e.g. `gpt-6.1-sol`), its cost went out omitted entirely: $78.82 of advisor-path
  spend across 5 model pairs on 54,207 recorded requests priced at 0% accuracy. Every generation
  now resolves its own model's rate through OMP's read-only models facade (`ctx.models.resolve`,
  captured in `captureModel`; thinking/routing suffixes like `glm-5.2:high` resolve to the base
  model's rate), and the primary's rate can no longer appear on any other model. Precedence is
  unchanged — config override → own-model catalog rate → bundled exact → bundled family prefix —
  and the replay grader reports the advisor path before → after: 0% → 100% accuracy, $78.82 → $0.

## [0.5.1] - 2026-12-08

### Fixed
- **Cost no longer over-reports on models the OMP catalog prices cheaper than the bundled
  family estimate.** The catalog rate now wins over the bundled table (config override →
  catalog rate → bundled exact → bundled family prefix). `glm-5.3-flash` had been billed at the
  GLM-5 flagship rate — 8.8x its real price — on 34,688 recorded requests, $1,989 reported against
  $227 actual. The bundled table is now a snapshot of the catalog's first-party rates (Zhipu
  GLM, DeepSeek, Anthropic, OpenAI) and model ids are looked up without their provider path, so
  a model costs the same whichever step prices it, including on the advisor path.

## [0.5.0] - 2026-12-08

### Changed
- **The redactor catches far more secrets and damages far less trace content.** On a frozen
  snapshot of 77,886 real OMP session strings plus synthetic canaries, credential assignments
  left unredacted went from 57% (738 of 1,304) to 0.1% (1), and harmless assignments wrongly
  redacted from 7.9% (599 of 7,619) to 0.03% (2). What changed:
  - Credential keys are judged by whole words instead of substrings. Counters and lookalikes
    (`TOKENS=136`, `AUTHOR=Alice`, `PASSES=12`, `always-auth=true`) and type annotations
    (`token: string`, `api_key = None`) stay readable, while `accessToken`, `clientSecret`,
    `secretAccessKey` and `x-auth-token` are now caught.
  - Assignments are read in every syntax — `KEY=value`, `key: value`, `"key": "value"`,
    `'key' => 'value'`, `--password value` — quoted or not, keeping the key and whatever follows
    (`token=abc op=login`, `?access_token=abc&limit=10`).
  - More token formats: OpenAI legacy, DeepSeek, OpenRouter, xAI, Groq, Google, GitLab, PyPI,
    Hugging Face, Stripe restricted and webhook keys, Slack bots and webhooks, Discord webhooks,
    SendGrid, Mailgun, Telegram, Shopify, DigitalOcean, Zhipu, age and JWTs; URL passwords
    (`postgres://app:secret@host`), credential query parameters, `mysql -p<password>` and PGP
    private keys.
  - A secret cut by payload truncation is still redacted — private keys and quoted values
    included — and the `... [truncated]` marker is kept intact.

## [0.4.1] - 2026-11-18

### Changed
- **Typechecked against OMP 19.0.0.** The `@oh-my-pi/pi-coding-agent` devDependency moves from
  16.3.0 to 19.0.0 so `npm run typecheck` sees the current extension API surface. No runtime change:
  the SDK is a peer dependency imported for types only, `peerDependencies` stays `>=16.0.0`, and all
  18 lifecycle events this extension subscribes to are present in 19.0.0. The 19.0.0 breaking
  changes (`createAgentSession.cacheWarming`, `session.handoff` → `session.compact`,
  `deferHintCompression`) are entry points this extension never calls.

### Fixed
- **The shutdown flush now fits OMP's `session_shutdown` budget.** OMP gives every extension event a
  30 s handler timeout but `session_shutdown` only **2 000 ms**; exceeding it aborts the handler and
  prints `Extension error (…): handler timed out after 2000ms`. The flush was budgeted per step
  (2 000 ms each, plus a 1 500 ms trace-visibility poll), so on a normal multi-tool run it regularly
  overran: measured 392–548 ms for the OTel force flush and up to ~1.9 s in the visibility poll.
  The flush is now bounded by a single 1 700 ms deadline with per-phase caps, unconditional work
  (OTel force flush, score flush) runs before the conditional REST fallback so a slow fallback cannot
  starve the scores, and the shutdown path takes **one** visibility check instead of polling
  (measured visible 438–473 ms after the flush). Result: 1 257–1 393 ms per run, no harness timeout,
  with traces, observations, `usageDetails`/`costDetails`, tool error flags, and scores unchanged.
- **`@types/node` is now a direct devDependency.** It had only been present transitively through
  `protobufjs`, so installing the 19.0.0 SDK reshuffled the tree and `npm run typecheck` failed on
  `node:*` modules and `process` — on a tree that had been green for months.
- **Documented OMP compatibility and the deliberate `@langfuse/*` 5.9.1 lock in the README.** The
  lock pins a client older than the declared `^5.3.0` range on purpose: 5.10.x clients fail against
  older self-hosted Langfuse servers.

## [0.4.0] - 2026-09-25

### Added
- **Subagent traces are attributed, grouped, and linked to their parent session.**
  Traces from `task` and eval subagents are now named `omp-agent:<taskId>` (e.g.
  `omp-agent:AlphaLane`) instead of a bare `omp-agent`, carry `role: "subagent"`,
  `task_id`, their own `sessionId`, and `parent_session_id` / `parent_trace_id`
  metadata, and share the parent run's Langfuse `sessionId` — one session filter
  now shows the whole tree. File-backed subagents resolve the parent through the
  interactive root (the same walk OMP uses for breadcrumb resolution, so
  `--continue` stays on the real conversation); in-memory subagents link via a
  snapshot of the open parent run and run in a fenced scope that cannot end the
  parent's root observation — and after a child returns, the parent's own trace
  still completes and scores as before. Primary runs are unchanged.

## [0.3.4] - 2026-08-18

### Changed
- **Bundled DeepSeek V4 rates updated for the 2026-08-16 price increase.** DeepSeek moved
  `deepseek-v4-flash` and `deepseek-v4-pro` from flat rates to peak/off-peak tiers (peak =
  01:00–04:00 and 06:00–10:00 UTC, exactly 2× off-peak). The bundled table now carries the
  off-peak base tier — flash `0.22 / 0.66 / 0.007` and pro `0.66 / 1.98 / 0.022` per Mtok
  (input / output / cache-read). These entries also shadow the OMP model catalog until it
  catches up: pi-catalog 16.3.0 still lists the pre-increase flat rates, which under-reported
  flash by ~1.6–4.7×. For worst-case peak-hour accounting, set a per-model config override at
  2× the bundled rate.


## [0.3.3] - 2026-07-02

### Fixed
- **Documented the `bun` prerequisite for GitHub-source installs.**
  `omp install github:nathanpt/omp-langfuse#vX.Y.Z` runs a bun-based install step and fails with
  `Executable not found in $PATH: "bun"` if bun is absent. The README now documents this
  prerequisite (with the install command) and clarifies that the local-path install
  (`omp install ./dir`) symlinks and needs no bun. Found via a full plugin-path audit against
  v0.3.2, which also confirmed the installed-plugin trace tree, cost, error flagging, and scores
  are equivalent to the `omp -e` extension path.

## [0.3.2] - 2026-07-02

### Changed
- **CI housekeeping.** Bumped all GitHub Actions to Node 24 runtime (checkout /
  setup-node / upload-artifact / download-artifact), silencing the Node 20
  deprecation warning. Release notes are now extracted from the hand-written
  `docs/CHANGELOG.md` section for the tagged version instead of auto-generated.

## [0.3.1] - 2026-07-02

### Added
- **GitHub Actions CI.** Three-job workflow (`.github/workflows/ci.yml`) runs on
  PRs, master pushes, and version tags: typecheck + 44 unit tests, esbuild bundle
  with a self-contained check (fails CI if the bundle retains any non-builtin
  import), and on tags attaches the built `dist/index.js` to the GitHub Release.
  The committed bundle remains as the install-workable fallback for Git installs.

## [0.3.0] - 2026-07-02

### Added
- **Installable as an OMP plugin.** `omp install github:nathanpt/omp-langfuse#v0.3.0` now works.
The pre-built bundle (`dist/index.js`) is committed so a Git-source install loads immediately
with no toolchain on the user's machine. README install instructions updated.

### Changed
- Distribution model clarified: per the omp docs, the marketplace/install surface does not
  currently support npm sources, so omp-langfuse is distributed via Git (not npm). The package was
  already shaped correctly as a plugin (`omp.extensions` manifest + factory module) — no trace or
  handler logic changed. The `dist/` bundle is no longer gitignored.

## [0.2.0] - 2026-07-02

### Fixed
- **Latent off-by-1,000,000× bug in the registry-rate fallback.** `ctx.model.cost` comes from the
  OMP model catalog (`@oh-my-pi/pi-catalog`), whose `Model.cost` type is documented as already
  `$/Mtok` — but the resolver was multiplying it by 1,000,000. All **1,968 paid models** in the
  catalog now resolve to their accurate price at runtime via the registry path, with perfect
  id-matching and no table bloat. The bug had been masked because the bundled table caught common
  models and subscription models are zeroed in the catalog.

### Changed
- **Real Zhipu GLM-5.x API rates** (`1.4 / 4.4 / 0.26` per Mtok) replace the GLM-4.6 family estimate
  for `glm-5`, `glm-5.1`, `glm-5.2`. GLM-5.x is zeroed in the catalog (subscription billing), so
  these rates were researched from Z.ai / bigmodel.cn listings and corroborated by the catalog's own
  coreweave GLM-5.1 entry. GLM-4.6 keeps its distinct rate (`0.43 / 1.74 / 0.08`).
  - *Note:* this **raises glm-5.2 cost figures ~3×** — the previous estimate was understating.
- The bundled price table now covers only subscription/zeroed models needing externally-sourced
  rates; paid models rely on the catalog at runtime.

### Tests
- 44/44 unit tests pass (added GLM-4.6-vs-GLM-5 distinction test and a registry-no-conversion
  regression test). Live-verified on `glm-5.2` against a self-hosted Langfuse.

## [0.1.0] - 2026-07-02

First usable release. Ported from
[pi-langfuse](https://github.com/gooyoung/pi-langfuse) v1.5.6 and adapted for OMP's Bun runtime.

### Added
- **One trace per agent run**: a root **agent** observation (user prompt + final assistant response),
  one **generation** observation per provider request, and one **tool** observation per tool call.
- **Self-computed cost**: OMP's host-reported `usage.cost` is zeroed for subscription / free-tier
  models (e.g. GLM-5.2), so cost is always recomputed from token counts × a resolved per-token price
  (`src/pricing.ts`). Bundled price table + `config.pricing` overrides + family-prefix fallback.
- **Privacy presets**: `metadata-only`, `prompts-only`, `conversations`, `full-debug` (default),
  with per-field env overrides (`LANGFUSE_CAPTURE_*`).
- **Redaction**: API keys/tokens, private keys, secret-looking assignments, sensitive object fields,
  and local absolute paths are scrubbed from all payloads; payloads are size-limited.
- **Source / git metadata** on the root observation for slicing traces by project in Langfuse
  (`source_type`, `git_branch`, `git_commit`, `repo_identity`, …), with `.omp-langfuse.metadata.json`
  overrides.
- **Trace-level scores**: `tool_call_count`, `turn_count`, `total_tool_errors`,
  `tool_success_rate`, `session_had_errors`.
- **REST fallback** for self-hosted Langfuse where OTel ingestion alone does not materialize traces.
- **Slash commands**: `/langfuse-setup`, `/langfuse-status`, `/langfuse-test`, `/langfuse-privacy`.
- README, MIT LICENSE.

### Fixed
- **Tool error detection missed non-zero bash exits.** OMP reports a bash command that runs to
  completion but exits non-zero via `event.details.exitCode` while leaving `event.isError = false`.
  The tool handler now also treats a non-zero `exitCode` as an error, so failing commands are flagged
  `level=ERROR` / `isError=true` and counted toward the trace error scores.

### Tests
- 43 unit tests. Live trace audit verified generation usage/cost, tool error flagging, and all
  trace-level scores on a multi-turn, multi-tool run against `glm-5.2`.

[Unreleased]: https://github.com/nathanpt/omp-langfuse/compare/v0.5.3...HEAD
[0.5.3]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.5.3
[0.5.2]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.5.2
[0.5.1]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.5.1
[0.5.0]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.5.0
[0.4.1]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.4.1
[0.4.0]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.4.0
[0.3.4]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.3.4
[0.3.3]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.3.3
[0.3.2]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.3.2
[0.3.1]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.3.1
[0.3.0]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.3.0
[0.2.0]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.2.0
[0.1.0]: https://github.com/nathanpt/omp-langfuse/releases/tag/v0.1.0
