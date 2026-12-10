# What lands in Langfuse

Reference for the trace shape omp-langfuse emits. See the [README](../README.md) for install and
quickstart.

## Observations

| Observation | Type | One per | Notes |
| --- | --- | --- | --- |
| `omp-agent` | agent | agent run | Root. Input = user prompt; output = final assistant response. Trace name is also `omp-agent`. |
| `llm-generation` | generation | provider request | Usage + self-computed cost. |
| `turn` | span | agent turn | Wraps the generations and tool calls within a turn. |
| *(tool name)* | tool | tool call | Marked `level=ERROR` / `isError=true` on failure (including non-zero bash exits). |
| `session_compact` | span | context compaction | Recorded when the context window is compacted. |

**Trace name** is `omp-agent` (also the name of the root agent observation).

## Scores

Trace-level scores, attached at `agent_end`:

- `tool_call_count`
- `turn_count`
- `total_tool_errors`
- `tool_success_rate` (0–1)
- `session_had_errors` (0/1)

Each failing tool observation also carries an observation-level `tool_is_error` score (1).

## Environments and releases

`omp-langfuse` does not choose the environment. It reads `LANGFUSE_TRACING_ENVIRONMENT` from the
OMP process when the first trace is created and passes it to the Langfuse SDK, which attaches it to
the trace and everything filed under it — observations, scores, and the session. Unset means
`default`. This is the standard Langfuse SDK variable, so set it in the job's environment — a
systemd unit, crontab entry, or wrapper — not in `~/.omp/agent/omp-langfuse/config.json`, which has
no such key:

```ini
# weekly-maintenance.service
[Service]
Environment=LANGFUSE_TRACING_ENVIRONMENT=scheduled
Environment=LANGFUSE_RELEASE=server-check-v2
ExecStart=/usr/bin/omp -p "Check the server repo against upstream; open a PR if it is behind."
```

```bash
# crontab -e — Mondays at 04:00
0 4 * * 1  cd /srv/server-repo && LANGFUSE_TRACING_ENVIRONMENT=scheduled /usr/bin/omp -p "Check this repo against upstream; open a PR if it is behind."
```

Use the absolute path to `omp` and `cd` into the repo: cron runs with a minimal `PATH` and starts in
the user's home directory. Add `LANGFUSE_RELEASE=...` before the command the same way as the systemd
unit.

The UI's environment filter and the API's `environment` field then separate scheduled runs from
interactive (`default`) ones. Valid names are lowercase letters, digits, `-`, and `_`, at most 40
characters, and must not start with `langfuse`. `LANGFUSE_RELEASE` uses the same mechanism for
workflow or prompt revisions and appears as the trace's release. Both values are carried by the
REST fallback path as well, so a trace rescued after a failed OTel visibility check keeps its
attribution.

## Subagents

Traces from `task` and eval subagents are named `omp-agent:<taskId>` (e.g. `omp-agent:AlphaLane`),
carry `role: "subagent"`, `task_id`, their own `sessionId`, and `parent_session_id` /
`parent_trace_id` metadata, and share the parent run's Langfuse `sessionId` — one session filter
shows the whole tree. Primary runs are unchanged.

## Advisor generations

The advisor's provider requests are distinguished from the primary's: observation name
`llm-generation:advisor`, `metadata.role`, and the request's true model. Usage is reconciled from
the advisor transcript, since advisor messages never reach `message_end`. Trace-level
`advisor_generation_count`, `advisor_total_tokens` and `advisor_cost_usd` scores make per-role cost
queryable with no dashboard setup. Each advisor generation is priced from its own model's catalog
rate — see [pricing.md](./pricing.md).

An advisor call still streaming at `agent_end` closes empty. That is a known, accepted gap.

## Source / git metadata

The root agent observation records repo context so you can slice traces by project in Langfuse:

- `source_type` (`git-repo` or `non-git`), `git_branch`, `git_commit`
- `git_remote_host`, `git_remote_path`, `repo_identity` (`owner/name`), `repo_owner`, `repo_name`
- `repo_root_name`

Override or add fields by dropping a `.omp-langfuse.metadata.json` file at the repo root (or any
directory up to the git root). Recognized keys: `repo_identity`, `repo_owner`, `repo_name`,
`source_type`, `service_name`, `project_slug`, `environment`, `observability_owner`.
