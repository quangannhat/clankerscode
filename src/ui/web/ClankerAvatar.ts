import { Predicate } from "effect";
import { absurd } from "effect/Function";
import type { Html } from "effect/ui/html";
import type { BotRolePresetId } from "../../orchestrator/roles.ts";

/**
 * Procedural clanker avatars: every bot gets a goofy, slightly broken robot
 * head picked deterministically from its id, so the same bot always looks the
 * same. Its mood follows what the bot is doing right now.
 */

export type ClankerMood = "idle" | "working" | "waiting" | "broken";

const PALETTES = [
  { body: "#d9824b", shade: "#a85a2c", accent: "#ffd166" }, // rusty orange
  { body: "#5fb3a6", shade: "#3c8378", accent: "#ff6b6b" }, // oxidized teal
  { body: "#d6b44a", shade: "#a1852a", accent: "#4dd0e1" }, // mustard tin
  { body: "#9a8cd8", shade: "#6c5fae", accent: "#b9f18c" }, // lavender alloy
  { body: "#7fb069", shade: "#557a44", accent: "#ff9f1c" }, // army surplus
  { body: "#e07a8f", shade: "#a94f62", accent: "#7ee8fa" }, // bubblegum chrome
  { body: "#7d9bc1", shade: "#53719a", accent: "#ffe156" }, // steel blue
  { body: "#a3a3a3", shade: "#707070", accent: "#ff5d8f" }, // plain scrap
] as const;

const HEADS = ["box", "dome", "tv", "can"] as const;
const ANTENNAS = ["bulb", "spring", "propeller", "bent", "bolt"] as const;
const EYES = ["googly", "visor", "cyclops", "tired", "button"] as const;
const MOUTHS = ["grille", "zigzag", "smirk", "teeth", "mustache", "speaker"] as const;
const EXTRAS = ["none", "bandaid", "rust", "screw", "crack", "earbolts"] as const;

export interface ClankerTraits {
  readonly palette: (typeof PALETTES)[number];
  readonly head: (typeof HEADS)[number];
  readonly antenna: (typeof ANTENNAS)[number];
  readonly eyes: (typeof EYES)[number];
  readonly mouth: (typeof MOUTHS)[number];
  readonly extra: (typeof EXTRAS)[number];
  /** Degrees the whole head leans; clankers never stand up straight. */
  readonly tilt: number;
}

/** FNV-1a: tiny, stable, good enough to spread ids across the trait tables. */
const hash = (seed: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

const pick = <A>(items: ReadonlyArray<A>, n: number, fallback: A): A =>
  items[n % items.length] ?? fallback;

export const clankerTraits = (seed: string): ClankerTraits => {
  // Each trait reads a different slice of the hash so they vary independently.
  const n = hash(seed);
  const m = hash(`${seed}#clank`);
  return {
    palette: pick(PALETTES, n, PALETTES[0]),
    head: pick(HEADS, n >>> 3, "box"),
    antenna: pick(ANTENNAS, n >>> 7, "bulb"),
    eyes: pick(EYES, n >>> 11, "googly"),
    mouth: pick(MOUTHS, m, "grille"),
    extra: pick(EXTRAS, m >>> 5, "none"),
    tilt: ((m >>> 9) % 13) - 6,
  };
};

const INK = "#1a1d24";
/** Bare metal for stems and legs: dark ink would vanish on the dark theme. */
const METAL = "#aab3c5";

const renderHead = <M>(h: Html.H<M>, t: ClankerTraits) => {
  const { body, shade } = t.palette;
  const stroke = { stroke: INK, "stroke-width": "2.5", "stroke-linejoin": "round" } as const;
  switch (t.head) {
    case "box":
      return h.rect.attrs({
        x: "12",
        y: "20",
        width: "40",
        height: "34",
        rx: "6",
        fill: body,
        ...stroke,
      });
    case "dome":
      return h.path.attrs({ d: "M12 54 V36 a20 18 0 0 1 40 0 V54 Z", fill: body, ...stroke });
    case "tv":
      return h.g.children(
        h.path.attrs({
          d: "M20 54 l-4 6 M44 54 l4 6",
          stroke: METAL,
          "stroke-width": "2.5",
          "stroke-linecap": "round",
        }),
        h.rect.attrs({
          x: "10",
          y: "20",
          width: "44",
          height: "34",
          rx: "4",
          fill: shade,
          ...stroke,
        }),
        h.rect.attrs({
          x: "14",
          y: "24",
          width: "36",
          height: "26",
          rx: "8",
          fill: body,
          ...stroke,
        }),
      );
    case "can":
      return h.g.children(
        h.rect.attrs({ x: "14", y: "22", width: "36", height: "32", fill: body, ...stroke }),
        h.ellipse.attrs({ cx: "32", cy: "22", rx: "18", ry: "4", fill: shade, ...stroke }),
        h.path.attrs({ d: "M14 46 H50", stroke: shade, "stroke-width": "2" }),
      );
  }
};

const renderAntenna = <M>(h: Html.H<M>, t: ClankerTraits) => {
  const { accent, shade } = t.palette;
  const line = {
    stroke: METAL,
    "stroke-width": "3",
    "stroke-linecap": "round",
    fill: "none",
  } as const;
  switch (t.antenna) {
    case "bulb":
      return h.g.children(
        h.path.attrs({ d: "M32 20 V9", ...line }),
        h.circle
          .class("clanker-light")
          .attrs({ cx: "32", cy: "7", r: "4", fill: accent, stroke: INK, "stroke-width": "2" }),
      );
    case "spring":
      return h.g.children(
        h.polyline.attrs({ points: "32,20 28,17 36,14 28,11 36,8 32,6", ...line }),
        h.circle
          .class("clanker-light")
          .attrs({ cx: "32", cy: "5", r: "3", fill: accent, stroke: INK, "stroke-width": "2" }),
      );
    case "propeller":
      return h.g.children(
        h.path.attrs({ d: "M32 20 V10", ...line }),
        h.g.class("clanker-prop").children(
          h.ellipse.attrs({
            cx: "25",
            cy: "9",
            rx: "7",
            ry: "2.5",
            fill: accent,
            stroke: INK,
            "stroke-width": "2",
          }),
          h.ellipse.attrs({
            cx: "39",
            cy: "9",
            rx: "7",
            ry: "2.5",
            fill: shade,
            stroke: INK,
            "stroke-width": "2",
          }),
        ),
      );
    case "bent":
      return h.g.children(
        h.path.attrs({ d: "M38 20 L40 12 L30 8", ...line }),
        h.circle
          .class("clanker-light")
          .attrs({ cx: "28", cy: "8", r: "3", fill: accent, stroke: INK, "stroke-width": "2" }),
      );
    case "bolt":
      return h.g.children(
        h.rect.attrs({
          x: "28",
          y: "13",
          width: "8",
          height: "8",
          fill: shade,
          stroke: INK,
          "stroke-width": "2",
        }),
        h.polygon.attrs({
          points: "26,13 38,13 36,9 28,9",
          fill: accent,
          stroke: INK,
          "stroke-width": "2",
          "stroke-linejoin": "round",
        }),
      );
  }
};

const renderEyes = <M>(h: Html.H<M>, t: ClankerTraits, mood: ClankerMood) => {
  const { accent } = t.palette;
  if (mood === "broken") {
    const x = (cx: number) =>
      h.path.attrs({
        d: `M${cx - 4} 30 l8 8 m0 -8 l-8 8`,
        stroke: INK,
        "stroke-width": "3",
        "stroke-linecap": "round",
      });
    return h.g.children(x(24), x(40));
  }
  const pupil = (cx: number, cy: number, r: string) =>
    h.circle.class("clanker-pupil").attrs({ cx: `${cx}`, cy: `${cy}`, r, fill: INK });
  // Waiting clankers look up at you, hoping for an approval.
  const dy = mood === "waiting" ? -2 : 0;
  switch (t.eyes) {
    case "googly":
      return h.g.class("clanker-eyes").children(
        h.circle.attrs({
          cx: "23",
          cy: "33",
          r: "7",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2",
        }),
        h.circle.attrs({
          cx: "41",
          cy: "34",
          r: "5",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2",
        }),
        pupil(25, 35 + dy, "3"),
        pupil(40, 32 + dy, "2.2"),
      );
    case "visor":
      return h.g.class("clanker-eyes").children(
        h.rect.attrs({ x: "16", y: "28", width: "32", height: "10", rx: "5", fill: INK }),
        h.rect.class("clanker-scan").attrs({
          x: "20",
          y: `${31 + dy / 2}`,
          width: "9",
          height: "4",
          rx: "2",
          fill: accent,
        }),
      );
    case "cyclops":
      return h.g.class("clanker-eyes").children(
        h.circle.attrs({
          cx: "32",
          cy: "34",
          r: "9",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2.5",
        }),
        h.circle.attrs({
          cx: "32",
          cy: `${34 + dy}`,
          r: "4.5",
          fill: accent,
          stroke: INK,
          "stroke-width": "1.5",
        }),
        pupil(33, 33 + dy, "2"),
      );
    case "tired":
      return h.g.class("clanker-eyes").children(
        h.circle.attrs({
          cx: "24",
          cy: "34",
          r: "5",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2",
        }),
        h.circle.attrs({
          cx: "40",
          cy: "34",
          r: "5",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2",
        }),
        pupil(24, 35 + dy, "2.2"),
        pupil(40, 35 + dy, "2.2"),
        h.path.attrs({
          d: "M18 32 h12 M34 32 h12",
          stroke: INK,
          "stroke-width": "3",
          "stroke-linecap": "round",
        }),
      );
    case "button":
      return h.g
        .class("clanker-eyes")
        .children(
          h.circle.attrs({ cx: "24", cy: "33", r: "4", fill: INK }),
          h.circle.attrs({ cx: "40", cy: "33", r: "4", fill: INK }),
          h.circle.attrs({ cx: "25.3", cy: "31.7", r: "1.3", fill: "#fff" }),
          h.circle.attrs({ cx: "41.3", cy: "31.7", r: "1.3", fill: "#fff" }),
        );
  }
};

const renderMouth = <M>(h: Html.H<M>, t: ClankerTraits, mood: ClankerMood) => {
  const line = {
    stroke: INK,
    "stroke-width": "2.5",
    "stroke-linecap": "round",
    fill: "none",
  } as const;
  if (mood === "broken") return h.path.attrs({ d: "M24 48 q4 -4 8 0 t8 0", ...line });
  if (mood === "waiting") return h.circle.attrs({ cx: "32", cy: "47", r: "3", fill: INK });
  switch (t.mouth) {
    case "grille":
      return h.g.children(
        h.rect.attrs({
          x: "22",
          y: "43",
          width: "20",
          height: "7",
          rx: "2",
          fill: "#fff",
          stroke: INK,
          "stroke-width": "2",
        }),
        h.path.attrs({ d: "M27 43 v7 M32 43 v7 M37 43 v7", stroke: INK, "stroke-width": "1.5" }),
      );
    case "zigzag":
      return h.polyline.attrs({ points: "22,46 26,49 30,45 34,49 38,45 42,48", ...line });
    case "smirk":
      return h.path.attrs({ d: "M24 46 q10 6 18 -3", ...line });
    case "teeth":
      return h.g.children(
        h.rect.attrs({ x: "23", y: "43", width: "18", height: "7", rx: "3", fill: INK }),
        h.rect.attrs({ x: "26", y: "43", width: "4", height: "3", fill: "#fff" }),
        h.rect.attrs({ x: "34", y: "43", width: "4", height: "3", fill: "#fff" }),
      );
    case "mustache":
      return h.path.attrs({
        d: "M32 44 q-5 -3 -10 1 q-2 3 -5 1 q4 6 15 0 q11 6 15 0 q-3 2 -5 -1 q-5 -4 -10 -1 Z",
        fill: INK,
      });
    case "speaker":
      return h.g.children(
        ...[24, 29, 34, 39].map((cx) =>
          h.circle.attrs({ cx: `${cx + 1}`, cy: "47", r: "1.6", fill: INK }),
        ),
      );
  }
};

const renderExtra = <M>(h: Html.H<M>, t: ClankerTraits) => {
  switch (t.extra) {
    case "none":
      return false;
    case "bandaid":
      return h.g.attr("transform", "rotate(-30 46 24)").children(
        h.rect.attrs({
          x: "39",
          y: "21",
          width: "14",
          height: "6",
          rx: "3",
          fill: "#f4c7a1",
          stroke: INK,
          "stroke-width": "1.5",
        }),
        h.path.attrs({ d: "M44 23 v2 M48 23 v2", stroke: "#b98a6a", "stroke-width": "1.2" }),
      );
    case "rust":
      return h.g.children(
        h.circle.attrs({ cx: "18", cy: "48", r: "3", fill: "#8b4a22", opacity: "0.75" }),
        h.circle.attrs({ cx: "21", cy: "51", r: "1.8", fill: "#8b4a22", opacity: "0.6" }),
      );
    case "screw":
      return h.g.children(
        h.circle.attrs({
          cx: "47",
          cy: "26",
          r: "2.5",
          fill: "#c9c9c9",
          stroke: INK,
          "stroke-width": "1.2",
        }),
        h.path.attrs({ d: "M45.5 26 h3", stroke: INK, "stroke-width": "1.2" }),
        h.circle.attrs({
          cx: "17",
          cy: "26",
          r: "2.5",
          fill: "#c9c9c9",
          stroke: INK,
          "stroke-width": "1.2",
        }),
        h.path.attrs({ d: "M17 24.5 v3", stroke: INK, "stroke-width": "1.2" }),
      );
    case "crack":
      return h.polyline.attrs({
        points: "44,21 41,27 45,30 42,36",
        fill: "none",
        stroke: INK,
        "stroke-width": "1.5",
        "stroke-linejoin": "round",
      });
    case "earbolts":
      return h.g.children(
        h.rect.attrs({
          x: "5",
          y: "32",
          width: "7",
          height: "10",
          rx: "2",
          fill: t.palette.shade,
          stroke: INK,
          "stroke-width": "2",
        }),
        h.rect.attrs({
          x: "52",
          y: "32",
          width: "7",
          height: "10",
          rx: "2",
          fill: t.palette.shade,
          stroke: INK,
          "stroke-width": "2",
        }),
      );
  }
};

/**
 * Role gear: a hat that replaces the antenna, and a prop held in the bottom
 * corner, so a bot's job reads at a glance even at 22px.
 */
interface RoleGear {
  readonly hat: "crown" | "hardhat" | "mortarboard" | "none";
  readonly face: "monocle" | "none";
  readonly prop: "pointer" | "hammer" | "magnifier" | "flask" | "clipboard" | "none";
  readonly back: "net" | "none";
}

/** Keyed by every preset, so a new role must be dressed before it compiles. */
const ROLE_GEAR: Record<BotRolePresetId, RoleGear> = {
  lead: { hat: "crown", face: "none", prop: "pointer", back: "none" },
  builder: { hat: "hardhat", face: "none", prop: "hammer", back: "none" },
  reviewer: { hat: "none", face: "monocle", prop: "magnifier", back: "none" },
  researcher: { hat: "mortarboard", face: "none", prop: "flask", back: "none" },
  qa: { hat: "none", face: "none", prop: "clipboard", back: "net" },
};

const NO_GEAR: RoleGear = { hat: "none", face: "none", prop: "none", back: "none" };

export const gearForRole = (role: BotRolePresetId | undefined): RoleGear =>
  Predicate.isUndefined(role) ? NO_GEAR : ROLE_GEAR[role];

const renderHat = <M>(h: Html.H<M>, hat: RoleGear["hat"]) => {
  const edge = { stroke: INK, "stroke-width": "2", "stroke-linejoin": "round" } as const;
  switch (hat) {
    case "crown":
      // The boss crown: slightly too small, slightly crooked.
      return h.g
        .class("clanker-gear clanker-gear-lead")
        .attr("transform", "rotate(-8 32 16)")
        .children(
          h.polygon.attrs({
            points: "19,22 17,8 25,15 32,5 39,15 47,8 45,22",
            fill: "#ffd166",
            ...edge,
          }),
          h.circle.attrs({
            cx: "32",
            cy: "17",
            r: "2.4",
            fill: "#ff5d8f",
            ...edge,
            "stroke-width": "1.2",
          }),
          h.circle.attrs({
            cx: "17",
            cy: "8",
            r: "1.6",
            fill: "#ffd166",
            stroke: INK,
            "stroke-width": "1",
          }),
          h.circle.attrs({
            cx: "47",
            cy: "8",
            r: "1.6",
            fill: "#ffd166",
            stroke: INK,
            "stroke-width": "1",
          }),
        );
    case "hardhat":
      return h.g.class("clanker-gear clanker-gear-builder").children(
        h.path.attrs({ d: "M16 21 a16 13 0 0 1 32 0 Z", fill: "#ffc93c", ...edge }),
        h.rect.attrs({
          x: "10",
          y: "19",
          width: "44",
          height: "4.5",
          rx: "2",
          fill: "#f4a71d",
          ...edge,
        }),
        h.path.attrs({
          d: "M32 9 V19",
          stroke: "#d48a12",
          "stroke-width": "3",
          "stroke-linecap": "round",
        }),
      );
    case "mortarboard":
      return h.g.class("clanker-gear clanker-gear-researcher").children(
        h.rect.attrs({ x: "22", y: "14", width: "20", height: "8", fill: "#39405a", ...edge }),
        h.polygon.attrs({ points: "32,4 56,12 32,19 8,12", fill: "#4a5272", ...edge }),
        h.path.attrs({
          d: "M32 12 L50 15 V24",
          stroke: "#ffd166",
          "stroke-width": "1.8",
          fill: "none",
          "stroke-linecap": "round",
        }),
        h.circle.attrs({
          cx: "50",
          cy: "25",
          r: "2",
          fill: "#ffd166",
          stroke: INK,
          "stroke-width": "1",
        }),
      );
    case "none":
      return false;
    default:
      return absurd<false>(hat);
  }
};

/** Face accessories that sit over the eyes. */
const renderFaceGear = <M>(h: Html.H<M>, face: RoleGear["face"]) => {
  if (face === "none") return false;
  // A judgmental monocle on a little gold chain.
  return h.g.class("clanker-gear clanker-gear-monocle").children(
    h.circle.attrs({
      cx: "41",
      cy: "34",
      r: "7.5",
      fill: "#bfe3ff",
      "fill-opacity": "0.25",
      stroke: "#ffd166",
      "stroke-width": "2.2",
    }),
    h.path.attrs({
      d: "M47 39 q3 8 -2 15",
      stroke: "#ffd166",
      "stroke-width": "1.2",
      fill: "none",
    }),
  );
};

const renderProp = <M>(h: Html.H<M>, prop: RoleGear["prop"]) => {
  switch (prop) {
    case "pointer":
      // Points at things. Delegates.
      return h.g.class("clanker-gear clanker-gear-pointer").children(
        h.path.attrs({
          d: "M44 60 L60 46",
          stroke: "#8b5a2b",
          "stroke-width": "3",
          "stroke-linecap": "round",
        }),
        h.circle.attrs({
          cx: "60.5",
          cy: "45.5",
          r: "2.2",
          fill: "#ff5d8f",
          stroke: INK,
          "stroke-width": "1",
        }),
      );
    case "hammer":
      return h.g
        .class("clanker-gear clanker-gear-hammer")
        .attr("transform", "rotate(30 53 52)")
        .children(
          h.rect.attrs({
            x: "51.5",
            y: "45",
            width: "4",
            height: "18",
            rx: "1.5",
            fill: "#a86b32",
            stroke: INK,
            "stroke-width": "1.4",
          }),
          h.rect.attrs({
            x: "45",
            y: "40",
            width: "17",
            height: "7",
            rx: "1.5",
            fill: "#c9cfd9",
            stroke: INK,
            "stroke-width": "1.4",
          }),
        );
    case "magnifier":
      return h.g.class("clanker-gear clanker-gear-magnifier").children(
        h.path.attrs({
          d: "M55 55 L62 62",
          stroke: "#8b5a2b",
          "stroke-width": "4",
          "stroke-linecap": "round",
        }),
        h.circle.attrs({
          cx: "50",
          cy: "50",
          r: "7",
          fill: "#bfe3ff",
          "fill-opacity": "0.35",
          stroke: METAL,
          "stroke-width": "2.5",
        }),
        h.path.attrs({
          d: "M46 48 a4 4 0 0 1 3 -3",
          stroke: "#fff",
          "stroke-width": "1.4",
          fill: "none",
          "stroke-linecap": "round",
        }),
      );
    case "flask":
      return h.g.class("clanker-gear clanker-gear-flask").children(
        h.path.attrs({
          d: "M50 42 h6 v5 l6 11 a2 2 0 0 1 -2 3 h-14 a2 2 0 0 1 -2 -3 l6 -11 Z",
          fill: "#e8ecf4",
          stroke: INK,
          "stroke-width": "1.4",
          "stroke-linejoin": "round",
        }),
        h.path.attrs({
          d: "M47 55 h12 l2 3.5 a1.5 1.5 0 0 1 -1.5 2 h-13 a1.5 1.5 0 0 1 -1.5 -2 Z",
          fill: "#b9f18c",
        }),
        h.circle.attrs({ cx: "53", cy: "53", r: "1.2", fill: "#b9f18c" }),
      );
    case "clipboard":
      return h.g
        .class("clanker-gear clanker-gear-clipboard")
        .attr("transform", "rotate(12 52 51)")
        .children(
          h.rect.attrs({
            x: "43",
            y: "41",
            width: "17",
            height: "21",
            rx: "2",
            fill: "#c08a4b",
            stroke: INK,
            "stroke-width": "1.4",
          }),
          h.rect.attrs({ x: "45.5", y: "45", width: "12", height: "15", fill: "#fff" }),
          h.rect.attrs({
            x: "48.5",
            y: "39.5",
            width: "6",
            height: "4",
            rx: "1",
            fill: METAL,
            stroke: INK,
            "stroke-width": "1",
          }),
          h.path.attrs({
            d: "M47 49 l1.5 1.5 l3 -3 M47 55 l1.5 1.5 l3 -3",
            stroke: "#2fb36d",
            "stroke-width": "1.5",
            fill: "none",
            "stroke-linecap": "round",
          }),
          h.path.attrs({ d: "M53 49.5 h3 M53 55.5 h3", stroke: "#8b95a9", "stroke-width": "1.2" }),
        );
    case "none":
      return false;
    default:
      return absurd<false>(prop);
  }
};

/** The tester's bug net, swung over the shoulder behind the head. */
const renderBackGear = <M>(h: Html.H<M>, back: RoleGear["back"]) => {
  if (back === "none") return false;
  return h.g.class("clanker-gear clanker-gear-net").children(
    h.path.attrs({
      d: "M10 50 L4 12",
      stroke: "#8b5a2b",
      "stroke-width": "2.5",
      "stroke-linecap": "round",
    }),
    h.ellipse.attrs({
      cx: "6",
      cy: "9",
      rx: "6",
      ry: "4.5",
      fill: "#e8ecf4",
      "fill-opacity": "0.25",
      stroke: METAL,
      "stroke-width": "1.6",
    }),
    h.path.attrs({ d: "M2 9 h8 M6 5 v8", stroke: METAL, "stroke-width": "0.8" }),
  );
};

/** Steam when working, a sweat drop when waiting, smoke when broken. */
const renderMoodFx = <M>(h: Html.H<M>, mood: ClankerMood) => {
  switch (mood) {
    case "idle":
      return false;
    case "working":
      return h.g.class("clanker-steam").children(
        h.path.attrs({
          d: "M54 18 q3 -3 0 -6 q-3 -3 0 -6",
          stroke: "#cbd5e1",
          "stroke-width": "2",
          fill: "none",
          "stroke-linecap": "round",
        }),
      );
    case "waiting":
      return h.path.class("clanker-sweat").attrs({
        d: "M52 22 q3 5 0 7 q-3 -2 0 -7 Z",
        fill: "#7ec8ff",
        stroke: INK,
        "stroke-width": "1.2",
      });
    case "broken":
      return h.g
        .class("clanker-smoke")
        .children(
          h.circle.attrs({ cx: "50", cy: "14", r: "4", fill: "#5b6070", opacity: "0.8" }),
          h.circle.attrs({ cx: "55", cy: "8", r: "3", fill: "#5b6070", opacity: "0.6" }),
        );
  }
};

/** A bot's clanker face as inline SVG. Decorative: pair it with the bot's name. */
export const clankerAvatar = <M>(
  h: Html.H<M>,
  options: {
    readonly seed: string;
    readonly mood?: ClankerMood;
    /** The bot's role preset, which dresses it in that role's gear. */
    readonly role?: BotRolePresetId | undefined;
    readonly size?: "sm" | "md" | "lg" | "xl";
  },
) => {
  const mood = options.mood ?? "idle";
  const gear = gearForRole(options.role);
  const traits = clankerTraits(options.seed);
  return h.svg
    .class(`clanker clanker-${options.size ?? "md"} clanker-${mood}`)
    .attrs({ viewBox: "0 0 64 64", "aria-hidden": "true" })
    .children(
      h.g.class("clanker-body").children(
        renderBackGear(h, gear.back),
        h.g.attr("transform", `rotate(${traits.tilt} 32 40)`).children(
          gear.hat === "none" && renderAntenna(h, traits),
          // Ear bolts poke out from behind the head; every other extra sits on top.
          traits.extra === "earbolts" && renderExtra(h, traits),
          renderHead(h, traits),
          traits.extra !== "earbolts" && renderExtra(h, traits),
          renderEyes(h, traits, mood),
          renderMouth(h, traits, mood),
          renderFaceGear(h, gear.face),
          renderHat(h, gear.hat),
        ),
        renderProp(h, gear.prop),
      ),
      renderMoodFx(h, mood),
    );
};
