// Stateful streaming parser for the assistant reasoning/thinking-trace
// protocol markup that some providers (notably MiniMax-M3 served through
// the local OmniRoute combo and Anthropic-style proxies that mirror its
// wire format) embed inside the assistant's `content` text.
//
// Wire problem (observed against OmniRoute `auto/best-coding` resolving
// to MiniMax-M3, captured on 2026-07-13):
//
//   1. The provider emits `reasoning_content` deltas for the actual
//      reasoning. Pi core's openai-completions parser correctly turns
//      those into a `thinking` content block, no leakage.
//
//   2. The provider then emits a literal text delta whose value is the
//      8-character string `</thinking>` (NOT an empty string). Pi core's
//      content-length filter (`content.length > 0`) passes this through
//      and appends it as the FIRST text delta of the assistant's `text`
//      content block. The block therefore begins with the visible raw
//      tag `</thinking>` which leaks into the user-visible conversation.
//
//   3. In some completions the reasoning block is empty
//      (`<think></think>`) and only the closing tag reaches the content
//      channel, producing an assistant card whose only visible text is
//      `</thinking>`.
//
//   4. The same protocol can be split across arbitrary chunk boundaries,
//      e.g. `<thi` + `nk>`, so a length-based filter is insufficient.
//
// This module exposes:
//
//   - `createReasoningProtocolParser()`: a streaming state machine that
//     consumes one chunk at a time and emits `{ thinking, answer }`
//     deltas suitable for appending to the previous assistant
//     thinking/text part.
//
//   - `stripLeadingReasoningProtocol(text)`: a one-shot helper that
//     removes a leading `</thinking>` (with arbitrary whitespace
//     before/after) from a final answer string, used when normalizing
//     already-finalized assistant messages on persisted reload.
//
//   - `scrubReasoningProtocol(text)`: defensive scrubber that removes
//     ALL stray `<think>` / `</think>` markers from a string. Used on
//     already-rendered reasoning content to prevent mid-reasoning
//     leakage.
//
// Design choice — "deferred thinking emission":
//
//   Thinking content is buffered internally until the matching close
//   tag `</think>` is observed. Only then is the accumulated thinking
//   text flushed as a `thinking` delta. This is intentionally conservative:
//
//   - If the stream ends (or a new chunk arrives from a fresh chat) with
//     an unclosed `<think>reasoning`, the parser demotes the entire
//     `<think>reasoning` block back to answer text instead of dropping
//     it on the floor or wrongly promoting it to a hidden reasoning
//     panel. This protects against a model that emits a `<think>` but
//     forgets to close it — the user still sees the content.
//
//   - If the model emits a stray `<think>` in the middle of an answer
//     that never sees a `</think>`, that text is also preserved as
//     answer content (just with the `<think>` literal scrubbed out by
//     `scrubReasoningProtocol`).
//
//   - If a stray `</think>` appears in the answer (the wire bug we are
//     primarily fixing for MiniMax-M3), the close tag is dropped on
//     completion and any accumulated thinking content (none, since no
//     open tag was seen in answer mode) is emitted as answer.
//
// Do NOT apply this parser to user prompts, tool result text, or shell
// output: users and tool outputs may legitimately contain the literal
// string `</thinking>`, and the user-facing composer / tool output
// rendering is the wrong place to strip protocol markup. Apply it only
// to assistant-generated content.

export interface ReasoningProtocolParserChunk {
  /** Content that belongs inside a `<think>...</think>` block. */
  thinking: string;
  /** Content that belongs to the final visible answer. */
  answer: string;
}

export interface ReasoningProtocolParser {
  /** Push one text chunk through the parser. Returns any emitted content. */
  feed(text: string): ReasoningProtocolParserChunk;
  /**
   * Flush any buffered tag-prefix that could not be parsed because the
   * stream ended before completing the tag. If the parser is still in
   * thinking mode (no matching close tag was seen), the accumulated
   * thinking content is demoted back to answer text. Otherwise the
   * remaining pending buffer is flushed onto the appropriate side.
   */
  end(): ReasoningProtocolParserChunk;
}

const OPEN_TAG = "<think>";        // length 7
const CLOSE_TAG = "</think>";      // length 8

function makeEmptyChunk(): ReasoningProtocolParserChunk {
  return { thinking: "", answer: "" };
}

function startsWith(text: string, at: number, candidate: string): boolean {
  if (at + candidate.length > text.length) return false;
  for (let j = 0; j < candidate.length; j += 1) {
    if (text[at + j] !== candidate[j]) return false;
  }
  return true;
}

/**
 * Strip ALL `<think>` and `</think>` markers from a string. Used as a
 * defensive scrubber on already-rendered reasoning content, where stray
 * markers from the model itself must not survive into the UI. Tool
 * result text and user prompts must NOT pass through this scrubber.
 */
export function scrubReasoningProtocol(text: string): string {
  if (text === "" || !text.includes("<")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === "<") {
      if (startsWith(text, i, OPEN_TAG)) { i += OPEN_TAG.length; continue; }
      if (startsWith(text, i, CLOSE_TAG)) { i += CLOSE_TAG.length; continue; }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip a leading `</thinking>` (with optional surrounding whitespace)
 * from a finalized assistant answer string. Used on persisted reload to
 * remove the protocol close-tag that some providers leak into the answer
 * text. Repeated close/open tags and any whitespace between them are
 * collapsed so that the user only ever sees the actual answer text.
 * Stray tags in the middle of an answer are handled at parse time by the
 * streaming parser, not here.
 */
export function stripLeadingReasoningProtocol(text: string): string {
  if (text === "") return "";
  let i = 0;
  let changed = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      changed = true;
      continue;
    }
    if (startsWith(text, i, CLOSE_TAG)) {
      i += CLOSE_TAG.length;
      changed = true;
      continue;
    }
    if (startsWith(text, i, OPEN_TAG)) {
      i += OPEN_TAG.length;
      changed = true;
      continue;
    }
    break;
  }
  return changed ? text.slice(i) : text;
}

/**
 * Build a fresh streaming parser.
 *
 * Recognised tags:
 *   - `<think>`  → switch from answer to thinking.
 *   - `</think>` → switch from thinking to answer.
 *
 * Side states (see "deferred thinking emission" in the file header):
 *
 *   - In ANSWER mode (no open tag yet seen in answer content), any text
 *     arriving is emitted immediately as answer. If a stray `</think>`
 *     completes on the answer side it is silently dropped (this is the
 *     primary fix for MiniMax-M3's wire bug — the model emits the close
 *     tag as the first content delta after reasoning_content finishes).
 *
 *   - In THINKING mode (open tag consumed, no close tag yet seen), text
 *     is buffered internally. When the matching `</think>` arrives, the
 *     entire accumulated buffer is emitted as a single `thinking` delta,
 *     and the parser returns to answer mode.
 *
 *   - Whitespace immediately after a successful `</think>` close is
 *     DROPPED so that `\n</think>\n\nfinal` becomes `final`, not
 *     `\n\nfinal`.
 *
 *   - When `end()` is called while the parser is still in thinking mode
 *     (no close tag was seen for the current open tag), the accumulated
 *     buffer is demoted and emitted as answer text instead. This keeps
 *     partial reasoning visible when the stream ends mid-thought.
 *
 *   - When a candidate tag fails to match the expected next character,
 *     the buffered characters are flushed onto the current side and the
 *     current input character is reprocessed (so no character is ever
 *     silently dropped).
 */
export function createReasoningProtocolParser(): ReasoningProtocolParser {
  let side: "answer" | "thinking" = "answer";
  let pending = "";               // buffered candidate-tag characters.
  let dropCandidate = false;      // drop the current candidate if it completes.
  let dropTrailingWhitespace = 0; // # of whitespace chars to skip after a close-tag side switch.
  let thinkingBuffer = "";        // accumulated thinking content awaiting close confirmation.
  let thinkingTagLiteral = "";    // literal `<think>` tag text, kept for end() demotion if never closed.

  const emit = (thinking: string, answer: string): ReasoningProtocolParserChunk => {
    if (thinking.length === 0 && answer.length === 0) return makeEmptyChunk();
    return { thinking, answer };
  };

  /** Flush any buffered candidate tag prefix onto the current side. */
  const flushPendingToCurrentSide = (): string => {
    if (pending.length === 0) return "";
    const flushed = pending;
    pending = "";
    dropCandidate = false;
    return flushed;
  };

  const resetCandidate = () => {
    pending = "";
    dropCandidate = false;
  };

  /**
   * Disambiguate which tag a freshly-buffered `<` will become, based on
   * the next character (which the caller has already read but not
   * processed). Sets `dropCandidate` accordingly.
   */
  const disambiguateAfterLt = (nextChar: string) => {
    if (pending !== "<") return;
    if (side === "answer") {
      // In answer mode, an open tag begins `<t` (legitimate) and a close
      // tag begins `</` (stray, drop it on completion).
      if (nextChar === "/") dropCandidate = true;
    } else {
      // side === "thinking": the only legitimate tag is `</think>`, which
      // begins `</`. Anything else (including `<t` for a re-opened
      // `<think>`) is a stray that should be dropped on completion so it
      // never leaks into the visible reasoning panel.
      if (nextChar !== "/") dropCandidate = true;
    }
  };

  /**
   * Emit one character on the appropriate side. In THINKING mode, the
   * character is buffered internally until a matching `</think>`
   * confirms the block; otherwise the character goes directly to the
   * answer delta.
   */
  const emitChar = (ch: string): string => {
    // Append to whatever buffer corresponds to the current side. The
    // returned string is the actual delta to surface to the caller.
    if (side === "thinking") {
      thinkingBuffer += ch;
      return "";
    }
    return ch;
  };

  const processOne = (ch: string): { emitted: ReasoningProtocolParserChunk; advance: 0 | 1 } => {
    // Drain trailing whitespace after a successful close-tag side switch.
    if (dropTrailingWhitespace > 0) {
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        dropTrailingWhitespace -= 1;
        return { emitted: makeEmptyChunk(), advance: 1 };
      }
      dropTrailingWhitespace = 0;
      // Fall through and re-process this character.
    }

    if (pending.length > 0) {
      const target = dropCandidate
        ? (side === "answer" ? CLOSE_TAG : OPEN_TAG)
        : (side === "answer" ? OPEN_TAG : CLOSE_TAG);
      if (pending.length < target.length && ch === target[pending.length]) {
        pending += ch;
        if (pending.length === target.length) {
          // Tag matched.
          if (dropCandidate) {
            // Stray tag on the wrong side — drop on completion.
            resetCandidate();
            return { emitted: makeEmptyChunk(), advance: 1 };
          }
          // Real side switch.
          if (side === "answer") {
            // Switching answer → thinking. Remember the literal `<think>`
            // we just consumed so that, if the block is never closed, we
            // can demote the entire tag literal + content back to answer.
            resetCandidate();
            side = "thinking";
            thinkingBuffer = "";
            thinkingTagLiteral = OPEN_TAG;
            return { emitted: makeEmptyChunk(), advance: 1 };
          }
          // Switching thinking → answer.
          // Flush the accumulated thinking buffer as a thinking delta.
          const thinkingFlush = thinkingBuffer;
          thinkingBuffer = "";
          thinkingTagLiteral = "";
          resetCandidate();
          side = "answer";
          dropTrailingWhitespace = 8;
          return { emitted: emit(thinkingFlush, ""), advance: 1 };
        }
        return { emitted: makeEmptyChunk(), advance: 1 };
      }
      // Candidate fails. Flush the buffered characters onto the current
      // side, then reprocess this character.
      const flushed = flushPendingToCurrentSide();
      const thinkingDelta = "";
      let answerDelta = "";
      if (side === "thinking") {
        thinkingBuffer += flushed;
      } else {
        answerDelta = flushed;
      }
      return { emitted: emit(thinkingDelta, answerDelta), advance: 0 };
    }

    // No candidate in progress.
    if (ch === "<") {
      pending = "<";
      return { emitted: makeEmptyChunk(), advance: 1 };
    }
    const charDelta = emitChar(ch);
    return {
      emitted: charDelta.length === 0 ? makeEmptyChunk() : emit("", charDelta),
      advance: 1,
    };
  };

  const feed = (input: string): ReasoningProtocolParserChunk => {
    if (input.length === 0) return makeEmptyChunk();
    let thinkingDelta = "";
    let answerDelta = "";
    const take = (chunk: ReasoningProtocolParserChunk) => {
      if (chunk.thinking !== "") thinkingDelta += chunk.thinking;
      if (chunk.answer !== "") answerDelta += chunk.answer;
    };

    let i = 0;
    let safety = input.length * 4 + 8;
    while (i < input.length) {
      if (safety-- <= 0) {
        // Defensive: flush pending and bail.
        const flushed = flushPendingToCurrentSide();
        if (side === "thinking") thinkingBuffer += flushed;
        else answerDelta += flushed;
        take(emit(thinkingDelta, answerDelta));
        return { thinking: thinkingDelta, answer: answerDelta };
      }
      const current = input[i];
      if (current === undefined) break;
      if (pending === "<") disambiguateAfterLt(current);
      const { emitted, advance } = processOne(current);
      take(emitted);
      i += advance;
    }

    return { thinking: thinkingDelta, answer: answerDelta };
  };

  const end = (): ReasoningProtocolParserChunk => {
    // Flush any pending candidate prefix.
    const flushed = flushPendingToCurrentSide();
    let answerDelta = "";
    if (side === "thinking") {
      // Unclosed thinking block. Demote the entire accumulated content
      // (including the `<think>` tag literal we consumed on entry) back
      // to answer text so the user can still see what the model wrote.
      answerDelta = thinkingTagLiteral + thinkingBuffer + flushed;
      thinkingBuffer = "";
      thinkingTagLiteral = "";
      return emit("", answerDelta);
    }
    if (flushed.length > 0) answerDelta = flushed;
    return emit("", answerDelta);
  };

  return { feed, end };
}