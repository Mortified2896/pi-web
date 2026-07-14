import { describe, expect, it } from "vitest";
import { appendText, appendThinking, normalizeMessage, normalizeMessages, textMessage } from "./chatMessages";

describe("chat message normalization", () => {
  it("normalizes simple text messages and drops empty content", () => {
    expect(normalizeMessages([
      { role: "user", content: "hello" },
      { role: "assistant", content: "" },
      { role: "unknown", content: "system text" },
    ])).toEqual([
      textMessage("user", "hello"),
      textMessage("system", "system text"),
    ]);
  });

  it("preserves already-normalized chat lines", () => {
    const line = { role: "assistant" as const, parts: [{ type: "text" as const, text: "cached" }] };

    expect(normalizeMessage(line)).toEqual([line]);
    expect(normalizeMessages([{ role: "user", content: "raw" }, line])).toEqual([textMessage("user", "raw"), line]);
  });

  it("normalizes tool calls and tool results", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }] })).toEqual([
      { role: "assistant", parts: [{ type: "toolCall", toolName: "bash", summary: "npm test", args: { command: "npm test" } }] },
    ]);
    expect(normalizeMessage({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "failed" }] })).toEqual([
      { role: "tool", parts: [{ type: "toolResult", toolName: "bash", text: "failed", content: [{ type: "text", text: "failed" }], isError: true }] },
    ]);
  });

  it("normalizes image content into image parts", () => {
    expect(normalizeMessage({ role: "user", content: [{ type: "text", text: "see this" }, { type: "image", mimeType: "image/png", data: "QUJD" }] })).toEqual([
      { role: "user", parts: [{ type: "text", text: "see this" }, { type: "image", mimeType: "image/png", data: "QUJD" }] },
    ]);
  });

  it("falls back to a placeholder for image content without data", () => {
    expect(normalizeMessage({ role: "user", content: [{ type: "image", mimeType: "image/png" }] })).toEqual([
      { role: "user", parts: [{ type: "text", text: "[image]" }] },
    ]);
  });

  it("shows assistant model errors as system chat messages", () => {
    expect(normalizeMessage({ role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limit", timestamp: "2026-05-09T12:00:00.000Z", provider: "openai", model: "gpt-4.1" })).toEqual([
      { role: "system", parts: [{ type: "text", text: "Model response failed: 429 rate limit" }], meta: { timestamp: "2026-05-09T12:00:00.000Z", model: { provider: "openai", id: "gpt-4.1" } } },
    ]);
  });

  it("keeps partial assistant content and adds a visible error line", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "text", text: "partial answer" }], stopReason: "error", errorMessage: "connection lost" })).toEqual([
      textMessage("assistant", "partial answer"),
      textMessage("system", "Model response failed: connection lost"),
    ]);
  });

  it("extracts skill invocation blocks into dedicated skill and user messages", () => {
    expect(normalizeMessage({ role: "user", content: "<skill name=\"playwright\" location=\"/skills/playwright\">\nUse browser\n</skill>\n\nNow test the UI" })).toEqual([
      { role: "user", parts: [{ type: "skillInvocation", name: "playwright", location: "/skills/playwright", content: "Use browser" }] },
      textMessage("user", "Now test the UI"),
    ]);
  });

  it("normalizes skill reads into skill chat lines", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "/home/user/.agents/skills/playwright/SKILL.md" } }] })).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/home/user/.agents/skills/playwright/SKILL.md" }] },
    ]);
  });

  it("pairs tool calls and results into execution cards when normalizing history", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] } }] },
      { role: "toolResult", toolCallId: "edit-1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new" }, isError: false },
    ])).toEqual([
      {
        role: "tool",
        parts: [{
          type: "toolExecution",
          toolCallId: "edit-1",
          toolName: "edit",
          summary: "src/app.ts",
          args: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] },
          status: "success",
          resultText: "ok",
          content: [{ type: "text", text: "ok" }],
          details: { diff: "-1 old\n+1 new" },
        }],
      },
    ]);
  });

  it("formats bash execution records as bash chat lines", () => {
    expect(normalizeMessage({
      role: "bashExecution",
      command: "npm test",
      excludeFromContext: true,
      output: "ok",
      exitCode: 0,
      truncated: true,
      fullOutputPath: "/tmp/out.log",
    })).toEqual([
      textMessage("bash", "excluded from context\n\n$ npm test\n\nok\n\nexit 0\n\noutput truncated\n\nfull output: /tmp/out.log"),
    ]);
  });
});

describe("appendText", () => {
  it("appends to the previous same-role text message", () => {
    expect(appendText([textMessage("assistant", "hello")], "assistant", " world")).toEqual([
      textMessage("assistant", "hello world"),
    ]);
  });

  it("starts a new message when role does not match", () => {
    expect(appendText([textMessage("user", "hello")], "assistant", "hi")).toEqual([
      textMessage("user", "hello"),
      textMessage("assistant", "hi"),
    ]);
  });

  it("adds a text part to the previous same-role non-text message", () => {
    expect(appendText([{ role: "assistant", parts: [{ type: "thinking", text: "plan" }] }], "assistant", "answer")).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "answer" }] },
    ]);
  });
});

describe("appendThinking", () => {
  it("appends thinking deltas to the previous assistant thinking part", () => {
    expect(appendThinking([{ role: "assistant", parts: [{ type: "thinking", text: "pla" }] }], "n")).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }] },
    ]);
  });

  it("adds a thinking part to the previous assistant message", () => {
    expect(appendThinking([textMessage("assistant", "answer")], "plan")).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "answer" }, { type: "thinking", text: "plan" }] },
    ]);
  });
});

describe("reasoning-protocol scrubbing on persisted reload", () => {
  // These cover the MiniMax-M3 wire bug observed on 2026-07-13: the model
  // emits a literal `</think>` text delta after the reasoning_content
  // deltas, which lands in the persisted JSONL as the first text part of
  // the assistant's final content array. Without scrubbing, the rendered
  // conversation begins with the visible tag `</think>`.

  it("strips a leading `</think>` from assistant text on reload", () => {
    expect(normalizeMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "let me think" },
        { type: "text", text: "</think># Heading" },
      ],
    })).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "let me think" }, { type: "text", text: "# Heading" }] },
    ]);
  });

  it("strips a leading `</think>` even when the reasoning block is empty", () => {
    expect(normalizeMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "</think>final answer" },
      ],
    })).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "final answer" }] },
    ]);
  });

  it("scrubs stray protocol markers from thinking content on reload", () => {
    expect(normalizeMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step 1<think>oops</think>step 2" },
        { type: "text", text: "answer" },
      ],
    })).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "step 1oopsstep 2" }, { type: "text", text: "answer" }] },
    ]);
  });

  it("does not scrub `</think>` from user or tool result content", () => {
    // A user prompt may legitimately contain the literal string.
    expect(normalizeMessages([
      { role: "user", content: "use </think> as a delimiter" },
      { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "before </think> after" }] },
    ])).toEqual([
      textMessage("user", "use </think> as a delimiter"),
      { role: "tool", parts: [{ type: "toolResult", toolName: "bash", text: "before </think> after", content: [{ type: "text", text: "before </think> after" }], isError: false }] },
    ]);
  });
});

describe("reasoning-protocol scrubbing on live streaming", () => {
  // Cover the streaming entry points used by chatTranscript.ts. The model
  // emits `reasoning_content` deltas (which become assistant.thinking
  // events routed to appendThinking) followed by a literal `</think>`
  // text delta (which becomes an assistant.delta event routed to
  // appendText). The bug we are fixing: the `</think>` text delta
  // must not leak into the user-visible answer.

  it("drops a lone `</think>` text delta from the assistant", () => {
    const after = appendText(
      [{ role: "assistant", parts: [{ type: "thinking", text: "let me think" }] }],
      "assistant",
      "</think>",
    );
    expect(after).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "let me think" }] },
    ]);
  });

  it("drops a `</think>` text delta even when no reasoning block exists", () => {
    const after = appendText([], "assistant", "</think>");
    // The lone `</think>` must not produce a visible assistant card.
    expect(after).toEqual([]);
  });

  it("drops a `</think>` text delta and appends the following answer", () => {
    const messages: ReturnType<typeof appendThinking> = appendThinking(
      appendThinking([], "step 1"),
      " step 2",
    );
    const after = appendText(messages, "assistant", "final answer");
    expect(after).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "step 1 step 2" }, { type: "text", text: "final answer" }] },
    ]);
  });

  it("handles a `</think>` text delta split across two streaming chunks", () => {
    const messages: ReturnType<typeof appendThinking> = appendThinking(
      appendThinking([], "step 1"),
      " step 2",
    );
    const a = appendText(messages, "assistant", "</thi");
    // The split first half must not be appended to the trailing text part
    // (there is no trailing text part), but must also not be visible
    // to the user.
    expect(a).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "step 1 step 2" }] },
    ]);
    const b = appendText(a, "assistant", "nk>");
    // The completed `</think>` tag is dropped.
    expect(b).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "step 1 step 2" }] },
    ]);
    const c = appendText(b, "assistant", "final answer");
    expect(c).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "step 1 step 2" }, { type: "text", text: "final answer" }] },
    ]);
  });

  it("does not scrub `</think>` from user prompts or tool text", () => {
    // A user prompt may legitimately contain the literal string.
    expect(appendText([], "user", "type </think> please")).toEqual([
      textMessage("user", "type </think> please"),
    ]);
    expect(appendText([], "tool", "</think>")).toEqual([
      textMessage("tool", "</think>"),
    ]);
  });
});
