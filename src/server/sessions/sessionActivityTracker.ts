import type { SessionActivity, SessionActivityState } from "../../shared/apiTypes.js";

export interface SessionActivityRuntimeSnapshot {
  isStreaming: boolean;
  isCompacting: boolean;
  isBashRunning: boolean;
  pendingMessageCount: number;
}

interface ActiveTool {
  toolCallId: string;
  toolName: string;
  startedAt: string;
}

interface SessionTracker {
  sequence: number;
  activity?: SessionActivity;
  tools: Map<string, ActiveTool>;
  streamMode: "thinking" | "responding" | undefined;
  turnId?: string;
  interrupting: boolean;
}

interface ActivityCandidate {
  state: SessionActivityState;
  phase: SessionActivity["phase"];
  label: string;
  detail?: string;
  startedAt?: string;
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  requestId?: string;
}

export interface SessionActivityTransition {
  previous?: SessionActivity;
  current: SessionActivity;
  changed: boolean;
  trigger: string;
  activeToolCount: number;
}

export interface SessionActivityTrackerOptions {
  now?: () => Date;
}

const ACTIVE_STATES = new Set<SessionActivityState>([
  "thinking",
  "responding",
  "running-tool",
  "running-command",
  "waiting-permission",
  "waiting-input",
  "interrupting",
]);

export class SessionActivityTracker {
  private readonly sessions = new Map<string, SessionTracker>();
  private readonly now: () => Date;

  constructor(options: SessionActivityTrackerOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  applyEvent(sessionId: string, event: unknown, runtime: SessionActivityRuntimeSnapshot, now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    const eventType = getString(event, "type") ?? "unknown";
    this.updateTrackerForEvent(tracker, event, eventType, now.toISOString());
    return this.transition(sessionId, tracker, this.candidateFromState(tracker, runtime, event, eventType), eventType, now);
  }

  snapshot(sessionId: string, runtime: SessionActivityRuntimeSnapshot, now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    return this.transition(sessionId, tracker, this.candidateFromState(tracker, runtime), "snapshot", now);
  }

  mark(
    sessionId: string,
    state: SessionActivityState,
    phase: SessionActivity["phase"],
    label: string,
    runtime: SessionActivityRuntimeSnapshot,
    options: { detail?: string; requestId?: string } = {},
    trigger = "activity.marked",
    now = this.now(),
  ): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    if (phase !== "active" && hasActiveWork(runtime)) return this.snapshot(sessionId, runtime, now);
    return this.transition(sessionId, tracker, {
      state,
      phase,
      label,
      ...(options.detail === undefined ? {} : { detail: options.detail }),
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(ACTIVE_STATES.has(state) ? { startedAt: now.toISOString() } : {}),
    }, trigger, now);
  }

  markPromptAccepted(sessionId: string, runtime: SessionActivityRuntimeSnapshot, now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    tracker.streamMode = undefined;
    return this.transition(sessionId, tracker, {
      state: "thinking",
      phase: "active",
      label: "thinking",
      startedAt: now.toISOString(),
    }, "prompt.accepted", now);
  }

  markWaitingInput(sessionId: string, requestId: string, runtime: SessionActivityRuntimeSnapshot, now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    return this.transition(sessionId, tracker, {
      state: "waiting-input",
      phase: "active",
      label: "waiting for input",
      startedAt: now.toISOString(),
      requestId,
    }, "input.requested", now);
  }

  markInterrupting(sessionId: string, runtime: SessionActivityRuntimeSnapshot, now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    tracker.interrupting = true;
    return this.transition(sessionId, tracker, {
      state: "interrupting",
      phase: "active",
      label: "interrupting",
      startedAt: now.toISOString(),
    }, "interrupt.requested", now);
  }

  markFailed(sessionId: string, runtime: SessionActivityRuntimeSnapshot, detail?: string, trigger = "session.failed", now = this.now()): SessionActivityTransition {
    const tracker = this.tracker(sessionId);
    tracker.interrupting = false;
    return this.transition(sessionId, tracker, {
      state: "failed",
      phase: "error",
      label: "failed",
      ...(detail === undefined ? {} : { detail }),
    }, trigger, now);
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private tracker(sessionId: string): SessionTracker {
    let tracker = this.sessions.get(sessionId);
    if (tracker === undefined) {
      tracker = { sequence: 0, tools: new Map(), streamMode: undefined, interrupting: false };
      this.sessions.set(sessionId, tracker);
    }
    return tracker;
  }

  private updateTrackerForEvent(tracker: SessionTracker, event: unknown, eventType: string, now: string): void {
    if (eventType === "agent_start") {
      tracker.interrupting = false;
      tracker.streamMode = undefined;
      return;
    }
    if (eventType === "agent_settled") {
      tracker.interrupting = false;
      tracker.streamMode = undefined;
      tracker.tools.clear();
      return;
    }
    if (eventType === "turn_start") {
      tracker.streamMode = "thinking";
      const turnIndex = getNumber(event, "turnIndex");
      if (turnIndex === undefined) delete tracker.turnId;
      else tracker.turnId = String(turnIndex);
      return;
    }
    if (eventType === "message_update") {
      const deltaType = getString(getProperty(event, "assistantMessageEvent"), "type");
      if (deltaType === "thinking_start" || deltaType === "thinking_delta") tracker.streamMode = "thinking";
      if (deltaType === "text_start" || deltaType === "text_delta") tracker.streamMode = "responding";
      return;
    }
    if (eventType === "tool_execution_start") {
      const toolCallId = getString(event, "toolCallId");
      if (toolCallId === undefined || toolCallId === "") return;
      const existing = tracker.tools.get(toolCallId);
      tracker.tools.set(toolCallId, {
        toolCallId,
        toolName: getString(event, "toolName") ?? existing?.toolName ?? "tool",
        startedAt: existing?.startedAt ?? now,
      });
      return;
    }
    if (eventType === "tool_execution_end") {
      const toolCallId = getString(event, "toolCallId");
      if (toolCallId !== undefined) tracker.tools.delete(toolCallId);
      tracker.streamMode = undefined;
    }
  }

  private candidateFromState(
    tracker: SessionTracker,
    runtime: SessionActivityRuntimeSnapshot,
    event?: unknown,
    eventType?: string,
  ): ActivityCandidate {
    if (tracker.interrupting && hasActiveWork(runtime)) return { state: "interrupting", phase: "active", label: "interrupting" };

    const command = latestTool(tracker.tools, (tool) => isCommandTool(tool.toolName));
    if (runtime.isBashRunning || command !== undefined) {
      return {
        state: "running-command",
        phase: "active",
        label: "running command",
        ...(command === undefined ? {} : { startedAt: command.startedAt, toolCallId: command.toolCallId, toolName: command.toolName }),
        ...(tracker.turnId === undefined ? {} : { turnId: tracker.turnId }),
      };
    }

    const tool = latestTool(tracker.tools);
    if (tool !== undefined) {
      return {
        state: "running-tool",
        phase: "active",
        label: "running tool",
        startedAt: tool.startedAt,
        toolCallId: tool.toolCallId,
        toolName: tool.toolName,
        ...(tracker.turnId === undefined ? {} : { turnId: tracker.turnId }),
      };
    }

    if (runtime.isCompacting) return { state: "thinking", phase: "active", label: "compacting history" };
    if (runtime.isStreaming) {
      const state = tracker.streamMode ?? "thinking";
      return {
        state,
        phase: "active",
        label: state === "responding" ? "responding" : "thinking",
        ...(tracker.turnId === undefined ? {} : { turnId: tracker.turnId }),
      };
    }
    if (runtime.pendingMessageCount > 0) return { state: "thinking", phase: "active", label: "queued" };

    if (eventType === "tool_execution_end" && getBoolean(event, "isError") === true) {
      const failed: ActivityCandidate = { state: "failed", phase: "error", label: "tool failed" };
      const toolCallId = getString(event, "toolCallId");
      const toolName = getString(event, "toolName");
      if (toolCallId !== undefined) failed.toolCallId = toolCallId;
      if (toolName !== undefined) failed.toolName = toolName;
      return failed;
    }
    if (eventType === "agent_settled" || eventType === "agent_end" || eventType === "turn_end") {
      return { state: "completed", phase: "idle", label: "completed" };
    }
    return { state: "idle", phase: "idle", label: "idle" };
  }

  private transition(
    sessionId: string,
    tracker: SessionTracker,
    candidate: ActivityCandidate,
    trigger: string,
    now: Date,
  ): SessionActivityTransition {
    const previous = tracker.activity;
    const matchesPrevious = activityCandidateMatches(previous, candidate);
    const stateChanged = !matchesPrevious;
    const at = now.toISOString();
    const sequence = matchesPrevious ? previous.sequence ?? ++tracker.sequence : ++tracker.sequence;
    const startedAt = candidate.startedAt
      ?? (matchesPrevious ? previous.startedAt : undefined)
      ?? (ACTIVE_STATES.has(candidate.state) ? at : undefined);
    const current: SessionActivity = {
      sessionId,
      phase: candidate.phase,
      label: candidate.label,
      at,
      state: candidate.state,
      sequence,
      abortable: isInterruptibleState(candidate.state),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(candidate.detail === undefined ? {} : { detail: candidate.detail }),
      ...(candidate.turnId === undefined ? {} : { turnId: candidate.turnId }),
      ...(candidate.toolCallId === undefined ? {} : { toolCallId: candidate.toolCallId }),
      ...(candidate.toolName === undefined ? {} : { toolName: candidate.toolName }),
      ...(candidate.requestId === undefined ? {} : { requestId: candidate.requestId }),
    };
    tracker.activity = current;
    if (!hasActiveState(candidate.state)) tracker.interrupting = false;
    return {
      ...(previous === undefined ? {} : { previous }),
      current,
      changed: stateChanged,
      trigger,
      activeToolCount: tracker.tools.size,
    };
  }
}

function activityCandidateMatches(previous: SessionActivity | undefined, candidate: ActivityCandidate): previous is SessionActivity {
  return previous?.state === candidate.state
    && previous.phase === candidate.phase
    && previous.detail === candidate.detail
    && previous.toolCallId === candidate.toolCallId
    && previous.requestId === candidate.requestId;
}

function hasActiveWork(runtime: SessionActivityRuntimeSnapshot): boolean {
  return runtime.isStreaming || runtime.isCompacting || runtime.isBashRunning || runtime.pendingMessageCount > 0;
}

function hasActiveState(state: SessionActivityState): boolean {
  return ACTIVE_STATES.has(state);
}

function isInterruptibleState(state: SessionActivityState): boolean {
  return state === "thinking" || state === "responding" || state === "running-tool" || state === "running-command" || state === "interrupting";
}

function latestTool(tools: Map<string, ActiveTool>, predicate: (tool: ActiveTool) => boolean = () => true): ActiveTool | undefined {
  return [...tools.values()].filter(predicate).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

function isCommandTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "shell";
}

function getProperty(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function getString(value: unknown, key: string): string | undefined {
  const property = getProperty(value, key);
  return typeof property === "string" ? property : undefined;
}

function getNumber(value: unknown, key: string): number | undefined {
  const property = getProperty(value, key);
  return typeof property === "number" ? property : undefined;
}

function getBoolean(value: unknown, key: string): boolean | undefined {
  const property = getProperty(value, key);
  return typeof property === "boolean" ? property : undefined;
}
