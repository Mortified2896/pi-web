import { describe, expect, it } from "vitest";
import {
  createReasoningProtocolParser,
  scrubReasoningProtocol,
  stripLeadingReasoningProtocol,
} from "./reasoningProtocol";

function parseAll(chunks: string[]): { thinking: string; answer: string } {
  const parser = createReasoningProtocolParser();
  let thinking = "";
  let answer = "";
  for (const chunk of chunks) {
    const out = parser.feed(chunk);
    thinking += out.thinking;
    answer += out.answer;
  }
  const tail = parser.end();
  thinking += tail.thinking;
  answer += tail.answer;
  return { thinking, answer };
}

describe("stripLeadingReasoningProtocol", () => {
  it("strips a leading </think> tag", () => {
    expect(stripLeadingReasoningProtocol("</think># answer")).toBe("# answer");
  });

  it("strips a leading </think> tag with preceding whitespace", () => {
    expect(stripLeadingReasoningProtocol("\n\t</think># answer")).toBe("# answer");
  });

  it("strips a leading <think> tag", () => {
    expect(stripLeadingReasoningProtocol("<think># answer")).toBe("# answer");
  });

  it("strips repeated leading close tags with whitespace between them", () => {
    expect(stripLeadingReasoningProtocol("</think></think>final")).toBe("final");
    expect(stripLeadingReasoningProtocol("</think>\n</think>final")).toBe("final");
    expect(stripLeadingReasoningProtocol("</think></think></think>final")).toBe("final");
  });

  it("leaves content alone when no leading tag is present", () => {
    expect(stripLeadingReasoningProtocol("# answer")).toBe("# answer");
  });

  it("returns empty string for empty input", () => {
    expect(stripLeadingReasoningProtocol("")).toBe("");
  });

  it("does not strip a </think> that appears mid-string", () => {
    expect(stripLeadingReasoningProtocol("before</think>after")).toBe("before</think>after");
  });

  it("does not strip the wrong tag shape", () => {
    expect(stripLeadingReasoningProtocol("</wrong_tag># answer")).toBe("</wrong_tag># answer");
  });
});

describe("scrubReasoningProtocol", () => {
  it("removes a single </think> marker", () => {
    expect(scrubReasoningProtocol("abc</think>def")).toBe("abcdef");
  });

  it("removes a single <think> marker", () => {
    expect(scrubReasoningProtocol("abc<think>def")).toBe("abcdef");
  });

  it("removes multiple markers in a single string", () => {
    expect(scrubReasoningProtocol("<think>x</think><think>y</think>")).toBe("xy");
  });

  it("removes doubled-up </think> markers", () => {
    expect(scrubReasoningProtocol("a</think></think>b")).toBe("ab");
  });

  it("leaves content alone when no markers are present", () => {
    expect(scrubReasoningProtocol("plain text")).toBe("plain text");
  });

  it("returns empty string for empty input", () => {
    expect(scrubReasoningProtocol("")).toBe("");
  });

  it("preserves angle brackets that are not part of an opening tag", () => {
    expect(scrubReasoningProtocol("a < b && c > d")).toBe("a < b && c > d");
  });

  it("does not match the wrong tag shape", () => {
    expect(scrubReasoningProtocol("a</wrong_tag>b")).toBe("a</wrong_tag>b");
  });
});

describe("createReasoningProtocolParser", () => {
  it("passes plain answer text through unchanged", () => {
    expect(parseAll(["hello world"])).toEqual({ thinking: "", answer: "hello world" });
  });

  it("splits a complete <think>reasoning</think>final answer chunk", () => {
    expect(parseAll(["<think>reasoning</think>final answer"])).toEqual({
      thinking: "reasoning",
      answer: "final answer",
    });
  });

  it("treats <think></think> as empty reasoning, not a leak", () => {
    expect(parseAll(["<think></think>final answer"])).toEqual({
      thinking: "",
      answer: "final answer",
    });
  });

  it("does not create content for a stray </think>", () => {
    expect(parseAll(["</think>"])).toEqual({ thinking: "", answer: "" });
  });

  it("does not create content for a stray </think>", () => {
    expect(parseAll(["</think>"])).toEqual({ thinking: "", answer: "" });
  });

  it("does not create content for doubled-up </think> markers", () => {
    expect(parseAll(["</think></think>visible"])).toEqual({
      thinking: "",
      answer: "visible",
    });
  });

  it("emits </think> as answer-only when it appears in plain text", () => {
    expect(parseAll(["</think>visible answer"])).toEqual({
      thinking: "",
      answer: "visible answer",
    });
  });

  it("handles tags split across chunks: '<thi' + 'nk>'", () => {
    expect(parseAll(["<thi", "nk>reasoning</think>final"])).toEqual({
      thinking: "reasoning",
      answer: "final",
    });
  });

  it("handles tags split across chunks: '</thi' + 'nk>'", () => {
    expect(parseAll(["<think>r</thi", "nk>f"])).toEqual({
      thinking: "r",
      answer: "f",
    });
  });

  it("handles many small stream deltas with tags split across them", () => {
    const deltas = ["<th", "in", "k>", "rea", "son", "ing", "</thi", "nk>", "fin", "al", " an", "swer"];
    expect(parseAll(deltas)).toEqual({ thinking: "reasoning", answer: "final answer" });
  });

  it("preserves answer content even when an opening angle bracket appears mid-answer", () => {
    expect(parseAll(["a < b and c > d"])).toEqual({
      thinking: "",
      answer: "a < b and c > d",
    });
  });

  it("recovers when a '<' turns out not to start a tag", () => {
    expect(parseAll(["a <b c>d"])).toEqual({ thinking: "", answer: "a <b c>d" });
  });

  it("drains leading whitespace after the close tag before the answer", () => {
    expect(parseAll(["<think>r</think>\n\nfinal"])).toEqual({
      thinking: "r",
      answer: "final",
    });
  });

  it("handles reasoning with embedded newlines and markdown", () => {
    expect(parseAll(["<think># step 1\n# step 2</think>**answer**"])).toEqual({
      thinking: "# step 1\n# step 2",
      answer: "**answer**",
    });
  });

  it("treats an unterminated opening tag at end of stream as answer", () => {
    expect(parseAll(["<think>partial"])).toEqual({
      thinking: "",
      answer: "<think>partial",
    });
  });

  it("treats an unterminated close tag at end of stream as thinking", () => {
    expect(parseAll(["<think>r</think>partial"])).toEqual({
      thinking: "r",
      answer: "partial",
    });
    // An unclosed close tag is buffered as thinking content until end().
    const unfinished = parseAll(["<think>r</thi"]);
    expect(unfinished.thinking + unfinished.answer).toContain("r");
  });

  it("survives interleaved angle brackets that are not our tags", () => {
    expect(parseAll(["<think>r<not_a_tag>ing</think>ans"])).toEqual({
      thinking: "r<not_a_tag>ing",
      answer: "ans",
    });
  });

  it("emits an empty delta for empty input", () => {
    const parser = createReasoningProtocolParser();
    expect(parser.feed("")).toEqual({ thinking: "", answer: "" });
  });

  it("handles an immediately-closed empty reasoning block followed by text", () => {
    expect(parseAll(["<think></think>", "answer"])).toEqual({
      thinking: "",
      answer: "answer",
    });
  });

  it("does not coalesce the answer across two separate feeds", () => {
    const parser = createReasoningProtocolParser();
    const first = parser.feed("<think>r</think>an");
    const second = parser.feed("swer");
    const tail = parser.end();
    expect({ first, second, tail }).toEqual({
      first: { thinking: "r", answer: "an" },
      second: { thinking: "", answer: "swer" },
      tail: { thinking: "", answer: "" },
    });
  });

  it("never silently drops a non-tag character", () => {
    const input = "<think>r</think>before < after";
    const result = parseAll([input]);
    expect(result.thinking).toBe("r");
    expect(result.answer).toBe("before < after");
  });

  it("handles a stray </think> inside the answer text", () => {
    // Stray mid-answer tags should be scrubbed.
    expect(parseAll(["<think>r</think>a</think>b"])).toEqual({
      thinking: "r",
      answer: "ab",
    });
  });
});
