import { AsyncLocalStorage } from "node:async_hooks";
import type { Config, AgentState } from "./types.js";
import { clearParentTraceRegistry } from "./parent-trace.js";

export interface SessionRunState {
  currentModel: string;
  currentProvider: string;
  currentModelCost: Record<string, number> | undefined;
  /**
   * Resolves a model id (provider/id, bare id, thinking/routing suffix) to THAT
   * model's catalog cost, via the OMP extension models facade (`ctx.models`).
   * Lets any generation — the advisor's included — price from its own model's
   * rate, even one the session never switched to. Undefined on hosts that
   * predate the facade.
   */
  resolveModelCost: ((spec: string) => Record<string, number> | undefined) | undefined;
  agentState: AgentState | null;
  toolCallCount: number;
  errorCount: number;
  turnCount: number;
  tracingDisabled: boolean;
  setupAttemptedThisSession: boolean;
  /** Session file path (…/<session>.jsonl); captured once per session, survives per-run resets. */
  sessionFilePath: string | undefined;
  /** `ctx.sessionManager.getSessionId()` of the scope owner; fences in-memory subagents off the parent scope. */
  ownerSessionId: string | undefined;
  /** Parent linkage for `inmem:` scopes (no session file); set only for the child scope. */
  inheritedParent: { sessionId?: string; traceId?: string } | undefined;
  /** Consumed byte offset per advisor transcript file; session-scoped so runs never re-pair history. */
  advisorTranscriptOffsets: Map<string, number>;
}

const DEFAULT_SESSION_ID = "__pi_langfuse_default_session__";

let activeSessionId = DEFAULT_SESSION_ID;
const sessionScope = new AsyncLocalStorage<string>();

function createSessionRunState(): SessionRunState {
  return {
    currentModel: "",
    currentProvider: "",
    currentModelCost: undefined,
    resolveModelCost: undefined,
    agentState: null,
    toolCallCount: 0,
    errorCount: 0,
    turnCount: 0,
    tracingDisabled: false,
    setupAttemptedThisSession: false,
    sessionFilePath: undefined,
    ownerSessionId: undefined,
    inheritedParent: undefined,
    advisorTranscriptOffsets: new Map(),
  };
}

function normalizeSessionId(sessionId?: string) {
  return sessionId || DEFAULT_SESSION_ID;
}

function getActiveSessionId() {
  return sessionScope.getStore() ?? activeSessionId;
}

export function getSessionRunState(sessionId = getActiveSessionId()): SessionRunState {
  const normalizedSessionId = normalizeSessionId(sessionId);
  let sessionState = state.sessionStates.get(normalizedSessionId);
  if (!sessionState) {
    sessionState = createSessionRunState();
    state.sessionStates.set(normalizedSessionId, sessionState);
  }
  return sessionState;
}

export function setCurrentSession(sessionId?: string) {
  activeSessionId = normalizeSessionId(sessionId);
  getSessionRunState(activeSessionId);
}

export function runWithSession<T>(sessionId: string | undefined, fn: () => T): T {
  const normalizedSessionId = normalizeSessionId(sessionId);
  const previousActiveSessionId = activeSessionId;
  setCurrentSession(normalizedSessionId);
  try {
    return sessionScope.run(normalizedSessionId, fn);
  } finally {
    // Re-anchor the ambient scope on exit: without this, whichever scope ran
    // last (an in-memory child, a subagent lane) strands the global, and later
    // events that carry no session file fall into that dead scope — the
    // parent's own root is then never finished or scored. Mirrors
    // AsyncLocalStorage restoring the store when run() exits.
    setCurrentSession(previousActiveSessionId);
  }
}

export const state = {
  config: null as Config | null,
  sessionStates: new Map<string, SessionRunState>(),

  get currentSessionId() {
    const sessionId = getActiveSessionId();
    return sessionId === DEFAULT_SESSION_ID ? "" : sessionId;
  },
  set currentSessionId(sessionId: string) {
    setCurrentSession(sessionId);
  },

  get currentModel() {
    return getSessionRunState().currentModel;
  },
  set currentModel(model: string) {
    getSessionRunState().currentModel = model;
  },

  get currentProvider() {
    return getSessionRunState().currentProvider;
  },
  set currentProvider(provider: string) {
    getSessionRunState().currentProvider = provider;
  },

  get currentModelCost() {
    return getSessionRunState().currentModelCost;
  },
  set currentModelCost(cost: Record<string, number> | undefined) {
    getSessionRunState().currentModelCost = cost;
  },

  get resolveModelCost() {
    return getSessionRunState().resolveModelCost;
  },
  set resolveModelCost(resolve: ((spec: string) => Record<string, number> | undefined) | undefined) {
    getSessionRunState().resolveModelCost = resolve;
  },

  get agentState() {
    return getSessionRunState().agentState;
  },
  set agentState(agentState: AgentState | null) {
    getSessionRunState().agentState = agentState;
  },

  get toolCallCount() {
    return getSessionRunState().toolCallCount;
  },
  set toolCallCount(toolCallCount: number) {
    getSessionRunState().toolCallCount = toolCallCount;
  },

  get errorCount() {
    return getSessionRunState().errorCount;
  },
  set errorCount(errorCount: number) {
    getSessionRunState().errorCount = errorCount;
  },

  get turnCount() {
    return getSessionRunState().turnCount;
  },
  set turnCount(turnCount: number) {
    getSessionRunState().turnCount = turnCount;
  },

  get isTracingDisabled() {
    return getSessionRunState().tracingDisabled;
  },
  set isTracingDisabled(disabled: boolean) {
    getSessionRunState().tracingDisabled = disabled;
  },

  get setupAttemptedThisSession() {
    return getSessionRunState().setupAttemptedThisSession;
  },
  set setupAttemptedThisSession(attempted: boolean) {
    getSessionRunState().setupAttemptedThisSession = attempted;
  },

  get sessionFilePath() {
    return getSessionRunState().sessionFilePath;
  },
  set sessionFilePath(path: string | undefined) {
    getSessionRunState().sessionFilePath = path;
  },

  get advisorTranscriptOffsets() {
    return getSessionRunState().advisorTranscriptOffsets;
  },
};

export function resetRunState(sessionId = getActiveSessionId()) {
  const normalizedSessionId = normalizeSessionId(sessionId);
  const prior = state.sessionStates.get(normalizedSessionId);
  // sessionFilePath + advisorTranscriptOffsets are session-scoped: agent_end
  // resets the per-run state, but later runs in the same session still need
  // the transcript path and must resume from the consumed offsets.
  // ownerSessionId + inheritedParent are likewise session-scoped:
  // session_start resets per-run state before before_agent_start, and the
  // scope fence must keep distinguishing the owner from in-memory children.
  state.sessionStates.set(normalizedSessionId, {
    ...createSessionRunState(),
    setupAttemptedThisSession: prior?.setupAttemptedThisSession ?? false,
    sessionFilePath: prior?.sessionFilePath,
    ownerSessionId: prior?.ownerSessionId,
    inheritedParent: prior?.inheritedParent,
    advisorTranscriptOffsets: prior?.advisorTranscriptOffsets ?? new Map(),
  });
}

export function clearAllSessionStates() {
  state.sessionStates.clear();
  activeSessionId = DEFAULT_SESSION_ID;
  clearParentTraceRegistry();
  getSessionRunState();
}

export function computeEvaluationScores(sessionId = getActiveSessionId()) {
  const sessionState = getSessionRunState(sessionId);
  const toolSuccessRate =
    sessionState.toolCallCount > 0
      ? (sessionState.toolCallCount - sessionState.errorCount) / sessionState.toolCallCount
      : 1;
  const sessionHadErrors = sessionState.errorCount > 0;

  return {
    tool_call_count: sessionState.toolCallCount,
    turn_count: sessionState.turnCount,
    total_tool_errors: sessionState.errorCount,
    tool_success_rate: toolSuccessRate,
    session_had_errors: sessionHadErrors ? 1 : 0,
  };
}

getSessionRunState();
