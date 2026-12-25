import { describe, expect, it } from "vitest";
import { clankerTraits } from "./ClankerAvatar.ts";

describe("clankerTraits", () => {
  it("gives the same bot the same face every time", () => {
    expect(clankerTraits("bot-lead")).toEqual(clankerTraits("bot-lead"));
  });

  it("gives a crowd of bots a variety of faces", () => {
    const faces = new Set(
      Array.from({ length: 40 }, (_, i) => {
        const t = clankerTraits(`bot-${i}`);
        return `${t.palette.body}/${t.head}/${t.antenna}/${t.eyes}/${t.mouth}/${t.extra}`;
      }),
    );
    expect(faces.size).toBeGreaterThan(30);
    const heads = new Set(Array.from({ length: 40 }, (_, i) => clankerTraits(`bot-${i}`).head));
    expect(heads.size).toBe(4);
  });

  it("keeps the head lean within a few degrees", () => {
    for (let i = 0; i < 50; i++) {
      expect(Math.abs(clankerTraits(`b${i}`).tilt)).toBeLessThanOrEqual(6);
    }
  });
});
