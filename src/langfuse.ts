import type { LangfuseRuntime, LangfuseScoreClient } from "./types.js";
import { state } from "./state.js";
import { randomUUID } from "node:crypto";

let runtime: LangfuseRuntime | null = null;
let registeredContextManager: OtelContextManager | null = null;
const activeSessions = new Set<string>();
let lastRuntimeError: { scope: string; message: string; timestamp: Date } | null = null;

type FallbackObservationType = "SPAN" | "GENERATION";

interface OtelContextManager {
  enable(): OtelContextManager;
  disable(): void;
}

interface OtelContextApi {
  setGlobalContextManager(contextManager: OtelContextManager): boolean;
}

type AsyncHooksContextManagerCtor = new () => OtelContextManager;

interface RestFallbackTrace {
  id: string;
  timestamp: string;
  name: string;
  input?: unknown;
  output?: unknown;
  sessionId?: string;
  metadata?: Record<string, unknown>;
  environment?: string;
  release?: string;
}

interface RestFallbackObservation {
  id: string;
  traceId: string;
  type: FallbackObservationType;
  name: string;
  startTime: string;
  endTime?: string;
  parentObservationId?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  model?: string;
  modelParameters?: Record<string, string | number>;
  usageDetails?: Record<string, number>;
  costDetails?: Record<string, number>;
  level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
  statusMessage?: string;
  completionStartTime?: string;
}

interface RestFallbackStore {
  trace?: RestFallbackTrace;
  observations: RestFallbackObservation[];
  observationById: Map<string, RestFallbackObservation>;
  attempted: boolean;
  /** Snapshotted with the OTel span processor so both paths stamp the same attribution. */
  environment?: string;
  release?: string;
}

const OTEL_VISIBILITY_TIMEOUT_MS = 1_500;
const OTEL_VISIBILITY_POLL_INTERVAL_MS = 200;
const DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS = 2_000;

// OMP gives every extension event a 30s handler budget EXCEPT `session_shutdown`,
// which gets 2000ms (SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS). Exceeding it aborts the
// handler and prints `handler timed out after 2000ms`. The whole shutdown flush is
// therefore budgeted against one deadline below that, with per-phase caps. Measured
// on this machine: OTel force flush 392-548ms, visibility check 0-250ms.
const DEFAULT_SHUTDOWN_DEADLINE_MS = 1_700;
const SHUTDOWN_FLUSH_BUDGET_MS = 600;
// 0 = exactly one visibility check, no polling. Waiting out ingestion lag is what
// blew the shutdown budget; one look (measured 438-473ms after the flush) plus the
// REST fallback covers the case that actually needs covering.
const SHUTDOWN_VISIBILITY_CHECK_MS = 0;
const SHUTDOWN_FALLBACK_BUDGET_MS = 600;
const SHUTDOWN_SCORE_BUDGET_MS = 400;
const SHUTDOWN_CLIENT_BUDGET_MS = 120;

let shutdownStepTimeoutMs = DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS;
let shutdownDeadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS;

function nowIso() {
  return new Date().toISOString();
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function debugLog(message: string) {
  if (process.env.OMP_LANGFUSE_DEBUG === "1" || process.env.OMP_LANGFUSE_DEBUG === "true") {
    console.log(message);
  }
}

export function ensureOtelContextManager(
  contextApi: OtelContextApi,
  AsyncHooksContextManager: AsyncHooksContextManagerCtor,
): boolean {
  if (registeredContextManager) {
    return true;
  }

  const contextManager = new AsyncHooksContextManager().enable();
  if (contextApi.setGlobalContextManager(contextManager)) {
    registeredContextManager = contextManager;
    return true;
  }

  contextManager.disable();
  return false;
}

function rememberRuntimeError(scope: string, error: unknown) {
  lastRuntimeError = {
    scope,
    message: error instanceof Error ? error.message : String(error),
    timestamp: new Date(),
  };
}

export function getLastRuntimeError(): { scope: string; message: string; timestamp: Date } | null {
  return lastRuntimeError;
}

async function withTimeout<T>(
  label: string,
  operation: Promise<T> | undefined,
  budgetMs = shutdownStepTimeoutMs,
): Promise<T | undefined> {
  if (!operation) {
    return undefined;
  }

  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          debugLog(`📊 Langfuse: ${label} timed out after ${budgetMs}ms`);
          resolve(undefined);
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function toIso(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function mergeMetadata(current: Record<string, unknown> | undefined, next: Record<string, unknown> | undefined) {
  return next ? { ...(current ?? {}), ...next } : current;
}

function applyObservationUpdate(record: RestFallbackObservation, body: Record<string, unknown> | undefined) {
  if (!body) {
    return;
  }

  if ("input" in body) record.input = body.input;
  if ("output" in body) record.output = body.output;
  if ("metadata" in body && body.metadata && typeof body.metadata === "object") {
    record.metadata = mergeMetadata(record.metadata, body.metadata as Record<string, unknown>);
  }
  if (typeof body.model === "string") record.model = body.model;
  if (body.modelParameters && typeof body.modelParameters === "object") {
    record.modelParameters = body.modelParameters as Record<string, string | number>;
  }
  if (body.usageDetails && typeof body.usageDetails === "object") {
    record.usageDetails = body.usageDetails as Record<string, number>;
  }
  if (body.costDetails && typeof body.costDetails === "object") {
    record.costDetails = body.costDetails as Record<string, number>;
  }
  if (typeof body.level === "string") record.level = body.level as RestFallbackObservation["level"];
  if (typeof body.statusMessage === "string") record.statusMessage = body.statusMessage;
  const completionStartTime = toIso(body.completionStartTime);
  if (completionStartTime) record.completionStartTime = completionStartTime;
}

function applyTraceUpdate(store: RestFallbackStore, body: Record<string, unknown> | undefined) {
  if (!store.trace || !body) {
    return;
  }

  if ("input" in body) store.trace.input = body.input;
  if ("output" in body) store.trace.output = body.output;
  if ("metadata" in body && body.metadata && typeof body.metadata === "object") {
    store.trace.metadata = mergeMetadata(store.trace.metadata, body.metadata as Record<string, unknown>);
  }
}

function observationType(asType?: string): FallbackObservationType {
  return asType === "generation" ? "GENERATION" : "SPAN";
}

function wrapObservation(
  observation: any,
  store: RestFallbackStore,
  name: string,
  body: Record<string, unknown> | undefined,
  asType?: string,
  parentObservationId?: string,
): any {
  const id = observation.id || randomUUID();
  const traceId = observation.traceId || store.trace?.id || randomUUID();
  const metadata = body?.metadata && typeof body.metadata === "object" ? body.metadata as Record<string, unknown> : undefined;
  const record: RestFallbackObservation = {
    id,
    traceId,
    name,
    type: observationType(asType),
    startTime: nowIso(),
    parentObservationId,
    metadata: mergeMetadata(metadata, asType && asType !== "generation" && asType !== "span" ? { langfuseObservationType: asType } : undefined),
  };
  applyObservationUpdate(record, body);

  store.observations.push(record);
  store.observationById.set(id, record);

  if (!parentObservationId && !store.trace) {
    store.trace = {
      id: traceId,
      timestamp: record.startTime,
      name,
      input: body?.input,
      sessionId: typeof metadata?.sessionId === "string" ? metadata.sessionId : state.currentSessionId || undefined,
      metadata,
      environment: store.environment,
      release: store.release,
    };
  }

  return {
    ...observation,
    id,
    traceId,
    update(updateBody?: Record<string, unknown>) {
      applyObservationUpdate(record, updateBody);
      if (!parentObservationId) {
        applyTraceUpdate(store, updateBody);
      }
      const updated = observation.update(updateBody);
      return updated === observation ? this : updated;
    },
    end(endBody?: Record<string, unknown>) {
      if (endBody && typeof endBody === "object") {
        applyObservationUpdate(record, endBody);
        if (!parentObservationId) {
          applyTraceUpdate(store, endBody);
        }
      }
      record.endTime = nowIso();
      return observation.end();
    },
    startObservation(childName: string, childBody?: Record<string, unknown>, options?: { asType?: string }) {
      const child = observation.startObservation(childName, childBody, options);
      return wrapObservation(child, store, childName, childBody, options?.asType, id);
    },
    setTraceIO(traceBody?: { input?: unknown; output?: unknown }) {
      applyTraceUpdate(store, traceBody);
      return observation.setTraceIO?.(traceBody);
    },
  };
}

async function traceExists(rt: LangfuseRuntime, traceId: string): Promise<boolean> {
  try {
    const traceApi = rt.scoreClient.api?.trace;
    if (!traceApi?.get) {
      return false;
    }
    const trace = await withTimeout("Trace visibility check", traceApi.get(traceId));
    if (!trace) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function waitForTraceVisibility(
  rt: LangfuseRuntime,
  traceId: string,
  timeoutMs = OTEL_VISIBILITY_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (await traceExists(rt, traceId)) {
      return true;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return false;
    }

    await delay(Math.min(OTEL_VISIBILITY_POLL_INTERVAL_MS, remainingMs));
  }
}

function eventTimestamp(record: { endTime?: string; startTime?: string; timestamp?: string }) {
  return record.endTime ?? record.startTime ?? record.timestamp ?? nowIso();
}

async function fallbackToRestIngestion(
  rt: LangfuseRuntime,
  options: { visibilityTimeoutMs?: number } = {},
) {
  const store = rt.restFallback as RestFallbackStore | undefined;
  if (!store?.trace || store.attempted) {
    return;
  }
  store.attempted = true;

  // The visibility poll exists to decide whether a REST fallback is needed. On the
  // shutdown path it must not spend the whole handler budget deciding, so it gets a
  // single quick look instead of the full 1500ms poll.
  if (await waitForTraceVisibility(rt, store.trace.id, options.visibilityTimeoutMs)) {
    return;
  }

  const trace = store.trace;
  const batch: any[] = [
    {
      type: "trace-create",
      id: randomUUID(),
      timestamp: eventTimestamp(trace),
      body: {
        id: trace.id,
        timestamp: trace.timestamp,
        name: trace.name,
        input: trace.input,
        output: trace.output,
        sessionId: trace.sessionId,
        metadata: trace.metadata,
        environment: trace.environment,
        release: trace.release,
      },
    },
  ];

  for (const observation of store.observations) {
    const body = {
      id: observation.id,
      traceId: observation.traceId,
      name: observation.name,
      startTime: observation.startTime,
      endTime: observation.endTime,
      input: observation.input,
      output: observation.output,
      metadata: observation.metadata,
      environment: trace.environment,
      level: observation.level,
      statusMessage: observation.statusMessage,
      parentObservationId: observation.parentObservationId,
      ...(observation.type === "GENERATION"
        ? {
            completionStartTime: observation.completionStartTime,
            model: observation.model,
            modelParameters: observation.modelParameters,
            usageDetails: observation.usageDetails,
            costDetails: observation.costDetails,
          }
        : {}),
    };
    batch.push({
      type: observation.type === "GENERATION" ? "generation-create" : "span-create",
      id: randomUUID(),
      timestamp: eventTimestamp(observation),
      body,
    });
  }

  const ingestionApi = rt.scoreClient.api?.ingestion;
  if (!ingestionApi?.batch) {
    debugLog("📊 Langfuse: REST fallback ingestion is unavailable");
    return;
  }

  const response = await withTimeout(
    "REST fallback ingestion",
    ingestionApi.batch({
      batch,
      metadata: {
        source: "omp-langfuse",
        fallback: "rest-ingestion",
        reason: "otel-trace-not-visible-after-flush",
      },
    }),
    Math.min(SHUTDOWN_FLUSH_BUDGET_MS, shutdownStepTimeoutMs),
  );

  if (!response) {
    return;
  }

  const responseBody = response as { errors?: unknown[] } | undefined;
  const responseErrors = responseBody?.errors;
  const errors = Array.isArray(responseErrors) ? responseErrors : [];
  if (errors.length > 0) {
    rememberRuntimeError("REST fallback ingestion", new Error(JSON.stringify(errors)));
    console.warn("📊 Langfuse: REST fallback ingestion reported errors", errors);
  } else {
    debugLog(`📊 Langfuse: OTel trace ${trace.id} was not visible; wrote fallback trace via REST ingestion`);
  }
}

/**
 * Snapshot the standard Langfuse attribution once per runtime. The OTel span
 * processor and the REST fallback must agree, and both must see the same values
 * even if process.env changes during a long session.
 */
export function resolveTracingAttribution(
  env: Record<string, string | undefined> = process.env,
): { environment?: string; release?: string } {
  return {
    environment: env.LANGFUSE_TRACING_ENVIRONMENT || undefined,
    release: env.LANGFUSE_RELEASE || undefined,
  };
}

export async function getRuntime(): Promise<LangfuseRuntime> {
  if (!state.config) {
    throw new Error("Langfuse config is not set");
  }

  // Track the current session as a runtime consumer.
  // Multiple sessions can share the same runtime; shutdown is deferred
  // until the last session releases it.
  const sessionId = state.currentSessionId;
  if (sessionId) {
    activeSessions.add(sessionId);
  }

  if (!runtime) {
    const [
      { BasicTracerProvider },
      { context },
      { AsyncHooksContextManager },
      { LangfuseSpanProcessor },
      tracing,
      { LangfuseClient },
    ] = await Promise.all([
      import("@opentelemetry/sdk-trace-base"),
      import("@opentelemetry/api"),
      import("@opentelemetry/context-async-hooks"),
      import("@langfuse/otel"),
      import("@langfuse/tracing"),
      import("@langfuse/client"),
    ]);

    // Snapshot the standard Langfuse attribution once, so the OTel span processor
    // and the REST fallback stamp the same environment/release even if process.env
    // changes later in the run.
    const attribution = resolveTracingAttribution();
    const restFallback: RestFallbackStore = {
      observations: [],
      observationById: new Map(),
      attempted: false,
      environment: attribution.environment,
      release: attribution.release,
    };

    try {
      ensureOtelContextManager(context, AsyncHooksContextManager);
      const spanProcessor = new LangfuseSpanProcessor({
        publicKey: state.config.publicKey,
        secretKey: state.config.secretKey,
        baseUrl: state.config.host,
        ...(attribution.environment ? { environment: attribution.environment } : {}),
        ...(attribution.release ? { release: attribution.release } : {}),
      });
      const tracerProvider = new BasicTracerProvider({ spanProcessors: [spanProcessor] });
      tracing.setLangfuseTracerProvider(tracerProvider);

      runtime = {
        startObservation: ((name: string, body?: Record<string, unknown>, options?: { asType?: string }) => {
          const observation = (tracing as any).startObservation(name, body, options);
          return wrapObservation(observation, restFallback, name, body, options?.asType);
        }) as unknown as LangfuseRuntime["startObservation"],
        propagateAttributes: tracing.propagateAttributes as unknown as LangfuseRuntime["propagateAttributes"],
        scoreClient: new LangfuseClient({
          publicKey: state.config.publicKey,
          secretKey: state.config.secretKey,
          baseUrl: state.config.host,
        }) as LangfuseScoreClient,
        spanProcessor,
        tracerProvider,
        clearTracerProvider: () => tracing.setLangfuseTracerProvider(null),
        restFallback,
      };
      lastRuntimeError = null;
    } catch (e) {
      rememberRuntimeError("runtime init", e);
      throw e;
    }
  }

  return runtime as LangfuseRuntime;
}

function doShutdownRuntime(): Promise<void> {
  return (async () => {
    if (!runtime) {
      return;
    }

    const rt = runtime;
    runtime = null;

    // One deadline for the whole flush, plus a per-phase cap, so no single step can
    // starve the ones after it and the total stays inside OMP's shutdown budget.
    const deadline = Date.now() + shutdownDeadlineMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const guard = <T>(label: string, operation: Promise<T> | undefined, capMs: number) => {
      const budget = Math.min(capMs, shutdownStepTimeoutMs, remaining());
      if (budget <= 0) {
        debugLog(`📊 Langfuse: skipped ${label} (shutdown deadline reached)`);
        return Promise.resolve<T | undefined>(undefined);
      }
      return withTimeout(label, operation, budget);
    };

    try {
      // Unconditional work first: a slow conditional phase must never starve the
      // score flush, which is what carries the trace-level scores.
      await guard("OTel force flush", rt.tracerProvider?.forceFlush?.(), SHUTDOWN_FLUSH_BUDGET_MS);
      await guard("Langfuse score flush", rt.scoreClient.flush?.(), SHUTDOWN_SCORE_BUDGET_MS);
      await guard(
        "REST fallback",
        fallbackToRestIngestion(rt, { visibilityTimeoutMs: SHUTDOWN_VISIBILITY_CHECK_MS }),
        SHUTDOWN_FALLBACK_BUDGET_MS,
      );
      await guard("Langfuse client shutdown", rt.scoreClient.shutdown?.(), SHUTDOWN_CLIENT_BUDGET_MS);
      await guard("OTel tracer shutdown", rt.tracerProvider?.shutdown?.(), SHUTDOWN_CLIENT_BUDGET_MS);
      debugLog(`📊 Langfuse: shutdown flush used ${shutdownDeadlineMs - remaining()}ms of ${shutdownDeadlineMs}ms`);
    } catch (e) {
      rememberRuntimeError("runtime shutdown", e);
      console.warn("📊 Langfuse: Failed to flush/shutdown cleanly", e);
    } finally {
      if (!runtime) {
        rt.clearTracerProvider?.();
      }
    }
  })();
}

/**
 * Release the current session's reference to the Langfuse runtime.
 * Only actually shuts down the runtime when the last session releases it.
 * Accepts an optional sessionId for use outside of withSession (e.g. deferred callbacks).
 */
export async function shutdownRuntime(sessionId?: string): Promise<void> {
  const sid = sessionId ?? state.currentSessionId;
  if (sid) {
    activeSessions.delete(sid);
  }

  // Still have active sessions — keep the runtime alive.
  if (activeSessions.size > 0) {
    return;
  }

  await doShutdownRuntime();
}

/**
 * Force-shutdown the Langfuse runtime regardless of active session references.
 * Used when the user manually reconfigures (e.g. /langfuse-setup) and needs
 * a fresh runtime with new credentials.
 */
export async function forceShutdownRuntime(): Promise<void> {
  activeSessions.clear();
  await doShutdownRuntime();
}

/**
 * Flush what the run has queued so far, without shutting anything down.
 * Fired fire-and-forget at turn_end: otherwise the SDK batches an entire
 * run into one shutdown export, which overflows Langfuse's 4.5 MB
 * ingestion cap on long sessions — the whole batch is dropped, token
 * spend with it (see PROGRESS.md 2026-08-25).
 */
export async function flushRuntimeTracers(): Promise<void> {
  try {
    const rt = await getRuntime();
    const results = await Promise.allSettled([
      withTimeout("OTel force flush", rt.tracerProvider?.forceFlush?.()),
      withTimeout("SpanProcessor force flush", rt.spanProcessor?.forceFlush?.()),
    ]);
    const failures = results.filter((r) => r.status === "rejected");
    if (failures.length > 0) {
      debugLog(
        `📊 Langfuse: periodic turn flush: ${failures.length} layer(s) failed`,
      );
    }
  } catch (e) {
    // No runtime to flush (e.g. racing a shutdown) — nothing to do.
    debugLog(`📊 Langfuse: periodic turn flush skipped: ${String(e)}`);
  }
}

export function __setRuntimeForTest(
  rt: LangfuseRuntime | null,
  timeoutMs = DEFAULT_SHUTDOWN_STEP_TIMEOUT_MS,
  deadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS,
): void {
  runtime = rt;
  shutdownStepTimeoutMs = timeoutMs;
  shutdownDeadlineMs = deadlineMs;
  activeSessions.clear();
}

export async function sendScore(name: string, value: number, options: { traceId?: string; observationId?: string } = {}) {
  try {
    const rt = await getRuntime();
    rt.scoreClient.score?.create({
      name,
      value,
      dataType: name === "session_had_errors" || name === "tool_is_error" ? "BOOLEAN" : "NUMERIC",
      traceId: options.traceId,
      observationId: options.observationId,
      sessionId: options.traceId ? undefined : state.currentSessionId || undefined,
    });
  } catch (e) {
    rememberRuntimeError(`score ${name}`, e);
    console.warn(`📊 Langfuse: Failed to send score ${name}`, e);
  }
}
