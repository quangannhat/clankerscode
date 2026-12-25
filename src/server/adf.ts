import { Option, Predicate, Schema } from "effect";

/**
 * Atlassian Document Format: the JSON tree Jira returns for rich-text fields.
 * Only the shape we read is modelled; unknown node types still decode.
 */
interface AdfMark {
  readonly type: string;
  readonly attrs?: { readonly [key: string]: unknown };
}
interface AdfNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: { readonly [key: string]: unknown };
  readonly marks?: ReadonlyArray<AdfMark>;
  readonly content?: ReadonlyArray<AdfNode>;
}

const Attrs = Schema.Record(Schema.String, Schema.Unknown);
const AdfMark: Schema.Codec<AdfMark> = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optionalKey(Attrs),
});
const AdfNode: Schema.Codec<AdfNode> = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  attrs: Schema.optionalKey(Attrs),
  marks: Schema.optionalKey(Schema.Array(AdfMark)),
  content: Schema.optionalKey(Schema.Array(Schema.suspend(() => AdfNode))),
});
const decodeAdf = Schema.decodeUnknownOption(AdfNode);

const attr = (node: { readonly attrs?: { readonly [key: string]: unknown } }, name: string) => {
  const value = node.attrs?.[name];
  return Predicate.isString(value) || Predicate.isNumber(value) ? String(value) : undefined;
};

const children = (node: AdfNode): ReadonlyArray<AdfNode> => node.content ?? [];

const markText = (text: string, marks: ReadonlyArray<AdfMark>): string =>
  marks.reduce((acc, mark) => {
    if (mark.type === "code") return `\`${acc}\``;
    const href = attr(mark, "href");
    return mark.type === "link" && Predicate.isNotUndefined(href) ? `[${acc}](${href})` : acc;
  }, text);

const inline = (nodes: ReadonlyArray<AdfNode>): string =>
  nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return markText(node.text ?? "", node.marks ?? []);
        case "hardBreak":
          return "\n";
        case "mention":
          return attr(node, "text") ?? "@someone";
        case "emoji":
          return attr(node, "text") ?? attr(node, "shortName") ?? "";
        case "inlineCard":
          return attr(node, "url") ?? "";
        case "status":
          return `[${attr(node, "text") ?? ""}]`;
        case "date": {
          const ms = Number(attr(node, "timestamp"));
          return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : "";
        }
        default:
          return node.text ?? inline(children(node));
      }
    })
    .join("");

const indent = (text: string, prefix: string, rest: string): string =>
  text
    .split("\n")
    .map((line, i) => (i === 0 ? prefix : line.length > 0 ? rest : rest.trimEnd()) + line)
    .join("\n");

const list = (node: AdfNode, ordered: boolean): string => {
  const start = Number(attr(node, "order") ?? 1);
  const first = Number.isInteger(start) && start >= 0 ? start : 1;
  return children(node)
    .map((item, i) => {
      const marker = ordered ? `${first + i}. ` : "- ";
      // tight list: an item's paragraphs and nested lists sit on consecutive lines
      return indent(blocks(children(item), "\n"), marker, " ".repeat(marker.length));
    })
    .join("\n");
};

/**
 * Action items and decisions: their items hold inline content directly, and a
 * nested list sits next to the items, so it is indented under them.
 */
const checklist = (node: AdfNode, marker: (item: AdfNode) => string): string =>
  children(node)
    .map((item) =>
      item.type === "taskItem" || item.type === "decisionItem"
        ? `${marker(item)}${inline(children(item))}`
        : indent(block(item), "  ", "  "),
    )
    .join("\n");

const table = (node: AdfNode): string => {
  const rows = children(node).map(
    (row) =>
      `| ${children(row)
        .map((cell) => blocks(children(cell), " "))
        .join(" | ")} |`,
  );
  const columns = children(children(node)[0] ?? { type: "tableRow" }).length;
  const [head, ...body] = rows;
  return Predicate.isUndefined(head)
    ? ""
    : [head, `|${" --- |".repeat(Math.max(columns, 1))}`, ...body].join("\n");
};

const block = (node: AdfNode): string => {
  switch (node.type) {
    case "paragraph":
      return inline(children(node));
    case "heading": {
      const level = Math.min(Math.max(Number(attr(node, "level") ?? 1), 1), 6);
      return `${"#".repeat(level)} ${inline(children(node))}`;
    }
    case "bulletList":
      return list(node, false);
    case "orderedList":
      return list(node, true);
    case "taskList":
      return checklist(node, (item) => (attr(item, "state") === "DONE" ? "- [x] " : "- [ ] "));
    case "decisionList":
      return checklist(node, () => "- Decision: ");
    case "codeBlock":
      return `\`\`\`${attr(node, "language") ?? ""}\n${inline(children(node))}\n\`\`\``;
    case "blockquote":
      return indent(blocks(children(node)), "> ", "> ");
    case "rule":
      return "---";
    case "table":
      return table(node);
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "[attachment]";
    case "blockCard":
    case "embedCard":
      return attr(node, "url") ?? "";
    default:
      // panels, expands, layouts, and anything newer: keep whatever they hold
      return Predicate.isNotUndefined(node.content) ? blocks(node.content) : (node.text ?? "");
  }
};

const blocks = (nodes: ReadonlyArray<AdfNode>, separator = "\n\n"): string =>
  nodes
    .map(block)
    .filter((text) => text.length > 0)
    .join(separator);

/**
 * Markdown-ish plain text for a Jira rich-text field. Accepts what Jira may
 * send: an ADF document, a plain string (older APIs), or nothing.
 */
export const adfToText = (value: unknown): string => {
  if (Predicate.isString(value)) return value.trim();
  return Option.match(decodeAdf(value), {
    onNone: () => "",
    onSome: (doc) => block(doc).trim(),
  });
};
