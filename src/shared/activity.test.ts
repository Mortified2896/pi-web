import { describe, expect, it } from "vitest";
import type { SessionActivity, SessionStatus, WorkspaceActivity } from "./apiTypes.js";
import { isSessionActive, isWorkspaceActivityActive } from "./activity";

const idleStatus: SessionStatus = {
  sessionId: "s1",
  isStreaming: false,
  isCompacting: false,
  isBashRunning: false,
  pendingMessageCount: 0,
  queuedMessages: [],
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  cost: 0,
};

describe("activity helpers", () => {
  it("detects active session states", () => {
    expect(isSessionActive(idleStatus)).toBe(false);
    expect(isSessionActive({ ...idleStatus, isStreaming: true })).toBe(true);
    expect(isSessionActive({ ...idleStatus, pendingMessageCount: 2 })).toBe(true);
  });

  it("uses authoritative structured activity snapshots", () => {
    const running: SessionActivity = { sessionId: "s", phase: "active", label: "running command", state: "running-command", at: "now", abortable: true };
    const failed: SessionActivity = { sessionId: "s", phase: "error", label: "failed", state: "failed", at: "later", abortable: false };
    const withActivity: SessionStatus = { ...idleStatus, activity: running };

    expect(isSessionActive(withActivity)).toBe(true);
    expect(isSessionActive({ ...idleStatus, activity: failed })).toBe(false);
  });

  it("ignores a stale active event when an authoritative idle snapshot is present", () => {
    const stale: SessionActivity = { sessionId: "s", phase: "active", label: "running command", state: "running-command", at: "earlier", abortable: true };
    const idle: SessionActivity = { sessionId: "s", phase: "idle", label: "idle", state: "idle", at: "later", abortable: false };

    expect(isSessionActive({ ...idleStatus, activity: idle }, stale)).toBe(false);
  });

  it("detects workspace activity presence without exposing details", () => {
    const idle: WorkspaceActivity = { cwd: "/repo", hasSessionActivity: false, hasTerminalActivity: false, updatedAt: "now" };
    expect(isWorkspaceActivityActive(idle)).toBe(false);
    expect(isWorkspaceActivityActive({ ...idle, hasSessionActivity: true })).toBe(true);
    expect(isWorkspaceActivityActive({ ...idle, hasTerminalActivity: true })).toBe(true);
  });
});
