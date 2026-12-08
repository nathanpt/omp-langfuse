import test from "node:test";
import assert from "node:assert/strict";

import {
  catalogRateFor,
  computeGenerationCost,
  finishGenerationFromMessage,
  startGeneration,
} from "../src/handlers/generation.ts";
import {
  clearAllSessionStates,
  setCurrentSession,
  state,
} from "../src/state.ts";
import type { AgentState, LangfuseObservation, ObservationUpdate } from "../src/types.js";

class FakeObservation implements LangfuseObservation {
  id = "fake-observation";
  traceId = "fake-trace";
  updates: Array<ObservationUpdate | undefined> = [];
  children: FakeObservation[] = [];
  ended = false;
  name?: string;

  constructor(public body?: ObservationUpdate) {}

  update(body?: ObservationUpdate): LangfuseObservation {
    this.updates.push(body);
    return this;
  }

  end(body?: ObservationUpdate): void {
    if (body) {
      this.updates.push(body);
    }
    this.ended = true;
  }

  startObservation(_name: string, body?: ObservationUpdate): LangfuseObservation {
    const child = new FakeObservation(body);
    child.name = _name;
    this.children.push(child);
    return child;
  }
}

function makeAgentState(root: LangfuseObservation): AgentState {
  return {
    root,
    generationSeq: 0,
    activeGenerations: new Map(),
    generationOrder: [],
    activeTools: new Map(),
    providerMetadataByRequest: new Map(),
    pendingAdvisorGenerations: [],
    rolesSeen: new Set(),
    advisorTotals: { generations: 0, costUsd: 0, tokens: 0 },
  };
}

test("startGeneration includes modelParameters extracted from provider payload", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);

  await startGeneration({
    requestId: "request-1",
    payload: {
      model: "gpt-test",
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 1024,
      stop: ["\n"],
    },
  });

  assert.equal(root.children.length, 1);
  assert.deepEqual(root.children[0]?.body?.modelParameters, {
    temperature: 0.2,
    top_p: 0.9,
    max_tokens: 1024,
  });
});

test("finishGenerationFromMessage preserves modelParameters on update from event payload", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);

  await startGeneration({
    requestId: "request-1",
    payload: {
      temperature: 0.3,
      reasoning_effort: "high",
    },
  });

  await finishGenerationFromMessage({
    message: {
      role: "assistant",
      content: "done",
    },
    payload: {
      temperature: 0.3,
      reasoning_effort: "high",
    },
  });

  const child = root.children[0];
  assert.deepEqual(child?.updates.at(-1)?.modelParameters, {
    temperature: 0.3,
    reasoning_effort: "high",
  });
  assert.equal(child?.ended, true);
});


test("startGeneration tags advisor generations from the advise tool marker", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);
  state.currentModel = "claude-sonnet-4";

  await startGeneration({
    requestId: "advisor-1",
    payload: {
      model: "glm-5.2",
      tools: [{ name: "advise" }, { name: "bash" }],
    },
  });

  assert.equal(root.children.length, 1);
  const child = root.children[0] as FakeObservation;
  assert.equal(child.name, "llm-generation:advisor");
  assert.equal(child.body?.metadata?.role, "advisor");
  // The payload model wins over the primary's currentModel.
  assert.equal(child.body?.model, "glm-5.2");
  assert.deepEqual(state.agentState?.pendingAdvisorGenerations, ["advisor-1"]);
  assert.equal(state.agentState?.rolesSeen.has("advisor"), true);
});

test("primary message_end does not close an in-flight advisor generation", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);

  await startGeneration({
    requestId: "advisor-1",
    payload: { tools: [{ name: "advise" }] },
  });
  await startGeneration({
    requestId: "primary-1",
    payload: { tools: [{ name: "bash" }] },
  });

  await finishGenerationFromMessage({
    message: { role: "assistant", content: "done", model: "glm-5.2", usage: { input: 10, output: 5 } },
  });

  assert.equal(state.agentState?.activeGenerations.get("advisor-1")?.ended, false);
  assert.equal(state.agentState?.activeGenerations.get("primary-1")?.ended, true);
  assert.deepEqual(state.agentState?.pendingAdvisorGenerations, ["advisor-1"]);
});

test("primary catalog rate prices its own model; a differing model without a resolver falls to the table", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);
  // A model absent from the bundled tables, so the catalog rate is the only
  // possible registry-priced path (bundled entries shadow it).
  state.currentModel = "catalog-only-model";
  state.currentModelCost = { input: 99, output: 99 };

  await startGeneration({ requestId: "request-1", payload: { tools: [{ name: "bash" }] } });
  await finishGenerationFromMessage({
    message: { role: "assistant", content: "x", model: "claude-sonnet-4", usage: { input: 100, output: 20 } },
  });

  // Different model: the bundled claude table prices it, not the leaked 99/99 catalog rate.
  const foreign = root.children[0]?.updates.at(-1)?.costDetails;
  assert.ok(foreign);
  assert.ok(Math.abs((foreign?.total ?? 0) - (100 * 3 + 20 * 15) / 1e6) < 1e-9);

  // Same model: the catalog registry rate applies.
  await startGeneration({ requestId: "request-2", payload: { tools: [{ name: "bash" }] } });
  await finishGenerationFromMessage({
    message: { role: "assistant", content: "y", model: "catalog-only-model", usage: { input: 100, output: 20 } },
  });
  const registry = root.children[1]?.updates.at(-1)?.costDetails;
  assert.ok(registry);
  assert.ok(Math.abs((registry?.total ?? 0) - (100 * 99 + 20 * 99) / 1e6) < 1e-9);
});

test("an unknown model is never priced at the primary's rate", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  const root = new FakeObservation();
  state.agentState = makeAgentState(root);
  state.currentModel = "glm-5.2";
  state.currentModelCost = { input: 99, output: 99 };

  await startGeneration({ requestId: "request-1", payload: { tools: [{ name: "bash" }] } });
  await finishGenerationFromMessage({
    message: { role: "assistant", content: "x", model: "totally-unknown-model", usage: { input: 100, output: 20 } },
  });

  // Unmatched model: no bundled price and no registry leak — cost stays unset
  // (the warnOnceNoPrice correction path) instead of mispricing.
  assert.equal(root.children[0]?.updates.at(-1)?.costDetails, undefined);
});

test("a generation whose model differs from the primary's is priced at its own catalog rate", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  state.currentModel = "glm-5.2";
  state.currentModelCost = { input: 1.4, output: 4.4 };
  // Models facade: resolves the advisor's model (raw id, suffix included) to
  // its own base-model cost; unknown ids answer undefined.
  const resolvedSpecs: string[] = [];
  state.resolveModelCost = (spec) => {
    resolvedSpecs.push(spec);
    return spec === "sol-9-beta:high" ? { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } : undefined;
  };

  // A model absent from the bundled tables, carrying a thinking suffix like the
  // advisor overlay's `zai/glm-5.2:high`.
  const cost = computeGenerationCost(
    { role: "assistant", usage: { input: 1000, output: 500, cacheRead: 200 } },
    "sol-9-beta:high",
  );
  assert.ok(cost);
  // Its own rate (2 / 8 / 0.5), not the primary's (1.4 / 4.4 / 0).
  const expected = (1000 * 2 + 500 * 8 + 200 * 0.5) / 1e6;
  assert.ok(Math.abs(cost.total - expected) < 1e-12);
  assert.notEqual(cost.total, (1000 * 1.4 + 500 * 4.4) / 1e6);

  // The resolver is asked with the generation's raw model id — OMP's
  // resolve() is suffix-tolerant and answers with the base model.
  assert.deepEqual(resolvedSpecs, ["sol-9-beta:high"]);
});

test("a differing model is never priced at the primary's rate, even with a resolver miss", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  state.currentModel = "catalog-only-model";
  state.currentModelCost = { input: 99, output: 99 };
  state.resolveModelCost = () => undefined;

  const cost = computeGenerationCost(
    { role: "assistant", usage: { input: 1000, output: 500 } },
    "totally-unknown-model",
  );
  // No table entry and no resolved rate: cost omitted, never the primary's 99/99.
  assert.equal(cost, undefined);
});

test("config pricing override wins over a resolved catalog rate", async () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  state.currentModel = "glm-5.2";
  state.currentModelCost = { input: 1.4, output: 4.4 };
  state.resolveModelCost = () => ({ input: 2, output: 8 });
  state.config = {
    publicKey: "pk-test",
    secretKey: "sk-test",
    host: "http://localhost:3000",
    pricing: { "sol-9-beta:high": { input: 1, output: 3 } },
  } as typeof state.config;

  const cost = computeGenerationCost(
    { role: "assistant", usage: { input: 1000, output: 500 } },
    "sol-9-beta:high",
  );
  assert.ok(cost);
  assert.ok(Math.abs(cost.total - (1000 * 1 + 500 * 3) / 1e6) < 1e-12);
  state.config = null;
});

test("catalogRateFor exact-matches the primary and resolves everything else", () => {
  clearAllSessionStates();
  setCurrentSession("generation-test");

  state.currentModel = "glm-5.2";
  state.currentModelCost = { input: 1.4, output: 4.4 };
  state.resolveModelCost = (spec) => (spec === "openai/gpt-6.1-sol" ? { input: 2, output: 8 } : undefined);

  assert.equal(catalogRateFor("GLM-5.2"), state.currentModelCost);
  assert.deepEqual(catalogRateFor("openai/gpt-6.1-sol"), { input: 2, output: 8 });
  assert.equal(catalogRateFor("never-seen-model"), undefined);
  assert.equal(catalogRateFor(""), undefined);
  state.resolveModelCost = undefined;
  state.currentModelCost = undefined;
});