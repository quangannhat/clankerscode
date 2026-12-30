import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import { testConfig } from "../testing/world.ts";
import { cleanTsv, isoWeekLabel, RECAPS } from "./recaps.ts";

const friday = RECAPS["friday-recap"];
const monthly = RECAPS["monthly-recap"];
const row = (columns: number, cell = "x") => Array.from({ length: columns }, () => cell).join("\t");
const day = (iso: string) => DateTime.makeZonedUnsafe(iso, { timeZone: "Asia/Ho_Chi_Minh" });

describe("isoWeekLabel", () => {
  it.each([
    ["2026-12-25", "W52"],
    ["2026-12-31", "W53"],
    ["2027-01-01", "W53"],
    ["2027-01-04", "W1"],
    ["2024-12-30", "W1"],
    ["2024-03-01", "W9"],
    ["2026-01-04", "W1"],
  ])("%s is in %s", (date, week) => {
    expect(isoWeekLabel(day(`${date}T12:00:00+07:00`))).toBe(week);
  });
});

describe("cleanTsv", () => {
  it("drops fences, blank lines, carriage returns and a repeated header", () => {
    const header = `W\tTên dự án\t${row(9)}`;
    const answer = `\`\`\`tsv\n${header}\n${row(11, "a")}\r\n\n${row(11, "b")}\n\`\`\``;
    expect(cleanTsv(friday, answer)).toEqual({
      tsv: `${row(11, "a")}\n${row(11, "b")}`,
      warnings: [],
    });
  });

  it("warns about rows that would paste into the wrong columns", () => {
    expect(cleanTsv(friday, `${row(11)}\n${row(10)}`).warnings).toEqual([
      "Row 2 has 10 columns instead of 11",
    ]);
  });

  it("keeps one row for the monthly recap", () => {
    expect(cleanTsv(monthly, `${row(4, "a")}\n${row(4, "b")}`).tsv).toBe(row(4, "a"));
  });

  it("returns nothing for an empty answer", () => {
    expect(cleanTsv(friday, " \n")).toEqual({ tsv: "", warnings: [] });
  });
});

describe("instructions", () => {
  it("fill in the configured names and the week", () => {
    const text = friday.instructions(testConfig.recaps, day("2026-12-25T17:00:00+07:00"));
    for (const part of ['"W52"', '"App"', '"Acme"', '"DEV"', '"dev"']) expect(text).toContain(part);
    expect(monthly.instructions(testConfig.recaps, day("2026-12-28T17:00:00+07:00"))).toContain(
      "(2026-12)",
    );
  });
});
