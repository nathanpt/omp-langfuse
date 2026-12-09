# Troubleshooting

See the [README](../README.md) for install and quickstart.

## No traces appear in Langfuse

- Run `/langfuse-status`. Check `State: configured`, the host, and `Last error`.
- Run `/langfuse-test` to verify connectivity and ingestion with a standalone test trace.
- For self-hosted: confirm `host` is reachable from the OMP process and that OTel ingestion is
  enabled. The extension falls back to REST for self-hosted instances where OTel alone does not
  materialize traces.
- Check `LANGFUSE_*` env vars aren't overriding your config file with stale keys.

## Cost shows as 0 / missing

- The model has no resolvable price (you'll see a one-time `no bundled price for model "…"`
  warning). Add an entry under `config.pricing` — see [pricing.md](./pricing.md).
- For subscription/free-tier models the host always reports `cost.total = 0` — this is expected and
  why omp-langfuse recomputes cost.

## Tool failures not marked as errors

- Confirm the privacy preset captures tool IO, or that the error surfaced through `tool_result` /
  `tool_execution_end`. Error level is derived from the tool result, not the IO payload.

## "Waiting for first-run setup"

- No config file and no `LANGFUSE_*` env vars. Run `/langfuse-setup` (UI mode) or set the env vars.

## Install fails with `Executable not found in $PATH: "bun"`

- A GitHub-source install runs a bun-based step. Install bun
  (`curl -fsSL https://bun.sh/install | bash`), or install from a local clone
  (`omp install ./omp-langfuse`), which symlinks and needs no bun.
