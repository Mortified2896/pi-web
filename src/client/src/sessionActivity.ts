import type { SessionActivity, SessionActivityState, SessionStatus } from "../../shared/apiTypes.js";

export type SessionConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface ResolveSessionActivityInput {
  status?: SessionStatus;
  activity?: SessionActivity;
  connection?: SessionConnectionState;
  waitingForInput?: { requestId: string };
  sending?: boolean;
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

export function resolveSessionActivity(input: ResolveSessionActivityInput): SessionActivity | undefined {
  const sessionId = input.status?.sessionId ?? input.activity?.sessionId;
  if (sessionId === undefined) return undefined;
  const now = new Date().toISOString();

  if (input.connection === "reconnecting" || input.connection === "disconnected") {
    return {
      sessionId,
      phase: "active",
      label: input.connection === "reconnecting" ? "reconnecting" : "state unknown",
      state: input.connection === "reconnecting" ? "disconnected" : "unknown",
      at: now,
      startedAt: input.activity?.startedAt ?? input.activity?.at ?? now,
      abortable: false,
    };
  }
  if (input.connection === "connecting" && input.status === undefined) {
    return { sessionId, phase: "active", label: "reconnecting", state: "disconnected", at: now, startedAt: now, abortable: false };
  }
  if (input.waitingForInput !== undefined) {
    return { sessionId, phase: "active", label: "waiting for input", state: "waiting-input", requestId: input.waitingForInput.requestId, at: now, startedAt: now, abortable: false };
  }
  if (input.sending === true) {
    return { sessionId, phase: "active", label: "sending your message", state: "thinking", at: now, startedAt: now, abortable: false };
  }

  const explicit = newestActivity(input.status?.activity, input.activity);
  if (explicit !== undefined && (isActivityActive(explicit) || !legacyStatusBusy(input.status))) return explicit;
  if (input.status !== undefined) return legacyStatusActivity(input.status, explicit);
  return explicit;
}

export function newestActivity(first: SessionActivity | undefined, second: SessionActivity | undefined): SessionActivity | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  const firstAt = Date.parse(first.at);
  const secondAt = Date.parse(second.at);
  if (Number.isFinite(firstAt) && Number.isFinite(secondAt) && firstAt !== secondAt) return firstAt > secondAt ? first : second;
  const firstSequence = first.sequence ?? -1;
  const secondSequence = second.sequence ?? -1;
  return firstSequence >= secondSequence ? first : second;
}

export function isActivityActive(activity: SessionActivity | undefined): boolean {
  if (activity?.state !== undefined) return ACTIVE_STATES.has(activity.state);
  return activity?.phase === "active";
}

export function isSessionActivityAbortable(status: SessionStatus | undefined, activity: SessionActivity | undefined): boolean {
  if (activity?.state === "interrupting" || activity?.state === "waiting-input" || activity?.state === "waiting-permission") return false;
  if (activity?.abortable === true) return true;
  return status?.isStreaming === true
    || status?.isBashRunning === true
    || status?.isCompacting === true
    || (status?.pendingMessageCount ?? 0) > 0;
}

export function sessionActivityLabel(activity: SessionActivity | undefined): string {
  const state = activity?.state;
  if (state === undefined) return legacyActivityLabel(activity);
  switch (state) {
    case "thinking": return activity?.label === "compacting history" ? "Compacting history…" : "Thinking…";
    case "responding": return "Responding…";
    case "running-tool": return "Running tool…";
    case "running-command": return "Running command…";
    case "waiting-permission": return "Waiting for permission";
    case "waiting-input": return "Waiting for input";
    case "interrupting": return "Interrupting…";
    case "completed": return "Completed";
    case "failed": return "Failed";
    case "disconnected": return "Reconnecting…";
    case "unknown": return "State unknown";
    case "idle": return "Idle";
  }
}

export function sessionActivityElapsedMs(activity: SessionActivity | undefined, now = Date.now()): number | undefined {
  if (!isActivityActive(activity)) return undefined;
  const startedAt = Date.parse(activity?.startedAt ?? activity?.at ?? "");
  if (!Number.isFinite(startedAt)) return undefined;
  return Math.max(0, now - startedAt);
}

export function formatActivityElapsed(elapsedMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function legacyStatusBusy(status: SessionStatus | undefined): boolean {
  return status?.isStreaming === true || status?.isBashRunning === true || status?.isCompacting === true || (status?.pendingMessageCount ?? 0) > 0;
}

function legacyStatusActivity(status: SessionStatus, previous: SessionActivity | undefined): SessionActivity {
  const at = previous?.at ?? new Date().toISOString();
  const startedAt = previous?.startedAt ?? previous?.at ?? at;
  if (status.isCompacting) return { sessionId: status.sessionId, phase: "active", label: "compacting history", state: "thinking", at, startedAt, abortable: true };
  if (status.isBashRunning) return { sessionId: status.sessionId, phase: "active", label: "running command", state: "running-command", at, startedAt, abortable: true };
  if (status.isStreaming) {
    const state = legacyStreamingState(previous);
    return { sessionId: status.sessionId, phase: "active", label: state, state, at, startedAt, abortable: true };
  }
  if (status.pendingMessageCount > 0) return { sessionId: status.sessionId, phase: "active", label: "queued", state: "thinking", at, startedAt, abortable: true };
  return previous ?? { sessionId: status.sessionId, phase: "idle", label: "idle", state: "idle", at, abortable: false };
}

function legacyStreamingState(activity: SessionActivity | undefined): "thinking" | "responding" | "running-tool" | "running-command" {
  const label = activity?.label.toLowerCase() ?? "";
  const detail = activity?.detail?.toLowerCase() ?? "";
  if (label.includes("bash") || label.includes("command") || (label.includes("tool") && detail === "bash")) return "running-command";
  if (label.includes("tool")) return "running-tool";
  if (label.includes("response") || label.includes("message")) return "responding";
  return "thinking";
}

function legacyActivityLabel(activity: SessionActivity | undefined): string {
  if (activity === undefined) return "Idle";
  if (activity.phase === "error") return "Failed";
  if (activity.phase === "active") return activity.detail === undefined ? activity.label : `${activity.label}: ${activity.detail}`;
  return activity.label === "idle" ? "Idle" : activity.label;
}
