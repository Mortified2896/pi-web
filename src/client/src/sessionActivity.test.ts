import { describe, expect, it } from "vitest";
import type { SessionActivity, SessionStatus } from "../../shared/apiTypes";
import {
  formatActivityElapsed,
  isSessionActivityAbortable,
  newestActivity,
  resolveSessionActivity,
  sessionActivityElapsedMs,
  sessionActivityLabel,
} from "./sessionActivity";

function status(patch: Partial<SessionStatus> = {}): SessionStatus {
  return {
    sessionId: "s1",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    pendingMessageCount: 0,
    queuedMessages: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    ...patch,
  };
}

function activity(state: NonNullable<SessionActivity["state"]>, at: string, patch: Partial<SessionActivity> = {}): SessionActivity {
  const active = ["thinking", "responding", "running-tool", "running-command", "waiting-permission", "waiting-input", "interrupting"].includes(state);
  return { sessionId: "s1", phase: active ? "active" : state === "failed" ? "error" : "idle", label: state, state, at, abortable: active, ...patch };
}

describe("session activity resolution", () => {
  it("uses an authoritative running-command snapshot after reload", () => {
    const running = activity("running-command", "2026-07-18T12:00:00.000Z", { startedAt: "2026-07-18T11:59:55.000Z", toolCallId: "bash-1" });

    expect(resolveSessionActivity({ status: status({ isStreaming: true, activity: running }), connection: "connected" })).toEqual(running);
  });

  it("does not accept a stale idle event over a newer active snapshot", () => {
    const staleIdle = activity("idle", "2026-07-18T12:00:00.000Z", { sequence: 2 });
    const active = activity("running-command", "2026-07-18T12:00:01.000Z", { sequence: 3 });

    expect(newestActivity(active, staleIdle)).toBe(active);
    expect(resolveSessionActivity({ status: status({ isStreaming: true, activity: active }), activity: staleIdle, connection: "connected" })).toBe(active);
  });

  it("falls back to an active legacy status rather than showing idle", () => {
    const staleIdle = activity("idle", "2026-07-18T12:00:00.000Z");

    expect(resolveSessionActivity({ status: status({ isStreaming: true }), activity: staleIdle, connection: "connected" })).toMatchObject({
      state: "thinking", phase: "active", abortable: true,
    });
  });

  it("shows reconnecting instead of idle while transport state is uncertain", () => {
    expect(resolveSessionActivity({ status: status(), connection: "reconnecting" })).toMatchObject({ state: "disconnected", label: "reconnecting" });
    expect(resolveSessionActivity({ status: status(), connection: "disconnected" })).toMatchObject({ state: "unknown", label: "state unknown" });
  });

  it("returns to idle when a connected daemon snapshot is idle", () => {
    expect(resolveSessionActivity({ status: status({ activity: activity("idle", "2026-07-18T12:00:00.000Z") }), connection: "connected" })).toMatchObject({ state: "idle" });
  });

  it("overlays PiWeb-owned user-input waits", () => {
    expect(resolveSessionActivity({ status: status(), connection: "connected", waitingForInput: { requestId: "request-1" } })).toMatchObject({
      state: "waiting-input", requestId: "request-1", abortable: false,
    });
  });

  it("keeps stop visibility and status activity consistent", () => {
    const states = ["thinking", "responding", "running-tool", "running-command"] as const;
    for (const state of states) {
      const current = activity(state, "2026-07-18T12:00:00.000Z");
      expect(sessionActivityLabel(current)).not.toBe("Idle");
      expect(isSessionActivityAbortable(status({ isStreaming: true, activity: current }), current)).toBe(true);
    }
    const idle = activity("idle", "2026-07-18T12:00:00.000Z", { abortable: false });
    expect(isSessionActivityAbortable(status({ activity: idle }), idle)).toBe(false);
  });
});

describe("session activity presentation", () => {
  it("maps states to accessible labels without exposing command text", () => {
    expect(sessionActivityLabel(activity("thinking", "now"))).toBe("Thinking…");
    expect(sessionActivityLabel(activity("responding", "now"))).toBe("Responding…");
    expect(sessionActivityLabel(activity("running-tool", "now", { detail: "secret args" }))).toBe("Running tool…");
    expect(sessionActivityLabel(activity("running-command", "now", { detail: "secret command" }))).toBe("Running command…");
    expect(sessionActivityLabel(activity("waiting-permission", "now"))).toBe("Waiting for permission");
    expect(sessionActivityLabel(activity("interrupting", "now"))).toBe("Interrupting…");
    expect(sessionActivityLabel(activity("disconnected", "now"))).toBe("Reconnecting…");
    expect(sessionActivityLabel(activity("failed", "now"))).toBe("Failed");
  });

  it("formats elapsed duration for short and long operations", () => {
    const running = activity("running-command", "2026-07-18T12:00:00.000Z", { startedAt: "2026-07-18T12:00:00.000Z" });
    expect(sessionActivityElapsedMs(running, Date.parse("2026-07-18T12:02:14.000Z"))).toBe(134_000);
    expect(formatActivityElapsed(134_000)).toBe("02:14");
    expect(formatActivityElapsed(3_661_000)).toBe("01:01:01");
  });
});
