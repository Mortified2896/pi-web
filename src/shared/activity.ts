import type { SessionActivity, SessionStatus, WorkspaceActivity } from "./apiTypes.js";

const ACTIVE_ACTIVITY_STATES = new Set([
  "thinking",
  "responding",
  "running-tool",
  "running-command",
  "waiting-permission",
  "waiting-input",
  "interrupting",
]);

export function isSessionActive(status?: SessionStatus, activity?: SessionActivity): boolean {
  const authoritative = status?.activity;
  const authoritativeActive = authoritative?.state !== undefined ? ACTIVE_ACTIVITY_STATES.has(authoritative.state) : authoritative?.phase === "active";
  const eventActivityActive = authoritative === undefined && (activity?.state !== undefined ? ACTIVE_ACTIVITY_STATES.has(activity.state) : activity?.phase === "active");
  const statusExplicitlyIdle = status !== undefined
    && authoritative === undefined
    && !status.isStreaming
    && !status.isBashRunning
    && !status.isCompacting
    && status.pendingMessageCount === 0;
  return authoritativeActive
    || (!statusExplicitlyIdle && eventActivityActive)
    || status?.isStreaming === true
    || status?.isBashRunning === true
    || status?.isCompacting === true
    || (status?.pendingMessageCount ?? 0) > 0;
}

export function isWorkspaceActivityActive(activity: WorkspaceActivity | undefined): boolean {
  return activity !== undefined && (activity.hasSessionActivity || activity.hasTerminalActivity);
}
