# AGENTS.md

Operating manual for AI coding agents (and humans) working on omp-langfuse. Read this before
making changes or cutting a release.

## Current state

- **Version:** `0.5.3` (see `package.json` and `git describe --tags`); the duplicate-score upsert
  story is still pending
- **Repo:** `git@github.com:nathanpt/omp-langfuse.git`, default branch `master`
- **Distribution:** Git-only OMP plugin (`omp install github:nathanpt/omp-langfuse#vX.Y.Z`). npm is
  not supported by omp's install surface.
- **CI:** `.github/workflows/ci.yml` — typecheck + tests + build on PRs/master; on `v*` tags it
  builds `dist/index.js`, extracts the matching `CHANGELOG.md` section, and creates the GitHub
  Release.
- **Shipped so far:** v0.1.0 (first usable), v0.2.0 (accurate cost via catalog + real GLM-5 rates),
  v0.3.0 (installable as a plugin), v0.3.1/v0.3.2 (CI), v0.3.3 (install docs), v0.3.4 (DeepSeek V4
  rates), v0.4.0 (subagent traces: named `omp-agent:<taskId>`, grouped under the parent session,
  linked via `parent_trace_id`), v0.4.1 (shutdown flush fits OMP's 2 000 ms `session_shutdown`
  handler budget), v0.5.0 (redactor rewrite: whole-word credential keys, any assignment syntax,
  more token formats, truncation-safe), v0.5.1 (catalog rate wins over the bundled price table:
  `glm-5.3-flash` was billed at 8.8x), v0.5.2 (advisor generations priced from their own model's
  catalog rate via `ctx.models.resolve`), v0.5.3 (REST fallback traces keep their Langfuse
  environment/release; scheduled-run environment docs).
- **Open (optional):** marketplace catalog repo; optional Langfuse CLI skill.

> Update this block when you tag a release.

## Quick start for a fresh session

Get to a working live probe in under two minutes.

1. **Install deps + build the bundle:**
   ```bash
   npm install && npm run build
   ```
2. **Confirm quality gates:** `npm run typecheck && npm test` (must stay clean).
3. **Live credentials live outside the repo** at `~/.omp/agent/omp-langfuse/config.json` (0600), or
   as env vars `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` / `LANGFUSE_BASE_URL`. If that file is
   absent, the extension's first-run UI prompt will create it; in headless mode set the env vars.
   Do **not** commit credentials — the repo is public.
4. **Run a one-shot trace probe** (reads creds from the config file above):
   ```bash
   omp -e ./dist/index.js -p "use bash to run: echo hi"
   ```
   You should see `📊 Langfuse: Tracing enabled → <host>` at startup.
   (Testing the *installed plugin* path instead? `omp install ./omp-langfuse` symlinks with no bun
   needed; `omp install github:nathanpt/omp-langfuse#vX.Y.Z` requires `bun` in `$PATH`.)
   **Caveat:** an installed plugin loads *in addition to* `-e` — while one is installed, `-e`
   probes emit two traces per run (the banner prints twice; that is the tell). This machine's
   installed plugin is currently a symlink to this repo, so a plain `omp -p "…"` with no `-e`
   exercises the exact same bundle, single-loaded.
5. **Default test model** is whatever OMP is configured to use (this machine: `zai/glm-5.2`).
   Its rate comes from the catalog (`ctx.model.cost`); every generation is priced from its own
   model's catalog rate (other models resolve through OMP's models facade, `ctx.models.resolve`).
   The bundled table in `src/pricing.ts` only steps in when the catalog rate is zero or absent
   (zeroed subscription models, models the registry does not know).

For a full trace audit (multi-turn, multi-tool, with an intentional failure), see **Verification**
below.

## What this is

omp-langfuse is a Langfuse observability **plugin** for [OMP](https://omp.sh) (oh-my-pi). It sends
one trace per agent run — root agent observation, one generation per provider request, one tool
observation per tool call — with **self-computed cost** (OMP zeroes host `usage.cost` for
subscription/free-tier models, so we never trust it).

Generations are role-tagged: the advisor's provider requests are distinguished from the primary's
(`llm-generation:advisor` + `metadata.role` + the request's true model; usage reconciled from the
advisor transcript since advisor messages never reach `message_end`), and trace-level
`advisor_generation_count` / `advisor_total_tokens` / `advisor_cost_usd` scores make per-role cost
queryable in Langfuse with zero dashboard setup.

Ported from [pi-langfuse](https://github.com/gooyoung/pi-langfuse) v1.5.6 and adapted for OMP's Bun
runtime. The design notes and audits live in `.docs/` (gitignored, local-only); the public docs are
`CHANGELOG.md`.

## Critical constraints (do not violate)

1. **Don't change how traces are obtained.** The lifecycle subscriptions in `index.ts`
   (`pi.on("before_provider_request", …)`, etc.) and the handler tree under `src/handlers/` are the
   proven trace path modeled on pi-langfuse. Mimic it; don't reinvent it. Any change here needs a
   live verification run against a real Langfuse (see Verification below).

2. **`dist/index.js` must be committed.** OMP's install path (`omp install github:…#tag`) clones the
   repo with no build step, so the bundle has to ship in-tree. It is **not** gitignored. If you
   change `index.ts` or anything under `src/`, rebuild and commit `dist/index.js` in the same change.

3. **Distribution is Git-only.** Per the omp docs, the marketplace/install surface does not currently
   support npm sources. Do not add npm-publish tooling; it's a dead path. Users install via
   `omp install github:nathanpt/omp-langfuse#<tag>`. **A github-source install requires `bun` in
   `$PATH`** (OMP runs a bun-based install step); the local-path install (`omp install ./dir`)
   symlinks and needs no bun. The README documents this.

4. **Cost is self-computed from token usage × a resolved price** (`src/pricing.ts`), never from host
   `usage.cost`. Price resolution precedence: config override → catalog rate (`ctx.model.cost`,
   already $/Mtok — **do not unit-convert it**, there was a historical off-by-1e6 bug here) →
   bundled exact → bundled family prefix. Every generation is priced from **its own model's**
   catalog rate: the primary's is captured from `ctx.model.cost` at agent start, and any other
   model (the advisor's, suffixes included) resolves through OMP's read-only models facade
   (`ctx.models.resolve`, stored in `state.resolveModelCost` by `captureModel`) — never another
   model's rate. The catalog must win: a stale table entry once priced
   `glm-5.3-flash` at 9x. The table mirrors the catalog's first-party rates (see
   `.docs/eval-pricing/` for the replay grader).

## Dev workflow

```bash
npm run typecheck   # tsc --noEmit against OMP types (must stay clean)
npm test            # unit tests (tsx --test)
npm run build       # esbuild bundle -> dist/index.js  (commit this on any code change)
omp -e ./dist/index.js -p "..."   # one-shot run against a live OMP
```

All three of typecheck / test / build must pass before a change is merged. CI re-runs them, but run
locally first — CI does not run a live Langfuse probe.

## Verification (for changes touching traces/pricing/handlers)

Unit tests are not enough for trace-path changes. Verify against a real Langfuse before merging:

1. Build: `npm run build`
2. Run a multi-turn, multi-tool prompt that includes an intentional tool failure (non-zero bash exit):
   `omp -e ./dist/index.js -p "…"`
3. Fetch the latest trace via the Langfuse API and confirm: generation usage + `costDetails`,
   tool `level=ERROR`/`isError=true` on the failing call, and all trace-level scores
   (`tool_call_count`, `turn_count`, `total_tool_errors`, `tool_success_rate`, `session_had_errors`).
4. For advisor-path changes, enable the advisor via a run-scoped overlay (this machine has no
   `advisor` model role by default — a bare `--advisor` spawns nothing):
   ```bash
   printf 'modelRoles:\n  advisor: zai/glm-5.2:high\nadvisor:\n  enabled: true\n' > /tmp/advisor.yml
   omp -p "use bash to run: echo hi && then run: wc -l package.json" --config /tmp/advisor.yml
   ```
   Then assert on the latest trace: ≥1 `llm-generation:advisor` with `metadata.role` and its true
   model (not the primary's), non-empty `usageDetails` + `costDetails` priced from that model's
   own catalog rate (resolved through OMP's models facade — the primary's rate must never land
   on a different model), and the three `advisor_*` scores. An advisor call still streaming at
   `agent_end` closes empty — a known accepted gap, not a regression.

### Reading traces back through the API (read this before trusting a number)

Measured against the deployment used here (Langfuse server 3.203.3, `@langfuse/*` 5.9.1). Both traps
below are properties of the server, not of this code:

- **Set an explicit `User-Agent`.** Python's default `urllib` agent is rejected by the ingress with
  **403** even with correct keys, while `curl`, `langfuse-sdk/<version>` and other explicit agents get
  **200**. Diagnosis rule: **403 with valid keys means the proxy/WAF; a credential failure is 401.**
- **`?traceId=` is honoured by observations and ignored by scores.**
  `GET /api/public/observations?traceId=…` filters correctly (`meta.totalItems` = that trace's own
  count — e.g. 7 for a 7-observation run). `GET /api/public/scores?traceId=…` returns the project's
  newest records across *all* traces (`meta.totalItems` ≈ 53,000 = project total), `limit` above 100
  is an **HTTP 400**, and `/api/public/v2/scores` returns nothing here. So on this version **the API
  cannot hand you a single trace's scores**: paging 500+ pages or filtering a capped window does not
  reach them. That gap once produced a convincing "17–18 duplicate score copies per trace" finding
  when every trace in fact had exactly six — one per name — and `sendScore` was sending each exactly
  once (verified by instrumenting it).

Practical audit procedure: use the **observations** endpoint for trace shape, cost, and tool error
flags; if scores are in question, instrument `sendScore` for the send count and read the scores in the
Langfuse UI rather than through this API. Always trust the per-record field, never the query string:

```python
tid  = traces["data"][0]["id"]
recs = scores["data"]
mine = [r for r in recs if r.get("traceId") == tid]   # correct even when the server ignores the filter
```

## Project layout

```
index.ts                  extension entry: lifecycle subscriptions + command registration
src/
  config.ts               credential loading/saving, UI setup flow
  pricing.ts              per-token price resolution + cost computation
  role.ts                 role inference: advise-tool marker, OTel hint, payload model
  handlers/{agent,turn,generation,tool,advisor}.ts   observation builders (the trace path)
  langfuse.ts             @langfuse/tracing + OTel runtime, REST fallback, score sending
  state.ts, capture-policy.ts, redaction.ts, source-metadata.ts, utils.ts, types.ts, constants.ts
  commands.ts             /langfuse-* command handlers
test/                     unit tests (npm test)
CHANGELOG.md              public changelog (single source of truth for release notes)
dist/index.js             COMMITTED bundle (what omp loads from a git-source install)
.github/workflows/ci.yml  CI: typecheck + test + build, release on tag
docs/                     public reference: tracing.md, pricing.md, privacy.md, troubleshooting.md, compatibility.md, assets/trace-waterfall.svg (README hero)
.docs/                    LOCAL-ONLY (gitignored): ROADMAP.md, DESIGN.md, audits, eval-redaction/ (redaction grader)
```

## Release workflow

This project uses **curated, intentional releases** shaped by the roadmap-story-planning skill —
each release is one coherent story, not auto-cut per commit. Do **not** introduce auto-versioning
tools (semantic-release, standard-version, Changesets); they fight the intentional-release model.

The CHANGELOG is the single source of truth for release notes: CI extracts the matching
`## [X.Y.Z]` section and promotes it to the GitHub Release body. A missing/empty section **fails
CI**.

### To cut a release (all steps are agent-executable)

Determine the next version by the story's nature: patch (fix/CI/internal), minor (new behavior,
non-breaking), or major (breaking change).

1. **Bump version** in `package.json`: `"version": "X.Y.Z"`.
2. **Add a CHANGELOG entry** in `CHANGELOG.md`:
   - New `## [X.Y.Z] - YYYY-MM-DD` section under `## [Unreleased]`, grouped by `### Added` /
     `### Changed` / `### Fixed` / `### Tests`. Write curated paragraphs, not commit-log dumps.
   - Update the compare link: change `[Unreleased]: …compare/vOLD...HEAD` to
     `…compare/vNEW...HEAD`, and add `[X.Y.Z]: https://github.com/nathanpt/omp-langfuse/releases/tag/vX.Y.Z`.
3. **Rebuild the bundle**: `npm run build`, then `git add dist/index.js` (it must match the source).
4. **Verify locally**: `npm run typecheck && npm test` (and a live Langfuse run if trace/pricing
   code changed).
5. **Commit** all of the above (`package.json`, `CHANGELOG.md`, `dist/index.js`, any source).
   Also bump the install tag in `README.md` (`omp install github:nathanpt/omp-langfuse#vX.Y.Z`) and,
   if the story warrants, the `> **Status:**` line — these drift otherwise.
6. **Tag**: `git tag -a vX.Y.Z -m "vX.Y.Z — <one-line headline>"`.
7. **Push**: `git push origin master && git push origin vX.Y.Z`.
8. **CI does the rest**: typecheck + test + build → creates the GitHub Release with your hand-written
   notes → attaches `dist/index.js`. Watch with `gh run watch` on the tag run.

Do **not** create the GitHub Release manually — CI owns release creation (it will fail to attach the
bundle if a release already exists without the asset, and the notes would diverge from the CHANGELOG).

### Release-worthiness check

Before tagging, confirm the story is release-worthy: one headline, one user-facing value prop, all
slices done and verified, out-of-scope items genuinely excluded. A coding day is defensible when the
branch tells a single story — not when it accumulates unrelated motion.

## Commit & branch conventions

- Feature/release work happens on a named branch (`release/vX.Y.Z`, `pricing/accurate-cost`,
  `ci/build-workflow`), then merged to `master` with `--no-ff`.
- Commit messages: imperative mood, body explains *why*. No Conventional Commits prefix required —
  the curated CHANGELOG carries the intent, not the commit subjects.

## Open roadmap items (optional, not urgent)

- **Marketplace catalog repo** (e.g. `nathanpt/omp-plugins`) for `name@catalog` install discovery.
  Decoupled from this repo; only worth it when there's a second plugin to list.
- **Optional Langfuse CLI skill** — decide whether to ship under OMP's `skills/` convention.
