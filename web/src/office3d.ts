import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BotRecord, BotStatus } from "../../src/shared/types.ts";

interface OfficeController {
  readonly sync: (
    bots: ReadonlyArray<BotRecord>,
    selectedBotId: string | null,
    reviewCounts?: Readonly<Record<string, number>>,
    bossName?: string,
  ) => void;
  readonly dispose: () => void;
}

interface DeskEntry {
  readonly botId: string;
  readonly root: THREE.Group;
  readonly character: THREE.Group;
  readonly leftArm: THREE.Mesh;
  readonly rightArm: THREE.Mesh;
  readonly screenMat: THREE.MeshStandardMaterial;
  readonly ringMat: THREE.MeshBasicMaterial;
  readonly nameplate: THREE.Sprite;
  status: BotStatus;
  reviewCount: number;
  selected: boolean;
  hovered: boolean;
  phase: number;
  bounce: number;
}

const STATUS_COLORS: Record<BotStatus, number> = {
  idle: 0x334155,
  running: 0x3b82f6,
  waiting_approval: 0xeab308,
  error: 0xef4444,
};

function statusLabel(bot: BotRecord): string {
  switch (bot.status) {
    case "running":
      return "Typing...";
    case "waiting_approval":
      return "! Sign-off";
    case "error":
      return "On fire!";
    case "idle":
      return "Idle";
  }
}

function statusPillBg(status: BotStatus): string {
  switch (status) {
    case "running":
      return "#1d4ed8";
    case "waiting_approval":
      return "#a16207";
    case "error":
      return "#b91c1c";
    case "idle":
      return "#1e293b";
  }
}

function makeRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function createTextSprite(
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    draw(ctx, w, h);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleX, scaleY, 1);
  return sprite;
}

function createNameplateSprite(bot: BotRecord, reviewCount: number): THREE.Sprite {
  const showReview = bot.status === "idle" && reviewCount > 0;
  return createTextSprite(
    (ctx, w, h) => {
      makeRoundedRect(ctx, 8, 8, w - 16, h - 16, 18);
      ctx.fillStyle = "rgba(15, 17, 23, 0.9)";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle =
        bot.status === "running"
          ? "#3b82f6"
          : bot.status === "waiting_approval"
            ? "#eab308"
            : bot.status === "error"
              ? "#ef4444"
              : showReview
                ? "#22c55e"
                : "#334155";
      ctx.stroke();

      ctx.font = "700 28px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#f1f5f9";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(bot.name.slice(0, 18), w / 2, 42);

      const harnessText = bot.harness === "claude" ? "Claude" : "Gemini";
      const badge = showReview
        ? `${harnessText} · Review (${reviewCount})`
        : `${harnessText} · ${statusLabel(bot)}`;
      makeRoundedRect(ctx, 36, 66, w - 72, 34, 14);
      ctx.fillStyle = showReview ? "#15803d" : statusPillBg(bot.status);
      ctx.fill();

      ctx.font = "600 20px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText(badge, w / 2, 83);
    },
    360,
    116,
    2.1,
    0.68,
  );
}

function createBossNameplateSprite(bossName: string): THREE.Sprite {
  return createTextSprite(
    (ctx, w, h) => {
      makeRoundedRect(ctx, 8, 8, w - 16, h - 16, 20);
      ctx.fillStyle = "rgba(17, 17, 23, 0.94)";
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#fbbf24";
      ctx.stroke();

      // Little gold crown on the left
      ctx.fillStyle = "#fbbf24";
      ctx.beginPath();
      ctx.moveTo(34, 56);
      ctx.lineTo(30, 34);
      ctx.lineTo(42, 45);
      ctx.lineTo(50, 28);
      ctx.lineTo(58, 45);
      ctx.lineTo(70, 34);
      ctx.lineTo(66, 56);
      ctx.closePath();
      ctx.fill();

      ctx.font = "800 34px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(bossName, w / 2 + 10, 46);

      makeRoundedRect(ctx, w / 2 - 92, 70, 184, 32, 14);
      ctx.fillStyle = "#7f1d1d";
      ctx.fill();
      ctx.font = "700 20px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#fde68a";
      ctx.fillText("BOSS · MANAGER", w / 2, 87);
    },
    420,
    124,
    2.35,
    0.7,
  );
}

const BOSS_NAME = "TrungDo";

const PAIN_PHRASES: ReadonlyArray<string> = [
  "ĐAU QUÁ!",
  "Á ĐAU!",
  "UI DA!",
  "ĐAU QUÁ SẾP ƠI!",
  "TRỜI ƠI ĐAU QUÁ!",
  "ĐAU MUỐN CHẾT!",
];

const SCOLD_PHRASES: ReadonlyArray<string> = [
  "NHANH LÊN!",
  "LÀM NHANH LÊN!",
  "NHANH LÊN NÀO!",
  "CHẬM QUÁ ĐÓ!",
  "TĂNG TỐC ĐI!",
  "CODE NHANH LÊN!",
  "ĐỪNG CÓ LƯỜI!",
  "DEADLINE TỚI RỒI!",
];

function createBubbleSprite(
  text: string,
  fill: string,
  stroke: string,
  textColor: string,
): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 152;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    // Bubble tail pointing down toward the speaker
    ctx.beginPath();
    ctx.moveTo(226, 104);
    ctx.lineTo(286, 104);
    ctx.lineTo(256, 146);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    makeRoundedRect(ctx, 10, 8, 492, 100, 28);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = stroke;
    ctx.stroke();

    ctx.font = `900 ${text.length > 15 ? 34 : 44}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = textColor;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 256, 60);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.75, 0.82, 1);
  sprite.renderOrder = 9;
  return sprite;
}

function createScoldBubbleSprite(text: string): THREE.Sprite {
  return createBubbleSprite(text, "#fff7ed", "#dc2626", "#b91c1c");
}

function createPainBubbleSprite(text: string): THREE.Sprite {
  return createBubbleSprite(text, "#fef2f2", "#e11d48", "#9f1239");
}

function createImpactSprite(): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 220;
  canvas.height = 220;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.translate(110, 110);
    ctx.beginPath();
    for (let i = 0; i < 16; i++) {
      const radius = i % 2 === 0 ? 100 : 54;
      const angle = (i / 16) * Math.PI * 2 - Math.PI / 2;
      ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
    ctx.closePath();
    ctx.fillStyle = "#fde047";
    ctx.fill();
    ctx.lineWidth = 9;
    ctx.strokeStyle = "#dc2626";
    ctx.stroke();

    ctx.font = "900 56px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#b91c1c";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("BỐP!", 0, 4);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(1.6, 1.6, 1);
  sprite.renderOrder = 10;
  return sprite;
}

interface ManagerRig {
  readonly root: THREE.Group;
  readonly whipArm: THREE.Group;
  readonly lashOrigin: THREE.Object3D;
  readonly restLash: THREE.Group;
}

function buildManagerCharacter(): ManagerRig {
  const root = new THREE.Group();
  root.rotation.order = "YXZ";

  const suitMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.55 });
  const suitDark = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.6 });
  const shirtMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 });
  const tieMat = new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.45 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xf1c27d, roughness: 0.55 });
  const hairMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.55 });
  const leatherMat = new THREE.MeshStandardMaterial({ color: 0x7c2d12, roughness: 0.5 });
  const goldMat = new THREE.MeshStandardMaterial({
    color: 0xfbbf24,
    metalness: 0.55,
    roughness: 0.35,
  });

  // Shoes + trousers
  for (const x of [-0.13, 0.13]) {
    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.1, 0.3), suitDark);
    shoe.position.set(x, 0.05, 0.04);
    shoe.castShadow = true;
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.66, 0.18), suitDark);
    leg.position.set(x, 0.43, 0);
    leg.castShadow = true;
    root.add(shoe, leg);
  }

  // Belt + gold buckle
  const belt = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.08, 0.29), suitDark);
  belt.position.set(0, 0.78, 0);
  const buckle = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.07, 0.03), goldMat);
  buckle.position.set(0, 0.78, 0.155);
  root.add(belt, buckle);

  // Suit torso + white shirt V + red tie + lapels
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.66, 0.32), suitMat);
  torso.position.set(0, 1.15, 0);
  torso.castShadow = true;
  const shirt = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.34, 0.02), shirtMat);
  shirt.position.set(0, 1.3, 0.165);
  const tie = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.3, 0.025), tieMat);
  tie.position.set(0, 1.26, 0.18);
  const knot = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.07, 0.03), tieMat);
  knot.position.set(0, 1.43, 0.185);
  root.add(torso, shirt, tie, knot);
  for (const side of [-1, 1]) {
    const lapel = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.3, 0.02), suitDark);
    lapel.position.set(side * 0.11, 1.3, 0.17);
    lapel.rotation.z = side * 0.28;
    root.add(lapel);
  }

  // Neck + stern head
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.1, 10), skinMat);
  neck.position.set(0, 1.53, 0);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 20, 18), skinMat);
  head.position.set(0, 1.72, 0.02);
  head.scale.set(0.95, 1.05, 0.95);
  head.castShadow = true;
  root.add(neck, head);

  // Slicked-back hair + sideburns + ears
  const hair = new THREE.Mesh(
    new THREE.SphereGeometry(0.205, 18, 14, 0, Math.PI * 2, 0, Math.PI * 0.55),
    hairMat,
  );
  hair.position.set(0, 1.75, -0.01);
  hair.rotation.x = -0.25;
  root.add(hair);
  for (const side of [-1, 1]) {
    const sideburn = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.12, 0.1), hairMat);
    sideburn.position.set(side * 0.185, 1.72, 0.02);
    const ear = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 10), skinMat);
    ear.position.set(side * 0.195, 1.7, 0.02);
    ear.scale.set(0.5, 1, 0.8);
    root.add(sideburn, ear);
  }

  // Eyes + angry brows + nose + moustache + frown
  for (const x of [-0.075, 0.075]) {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.042, 12, 12), shirtMat);
    eye.position.set(x, 1.75, 0.175);
    const pupil = new THREE.Mesh(new THREE.SphereGeometry(0.02, 10, 10), hairMat);
    pupil.position.set(x, 1.745, 0.21);
    root.add(eye, pupil);
  }
  for (const side of [-1, 1]) {
    const brow = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.028, 0.025), hairMat);
    brow.position.set(side * 0.075, 1.82, 0.195);
    brow.rotation.z = -side * 0.45;
    root.add(brow);
  }
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 10), skinMat);
  nose.position.set(0, 1.68, 0.215);
  const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.022, 0.02), hairMat);
  mouth.position.set(0, 1.59, 0.198);
  root.add(nose, mouth);
  for (const side of [-1, 1]) {
    const stache = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.03, 0.03), hairMat);
    stache.position.set(side * 0.045, 1.63, 0.2);
    stache.rotation.z = side * 0.25;
    root.add(stache);
  }

  // Left arm resting at side
  const leftArm = new THREE.Group();
  leftArm.position.set(-0.34, 1.42, 0);
  leftArm.rotation.z = -0.14;
  const leftSleeve = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.5, 0.15), suitMat);
  leftSleeve.position.set(0, -0.25, 0);
  leftSleeve.castShadow = true;
  const leftCuff = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.05, 0.13), shirtMat);
  leftCuff.position.set(0, -0.48, 0);
  const leftHand = new THREE.Mesh(new THREE.SphereGeometry(0.065, 10, 10), skinMat);
  leftHand.position.set(0, -0.54, 0);
  leftArm.add(leftSleeve, leftCuff, leftHand);
  root.add(leftArm);

  // Right arm holding the whip (pivots at shoulder)
  const whipArm = new THREE.Group();
  whipArm.position.set(0.34, 1.42, 0);
  whipArm.rotation.z = 0.12;
  const rightSleeve = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.5, 0.15), suitMat);
  rightSleeve.position.set(0, -0.25, 0);
  rightSleeve.castShadow = true;
  const rightCuff = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.05, 0.13), shirtMat);
  rightCuff.position.set(0, -0.48, 0);
  const rightHand = new THREE.Mesh(new THREE.SphereGeometry(0.065, 10, 10), skinMat);
  rightHand.position.set(0, -0.54, 0);

  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.021, 0.026, 0.36, 10), leatherMat);
  handle.position.set(0, -0.54, 0.12);
  handle.rotation.x = 1.25;
  handle.castShadow = true;
  const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.034, 10, 10), goldMat);
  pommel.position.set(0, -0.54, -0.05);

  // Coiled lash resting in hand while idle
  const restLash = new THREE.Group();
  for (let i = 0; i < 3; i++) {
    const coil = new THREE.Mesh(
      new THREE.TorusGeometry(0.085 - i * 0.012, 0.013, 6, 18),
      leatherMat,
    );
    coil.position.set(0, -0.74 - i * 0.03, 0.14 + i * 0.015);
    coil.rotation.x = 0.35 + i * 0.18;
    coil.rotation.y = 0.2;
    restLash.add(coil);
  }
  restLash.position.set(0, 0, 0);

  const lashOrigin = new THREE.Object3D();
  lashOrigin.position.set(0, -0.54, 0.34);

  whipArm.add(rightSleeve, rightCuff, rightHand, handle, pommel, restLash, lashOrigin);
  root.add(whipArm);

  return { root, whipArm, lashOrigin, restLash };
}

function createProjectLabelSprite(project: string, count: number): THREE.Sprite {
  return createTextSprite(
    (ctx, w, h) => {
      makeRoundedRect(ctx, 6, 6, w - 12, h - 12, 16);
      ctx.fillStyle = "rgba(17, 24, 39, 0.88)";
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = "#3b82f6";
      ctx.stroke();

      ctx.font = "700 26px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#e2e8f0";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${project} · ${count} desk${count === 1 ? "" : "s"}`, w / 2, h / 2);
    },
    420,
    72,
    2.8,
    0.48,
  );
}

function createWallSignMesh(): THREE.Mesh {
  const canvas = document.createElement("canvas");
  canvas.width = 440;
  canvas.height = 92;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    makeRoundedRect(ctx, 8, 8, 424, 76, 18);
    ctx.fillStyle = "rgba(15, 23, 42, 0.96)";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#38bdf8";
    ctx.stroke();

    ctx.font = "800 38px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("CLANKERS HQ", 220, 46);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Mesh(
    new THREE.PlaneGeometry(3.8, 0.8),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true }),
  );
}

function addEyes(
  head: THREE.Group,
  y: number,
  z: number,
  eyeColor = 0xffffff,
  pupilColor = 0x111827,
): void {
  const eyeGeo = new THREE.SphereGeometry(0.055, 12, 12);
  const eyeMat = new THREE.MeshStandardMaterial({ color: eyeColor, roughness: 0.3 });
  const pupilGeo = new THREE.SphereGeometry(0.028, 10, 10);
  const pupilMat = new THREE.MeshStandardMaterial({ color: pupilColor, roughness: 0.2 });

  for (const x of [-0.085, 0.085]) {
    const eye = new THREE.Mesh(eyeGeo, eyeMat);
    eye.position.set(x, y, z);
    const pupil = new THREE.Mesh(pupilGeo, pupilMat);
    pupil.position.set(x, y, z + 0.042);
    head.add(eye, pupil);
  }
}

function buildBotHead(avatarId: string, accentHex: string): THREE.Group {
  const head = new THREE.Group();
  const accent = new THREE.Color(accentHex || "#3b82f6");

  switch (avatarId) {
    case "duck_ceo": {
      const yellow = new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.5 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.22, 18, 18), yellow);
      skull.castShadow = true;
      const beak = new THREE.Mesh(
        new THREE.BoxGeometry(0.18, 0.07, 0.14),
        new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.4 }),
      );
      beak.position.set(0, -0.04, 0.22);
      const glassMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.3 });
      for (const x of [-0.085, 0.085]) {
        const rim = new THREE.Mesh(new THREE.TorusGeometry(0.062, 0.012, 8, 16), glassMat);
        rim.position.set(x, 0.04, 0.2);
        head.add(rim);
      }
      addEyes(head, 0.04, 0.18);
      head.add(skull, beak);
      break;
    }
    case "octo_dev": {
      const pink = new THREE.MeshStandardMaterial({ color: 0xf472b6, roughness: 0.45 });
      const dome = new THREE.Mesh(new THREE.SphereGeometry(0.23, 18, 18), pink);
      dome.scale.set(1, 1.1, 1);
      dome.castShadow = true;
      head.add(dome);
      for (let i = 0; i < 4; i++) {
        const tentacle = new THREE.Mesh(
          new THREE.CylinderGeometry(0.035, 0.025, 0.16, 10),
          new THREE.MeshStandardMaterial({ color: 0xec4899, roughness: 0.5 }),
        );
        tentacle.position.set(-0.15 + i * 0.1, -0.2, 0.06);
        head.add(tentacle);
      }
      addEyes(head, 0.03, 0.2);
      break;
    }
    case "fox_arch": {
      const orange = new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.5 });
      const dark = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.4 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.21, 18, 18), orange);
      skull.castShadow = true;
      const earGeo = new THREE.ConeGeometry(0.08, 0.18, 4);
      for (const x of [-0.14, 0.14]) {
        const ear = new THREE.Mesh(earGeo, orange);
        ear.position.set(x, 0.22, 0);
        ear.rotation.z = x < 0 ? 0.25 : -0.25;
        const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.06, 12), dark);
        cup.rotation.z = Math.PI / 2;
        cup.position.set(x < 0 ? -0.22 : 0.22, 0.02, 0);
        head.add(ear, cup);
      }
      const snout = new THREE.Mesh(
        new THREE.ConeGeometry(0.08, 0.15, 10),
        new THREE.MeshStandardMaterial({ color: 0xffedd5, roughness: 0.6 }),
      );
      snout.rotation.x = Math.PI / 2;
      snout.position.set(0, -0.04, 0.21);
      addEyes(head, 0.04, 0.18);
      head.add(skull, snout);
      break;
    }
    case "owl_docs": {
      const purple = new THREE.MeshStandardMaterial({ color: 0x8b5cf6, roughness: 0.5 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.22, 18, 18), purple);
      skull.castShadow = true;
      const beak = new THREE.Mesh(
        new THREE.ConeGeometry(0.045, 0.1, 8),
        new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.4 }),
      );
      beak.rotation.x = Math.PI / 2;
      beak.position.set(0, -0.02, 0.23);
      addEyes(head, 0.05, 0.19, 0xfef08a, 0x111827);
      head.add(skull, beak);
      break;
    }
    case "bat_ops": {
      const dark = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.21, 18, 18), dark);
      skull.castShadow = true;
      const earGeo = new THREE.ConeGeometry(0.06, 0.2, 4);
      for (const x of [-0.12, 0.12]) {
        const ear = new THREE.Mesh(earGeo, dark);
        ear.position.set(x, 0.24, 0);
        head.add(ear);
      }
      addEyes(head, 0.04, 0.19, 0xf8fafc, 0x0f172a);
      head.add(skull);
      break;
    }
    case "cat_qa": {
      const grey = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.5 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.21, 18, 18), grey);
      skull.castShadow = true;
      const earGeo = new THREE.ConeGeometry(0.07, 0.15, 4);
      for (const x of [-0.13, 0.13]) {
        const ear = new THREE.Mesh(earGeo, grey);
        ear.position.set(x, 0.22, 0);
        ear.rotation.z = x < 0 ? 0.2 : -0.2;
        head.add(ear);
      }
      const nose = new THREE.Mesh(
        new THREE.SphereGeometry(0.03, 10, 10),
        new THREE.MeshStandardMaterial({ color: 0xfb7185 }),
      );
      nose.position.set(0, -0.02, 0.21);
      addEyes(head, 0.04, 0.18, 0xfef08a, 0x0f172a);
      head.add(skull, nose);
      break;
    }
    case "frog_intern": {
      const green = new THREE.MeshStandardMaterial({ color: 0x4ade80, roughness: 0.45 });
      const skull = new THREE.Mesh(new THREE.SphereGeometry(0.22, 18, 18), green);
      skull.scale.set(1.12, 0.88, 1);
      skull.castShadow = true;
      const bumpGeo = new THREE.SphereGeometry(0.08, 14, 14);
      for (const x of [-0.12, 0.12]) {
        const bump = new THREE.Mesh(bumpGeo, green);
        bump.position.set(x, 0.18, 0.08);
        head.add(bump);
      }
      addEyes(head, 0.19, 0.13);
      head.add(skull);
      break;
    }
    default: {
      // tin_clanker robot
      const steel = new THREE.MeshStandardMaterial({
        color: 0x64748b,
        metalness: 0.45,
        roughness: 0.35,
      });
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.36, 0.34), steel);
      box.castShadow = true;
      const visor = new THREE.Mesh(
        new THREE.BoxGeometry(0.3, 0.12, 0.05),
        new THREE.MeshStandardMaterial({
          color: 0x0f172a,
          emissive: accent,
          emissiveIntensity: 0.65,
        }),
      );
      visor.position.set(0, 0.04, 0.16);
      const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.18, 8), steel);
      antenna.position.set(0.05, 0.25, 0);
      antenna.rotation.z = -0.22;
      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.045, 10, 10),
        new THREE.MeshStandardMaterial({
          color: 0xef4444,
          emissive: 0xef4444,
          emissiveIntensity: 0.7,
        }),
      );
      bulb.position.set(0.07, 0.34, 0);
      head.add(box, visor, antenna, bulb);
      break;
    }
  }

  return head;
}

function createSkylineWindowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 192;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, 192);
    grad.addColorStop(0, "#090d1a");
    grad.addColorStop(1, "#16223b");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 192);

    ctx.fillStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.arc(44, 38, 12, 0, Math.PI * 2);
    ctx.fill();

    const buildings = [
      [14, 96, 36, 96, "#172033"],
      [56, 62, 42, 130, "#111827"],
      [104, 84, 38, 108, "#1e293b"],
      [148, 48, 46, 144, "#0f172a"],
      [200, 74, 42, 118, "#172033"],
    ] as const;
    for (const [bx, by, bw, bh, color] of buildings) {
      ctx.fillStyle = color;
      ctx.fillRect(bx, by, bw, bh);
      for (let wy = by + 10; wy < 178; wy += 16) {
        for (let wx = bx + 6; wx < bx + bw - 8; wx += 12) {
          if ((wx + wy) % 3 === 0) continue;
          ctx.fillStyle = (wx * wy) % 5 === 0 ? "#38bdf8" : "#fbbf24";
          ctx.fillRect(wx, wy, 5, 7);
        }
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createEmployeePlaqueSprite(bot: BotRecord, isStar: boolean): THREE.Sprite {
  return createTextSprite(
    (ctx, w, h) => {
      makeRoundedRect(ctx, 4, 4, w - 8, h - 8, 10);
      ctx.fillStyle = "#111827";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = isStar ? "#fbbf24" : "#64748b";
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(30, h / 2, 10, 0, Math.PI * 2);
      ctx.fillStyle = bot.accentColor || "#3b82f6";
      ctx.fill();

      ctx.font = "700 18px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(bot.name.slice(0, 12), 48, h / 2);

      if (isStar) {
        ctx.font = "700 18px Inter, system-ui, sans-serif";
        ctx.fillStyle = "#fbbf24";
        ctx.textAlign = "right";
        ctx.fillText("★", w - 12, h / 2);
      }
    },
    180,
    56,
    1.15,
    0.36,
  );
}

function createWoodFloorTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#1d202b";
    ctx.fillRect(0, 0, 512, 512);
    const plankH = 64;
    for (let row = 0; row < 8; row++) {
      const y = row * plankH;
      const offset = (row % 2) * 128;
      for (let col = -1; col < 3; col++) {
        const x = col * 256 + offset;
        const shade = 27 + ((row * 3 + col) % 5) * 2;
        ctx.fillStyle = `rgb(${shade + 4}, ${shade + 2}, ${shade + 10})`;
        ctx.fillRect(x + 2, y + 2, 252, plankH - 4);
      }
      ctx.fillStyle = "#13151d";
      ctx.fillRect(0, y, 512, 2);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 3);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPosterMesh(title: string, subtitle: string, accent: string): THREE.Group {
  const group = new THREE.Group();
  const frame = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 1.3, 0.96),
    new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5 }),
  );
  const canvas = document.createElement("canvas");
  canvas.width = 192;
  canvas.height = 260;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, 192, 260);
    ctx.fillStyle = accent;
    ctx.fillRect(18, 22, 156, 12);
    ctx.font = "800 28px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.fillText(title, 96, 125);
    ctx.font = "600 15px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(subtitle, 96, 165);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const art = new THREE.Mesh(
    new THREE.PlaneGeometry(0.84, 1.16),
    new THREE.MeshBasicMaterial({ map: tex }),
  );
  art.rotation.y = Math.PI / 2;
  art.position.x = 0.035;
  group.add(frame, art);
  return group;
}

interface StudioAnimHandles {
  readonly rackLeds: ReadonlyArray<THREE.MeshBasicMaterial>;
  readonly steamPuffs: ReadonlyArray<{
    readonly mesh: THREE.Mesh;
    readonly baseY: number;
    readonly phase: number;
  }>;
}

function addStudioEnvironment(scene: THREE.Scene): StudioAnimHandles {
  // 0. Acoustic wood-slat feature panel behind CLANKERS HQ
  const slatMat = new THREE.MeshStandardMaterial({ color: 0x4b3222, roughness: 0.72 });
  for (let i = -8; i <= 8; i++) {
    const slat = new THREE.Mesh(new THREE.BoxGeometry(0.11, 3.8, 0.03), slatMat);
    slat.position.set(i * 0.22, 2.15, -7.08);
    scene.add(slat);
  }

  // 1. Nighttime Loft Windows flanking CLANKERS HQ
  const skyTex = createSkylineWindowTexture();
  for (const wx of [-5.8, 5.8]) {
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(3.6, 2.4, 0.14),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5 }),
    );
    frame.position.set(wx, 2.35, -7.05);
    const pane = new THREE.Mesh(
      new THREE.PlaneGeometry(3.3, 2.1),
      new THREE.MeshBasicMaterial({ map: skyTex }),
    );
    pane.position.set(wx, 2.35, -6.97);
    const mullionV = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 2.1, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    mullionV.position.set(wx, 2.35, -6.95);
    const mullionH = new THREE.Mesh(
      new THREE.BoxGeometry(3.3, 0.06, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    mullionH.position.set(wx, 2.35, -6.95);
    scene.add(frame, pane, mullionV, mullionH);
  }

  // 2. Left Wall Studio Bookshelf & Posters & Corner Plant
  const shelfWood = new THREE.MeshStandardMaterial({ color: 0x4b3222, roughness: 0.72 });
  const shelfGroup = new THREE.Group();
  shelfGroup.position.set(-11.65, 0, -1.4);
  for (const sz of [-1.0, 1.0]) {
    const side = new THREE.Mesh(new THREE.BoxGeometry(0.55, 2.5, 0.08), shelfWood);
    side.position.set(0, 1.25, sz);
    side.castShadow = true;
    shelfGroup.add(side);
  }
  const bookColors = [0xef4444, 0x38bdf8, 0xfbbf24, 0x22c55e, 0xa855f7, 0xf97316];
  for (let level = 0; level < 4; level++) {
    const plank = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.06, 2.04), shelfWood);
    plank.position.set(0, 0.28 + level * 0.65, 0);
    plank.castShadow = true;
    shelfGroup.add(plank);
    if (level < 3) {
      for (let b = 0; b < 6; b++) {
        const book = new THREE.Mesh(
          new THREE.BoxGeometry(0.28, 0.36 + (b % 3) * 0.05, 0.14),
          new THREE.MeshStandardMaterial({
            color: bookColors[(level * 3 + b) % bookColors.length]!,
            roughness: 0.6,
          }),
        );
        book.position.set(0.05, 0.49 + level * 0.65, -0.72 + b * 0.22);
        shelfGroup.add(book);
      }
    }
  }
  scene.add(shelfGroup);

  const poster1 = createPosterMesh("SHIP IT", "CLANKERS HQ", "#38bdf8");
  poster1.position.set(-11.93, 2.55, 2.4);
  const poster2 = createPosterMesh("ZERO", "REACT", "#f97316");
  poster2.position.set(-11.93, 2.55, 4.3);
  scene.add(poster1, poster2);

  // Tall corner floor plant (front-left)
  const tallPot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.32, 0.24, 0.52, 12),
    new THREE.MeshStandardMaterial({ color: 0x9a3412, roughness: 0.8 }),
  );
  tallPot.position.set(-10.9, 0.26, 5.9);
  tallPot.castShadow = true;
  const tallLeafMat = new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.65 });
  const leaf1 = new THREE.Mesh(new THREE.DodecahedronGeometry(0.45, 0), tallLeafMat);
  leaf1.position.set(-10.9, 0.85, 5.9);
  leaf1.castShadow = true;
  const leaf2 = new THREE.Mesh(new THREE.DodecahedronGeometry(0.34, 0), tallLeafMat);
  leaf2.position.set(-10.75, 1.25, 5.8);
  leaf2.castShadow = true;
  scene.add(tallPot, leaf1, leaf2);

  // 3. Blinking Model Server Rack (back-left)
  const rack = new THREE.Group();
  rack.position.set(-9.8, 0, -5.9);
  const cabinet = new THREE.Mesh(
    new THREE.BoxGeometry(1.1, 2.4, 1.0),
    new THREE.MeshStandardMaterial({ color: 0x161b26, metalness: 0.5, roughness: 0.4 }),
  );
  cabinet.position.y = 1.2;
  cabinet.castShadow = true;
  rack.add(cabinet);

  const rackLeds: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < 6; i++) {
    const mat = new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? 0xd97757 : 0x4f8ff7 });
    rackLeds.push(mat);
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.04, 0.03), mat);
    strip.position.set(0, 0.45 + i * 0.32, 0.51);
    rack.add(strip);
  }
  scene.add(rack);

  // 4. Late-Night Espresso & Donut Bar (back-right)
  const bar = new THREE.Group();
  bar.position.set(9.4, 0, -5.6);
  const counter = new THREE.Mesh(
    new THREE.BoxGeometry(2.4, 0.95, 1.0),
    new THREE.MeshStandardMaterial({ color: 0x4a2e1b, roughness: 0.75 }),
  );
  counter.position.y = 0.475;
  counter.castShadow = true;
  counter.receiveShadow = true;
  const counterTop = new THREE.Mesh(
    new THREE.BoxGeometry(2.5, 0.07, 1.1),
    new THREE.MeshStandardMaterial({ color: 0x262a36, roughness: 0.5 }),
  );
  counterTop.position.y = 0.98;
  const machine = new THREE.Mesh(
    new THREE.BoxGeometry(0.55, 0.55, 0.48),
    new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.5, roughness: 0.3 }),
  );
  machine.position.set(-0.55, 1.28, 0);
  machine.castShadow = true;
  const led = new THREE.Mesh(
    new THREE.SphereGeometry(0.03, 8, 8),
    new THREE.MeshBasicMaterial({ color: 0x22c55e }),
  );
  led.position.set(-0.4, 1.38, 0.25);
  const donutBox = new THREE.Mesh(
    new THREE.BoxGeometry(0.52, 0.14, 0.52),
    new THREE.MeshStandardMaterial({ color: 0xf472b6, roughness: 0.6 }),
  );
  donutBox.position.set(0.55, 1.08, 0.05);
  donutBox.castShadow = true;
  const barLight = new THREE.PointLight(0xfbbf24, 1.3, 6, 1.8);
  barLight.position.set(0, 2.2, 0.5);
  bar.add(counter, counterTop, machine, led, donutBox, barLight);

  const steamPuffs: Array<{
    readonly mesh: THREE.Mesh;
    readonly baseY: number;
    readonly phase: number;
  }> = [];
  for (let i = 0; i < 3; i++) {
    const puff = new THREE.Mesh(
      new THREE.SphereGeometry(0.06 + i * 0.015, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.4 }),
    );
    const baseY = 1.66 + i * 0.14;
    puff.position.set(-0.55 + (i - 1) * 0.05, baseY, 0.08);
    bar.add(puff);
    steamPuffs.push({ mesh: puff, baseY, phase: i * 1.4 });
  }
  scene.add(bar);

  // 5. Standup / Chill Nook (front-right)
  const nook = new THREE.Group();
  nook.position.set(8.4, 0, 2.6);
  const rug = new THREE.Mesh(
    new THREE.BoxGeometry(3.2, 0.03, 2.4),
    new THREE.MeshStandardMaterial({ color: 0x243047, roughness: 0.95 }),
  );
  rug.position.y = 0.015;
  rug.receiveShadow = true;
  const coralBag = new THREE.Mesh(
    new THREE.SphereGeometry(0.45, 14, 12),
    new THREE.MeshStandardMaterial({ color: 0xea580c, roughness: 0.85 }),
  );
  coralBag.scale.set(1.15, 0.72, 1.1);
  coralBag.position.set(-0.85, 0.28, -0.35);
  coralBag.castShadow = true;
  const indigoBag = new THREE.Mesh(
    new THREE.SphereGeometry(0.45, 14, 12),
    new THREE.MeshStandardMaterial({ color: 0x4f46e5, roughness: 0.85 }),
  );
  indigoBag.scale.set(1.15, 0.72, 1.1);
  indigoBag.position.set(0.85, 0.28, -0.4);
  indigoBag.castShadow = true;
  const table = new THREE.Mesh(
    new THREE.CylinderGeometry(0.48, 0.48, 0.07, 16),
    new THREE.MeshStandardMaterial({ color: 0x6b472f, roughness: 0.7 }),
  );
  table.position.set(0, 0.34, 0.25);
  table.castShadow = true;
  const tableLeg = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.08, 0.32, 10),
    new THREE.MeshStandardMaterial({ color: 0x1e293b }),
  );
  tableLeg.position.set(0, 0.16, 0.25);
  const duck = new THREE.Mesh(
    new THREE.SphereGeometry(0.09, 10, 10),
    new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.4 }),
  );
  duck.position.set(0.08, 0.44, 0.25);
  nook.add(rug, coralBag, indigoBag, table, tableLeg, duck);
  scene.add(nook);

  // 6. Hanging Industrial Pendant Lamps with Warm PointLights
  for (const lx of [-3.2, 0, 3.2]) {
    const cord = new THREE.Mesh(
      new THREE.CylinderGeometry(0.012, 0.012, 2.2, 6),
      new THREE.MeshStandardMaterial({ color: 0x0f172a }),
    );
    cord.position.set(lx, 5.2, 0);
    const shade = new THREE.Mesh(
      new THREE.ConeGeometry(0.28, 0.22, 14, 1, true),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, side: THREE.DoubleSide, roughness: 0.5 }),
    );
    shade.position.set(lx, 4.1, 0);
    const bulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xfde68a }),
    );
    bulb.position.set(lx, 4.02, 0);
    const pool = new THREE.PointLight(0xffcf87, 4.5, 12, 1.4);
    pool.position.set(lx, 3.7, 0);
    scene.add(cord, shade, bulb, pool);
  }

  return { rackLeds, steamPuffs };
}

function addDeskPersonalityClutter(root: THREE.Group, bot: BotRecord): void {
  const harnessColor = bot.harness === "claude" ? 0xd97757 : 0x4f8ff7;
  const trim = new THREE.Mesh(
    new THREE.BoxGeometry(1.88, 0.03, 0.02),
    new THREE.MeshBasicMaterial({ color: harnessColor }),
  );
  trim.position.set(0, 0.78, -0.38);
  root.add(trim);

  const key = `${bot.avatar} ${bot.role}`.toLowerCase();
  if (key.includes("review") || key.includes("octo")) {
    // Vertical secondary monitor
    const vMon = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.56, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.4 }),
    );
    vMon.position.set(-0.68, 1.15, 0.32);
    vMon.rotation.y = 0.35;
    const vScreen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.27, 0.48),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
    );
    vScreen.position.set(-0.67, 1.15, 0.298);
    vScreen.rotation.y = Math.PI + 0.35;
    root.add(vMon, vScreen);
  } else if (key.includes("architect") || key.includes("fox")) {
    // Rolled cyan blueprints + warm desk lamp
    for (const i of [0, 1]) {
      const roll = new THREE.Mesh(
        new THREE.CylinderGeometry(0.035, 0.035, 0.34, 10),
        new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.5 }),
      );
      roll.rotation.z = Math.PI / 2;
      roll.rotation.y = 0.2 * i;
      roll.position.set(-0.62, 0.855, 0.08 + i * 0.09);
      root.add(roll);
    }
  } else if (key.includes("orchestrator") || key.includes("tin_clanker")) {
    // Mini comms dish
    const dish = new THREE.Mesh(
      new THREE.ConeGeometry(0.14, 0.14, 12, 1, true),
      new THREE.MeshStandardMaterial({ color: 0x94a3b8, side: THREE.DoubleSide }),
    );
    dish.position.set(-0.68, 0.94, 0.32);
    dish.rotation.x = -0.6;
    root.add(dish);
  } else {
    // Sticky note stack + mini cactus
    const notes = new THREE.Mesh(
      new THREE.BoxGeometry(0.14, 0.05, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.7 }),
    );
    notes.position.set(-0.62, 0.845, 0.08);
    const pot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06, 0.045, 0.09, 8),
      new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.8 }),
    );
    pot.position.set(-0.72, 0.865, 0.32);
    const cactus = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.035, 0.08, 4, 8),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.7 }),
    );
    cactus.position.set(-0.72, 0.95, 0.32);
    root.add(notes, pot, cactus);
  }
}

function buildWorkstation(bot: BotRecord, selected: boolean, reviewCount: number): DeskEntry {
  const root = new THREE.Group();
  root.userData = { botId: bot.id };

  const woodMat = new THREE.MeshStandardMaterial({ color: 0x262a36, roughness: 0.65 });
  const legMat = new THREE.MeshStandardMaterial({
    color: 0x161922,
    metalness: 0.4,
    roughness: 0.5,
  });

  // Desk tabletop
  const tabletop = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.08, 1.05), woodMat);
  tabletop.position.set(0, 0.78, 0.15);
  tabletop.castShadow = true;
  tabletop.receiveShadow = true;
  root.add(tabletop);

  // Desk legs
  const legGeo = new THREE.CylinderGeometry(0.035, 0.03, 0.75, 8);
  for (const [lx, lz] of [
    [-0.84, -0.28],
    [0.84, -0.28],
    [-0.84, 0.58],
    [0.84, 0.58],
  ] as const) {
    const leg = new THREE.Mesh(legGeo, legMat);
    leg.position.set(lx, 0.375, lz);
    leg.castShadow = true;
    root.add(leg);
  }

  // Desk mat + keyboard + coffee mug
  const matMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.85, 0.015, 0.42),
    new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.9 }),
  );
  matMesh.position.set(0, 0.825, 0.02);
  const keyboard = new THREE.Mesh(
    new THREE.BoxGeometry(0.52, 0.025, 0.18),
    new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.5 }),
  );
  keyboard.position.set(0, 0.84, -0.02);
  const mug = new THREE.Mesh(
    new THREE.CylinderGeometry(0.055, 0.05, 0.12, 12),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.4 }),
  );
  mug.position.set(0.62, 0.88, 0.06);
  root.add(matMesh, keyboard, mug);

  // Monitor stand + monitor
  const stand = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.24, 0.08), legMat);
  stand.position.set(0, 0.92, 0.44);
  const monitorFrame = new THREE.Mesh(
    new THREE.BoxGeometry(0.96, 0.56, 0.05),
    new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.4 }),
  );
  monitorFrame.position.set(0, 1.16, 0.42);
  monitorFrame.castShadow = true;

  const screenMat = new THREE.MeshStandardMaterial({
    color: STATUS_COLORS[bot.status],
    emissive: STATUS_COLORS[bot.status],
    emissiveIntensity: bot.status === "idle" ? 0.25 : 0.85,
    roughness: 0.25,
  });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.88, 0.48), screenMat);
  screen.position.set(0, 1.16, 0.393);
  screen.rotation.y = Math.PI;
  root.add(stand, monitorFrame, screen);

  // Swivel chair behind desk
  const chairGroup = new THREE.Group();
  const chairMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 });
  const chairBase = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 0.06, 12), legMat);
  chairBase.position.set(0, 0.03, -0.62);
  const chairPost = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.42, 8), legMat);
  chairPost.position.set(0, 0.24, -0.62);
  const chairSeat = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.08, 0.48), chairMat);
  chairSeat.position.set(0, 0.48, -0.62);
  chairSeat.castShadow = true;
  const chairBack = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.52, 0.08), chairMat);
  chairBack.position.set(0, 0.76, -0.84);
  chairBack.castShadow = true;
  chairGroup.add(chairBase, chairPost, chairSeat, chairBack);
  root.add(chairGroup);

  // Seated funny bot character
  const character = new THREE.Group();
  character.position.set(0, 0.54, -0.58);

  const torsoColor = new THREE.Color(bot.accentColor || "#3b82f6");
  const torso = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.22, 0.44, 14),
    new THREE.MeshStandardMaterial({ color: torsoColor, roughness: 0.55 }),
  );
  torso.position.set(0, 0.22, 0);
  torso.castShadow = true;
  character.add(torso);

  const armGeo = new THREE.CylinderGeometry(0.05, 0.045, 0.38, 10);
  const armMat = new THREE.MeshStandardMaterial({ color: torsoColor, roughness: 0.55 });
  const leftArm = new THREE.Mesh(armGeo, armMat);
  leftArm.position.set(-0.22, 0.26, 0.16);
  leftArm.rotation.x = Math.PI / 2.6;
  leftArm.rotation.z = -0.2;

  const rightArm = new THREE.Mesh(armGeo, armMat);
  rightArm.position.set(0.22, 0.26, 0.16);
  rightArm.rotation.x = Math.PI / 2.6;
  rightArm.rotation.z = 0.2;

  const head = buildBotHead(bot.avatar, bot.accentColor);
  head.position.set(0, 0.6, 0.02);

  character.add(leftArm, rightArm, head);
  root.add(character);

  // Selection / status floor ring
  const ringMat = new THREE.MeshBasicMaterial({
    color: selected ? 0x38bdf8 : STATUS_COLORS[bot.status],
    transparent: true,
    opacity: selected ? 0.9 : bot.status === "idle" ? 0.15 : 0.65,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.12, 1.24, 32), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(0, 0.04, -0.15);
  root.add(ring);

  // Floating nameplate sprite
  const nameplate = createNameplateSprite(bot, reviewCount);
  nameplate.position.set(0, 1.95, -0.25);
  root.add(nameplate);

  addDeskPersonalityClutter(root, bot);

  // Tag every child mesh so raycaster hits resolve back to botId
  root.traverse((obj) => {
    obj.userData.botId = bot.id;
  });

  return {
    botId: bot.id,
    root,
    character,
    leftArm,
    rightArm,
    screenMat,
    ringMat,
    nameplate,
    status: bot.status,
    reviewCount,
    selected,
    hovered: false,
    phase: (bot.id.charCodeAt(0) + bot.id.length * 1.7) % (Math.PI * 2),
    bounce: 0,
  };
}

function createOffice3D(
  container: HTMLElement,
  onSelectBot: (botId: string) => void,
): OfficeController {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
  } catch {
    const fallback = document.createElement("div");
    fallback.style.cssText =
      "display:flex;align-items:center;justify-content:center;height:100%;color:#94a3b8;font-size:13px;";
    fallback.textContent = "WebGL unavailable in this browser context. Switch to 2D view above.";
    container.appendChild(fallback);
    return {
      sync: () => undefined,
      dispose: () => {
        fallback.remove();
      },
    };
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;

  const width = Math.max(container.clientWidth, 320);
  const height = Math.max(container.clientHeight, 240);
  renderer.setSize(width, height);
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x11141d);
  scene.fog = new THREE.FogExp2(0x11141d, 0.011);

  const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 160);
  camera.position.set(6.5, 13.5, 21.0);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.8, -0.8);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI / 2.25;
  controls.minDistance = 5;
  controls.maxDistance = 34;
  controls.update();

  // Warm studio lighting
  const hemi = new THREE.HemisphereLight(0xdbeafe, 0x2c221e, 1.1);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xfff3de, 1.65);
  keyLight.position.set(10, 16, 12);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 45;
  keyLight.shadow.camera.left = -18;
  keyLight.shadow.camera.right = 18;
  keyLight.shadow.camera.top = 14;
  keyLight.shadow.camera.bottom = -14;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.7);
  rimLight.position.set(-12, 8, -10);
  scene.add(rimLight);

  // Diorama architectural floor slab + L-shaped cutaway walls
  const floorTex = createWoodFloorTexture();
  const floorSlab = new THREE.Mesh(
    new THREE.BoxGeometry(24.4, 0.35, 15.2),
    new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.78 }),
  );
  floorSlab.position.set(0, -0.175, 0.2);
  floorSlab.receiveShadow = true;
  scene.add(floorSlab);

  const plinth = new THREE.Mesh(
    new THREE.BoxGeometry(24.7, 0.2, 15.5),
    new THREE.MeshStandardMaterial({ color: 0x0b0d13, roughness: 0.9 }),
  );
  plinth.position.set(0, -0.45, 0.2);
  scene.add(plinth);

  const wallMat = new THREE.MeshStandardMaterial({ color: 0x232836, roughness: 0.85 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x3f2a1d, roughness: 0.7 });

  const backWall = new THREE.Mesh(new THREE.BoxGeometry(24.4, 4.6, 0.24), wallMat);
  backWall.position.set(0, 2.3, -7.2);
  backWall.receiveShadow = true;
  const backBaseboard = new THREE.Mesh(new THREE.BoxGeometry(24.4, 0.22, 0.28), trimMat);
  backBaseboard.position.set(0, 0.11, -7.18);
  const backTopTrim = new THREE.Mesh(new THREE.BoxGeometry(24.4, 0.14, 0.28), trimMat);
  backTopTrim.position.set(0, 4.56, -7.18);
  scene.add(backWall, backBaseboard, backTopTrim);

  const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.24, 4.6, 15.2), wallMat);
  leftWall.position.set(-12.06, 2.3, 0.2);
  leftWall.receiveShadow = true;
  const leftBaseboard = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.22, 15.2), trimMat);
  leftBaseboard.position.set(-12.04, 0.11, 0.2);
  const leftTopTrim = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 15.2), trimMat);
  leftTopTrim.position.set(-12.04, 4.56, 0.2);
  scene.add(leftWall, leftBaseboard, leftTopTrim);

  const wallStrip = new THREE.Mesh(
    new THREE.BoxGeometry(23.8, 0.06, 0.05),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
  );
  wallStrip.position.set(0, 4.3, -7.06);
  scene.add(wallStrip);

  const wallSign = createWallSignMesh();
  wallSign.position.set(0, 3.0, -6.98);
  scene.add(wallSign);

  const studio = addStudioEnvironment(scene);

  const worldGroup = new THREE.Group();
  scene.add(worldGroup);

  // === BOSS: Manager TrungDo patrolling the office with a whip ===
  const BOSS_POS = new THREE.Vector3(-8.3, 0.07, 5.1);
  const bossBaseYaw = Math.atan2(-BOSS_POS.x, -0.8 - BOSS_POS.z);

  const bossRug = new THREE.Mesh(
    new THREE.BoxGeometry(1.9, 0.05, 1.9),
    new THREE.MeshStandardMaterial({ color: 0x2a1114, roughness: 0.85 }),
  );
  bossRug.position.set(BOSS_POS.x, 0.025, BOSS_POS.z);
  bossRug.receiveShadow = true;
  const bossRugTrim = new THREE.Mesh(
    new THREE.BoxGeometry(2.02, 0.025, 2.02),
    new THREE.MeshBasicMaterial({ color: 0xb91c1c }),
  );
  bossRugTrim.position.set(BOSS_POS.x, 0.012, BOSS_POS.z);
  const bossClickables: THREE.Object3D[] = [bossRug, bossRugTrim];
  scene.add(bossRugTrim, bossRug);

  const bossRig = buildManagerCharacter();
  bossRig.root.position.copy(BOSS_POS);
  bossRig.root.rotation.y = bossBaseYaw;
  bossRig.root.traverse((obj) => {
    obj.userData.isBoss = true;
  });
  scene.add(bossRig.root);

  let bossNameplate = createBossNameplateSprite(BOSS_NAME);
  let currentBossName = BOSS_NAME;
  bossNameplate.position.set(BOSS_POS.x, BOSS_POS.y + 2.5, BOSS_POS.z);
  bossNameplate.userData.isBoss = true;
  scene.add(bossNameplate);
  bossRug.userData.isBoss = true;
  bossRugTrim.userData.isBoss = true;
  bossClickables.push(bossRig.root, bossNameplate);

  const effectsGroup = new THREE.Group();
  scene.add(effectsGroup);

  const lashMesh = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshBasicMaterial({ color: 0xef4444 }),
  );
  lashMesh.visible = false;
  lashMesh.frustumCulled = false;
  effectsGroup.add(lashMesh);

  const impactSprite = createImpactSprite();
  impactSprite.visible = false;
  effectsGroup.add(impactSprite);
  const impactMat = impactSprite.material as THREE.SpriteMaterial;
  let impactStartedAt = -10;

  interface ScoldBubble {
    readonly sprite: THREE.Sprite;
    readonly baseY: number;
    readonly expiresAt: number;
  }
  const bubbles: ScoldBubble[] = [];
  const scoldedUntil = new Map<string, number>();

  interface WhipStrike {
    readonly startedAt: number;
    readonly targetId: string | null;
    readonly targetPos: THREE.Vector3;
    hitDone: boolean;
  }
  let strike: WhipStrike | null = null;
  let nextStrikeAt = 3.2;
  let lastFrameNow = 0;

  // Boss patrol loop around the office perimeter (kept clear of the desk pods)
  const BOSS_PATROL_POINTS: ReadonlyArray<readonly [number, number]> = [
    [-8.3, 5.1],
    [-4.2, 5.9],
    [0.4, 6.0],
    [5.2, 6.0],
    [10.2, 5.5],
    [10.9, 1.0],
    [10.6, -4.3],
    [5.2, -4.45],
    [0.0, -4.5],
    [-5.0, -4.45],
    [-10.0, -4.0],
    [-10.35, 0.2],
    [-10.4, 3.6],
  ];
  let bossPatrolIndex = 1;
  const bossPatrolTarget = new THREE.Vector3(
    BOSS_PATROL_POINTS[1]![0],
    BOSS_POS.y,
    BOSS_PATROL_POINTS[1]![1],
  );
  let bossYaw = bossBaseYaw;
  let bossPauseUntil = 0.8;
  let bossWalkPhase = 0;

  const pickNextPatrolIndex = (from: number) => {
    const count = BOSS_PATROL_POINTS.length;
    const steps = [-2, -1, 1, 2] as const;
    const step = steps[Math.floor(Math.random() * steps.length)]!;
    return (from + step + count) % count;
  };
  const tmpVec = new THREE.Vector3();
  const tmpVec2 = new THREE.Vector3();
  const tmpVec3 = new THREE.Vector3();

  const desks = new Map<string, DeskEntry>();
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downPos = { x: 0, y: 0 };
  let hoveredBotId: string | null = null;
  let hoveredBoss = false;
  let rafId = 0;

  const spawnBubble = (
    sprite: THREE.Sprite,
    basePos: THREE.Vector3,
    heightOffset: number,
    effectTime: number,
  ) => {
    const baseY = basePos.y + heightOffset;
    sprite.position.set(basePos.x, baseY, basePos.z);
    effectsGroup.add(sprite);
    bubbles.push({ sprite, baseY, expiresAt: effectTime + 1.8 });
  };

  const spawnWhipEffect = (fxPos: THREE.Vector3, effectTime: number, hitVictim: boolean) => {
    // Boss shouts from wherever he's standing
    const scold = SCOLD_PHRASES[Math.floor(Math.random() * SCOLD_PHRASES.length)]!;
    spawnBubble(createScoldBubbleSprite(scold), bossRig.root.position, 3.35, effectTime);

    // Victim yelps in pain above their desk
    if (hitVictim) {
      const pain = PAIN_PHRASES[Math.floor(Math.random() * PAIN_PHRASES.length)]!;
      spawnBubble(createPainBubbleSprite(pain), fxPos, 2.55, effectTime);
    }

    impactSprite.position.set(fxPos.x, fxPos.y + 1.25, fxPos.z + 0.2);
    impactSprite.visible = true;
    impactMat.opacity = 1;
    impactStartedAt = effectTime;
  };

  const startStrikeAt = (startedAt: number) => {
    const running = Array.from(desks.values()).filter((e) => e.status === "running");
    if (running.length > 0) {
      const target = running[Math.floor(Math.random() * running.length)]!;
      const targetPos = target.root.getWorldPosition(new THREE.Vector3());
      strike = { startedAt, targetId: target.botId, targetPos, hitDone: false };
      return;
    }
    // Nobody is running: crack the whip in front of the boss anyway
    const yaw = bossRig.root.rotation.y;
    const dir = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    const targetPos = bossRig.root.position.clone().addScaledVector(dir, 2.4);
    targetPos.y = BOSS_POS.y;
    strike = { startedAt, targetId: null, targetPos, hitDone: false };
  };

  const disposeGroup = (group: THREE.Group) => {
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) {
          for (const m of obj.material) m.dispose();
        } else {
          obj.material.dispose();
        }
      } else if (obj instanceof THREE.Sprite) {
        obj.material.map?.dispose();
        obj.material.dispose();
      }
    });
  };

  const sync = (
    bots: ReadonlyArray<BotRecord>,
    selectedBotId: string | null,
    reviewCounts: Readonly<Record<string, number>> = {},
    bossName?: string,
  ) => {
    if (bossName !== undefined) {
      const clean = bossName.trim() || BOSS_NAME;
      if (clean !== currentBossName) {
        currentBossName = clean;
        const oldIndex = bossClickables.indexOf(bossNameplate);
        if (oldIndex >= 0) bossClickables.splice(oldIndex, 1);
        scene.remove(bossNameplate);
        bossNameplate.material.map?.dispose();
        bossNameplate.material.dispose();
        bossNameplate = createBossNameplateSprite(clean);
        bossNameplate.position.set(
          bossRig.root.position.x,
          bossRig.root.position.y + 2.5,
          bossRig.root.position.z,
        );
        bossNameplate.userData.isBoss = true;
        bossClickables.push(bossNameplate);
        scene.add(bossNameplate);
      }
    }

    disposeGroup(worldGroup);
    worldGroup.clear();
    desks.clear();

    // Employee-of-the-Month plaques on back wall
    const featured = bots.slice(0, 5);
    featured.forEach((bot, idx) => {
      const plaque = createEmployeePlaqueSprite(bot, idx === 0);
      const px = (idx - (featured.length - 1) / 2) * 1.35;
      plaque.position.set(px, 1.65, -6.78);
      worldGroup.add(plaque);
    });

    // Group bots by project
    const groupedMap = new Map<string, BotRecord[]>();
    for (const bot of bots) {
      const key = bot.project || "clankerscode";
      const list = groupedMap.get(key);
      if (list) list.push(bot);
      else groupedMap.set(key, [bot]);
    }
    const groups = Array.from(groupedMap.entries());

    const deskSpacingX = 3.2;
    const deskSpacingZ = 3.1;
    const podGap = 1.6;

    const podLayouts = groups.map(([project, list]) => {
      const cols = Math.min(3, Math.max(1, list.length));
      const rows = Math.ceil(list.length / cols);
      const podW = cols * deskSpacingX + 1.2;
      const podD = rows * deskSpacingZ + 1.2;
      return { project, list, cols, rows, podW, podD };
    });

    const totalW =
      podLayouts.reduce((acc, p) => acc + p.podW, 0) + Math.max(0, podLayouts.length - 1) * podGap;
    let cursorX = -totalW / 2;

    for (const pod of podLayouts) {
      const podCenterX = cursorX + pod.podW / 2;
      cursorX += pod.podW + podGap;

      const podGroup = new THREE.Group();
      podGroup.position.set(podCenterX, 0, 0);

      // Raised dark platform / rug
      const rug = new THREE.Mesh(
        new THREE.BoxGeometry(pod.podW, 0.06, pod.podD),
        new THREE.MeshStandardMaterial({ color: 0x1a1e29, roughness: 0.85 }),
      );
      rug.position.set(0, 0.03, 0);
      rug.receiveShadow = true;
      podGroup.add(rug);

      // Glowing border trim
      const trim = new THREE.Mesh(
        new THREE.BoxGeometry(pod.podW + 0.08, 0.03, pod.podD + 0.08),
        new THREE.MeshBasicMaterial({ color: 0x2a3247 }),
      );
      trim.position.set(0, 0.015, 0);
      podGroup.add(trim);

      // Low glass back divider
      const glass = new THREE.Mesh(
        new THREE.BoxGeometry(pod.podW - 0.3, 1.15, 0.05),
        new THREE.MeshStandardMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.14,
          roughness: 0.15,
        }),
      );
      glass.position.set(0, 0.62, -pod.podD / 2 + 0.12);
      podGroup.add(glass);

      // Small potted plant in pod corner
      const pot = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.14, 0.28, 10),
        new THREE.MeshStandardMaterial({ color: 0x9a3412, roughness: 0.8 }),
      );
      pot.position.set(-pod.podW / 2 + 0.42, 0.2, pod.podD / 2 - 0.42);
      const leaves = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.28, 0),
        new THREE.MeshStandardMaterial({ color: 0x16a34a, roughness: 0.7 }),
      );
      leaves.position.set(-pod.podW / 2 + 0.42, 0.5, pod.podD / 2 - 0.42);
      leaves.castShadow = true;
      podGroup.add(pot, leaves);

      // Project header label
      const label = createProjectLabelSprite(pod.project, pod.list.length);
      label.position.set(0, 2.35, -pod.podD / 2 + 0.2);
      podGroup.add(label);

      // Desks inside pod
      pod.list.forEach((bot, idx) => {
        const col = idx % pod.cols;
        const row = Math.floor(idx / pod.cols);
        const x = (col - (pod.cols - 1) / 2) * deskSpacingX;
        const z = (row - (pod.rows - 1) / 2) * deskSpacingZ;
        const entry = buildWorkstation(bot, bot.id === selectedBotId, reviewCounts[bot.id] ?? 0);
        entry.root.position.set(x, 0.06, z);
        podGroup.add(entry.root);
        desks.set(bot.id, entry);
      });

      worldGroup.add(podGroup);
    }
  };

  const hitTestAt = (
    clientX: number,
    clientY: number,
  ): { readonly kind: "bot"; readonly botId: string } | { readonly kind: "boss" } | null => {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects([worldGroup, ...bossClickables], true);
    for (const hit of hits) {
      if (hit.object.userData?.isBoss === true) return { kind: "boss" };
      const botId = hit.object.userData?.botId;
      if (typeof botId === "string") return { kind: "bot", botId };
    }
    return null;
  };

  const onPointerDown = (ev: PointerEvent) => {
    downPos = { x: ev.clientX, y: ev.clientY };
  };

  const onPointerMove = (ev: PointerEvent) => {
    const hit = hitTestAt(ev.clientX, ev.clientY);
    const hitId = hit?.kind === "bot" ? hit.botId : null;
    const bossHover = hit?.kind === "boss";
    if (hitId !== hoveredBotId || bossHover !== hoveredBoss) {
      hoveredBotId = hitId;
      hoveredBoss = bossHover;
      for (const entry of desks.values()) {
        entry.hovered = entry.botId === hitId;
      }
      container.style.cursor = hitId || bossHover ? "pointer" : "grab";
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    const dx = ev.clientX - downPos.x;
    const dy = ev.clientY - downPos.y;
    if (dx * dx + dy * dy > 36) return;
    const hit = hitTestAt(ev.clientX, ev.clientY);
    if (!hit) return;
    if (hit.kind === "boss") {
      startStrikeAt(performance.now() / 1000);
      return;
    }
    const entry = desks.get(hit.botId);
    if (entry) entry.bounce = 1;
    onSelectBot(hit.botId);
  };

  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  renderer.domElement.addEventListener("pointermove", onPointerMove);
  renderer.domElement.addEventListener("pointerup", onPointerUp);

  const ro = new ResizeObserver(() => {
    const w = Math.max(container.clientWidth, 1);
    const h = Math.max(container.clientHeight, 1);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });
  ro.observe(container);

  const animate = (now: number) => {
    rafId = requestAnimationFrame(animate);
    const t = now * 0.001;
    const frameDt =
      lastFrameNow === 0 ? 0.016 : Math.min(0.06, Math.max(0.001, (now - lastFrameNow) / 1000));
    lastFrameNow = now;

    // === Boss manager: occasionally whips a running bot and scolds them ===
    for (const [id, until] of scoldedUntil) {
      if (t >= until) scoldedUntil.delete(id);
    }

    if (!strike && t >= nextStrikeAt) {
      const running = Array.from(desks.values()).some((e) => e.status === "running");
      if (!running) {
        nextStrikeAt = t + 1.2;
      } else {
        startStrikeAt(t);
      }
    }

    // Boss wanders the office on patrol when he isn't whipping anyone
    let walking = false;
    if (!strike) {
      if (t >= bossPauseUntil) {
        const dx = bossPatrolTarget.x - bossRig.root.position.x;
        const dz = bossPatrolTarget.z - bossRig.root.position.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.12) {
          bossPatrolIndex = pickNextPatrolIndex(bossPatrolIndex);
          const next = BOSS_PATROL_POINTS[bossPatrolIndex]!;
          bossPatrolTarget.set(next[0], BOSS_POS.y, next[1]);
          bossPauseUntil = t + 0.45 + Math.random() * 1.6;
        } else {
          const step = Math.min(dist, 1.7 * frameDt);
          bossRig.root.position.x += (dx / dist) * step;
          bossRig.root.position.z += (dz / dist) * step;
          bossYaw = Math.atan2(dx, dz);
          bossWalkPhase += frameDt * 9.5;
          walking = true;
        }
      }
    }
    bossRig.root.position.y =
      BOSS_POS.y + (walking ? Math.abs(Math.sin(bossWalkPhase)) * 0.045 : 0);

    const REST_ARM_X = 0.08;
    let armX = REST_ARM_X + Math.sin(t * 1.6) * 0.045;
    let leanX = Math.sin(t * 1.6) * 0.012;
    if (walking) {
      armX += Math.sin(bossWalkPhase * 2) * 0.14;
      leanX += 0.03;
    }
    let lashT = -1;
    let desiredYaw = bossYaw;

    if (strike) {
      const dt = t - strike.startedAt;
      desiredYaw = Math.atan2(
        strike.targetPos.x - bossRig.root.position.x,
        strike.targetPos.z - bossRig.root.position.z,
      );
      if (dt < 0.26) {
        const k = dt / 0.26;
        const ease = 1 - (1 - k) * (1 - k);
        armX = REST_ARM_X + (2.35 - REST_ARM_X) * ease;
        leanX = -0.1 * ease;
      } else if (dt < 0.4) {
        const k = (dt - 0.26) / 0.14;
        armX = 2.35 + (-1.2 - 2.35) * k;
        leanX = -0.1 + 0.22 * k;
        lashT = k;
      } else if (dt < 0.56) {
        armX = -1.2;
        leanX = 0.12;
        lashT = 1 - (dt - 0.4) / 0.16;
      } else if (dt < 1.0) {
        const k = (dt - 0.56) / 0.44;
        const ease = k * k * (3 - 2 * k);
        armX = -1.2 + (REST_ARM_X + 1.2) * ease;
        leanX = 0.12 * (1 - ease);
      } else {
        strike = null;
        nextStrikeAt = t + 3.4 + Math.random() * 4.2;
      }

      if (strike && !strike.hitDone && dt >= 0.4) {
        strike.hitDone = true;
        const entry = strike.targetId ? desks.get(strike.targetId) : undefined;
        if (entry && entry.status === "running") {
          const hitPos = entry.root.getWorldPosition(new THREE.Vector3());
          entry.bounce = 1;
          scoldedUntil.set(entry.botId, t + 3.4);
          spawnWhipEffect(hitPos, t, true);
        } else if (strike.targetId === null) {
          spawnWhipEffect(strike.targetPos, t, false);
        }
      }
    }

    bossRig.whipArm.rotation.x = armX;
    bossRig.root.rotation.x = leanX;
    bossRig.root.rotation.z = walking ? Math.sin(bossWalkPhase) * 0.03 : 0;
    const yawDiff = Math.atan2(
      Math.sin(desiredYaw - bossRig.root.rotation.y),
      Math.cos(desiredYaw - bossRig.root.rotation.y),
    );
    bossRig.root.rotation.y += yawDiff * Math.min(1, frameDt * 12);
    bossNameplate.position.set(
      bossRig.root.position.x,
      bossRig.root.position.y + 2.5,
      bossRig.root.position.z,
    );

    if (strike && lashT >= 0 && lashT <= 1) {
      const entry = strike.targetId ? desks.get(strike.targetId) : undefined;
      const basePoint = entry
        ? entry.root.getWorldPosition(tmpVec2)
        : tmpVec2.copy(strike.targetPos);
      const targetTip = tmpVec3.copy(basePoint);
      targetTip.y += 1.2;
      const origin = bossRig.lashOrigin.getWorldPosition(tmpVec).clone();
      const currentTip = origin.clone().lerp(targetTip, lashT);
      const control = origin.clone().lerp(currentTip, 0.5);
      control.y += 1.1 + 0.5 * lashT;
      const curve = new THREE.QuadraticBezierCurve3(origin, control, currentTip);
      lashMesh.geometry.dispose();
      lashMesh.geometry = new THREE.TubeGeometry(curve, 24, 0.028, 6, false);
      lashMesh.visible = true;
      bossRig.restLash.visible = false;
    } else {
      lashMesh.visible = false;
      bossRig.restLash.visible = true;
    }

    if (impactSprite.visible) {
      const impactAge = t - impactStartedAt;
      if (impactAge >= 0.42) {
        impactSprite.visible = false;
      } else {
        const k = Math.max(0, impactAge) / 0.42;
        const pop = 0.65 + Math.sin(Math.min(1, k * 1.6) * Math.PI * 0.5) * 0.75;
        impactSprite.scale.set(1.6 * pop, 1.6 * pop, 1);
        impactMat.opacity = 1 - k * k;
        impactMat.rotation = (k - 0.5) * 0.35;
      }
    }

    for (let i = bubbles.length - 1; i >= 0; i--) {
      const bubble = bubbles[i]!;
      const remain = bubble.expiresAt - t;
      if (remain <= 0) {
        effectsGroup.remove(bubble.sprite);
        bubble.sprite.material.map?.dispose();
        bubble.sprite.material.dispose();
        bubbles.splice(i, 1);
        continue;
      }
      const age = 1.8 - remain;
      const pop = Math.min(1, age / 0.12);
      const scale = 0.82 + 0.18 * pop;
      bubble.sprite.scale.set(2.75 * scale, 0.82 * scale, 1);
      bubble.sprite.material.opacity = Math.min(1, remain / 0.25);
      bubble.sprite.position.y = bubble.baseY + age * 0.18;
    }

    studio.rackLeds.forEach((mat, i) => {
      const on = Math.sin(t * (2.5 + i * 0.7) + i) > -0.2;
      mat.color.setHex(on ? (i % 2 === 0 ? 0xd97757 : 0x4f8ff7) : 0x1e293b);
    });
    for (const puff of studio.steamPuffs) {
      const cycle = (t * 0.45 + puff.phase) % 1;
      puff.mesh.position.y = puff.baseY + cycle * 0.36;
      const mat = puff.mesh.material as THREE.MeshBasicMaterial;
      mat.opacity = Math.sin(cycle * Math.PI) * 0.45;
    }

    for (const entry of desks.values()) {
      const p = t + entry.phase;
      if (entry.bounce > 0.01) {
        entry.bounce *= 0.88;
      } else {
        entry.bounce = 0;
      }
      const bounceOffset = Math.sin(entry.bounce * Math.PI) * 0.16;

      const scoldUntil = scoldedUntil.get(entry.botId) ?? 0;
      const isScolded = entry.status === "running" && t < scoldUntil;

      if (entry.status === "running") {
        const armSpeed = isScolded ? 30 : 18;
        const armAmp = isScolded ? 0.44 : 0.22;
        entry.character.position.y =
          0.54 + Math.sin(p * (isScolded ? 16 : 10)) * (isScolded ? 0.045 : 0.025) + bounceOffset;
        entry.character.rotation.z = isScolded ? Math.sin(p * 46) * 0.03 : 0;
        entry.leftArm.rotation.x = Math.PI / 2.6 + Math.sin(p * armSpeed) * armAmp;
        entry.rightArm.rotation.x = Math.PI / 2.6 + Math.cos(p * armSpeed) * armAmp;
        entry.screenMat.emissiveIntensity =
          (isScolded ? 1.25 : 0.8) + Math.sin(p * (isScolded ? 22 : 8)) * 0.25;
        entry.ringMat.opacity = 0.65 + Math.sin(p * 5) * 0.25;
      } else if (entry.status === "waiting_approval") {
        entry.character.position.y = 0.54 + Math.sin(p * 4) * 0.02 + bounceOffset;
        entry.character.rotation.z = 0;
        entry.ringMat.opacity = 0.55 + Math.sin(p * 6) * 0.35;
      } else if (entry.status === "error") {
        entry.character.position.y = 0.54 + bounceOffset;
        entry.character.rotation.z = Math.sin(p * 14) * 0.04;
        entry.ringMat.opacity = 0.6 + Math.sin(p * 8) * 0.3;
      } else {
        entry.character.position.y = 0.54 + Math.sin(p * 1.8) * 0.01 + bounceOffset;
        entry.character.rotation.z = 0;
        entry.ringMat.opacity = entry.selected ? 0.9 : entry.hovered ? 0.6 : 0.16;
      }

      if (entry.selected) {
        entry.ringMat.color.setHex(0x38bdf8);
        entry.ringMat.opacity = 0.92;
      } else if (entry.hovered) {
        entry.ringMat.color.setHex(0x94a3b8);
        entry.ringMat.opacity = 0.72;
      } else if (entry.status === "idle" && entry.reviewCount > 0) {
        entry.ringMat.color.setHex(0x22c55e);
        entry.ringMat.opacity = 0.55 + Math.sin(p * 3) * 0.2;
      } else {
        entry.ringMat.color.setHex(STATUS_COLORS[entry.status]);
      }
    }

    controls.update();
    renderer.render(scene, camera);
  };
  rafId = requestAnimationFrame(animate);

  return {
    sync,
    dispose: () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      controls.dispose();
      for (const bubble of bubbles) {
        effectsGroup.remove(bubble.sprite);
        bubble.sprite.material.map?.dispose();
        bubble.sprite.material.dispose();
      }
      bubbles.length = 0;
      lashMesh.geometry.dispose();
      (lashMesh.material as THREE.Material).dispose();
      impactMat.map?.dispose();
      impactMat.dispose();
      disposeGroup(bossRig.root);
      bossNameplate.material.map?.dispose();
      bossNameplate.material.dispose();
      disposeGroup(worldGroup);
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

export const Office3DMount = Mount.makeStream(
  "Office3D",
  {
    args: {
      bots: Schema.Any,
      selectedBotId: Schema.NullOr(Schema.String),
      reviewCounts: Schema.Any,
      bossName: Schema.String,
    },
  },
  (container: HTMLElement, initialArgs, changes) =>
    Stream.callback<string>((queue) =>
      Effect.gen(function* () {
        const ctrl = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createOffice3D(container, (botId) => {
              Effect.runSync(Queue.offer(queue, botId));
            }),
          ),
          (c) => Effect.sync(() => c.dispose()),
        );

        ctrl.sync(
          initialArgs.bots as ReadonlyArray<BotRecord>,
          initialArgs.selectedBotId,
          (initialArgs.reviewCounts as Readonly<Record<string, number>> | undefined) ?? {},
          initialArgs.bossName,
        );

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            ctrl.sync(
              next.bots as ReadonlyArray<BotRecord>,
              next.selectedBotId,
              (next.reviewCounts as Readonly<Record<string, number>> | undefined) ?? {},
              next.bossName,
            );
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
