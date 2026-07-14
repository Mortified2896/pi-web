import {
  createReasoningProtocolParser,
  scrubReasoningProtocol,
  stripLeadingReasoningProtocol,
} from "./reasoningProtocol";
import type { ChatLine, ChatPart, ToolExecutionPart, ToolPreview } from "./components/shared";

export function normalizeMessages(messages: unknown[]): ChatLine[] {
  return coalesceToolExecutions(messages.flatMap(normalizeMessage)).filter((message) => message.parts.length > 0);
}

export function textMessage(role: ChatLine["role"], text: string): ChatLine {
  return { role, parts: [{ type: "text", text }] };
}

export function withMessageMeta(line: ChatLine, rawMessage: unknown): ChatLine {
  const meta = normalizeMeta(rawMessage);
  return meta === undefined ? line : { ...line, meta };
}

// Per-message stateful parser for live assistant streaming. Keyed by the
// ChatLine index it was created on so that tool calls / user turns reset
// the parser. Stored as a module-level WeakMap so we don't have to thread
// state through every caller in chatTranscript.ts. Cleared whenever the
// owning message is replaced, removed, or finalized.
const assistantStreamParsers = new WeakMap<ChatLine, ReturnType<typeof createReasoningProtocolParser>>();

function getOrCreateAssistantParser(message: ChatLine): ReturnType<typeof createReasoningProtocolParser> {
  let parser = assistantStreamParsers.get(message);
  if (parser === undefined) {
    parser = createReasoningProtocolParser();
    assistantStreamParsers.set(message, parser);
  }
  return parser;
}

export function appendText(messages: ChatLine[], role: ChatLine["role"], text: string): ChatLine[] {
  if (text === "") return messages;
  if (role !== "assistant") {
    // User, tool, and shell text passes through verbatim: a user prompt or
    // tool result may legitimately contain the literal string
    // `</thinking>` and must never be scrubbed.
    return appendRawText(messages, role, text);
  }
  // Assistant text: route through the streaming parser so that a literal
  // `</thinking>` arriving as the first text delta after reasoning_content
  // (or split across chunk boundaries) is dropped instead of leaking.
  const last = messages.at(-1);
  if (last?.role !== "assistant") {
    // New assistant message — create a parser and consume the chunk.
    const newMessage: ChatLine = { role: "assistant", parts: [] };
    const parser = getOrCreateAssistantParser(newMessage);
    const out = parser.feed(text);
    return finishAssistantChunk([...messages, newMessage], newMessage, out);
  }
  const parser = getOrCreateAssistantParser(last);
  const out = parser.feed(text);
  return finishAssistantChunk(messages, last, out);
}

function appendRawText(messages: ChatLine[], role: ChatLine["role"], text: string): ChatLine[] {
  const last = messages.at(-1);
  const lastPart = last?.parts.at(-1);
  if (last?.role === role && lastPart?.type === "text") {
    return [
      ...messages.slice(0, -1),
      { ...last, parts: [...last.parts.slice(0, -1), { ...lastPart, text: lastPart.text + text }] },
    ];
  }
  if (last?.role === role) return [...messages.slice(0, -1), { ...last, parts: [...last.parts, { type: "text", text }] }];
  return [...messages, textMessage(role, text)];
}

/**
 * Apply a parser-emitted chunk to the assistant message. The parser may
 * emit a `thinking` delta (e.g. when an in-stream `<think>` opens a
 * reasoning block on the answer side) and/or an `answer` delta (e.g.
 * after a `</think>` closes the block, or for plain answer text). Both
 * deltas must land on the same assistant message — we never insert a
 * new message mid-stream.
 */
function finishAssistantChunk(
  messages: ChatLine[],
  message: ChatLine,
  out: { thinking: string; answer: string },
): ChatLine[] {
  if (out.thinking === "" && out.answer === "") {
    // The parser dropped the chunk entirely (e.g. a lone `</thinking>` tag).
    // If the assistant message was created earlier in this same call but is
    // still empty, do not commit it to the list — the user would otherwise
    // see a card whose only visible text was the dropped protocol marker.
    if (message.parts.length === 0) {
      const index = messages.indexOf(message);
      if (index >= 0) {
        const next = messages.slice();
        next.splice(index, 1);
        assistantStreamParsers.delete(message);
        return next;
      }
    }
    return messages;
  }
  // Build the new parts: start from the message's current parts and append
  // whichever deltas the parser emitted, preserving order. We do not
  // collapse the existing trailing thinking/text part here because the
  // parser has already decided which side the delta belongs on.
  let parts: ChatPart[] = message.parts.slice();
  if (out.thinking !== "") {
    const lastPart = parts.at(-1);
    if (lastPart?.type === "thinking") {
      parts = [...parts.slice(0, -1), { ...lastPart, text: lastPart.text + out.thinking }];
    } else {
      parts = [...parts, { type: "thinking", text: out.thinking }];
    }
  }
  if (out.answer !== "") {
    const lastPart = parts.at(-1);
    if (lastPart?.type === "text") {
      parts = [...parts.slice(0, -1), { ...lastPart, text: lastPart.text + out.answer }];
    } else {
      parts = [...parts, { type: "text", text: out.answer }];
    }
  }
  const updated: ChatLine = { ...message, parts };
  return replaceAssistantMessage(messages, message, updated);
}

function replaceAssistantMessage(messages: ChatLine[], previous: ChatLine, next: ChatLine): ChatLine[] {
  const index = messages.indexOf(previous);
  if (index < 0) {
    // Parser was created for a ChatLine that is no longer in the list
    // (e.g. message was replaced by the final-event handler). Re-anchor
    // the parser to the new line so subsequent deltas still work.
    const parser = assistantStreamParsers.get(previous);
    assistantStreamParsers.delete(previous);
    if (parser !== undefined) {
      assistantStreamParsers.set(next, parser);
    } else {
      assistantStreamParsers.set(next, createReasoningProtocolParser());
    }
    return [...messages, next];
  }
  // Re-key the existing parser to the new ChatLine reference so its
  // accumulated state (pending tag prefixes, dropCandidate flag, side
  // machine state) survives the in-place replacement.
  const parser = assistantStreamParsers.get(previous);
  assistantStreamParsers.delete(previous);
  if (parser !== undefined) {
    assistantStreamParsers.set(next, parser);
  } else {
    assistantStreamParsers.set(next, createReasoningProtocolParser());
  }
  return [...messages.slice(0, index), next, ...messages.slice(index + 1)];
}

export function appendThinking(messages: ChatLine[], text: string): ChatLine[] {
  if (text === "") return messages;
  // Defensive: scrub stray protocol markers from streamed reasoning
  // content. The streaming parser already routes `<think>` and
  // `</think>` markers as the side-switch boundaries, so by the time
  // text reaches appendThinking it should never contain a literal
  // `<think>` or `</thinking>`. We scrub here as a belt-and-braces guard
  // so a malformed model that emits `</thinking>` as a thinking delta
  // (instead of a text delta) does not leak.
  const cleaned = scrubReasoningProtocol(text);
  if (cleaned === "") return messages;
  const last = messages.at(-1);
  const lastPart = last?.parts.at(-1);
  if (last?.role === "assistant" && lastPart?.type === "thinking") {
    const previous = last;
    const next: ChatLine = { ...last, parts: [...last.parts.slice(0, -1), { ...lastPart, text: lastPart.text + cleaned }] };
    rekeyAssistantParser(previous, next);
    return [
      ...messages.slice(0, -1),
      next,
    ];
  }
  if (last?.role === "assistant") {
    const previous = last;
    const next: ChatLine = { ...last, parts: [...last.parts, { type: "thinking", text: cleaned }] };
    rekeyAssistantParser(previous, next);
    return [...messages.slice(0, -1), next];
  }
  return [...messages, { role: "assistant", parts: [{ type: "thinking", text: cleaned }] }];
}

/** Re-anchor the per-message streaming parser to a replacement ChatLine. */
function rekeyAssistantParser(previous: ChatLine, next: ChatLine): void {
  const parser = assistantStreamParsers.get(previous);
  if (parser === undefined) return;
  assistantStreamParsers.delete(previous);
  assistantStreamParsers.set(next, parser);
}

export function normalizeMessage(message: unknown): ChatLine[] {
  if (isChatLine(message)) return [message];
  if (getString(message, "role") === "bashExecution") return [withMessageMeta(normalizeBashExecution(message), message)];
  const role = normalizeRole(getString(message, "role"));
  const parts = normalizeContent(getProperty(message, "content"), message, role);
  const skillLines = role === "user" ? normalizeSkillInvocation(parts) : undefined;
  if (skillLines !== undefined) return skillLines.map((line) => withMessageMeta(line, message));
  const source = normalizeSource(message);
  if (role === "tool") return [withMessageMeta({ role, parts, ...(source === undefined ? {} : { source }) }, message)];

  const visible = parts.filter((part) => part.type !== "empty");
  const displayRole = role === "assistant" && visible.length > 0 && visible.every((part) => part.type === "skillRead") ? "skill" : role;
  const lines = visible.length > 0 ? [withMessageMeta({ role: displayRole, parts: visible, ...(source === undefined ? {} : { source }) }, message)] : [];
  const errorLine = assistantErrorLine(message);
  return errorLine === undefined ? lines : [...lines, withMessageMeta(errorLine, message)];
}

function assistantErrorLine(message: unknown): ChatLine | undefined {
  if (getString(message, "role") !== "assistant" || getString(message, "stopReason") !== "error") return undefined;
  const errorMessage = getString(message, "errorMessage")?.trim();
  const detail = errorMessage === undefined || errorMessage === "" ? "The model returned an error." : errorMessage;
  return textMessage("system", `Model response failed: ${detail}`);
}

function isChatLine(message: unknown): message is ChatLine {
  const role = getString(message, "role");
  return (role === "user" || role === "assistant" || role === "tool" || role === "system" || role === "bash" || role === "skill")
    && Array.isArray(getProperty(message, "parts"));
}

function normalizeSkillInvocation(parts: ChatPart[]): ChatLine[] | undefined {
  if (parts.length !== 1 || parts[0]?.type !== "text") return undefined;
  const skill = parseSkillBlock(parts[0].text);
  if (skill === undefined) return undefined;
  return [
    { role: "user", parts: [{ type: "skillInvocation", name: skill.name, location: skill.location, content: skill.content }] },
    ...(skill.userMessage === undefined ? [] : [{ role: "user" as const, parts: [{ type: "text" as const, text: skill.userMessage }] }]),
  ];
}

function parseSkillBlock(text: string): { name: string; location: string; content: string; userMessage?: string } | undefined {
  const match = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(text);
  if (match === null) return undefined;
  const userMessage = match[4]?.trim();
  return {
    name: match[1] ?? "skill",
    location: match[2] ?? "",
    content: match[3] ?? "",
    ...(userMessage === undefined || userMessage === "" ? {} : { userMessage }),
  };
}

function normalizeSource(message: unknown): ChatLine["source"] | undefined {
  const source = getString(message, "source");
  if (source === "compaction" || source === "branch_summary") return source;
  return undefined;
}

function normalizeMeta(message: unknown): ChatLine["meta"] | undefined {
  const timestamp = normalizeTimestamp(getProperty(message, "timestamp"));
  const model = normalizeModel(message);
  if (timestamp === undefined && model === undefined) return undefined;
  return { ...(timestamp === undefined ? {} : { timestamp }), ...(model === undefined ? {} : { model }) };
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== "string" || value === "") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function normalizeModel(message: unknown): NonNullable<ChatLine["meta"]>["model"] | undefined {
  if (getString(message, "role") !== "assistant") return undefined;
  const provider = getString(message, "provider");
  const id = getString(message, "model");
  const responseId = getString(message, "responseModel");
  if ((provider === undefined || provider === "") && (id === undefined || id === "") && (responseId === undefined || responseId === "")) return undefined;
  return {
    ...(provider === undefined || provider === "" ? {} : { provider }),
    ...(id === undefined || id === "" ? {} : { id }),
    ...(responseId === undefined || responseId === "" ? {} : { responseId }),
  };
}

function normalizeBashExecution(message: unknown): ChatLine {
  const command = getString(message, "command") ?? "";
  const lines = getBoolean(message, "excludeFromContext") === true ? ["excluded from context", "", `$ ${command}`] : [`$ ${command}`];
  const output = getProperty(message, "output");
  if (output != null) lines.push("", stringifyPrimitive(output));
  const exitCode = getProperty(message, "exitCode");
  if (exitCode != null) lines.push("", `exit ${stringifyPrimitive(exitCode)}`);
  if (getBoolean(message, "cancelled") === true) lines.push("", "cancelled");
  if (getBoolean(message, "truncated") === true) lines.push("", "output truncated");
  const fullOutputPath = getString(message, "fullOutputPath");
  if (fullOutputPath !== undefined && fullOutputPath !== "") lines.push("", `full output: ${fullOutputPath}`);
  return { role: "bash", parts: [{ type: "text", text: lines.join("\n") }] };
}

function normalizeRole(role: unknown): ChatLine["role"] {
  if (role === "assistant") return "assistant";
  if (role === "user") return "user";
  if (role === "toolResult") return "tool";
  return "system";
}

function normalizeContent(content: unknown, message: unknown, role: ChatLine["role"]): ChatPart[] {
  if (typeof content === "string") return content !== "" ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return objectFallback(content);

  return content.flatMap((part): ChatPart[] => {
    const type = getString(part, "type");
    const text = getString(part, "text");
    if (type === "text") {
      if (text === undefined || text === "") return [];
      // Some providers (notably MiniMax-M3 served through OmniRoute's
      // auto/best-coding combo) emit a literal `</thinking>` text delta
      // after the reasoning_content deltas. Strip it on persisted reload
      // so the user-visible conversation never contains the raw tag.
      const cleaned = role === "assistant" ? stripLeadingReasoningProtocol(text) : text;
      return cleaned !== "" ? [{ type: "text", text: cleaned }] : [];
    }
    if (type === "thinking") {
      const thinking = getString(part, "thinking") ?? text;
      if (thinking === undefined || thinking === "") return [];
      // Defensive: scrub any stray protocol markers from the reasoning
      // text on persisted reload so the rendered thinking panel never
      // contains `<think>` or `</thinking>` literals.
      const cleaned = scrubReasoningProtocol(thinking);
      return cleaned !== "" ? [{ type: "thinking", text: cleaned }] : [];
    }
    if (type === "toolCall") {
      const toolName = getString(part, "name") ?? "tool";
      const args = getProperty(part, "arguments");
      const toolCallId = getString(part, "id");
      const skillRead = toolName === "read" ? parseSkillReadPath(getString(args, "path")) : undefined;
      if (skillRead !== undefined) return [{ type: "skillRead", ...skillRead, ...(toolCallId === undefined ? {} : { toolCallId }) }];
      return [{ type: "toolCall", ...(toolCallId === undefined ? {} : { toolCallId }), toolName, summary: summarizeArgs(args), ...(args === undefined ? {} : { args }) }];
    }
    if (type === "image") {
      const data = getString(part, "data");
      const mimeType = getString(part, "mimeType");
      if (data !== undefined && data !== "" && mimeType !== undefined && mimeType !== "") return [{ type: "image", mimeType, data }];
      return [{ type: "text", text: "[image]" }];
    }
    return objectFallback(part);
  }).map((part) => part.type === "text" && getString(message, "role") === "toolResult"
    ? toolResultPartFromText(part.text, message)
    : part);
}

function toolResultPartFromText(text: string, message: unknown): Extract<ChatPart, { type: "toolResult" }> {
  const toolCallId = getString(message, "toolCallId");
  const content = getProperty(message, "content");
  const details = getProperty(message, "details");
  return {
    type: "toolResult",
    ...(toolCallId === undefined ? {} : { toolCallId }),
    toolName: getString(message, "toolName") ?? "tool",
    text,
    ...(content === undefined ? {} : { content }),
    ...(details === undefined ? {} : { details }),
    isError: getBoolean(message, "isError") === true,
  };
}

function parseSkillReadPath(path: string | undefined): { name: string; path: string } | undefined {
  if (path === undefined || path === "") return undefined;
  const normalized = path.replace(/\\/g, "/");
  if (!normalized.endsWith("/SKILL.md") && normalized !== "SKILL.md") return undefined;
  const name = normalized.split("/").at(-2);
  if (name === undefined || name === "") return undefined;
  return { name, path };
}

function coalesceToolExecutions(lines: ChatLine[]): ChatLine[] {
  const result: ChatLine[] = [];
  const pendingTools = new Map<string, { lineIndex: number; partIndex: number }>();

  for (const line of lines) {
    let passthroughParts: ChatPart[] = [];
    const metadata = { ...(line.source === undefined ? {} : { source: line.source }), ...(line.meta === undefined ? {} : { meta: line.meta }) };
    const flushPassthrough = () => {
      if (passthroughParts.length === 0) return;
      result.push({ role: line.role, parts: passthroughParts, ...metadata });
      passthroughParts = [];
    };

    for (const part of line.parts) {
      if (part.type === "toolCall") {
        flushPassthrough();
        const execution = toolExecutionFromCall(part);
        const lineIndex = result.length;
        result.push({ role: "tool", parts: [execution], ...metadata });
        if (execution.toolCallId !== undefined) pendingTools.set(execution.toolCallId, { lineIndex, partIndex: 0 });
        continue;
      }

      if (part.type === "toolResult") {
        const target = part.toolCallId === undefined ? undefined : pendingTools.get(part.toolCallId);
        if (target !== undefined && mergeToolResultInto(result, target, part)) {
          pendingTools.delete(part.toolCallId ?? "");
          continue;
        }
      }

      passthroughParts.push(part);
    }

    flushPassthrough();
  }

  return result;
}

function toolExecutionFromCall(part: Extract<ChatPart, { type: "toolCall" }>): ToolExecutionPart {
  return {
    type: "toolExecution",
    ...(part.toolCallId === undefined ? {} : { toolCallId: part.toolCallId }),
    toolName: part.toolName,
    summary: part.summary,
    ...(part.args === undefined ? {} : { args: part.args }),
    status: "pending",
  };
}

function mergeToolResultInto(lines: ChatLine[], target: { lineIndex: number; partIndex: number }, result: Extract<ChatPart, { type: "toolResult" }>): boolean {
  const line = lines[target.lineIndex];
  const current = line?.parts[target.partIndex];
  if (line === undefined || current?.type !== "toolExecution") return false;
  const preview = previewFromDetails(result.details) ?? current.preview;
  const next: ToolExecutionPart = {
    ...current,
    status: result.isError ? "error" : "success",
    resultText: result.text,
    ...(result.content === undefined ? {} : { content: result.content }),
    ...(result.details === undefined ? {} : { details: result.details }),
    ...(preview === undefined ? {} : { preview }),
  };
  lines[target.lineIndex] = { ...line, parts: [...line.parts.slice(0, target.partIndex), next, ...line.parts.slice(target.partIndex + 1)] };
  return true;
}

export function previewFromDetails(details: unknown): ToolPreview | undefined {
  const preview = getProperty(details, "preview");
  if (!isRecord(preview)) return undefined;
  const diff = getString(preview, "diff");
  const error = getString(preview, "error");
  const firstChangedLine = getNumber(preview, "firstChangedLine");
  if (diff === undefined && error === undefined && firstChangedLine === undefined) return undefined;
  return {
    ...(diff === undefined ? {} : { diff }),
    ...(error === undefined ? {} : { error }),
    ...(firstChangedLine === undefined ? {} : { firstChangedLine }),
  };
}

function objectFallback(value: unknown): ChatPart[] {
  if (value == null) return [];
  if (typeof value === "object") return [{ type: "text", text: summarizeArgs(value) }];
  return [{ type: "text", text: stringifyPrimitive(value) }];
}

export function summarizeArgs(args: unknown): string {
  if (!isRecord(args)) return stringifyPrimitive(args);
  const command = getString(args, "command");
  if (command !== undefined) return command;
  const path = getString(args, "path");
  if (path !== undefined) return path;
  if (typeof args["oldText"] === "string" && typeof args["newText"] === "string") return "edit text replacement";
  const edits = args["edits"];
  if (Array.isArray(edits)) return `${String(edits.length)} edit${edits.length === 1 ? "" : "s"}`;
  const entries = Object.entries(args).filter(([, value]) => value != null).slice(0, 3);
  return entries.map(([key, value]) => `${key}: ${shortValue(value)}`).join(" · ");
}

function shortValue(value: unknown): string {
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 77)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${String(value.length)} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object" && value !== null) return "object";
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getProperty(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function getString(value: unknown, key: string): string | undefined {
  const property = getProperty(value, key);
  return typeof property === "string" ? property : undefined;
}

function getBoolean(value: unknown, key: string): boolean | undefined {
  const property = getProperty(value, key);
  return typeof property === "boolean" ? property : undefined;
}

function getNumber(value: unknown, key: string): number | undefined {
  const property = getProperty(value, key);
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function stringifyPrimitive(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return "";
}
