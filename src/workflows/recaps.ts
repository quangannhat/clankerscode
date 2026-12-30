import { DateTime, Option } from "effect";
import type { RecapsConfig } from "../config.ts";
import type { RecapId } from "../domain/recap.ts";

/** What makes one recap different from another. Gathering and running are shared. */
export interface RecapDefinition {
  readonly name: string;
  readonly description: string;
  readonly lookbackDays: number;
  readonly columns: number;
  readonly instructions: (config: RecapsConfig, at: DateTime.Zoned) => string;
  /** Rows that repeat the sheet's header, which models add now and then. */
  readonly isHeader: (row: string) => boolean;
  readonly maxRows: Option.Option<number>;
}

/** ISO week, as `W52`: the week of the year that holds this week's Thursday. */
export const isoWeekLabel = (at: DateTime.Zoned): string => {
  const { weekDay } = DateTime.toParts(at);
  const thursday = DateTime.add(at, { days: 4 - (weekDay === 0 ? 7 : weekDay) });
  const { year, month, day } = DateTime.toParts(thursday);
  const daysIn = (m: number) =>
    m === 2
      ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        ? 29
        : 28
      : [4, 6, 9, 11].includes(m)
        ? 30
        : 31;
  let dayOfYear = day;
  for (let m = 1; m < month; m++) dayOfYear += daysIn(m);
  return `W${Math.ceil(dayOfYear / 7)}`;
};

const FRIDAY_HEADER = [
  "w",
  "TÊN DỰ ÁN",
  "MÔ TẢ",
  "KHÁCH HÀNG",
  "PHÒNG BAN",
  "PHỤ TRÁCH",
  "TRẠNG THÁI",
  "TIẾN ĐỘ %",
  "VẤN ĐỀ PHÁT SINH",
  "KẾ HOẠCH TUẦN SAU",
  "GHI CHÚ",
].join("\t");

export const RECAPS: Record<RecapId, RecapDefinition> = {
  "friday-recap": {
    name: "Friday recap",
    description: "Weekly Excel rows from Jira, pull requests and commits of the past 7 days.",
    lookbackDays: 7,
    columns: 11,
    maxRows: Option.none(),
    isHeader: (row) => row.toLowerCase().startsWith("w\ttên dự án"),
    instructions: ({ friday }, at) =>
      [
        "Convert the raw weekly activity you are given into tab-separated (TSV) Excel data row(s) ready to paste directly under an existing Excel header.",
        "",
        "Output format rules (STRICT):",
        "- Output ONLY the TSV data row(s): NO header row, NO column names, NO markdown code fences, NO extra commentary before or after.",
        "- Split distinct tasks, features, or deliverables into separate rows (1 row per distinct task/feature). Merge commits, PRs, and Jira tickets that belong to the same task into a single row so the same work is not duplicated.",
        "- Every row MUST have EXACTLY 11 tab-separated (`\\t`) columns in this exact order:",
        `  ${FRIDAY_HEADER}`,
        "- NEVER include tab characters or newlines inside a cell; separate multiple points within a cell using `; `.",
        "- Write prose in concise Vietnamese (keep Jira keys, PR numbers, and technical terms as-is).",
        "- Do NOT invent work not present in the input.",
        "",
        "Column rules (in order 1..11):",
        `1. w: "${isoWeekLabel(at)}"`,
        `2. TÊN DỰ ÁN: Always "${friday.projectName}" (do NOT use raw repo names here)`,
        "3. MÔ TẢ: Concise description of this specific task/feature",
        `4. KHÁCH HÀNG: "${friday.customer}"`,
        `5. PHÒNG BAN: "${friday.department}"`,
        `6. PHỤ TRÁCH: "${friday.owner}"`,
        '7. TRẠNG THÁI: One of "Đúng hạn", "Quá hạn", or "Chưa bắt đầu" (use "Đúng hạn" for normal completed/on-track work)',
        '8. TIẾN ĐỘ %: Estimated progress percentage for this task (e.g. "100%", "80%")',
        '9. VẤN ĐỀ PHÁT SINH: Blockers/issues for this task if any, otherwise "Không"',
        '10. KẾ HOẠCH TUẦN SAU: Next week\'s plan for this task (or "Hoàn tất" / "Tiếp tục theo kế hoạch")',
        "11. GHI CHÚ: Relevant Jira keys (e.g. PROJ-123), PR numbers (e.g. #17854), or related PR reviews",
      ].join("\n"),
  },
  "monthly-recap": {
    name: "Monthly recap",
    description: "One bilingual (VN/EN) Excel row summing up the past 30 days.",
    lookbackDays: 30,
    columns: 4,
    maxRows: Option.some(1),
    isHeader: (row) =>
      row.toLowerCase().startsWith("title / tên công việc") ||
      row.toLowerCase().startsWith("vn\ten\tvn\ten"),
    instructions: ({ monthly }, at) =>
      [
        `Summarize the raw activity of the past 30 days (${DateTime.formatIsoDate(at).slice(0, 7)}) that you are given into EXACTLY ONE concise tab-separated (TSV) Excel row ready to paste under an existing 2-row merged header.`,
        "",
        "Output format rules (STRICT):",
        "- Output ONLY 1 single TSV data row: NO header rows, NO column names, NO markdown code fences, NO extra text before or after.",
        "- The row MUST have EXACTLY 4 tab-separated (`\\t`) columns in this exact order:",
        `  1. Title (VN): Concise Vietnamese umbrella title summarizing this month's main work on ${monthly.projectName}`,
        "  2. Title (EN): Concise English translation of column 1",
        "  3. Kết quả & Diễn giải (VN): Concise Vietnamese summary of key outcomes delivered this month (group related commits/PRs/Jira tickets; separate key highlights with `; `; keep it tight and scannable)",
        "  4. Kết quả & Diễn giải (EN): Concise English translation of column 3",
        "- NEVER include tab characters or newlines inside any cell.",
        "- Keep technical terms, Jira keys, and PR numbers clean and minimal (only cite key ones if helpful).",
        "- Do NOT invent work not present in the input.",
      ].join("\n"),
  },
};

/** The rows in a model's answer, plus a warning for each that won't paste cleanly. */
export const cleanTsv = (
  definition: RecapDefinition,
  text: string,
): { readonly tsv: string; readonly warnings: ReadonlyArray<string> } => {
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text.trim());
  const rows = (fenced?.[1] ?? text)
    .split("\n")
    .map((row) => row.replace(/\r$/, ""))
    .filter((row) => row.trim().length > 0 && !definition.isHeader(row));
  const kept = Option.match(definition.maxRows, {
    onNone: () => rows,
    onSome: (max) => rows.slice(0, max),
  });
  return {
    tsv: kept.join("\n").trim(),
    warnings: kept.flatMap((row, index) => {
      const columns = row.split("\t").length;
      return columns === definition.columns
        ? []
        : [`Row ${index + 1} has ${columns} columns instead of ${definition.columns}`];
    }),
  };
};
