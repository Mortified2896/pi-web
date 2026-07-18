import { describe, expect, it } from "vitest";
import { SessionActivityTracker, type SessionActivityRuntimeSnapshot } from "./sessionActivityTracker";

const idle: SessionActivityRuntimeSnapshot = { isStreaming: false, isCompacting: false, isBashRunning: false, pendingMessageCount: 0 };
const streaming: SessionActivityRuntimeSnapshot = { ...idle, isStreaming: true };

function at(second: number): Date {
  return new Date(`2026-07-18T12:00:${String(second).padStart(2, "0")}.000Z`);
}

describe("SessionActivityTracker", () => {
  it("tracks thinking and responding within an active turn", () => {
    const tracker = new SessionActivityTracker();

    expect(tracker.applyEvent("s1", { type: "turn_start", turnIndex: 3 }, streaming, at(1)).current).toMatchObject({
      state: "thinking", phase: "active", turnId: "3", abortable: true,
    });
    expect(tracker.applyEvent("s1", { type: "message_update", assistantMessageEvent: { type: "thinking_delta" } }, streaming, at(2)).current.state).toBe("thinking");
    expect(tracker.applyEvent("s1", { type: "message_update", assistantMessageEvent: { type: "text_delta" } }, streaming, at(3)).current.state).toBe("responding");
  });

  it("distinguishes ordinary tools from shell commands", () => {
    const tracker = new SessionActivityTracker();

    expect(tracker.applyEvent("tool", { type: "tool_execution_start", toolCallId: "read-1", toolName: "read" }, streaming, at(1)).current).toMatchObject({
      state: "running-tool", toolCallId: "read-1", toolName: "read", startedAt: at(1).toISOString(),
    });
    expect(tracker.applyEvent("command", { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" }, streaming, at(2)).current).toMatchObject({
      state: "running-command", toolCallId: "bash-1", toolName: "bash", startedAt: at(2).toISOString(),
    });
  });

  it("never becomes idle at an assistant message boundary while a command remains open", () => {
    const tracker = new SessionActivityTracker();
    tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" }, streaming, at(1));

    const afterMessage = tracker.applyEvent("s1", { type: "message_end" }, streaming, at(2)).current;

    expect(afterMessage).toMatchObject({ state: "running-command", phase: "active", toolCallId: "bash-1", abortable: true });
    expect(afterMessage.startedAt).toBe(at(1).toISOString());
  });

  it("returns to thinking after a tool completes while the agent turn continues", () => {
    const tracker = new SessionActivityTracker();
    tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "read-1", toolName: "read" }, streaming, at(1));

    const result = tracker.applyEvent("s1", { type: "tool_execution_end", toolCallId: "read-1", toolName: "read", isError: false }, streaming, at(2)).current;

    expect(result).toMatchObject({ state: "thinking", phase: "active", abortable: true });
  });

  it("publishes failed when a tool fails after the turn has stopped", () => {
    const tracker = new SessionActivityTracker();
    tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "read-1", toolName: "read" }, streaming, at(1));

    expect(tracker.applyEvent("s1", { type: "tool_execution_end", toolCallId: "read-1", toolName: "read", isError: true }, idle, at(2)).current).toMatchObject({
      state: "failed", phase: "error", abortable: false, toolCallId: "read-1",
    });
  });

  it("publishes completed only after the agent has settled and then returns to idle", () => {
    const tracker = new SessionActivityTracker();
    tracker.applyEvent("s1", { type: "turn_start", turnIndex: 0 }, streaming, at(1));

    expect(tracker.applyEvent("s1", { type: "agent_settled" }, idle, at(2)).current.state).toBe("completed");
    expect(tracker.snapshot("s1", idle, at(3)).current.state).toBe("idle");
  });

  it("tracks interruption until the abort completes", () => {
    const tracker = new SessionActivityTracker();

    expect(tracker.markInterrupting("s1", streaming, at(1)).current).toMatchObject({ state: "interrupting", phase: "active" });
    expect(tracker.snapshot("s1", streaming, at(2)).current.state).toBe("interrupting");
    expect(tracker.mark("s1", "idle", "idle", "idle", idle, {}, "interrupt.complete", at(3)).current).toMatchObject({ state: "idle", phase: "idle" });
  });

  it("represents PiWeb-owned permission and input waits", () => {
    const tracker = new SessionActivityTracker();

    expect(tracker.mark("permission", "waiting-permission", "active", "waiting for permission", streaming, { requestId: "p1" }, "permission.requested", at(1)).current).toMatchObject({
      state: "waiting-permission", requestId: "p1", abortable: false,
    });
    expect(tracker.markWaitingInput("input", "i1", idle, at(2)).current).toMatchObject({
      state: "waiting-input", requestId: "i1", abortable: false,
    });
  });

  it("reconstructs an active command in a status snapshot", () => {
    const tracker = new SessionActivityTracker();
    tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" }, streaming, at(1));

    expect(tracker.snapshot("s1", streaming, at(20)).current).toMatchObject({
      state: "running-command", toolCallId: "bash-1", startedAt: at(1).toISOString(), abortable: true,
    });
  });

  it("handles duplicate tool start and end events idempotently", () => {
    const tracker = new SessionActivityTracker();
    const first = tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" }, streaming, at(1));
    const duplicate = tracker.applyEvent("s1", { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" }, streaming, at(2));

    expect(duplicate.current.startedAt).toBe(first.current.startedAt);
    expect(duplicate.current.sequence).toBe(first.current.sequence);
    expect(duplicate.activeToolCount).toBe(1);

    tracker.applyEvent("s1", { type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: false }, streaming, at(3));
    const duplicateEnd = tracker.applyEvent("s1", { type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: false }, streaming, at(4));
    expect(duplicateEnd.current.state).toBe("thinking");
    expect(duplicateEnd.activeToolCount).toBe(0);
  });
});
