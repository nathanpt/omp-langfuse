/**
 * omp-langfuse — Langfuse observability extension for OMP (oh-my-pi).
 *
 * Sends one complete Langfuse trace per OMP agent run:
 * - root agent observation for the user prompt and final assistant response
 * - one generation observation per provider request
 * - one tool observation per tool call, keyed by toolCallId
 *
 * Ported from pi-langfuse (https://github.com/gooyoung/pi-langfuse). Cost is
 * self-computed from token usage (src/pricing.ts) and is never trusted from
 * the host's zeroed `usage.cost` (OMP zeroes it for subscription/free-tier
 * models).
 */

import { basename } from "node:path";
// ExtensionAPI is NOT exported from the package root (wildcard re-export
// collision); import from the deep subpath.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

import { state, resetRunState, runWithSession, setCurrentSession, getSessionRunState } from "./src/state.js";
import { resolveSessionScope } from "./src/subagent.js";
import { ensureConfig, promptForConfig, loadConfig } from "./src/config.js";
import { flushRuntimeTracers, shutdownRuntime } from "./src/langfuse.js";
import {
  handleLangfusePrivacyCommand,
  handleLangfuseStatusCommand,
  handleLangfuseTestCommand,
} from "./src/commands.js";
import { getMessageFromEvent, extractAssistantOutput, getCapturePolicy, readSessionFile, readRawSessionId } from "./src/utils.js";
import { applyCapturePolicy } from "./src/capture-policy.js";
import { startAgentRun, finishAgentRun } from "./src/handlers/agent.js";
import { startTurnObservation, finishTurnObservation } from "./src/handlers/turn.js";
import {
  startGeneration,
  updateGenerationMetadata,
  finishGenerationFromMessage,
  createFallbackGenerationFromTurn,
  recordTTFT,
} from "./src/handlers/generation.js";
import {
  startToolObservation,
  finishToolObservation,
  closeDanglingObservations,
} from "./src/handlers/tool.js";
import { reconcileAdvisorUsage } from "./src/handlers/advisor.js";

// ============================================
// Extension
// ============================================

export default async function (pi: ExtensionAPI) {
  if (!state.config) {
    state.config = loadConfig();
  }

  // Informational only. stdout belongs to whoever consumes this process's output, and
  // every `omp … --json` subcommand prints its data there: a banner written to stdout
  // corrupts machine-readable output for any tool that shells out to omp and parses it.
  // A terminal still shows the line; a pipe stays clean.
  if (process.stdout.isTTY) {
    if (state.config) {
      console.log("📊 Langfuse: Tracing enabled →", state.config.host);
    } else {
      console.log("📊 Langfuse: Waiting for first-run setup");
    }
  }

  pi.registerCommand("langfuse-setup", {
    description: "Configure Langfuse API keys for this extension",
    handler: async (_args, ctx) => {
      await promptForConfig(ctx);
    },
  });

  pi.registerCommand("langfuse-test", {
    description: "Send a test trace to Langfuse to verify configuration",
    handler: async (args, ctx) => {
      await handleLangfuseTestCommand(String(args ?? ""), ctx);
    },
  });

  pi.registerCommand("langfuse-status", {
    description: "Show Langfuse configuration and runtime status",
    handler: async (args, ctx) => {
      await handleLangfuseStatusCommand(String(args ?? ""), ctx);
    },
  });

  pi.registerCommand("langfuse-privacy", {
    description: "View or set Langfuse telemetry privacy preset",
    handler: async (args, ctx) => {
      await handleLangfusePrivacyCommand(String(args ?? ""), ctx);
    },
  });

  const getSessionId = (ctx?: any) => {
    // ctx.sessionManager.getSessionFile() returns undefined in ephemeral
    // (--no-session) mode. Fall back to an empty id; the session scope still
    // isolates state per active run.
    const sessionFile = readSessionFile(ctx);
    return sessionFile ? basename(sessionFile, ".jsonl") : undefined;
  };

  // Scope fence: resolve the Langfuse session scope for every lifecycle
  // handler (including session_start) so file-backed subagents land in their
  // own scope and in-memory subagents cannot clobber an open parent trace.
  const withSession = <T>(ctx: any, fn: () => T): T => {
    const sessionFile = readSessionFile(ctx);
    const rawSessionId = readRawSessionId(ctx);
    // Snapshot the currently active scope BEFORE entering the child scope: an
    // in-memory subagent links back to the open parent run through it.
    const activeRun = getSessionRunState();
    const decision = resolveSessionScope({
      sessionFile,
      rawSessionId,
      active: {
        ownerSessionId: activeRun.ownerSessionId,
        traceId: activeRun.agentState?.traceId,
        langfuseSessionId: state.currentSessionId,
        hasOpenRoot: Boolean(activeRun.agentState?.root),
      },
    });
    return runWithSession(decision.scopeId ?? state.currentSessionId, () => {
      const runState = getSessionRunState();
      if (rawSessionId && !runState.ownerSessionId) {
        runState.ownerSessionId = rawSessionId;
      }
      if (decision.inheritedParent) {
        // Overwrite: this scope IS the child.
        runState.inheritedParent = decision.inheritedParent;
      }
      return fn();
    });
  };

  // Capture model identity + per-token cost from ctx.model. (Breaking change #1:
  // OMP removed the `model_select` event, so the model is read from ctx.model at
  // agent start instead.)
  const captureModel = (ctx: any) => {
    // The read-only models facade (ctx.models) resolves ANY session-known model
    // id — provider/id, bare id, thinking/routing suffix — to that model,
    // including ones the session never switched to (the advisor's). Captured as
    // a narrow cost resolver so generation pricing can fetch each generation's
    // OWN catalog rate instead of only the primary's.
    const modelQuery = ctx?.models;
    if (modelQuery && typeof modelQuery.resolve === "function") {
      state.resolveModelCost = (spec: string) => {
        const cost = modelQuery.resolve(spec)?.cost;
        return cost && typeof cost === "object" ? (cost as Record<string, number>) : undefined;
      };
    }
    const model = ctx?.model;
    if (!model) {
      return;
    }
    if (model.id) {
      state.currentModel = String(model.id);
    }
    if (model.provider) {
      state.currentProvider = String(model.provider);
    }
    // ctx.model.cost is PER-TOKEN (see src/pricing.ts); resolvePrice converts it.
    if (model.cost && typeof model.cost === "object") {
      state.currentModelCost = model.cost as Record<string, number>;
    }
  };

  pi.on("session_start", async (_event: any, ctx: any) =>
    withSession(ctx, async () => {
      state.setupAttemptedThisSession = false;
      await ensureConfig(ctx);
      resetRunState();
      // Capture once per session; survives per-run resets (see state.ts).
      // Advisor transcripts live at <sessionFile minus .jsonl>/__advisor*.jsonl.
      state.sessionFilePath = readSessionFile(ctx);
    }),
  );

  pi.on("before_agent_start", async (_event: any, ctx: any) =>
    withSession(ctx, async () => {
      captureModel(ctx);
      await startAgentRun(_event, ctx);
    }),
  );

  pi.on("agent_start", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      if (!state.agentState?.root) {
        captureModel(ctx);
        await startAgentRun(event, ctx);
      }
    }),
  );

  pi.on("turn_start", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      captureModel(ctx);
      // Close advisor generations whose transcript records landed since the
      // last reconcile (advisor messages never reach message_end).
      await reconcileAdvisorUsage();
      await startTurnObservation(event);
    }),
  );

  pi.on("before_provider_request", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await startGeneration(event);
    }),
  );

  pi.on("after_provider_response", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      updateGenerationMetadata(event);
    }),
  );

  pi.on("message_update", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      recordTTFT(event);
      const message = getMessageFromEvent(event);
      if (message?.role === "assistant" && state.agentState) {
        state.agentState.latestAssistantOutput = extractAssistantOutput(message);
      }
    }),
  );

  pi.on("message_end", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await finishGenerationFromMessage(event);
    }),
  );

  pi.on("tool_execution_start", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await startToolObservation(event);
    }),
  );

  pi.on("tool_call", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await startToolObservation(event);
    }),
  );

  pi.on("tool_result", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await finishToolObservation(event);
    }),
  );

  pi.on("tool_execution_end", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      await finishToolObservation(event);
    }),
  );

  pi.on("turn_end", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      state.turnCount++;
      const message = getMessageFromEvent(event);
      if (message?.role === "assistant") {
        await createFallbackGenerationFromTurn(event, message);
        await finishGenerationFromMessage(event);
      }
      finishTurnObservation(event);
      // Periodic flush (PROGRESS 2026-08-25): long sessions batch the whole
      // run into one shutdown export, overflowing Langfuse's 4.5 MB
      // ingestion cap — the batch is dropped, token spend with it. Flush
      // both OTel layers per turn, fire-and-forget: turn_end must not wait
      // on network I/O.
      void flushRuntimeTracers();
    }),
  );

  pi.on("agent_end", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      // Most advisor drains complete before the primary run ends; flush their
      // usage into the trace before it is finalized and scored.
      await reconcileAdvisorUsage();
      await finishAgentRun(event);
      const sessionId = state.currentSessionId;
      setTimeout(() => {
        shutdownRuntime(sessionId).catch((error) => {
          console.warn("📊 Langfuse: Deferred shutdown failed", error);
        });
      }, 0);
    }),
  );

  const handleSessionInterruption = (reason: string) => {
    if (state.agentState?.root) {
      closeDanglingObservations(reason);
      state.agentState.root.update({ metadata: { completed: false, cancelled: true } }).end();
    }
    resetRunState();
  };

  // Breaking change #2: `session_before_fork` was renamed to
  // `session_before_branch` in OMP.
  pi.on("session_before_switch", async (_event: any, ctx: any) => {
    const sessionId = getSessionId(ctx);
    if (sessionId) {
      setCurrentSession(sessionId);
    }
  });

  pi.on("session_before_branch", async (_event: any, ctx: any) => {
    const sessionId = getSessionId(ctx);
    if (sessionId) {
      setCurrentSession(sessionId);
    }
  });

  pi.on("session_compact", async (event: any, ctx: any) =>
    withSession(ctx, async () => {
      if (state.agentState?.root) {
        const parent = state.agentState.activeTurn ?? state.agentState.root;
        try {
          const observation = parent.startObservation
            ? parent.startObservation(
                "session_compact",
                {
                  level: "DEFAULT",
                  statusMessage: "Context was compacted",
                  metadata: applyCapturePolicy(
                    { metadata: { ...event } },
                    getCapturePolicy(),
                  ).metadata,
                },
                { asType: "span" },
              )
            : undefined;
          observation?.end();
        } catch {
          // ignore
        }
      }
    }),
  );

  pi.on("session_shutdown", async (_event: any, ctx: any) =>
    withSession(ctx, async () => {
      handleSessionInterruption("Session shutdown before agent completed");
      await shutdownRuntime();
    }),
  );
}
