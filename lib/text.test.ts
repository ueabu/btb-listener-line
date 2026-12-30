import { describe, expect, it } from "vitest";
import { excerpt, headline, isEmail, readSeconds } from "./text";

describe("readSeconds", () => {
  it("reads 150 words a minute, with a 5 s minimum", () => {
    expect(readSeconds(Array(150).fill("word").join(" "))).toBe(60);
    expect(readSeconds("  Why\n\nthough? ")).toBe(5);
    expect(readSeconds("")).toBe(5);
  });
});

describe("excerpt", () => {
  it("collapses whitespace and leaves short text alone", () => {
    expect(excerpt("  one\n\ntwo  ")).toBe("one two");
  });
  it("cuts at a word and never exceeds the limit", () => {
    expect(excerpt("alpha beta gamma delta", 14)).toBe("alpha beta…");
    expect(excerpt("a".repeat(50), 10)).toBe(`${"a".repeat(9)}…`);
  });
});

describe("isEmail", () => {
  it("tells emails from social handles", () => {
    expect(isEmail(" tobi@example.com ")).toBe(true);
    for (const s of ["@tobi", "tobi", "instagram: @tobi.dev", "a@b.com, c@d.com", ""]) expect(isEmail(s)).toBe(false);
  });
});

describe("headline", () => {
  it("prefers the summary", () => {
    expect(headline({ summary: "Budgets", text: "Long" })).toBe("Budgets");
    expect(headline({ text: "Long" })).toBe("Long");
    expect(headline({})).toBe("");
  });
});
