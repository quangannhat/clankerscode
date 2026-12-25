import { describe, expect, it } from "vitest";
import { adfToText } from "./adf.ts";

const text = (value: string, marks?: ReadonlyArray<unknown>) =>
  marks === undefined ? { type: "text", text: value } : { type: "text", text: value, marks };
const para = (...content: ReadonlyArray<unknown>) => ({ type: "paragraph", content });

describe("adfToText", () => {
  it("renders headings, lists, code, links, and mentions as markdown-ish text", () => {
    const doc = {
      type: "doc",
      version: 1,
      content: [
        { type: "heading", attrs: { level: 3 }, content: [text("Problem")] },
        para(
          text("See "),
          text("the spec", [{ type: "link", attrs: { href: "https://example.com/spec" } }]),
          text(", ask "),
          { type: "mention", attrs: { id: "x", text: "@Ana" } },
          { type: "hardBreak" },
          text("run "),
          text("bun test", [{ type: "code" }]),
        ),
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [para(text("first"))] },
            {
              type: "listItem",
              content: [
                para(text("second")),
                {
                  type: "orderedList",
                  content: [{ type: "listItem", content: [para(text("nested"))] }],
                },
              ],
            },
          ],
        },
        { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1;")] },
        { type: "panel", attrs: { panelType: "info" }, content: [para(text("inside a panel"))] },
        { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m" } }] },
      ],
    };
    expect(adfToText(doc)).toBe(
      [
        "### Problem",
        "See [the spec](https://example.com/spec), ask @Ana\nrun `bun test`",
        "- first\n- second\n  1. nested",
        "```ts\nconst a = 1;\n```",
        "inside a panel",
        "[attachment]",
      ].join("\n\n"),
    );
  });

  it("renders action items, decisions, numbered lists from their start, and tables", () => {
    const cell = (...content: ReadonlyArray<unknown>) => ({ type: "tableCell", content });
    const doc = {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { state: "DONE" }, content: [text("Buy "), text("milk")] },
            { type: "taskItem", attrs: { state: "TODO" }, content: [text("Ship it")] },
            {
              type: "taskList",
              content: [{ type: "taskItem", attrs: { state: "TODO" }, content: [text("sub")] }],
            },
          ],
        },
        {
          type: "decisionList",
          content: [
            { type: "decisionItem", attrs: { state: "DECIDED" }, content: [text("Use X")] },
          ],
        },
        {
          type: "orderedList",
          attrs: { order: 3 },
          content: [{ type: "listItem", content: [para(text("third"))] }],
        },
        {
          type: "table",
          content: [
            { type: "tableRow", content: [cell(para(text("A"))), cell(para(text("B")))] },
            { type: "tableRow", content: [cell(para(text("1")), para(text("2"))), cell()] },
          ],
        },
      ],
    };
    expect(adfToText(doc)).toBe(
      [
        "- [x] Buy milk\n- [ ] Ship it\n  - [ ] sub",
        "- Decision: Use X",
        "3. third",
        "| A | B |\n| --- | --- |\n| 1 2 |  |",
      ].join("\n\n"),
    );
  });

  it("passes plain strings through and treats anything else as empty", () => {
    expect(adfToText("  plain description  ")).toBe("plain description");
    expect(adfToText(null)).toBe("");
    expect(adfToText(undefined)).toBe("");
    expect(adfToText({ nope: true })).toBe("");
  });
});
