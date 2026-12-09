# Cost model

Cost is always self-computed. See the [README](../README.md) for install and quickstart.

## Why host cost is not trusted

OMP's host-reported `usage.cost` is computed from the model registry's rates, which are **zeroed
for subscription / free-tier models** (e.g. `glm-5.2` returns `cost.total = 0`). So omp-langfuse
never trusts host cost: cost is always recomputed from the populated token counts
(`usage.{input,output,cacheRead,cacheWrite}`) × a resolved per-token price. See
[`src/pricing.ts`](../src/pricing.ts).

## Price resolution

A per-token price is resolved per message with this precedence (first match wins):

1. **user config override** (exact model id, case-insensitive) — `config.pricing`
2. **catalog rate** (`ctx.model.cost` from `@oh-my-pi/pi-catalog`, already $/Mtok) — used directly
   with no conversion whenever it is non-zero: the catalog is re-read on every request, so it is
   the maintained source of truth. Every generation is priced from **its own model's** catalog
   rate: the session model's rate is captured at agent start, and any other model (the advisor's,
   thinking suffixes included — `glm-5.2:high` resolves to the base model's rate) is resolved
   through OMP's read-only models facade (`ctx.models.resolve`)
3. **bundled table** (exact id) — for what the catalog does not price: zeroed subscription
   models, and models the registry does not know
4. **bundled table** (longest family prefix) — an estimate for an id the table does not list
5. none → cost is omitted, and a one-time warning is emitted per model

The bundled table is a snapshot of the catalog's first-party rates (Zhipu GLM, DeepSeek,
Anthropic, OpenAI), so a model costs the same whichever step prices it. Add a `config.pricing`
override when a provider re-prices a model the table has to cover. Rates are USD per 1,000,000
tokens.

## Overrides

```jsonc
{
  "pricing": {
    "glm-5.2":  { "input": 1.4, "output": 4.4, "cacheRead": 0.26 },
    "my-model": { "input": 1.0, "output": 3.0 }
  }
}
```

`cacheWrite` is optional and defaults to `0` (populated mainly for Anthropic). Pricing drifts over
time — for subscription models whose bundled rate falls out of date, override via `config.pricing`.

Overrides live in `~/.omp/agent/omp-langfuse/config.json`; see
[Configure](../README.md#configure) for the file shape.
