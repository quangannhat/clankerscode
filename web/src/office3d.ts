import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BotRecord, BotStatus } from "../../src/shared/types.ts";

interface OfficeController {
  readonly sync: (bots: ReadonlyArray<BotRecord>, selectedBotId: string | null) => void;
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
  selected: boolean;
  hovered: boolean;
  phase: number;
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

function createNameplateSprite(bot: BotRecord): THREE.Sprite {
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
              : "#334155";
      ctx.stroke();

      ctx.font = "700 28px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#f1f5f9";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(bot.name.slice(0, 18), w / 2, 42);

      const harnessText = bot.harness === "claude" ? "Claude" : "Gemini";
      const badge = `${harnessText} · ${statusLabel(bot)}`;
      makeRoundedRect(ctx, 36, 66, w - 72, 34, 14);
      ctx.fillStyle = statusPillBg(bot.status);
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

function createWallSignSprite(): THREE.Sprite {
  return createTextSprite(
    (ctx, w, h) => {
      makeRoundedRect(ctx, 8, 8, w - 16, h - 16, 18);
      ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#38bdf8";
      ctx.stroke();

      ctx.font = "800 38px Inter, system-ui, sans-serif";
      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("CLANKERS HQ", w / 2, h / 2);
    },
    440,
    92,
    3.8,
    0.8,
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

function buildWorkstation(bot: BotRecord, selected: boolean): DeskEntry {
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
  const nameplate = createNameplateSprite(bot);
  nameplate.position.set(0, 1.95, -0.25);
  root.add(nameplate);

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
    selected,
    hovered: false,
    phase: (bot.id.charCodeAt(0) + bot.id.length * 1.7) % (Math.PI * 2),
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
  scene.background = new THREE.Color(0x0f1117);
  scene.fog = new THREE.FogExp2(0x0f1117, 0.015);

  const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 160);
  camera.position.set(0, 10.5, 14.5);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.7, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI / 2.25;
  controls.minDistance = 5;
  controls.maxDistance = 34;
  controls.update();

  // Lighting
  const hemi = new THREE.HemisphereLight(0xcbd5e1, 0x1e293b, 0.9);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xfff1e0, 1.55);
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

  const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.55);
  rimLight.position.set(-12, 8, -10);
  scene.add(rimLight);

  // Office floor + subtle architectural grid + back wall
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 42),
    new THREE.MeshStandardMaterial({ color: 0x141720, roughness: 0.9 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const grid = new THREE.GridHelper(60, 60, 0x252b3b, 0x1c202c);
  grid.position.y = 0.004;
  scene.add(grid);

  const backWall = new THREE.Mesh(
    new THREE.BoxGeometry(28, 4.2, 0.2),
    new THREE.MeshStandardMaterial({ color: 0x1a1e2b, roughness: 0.85 }),
  );
  backWall.position.set(0, 2.1, -7.2);
  backWall.receiveShadow = true;
  scene.add(backWall);

  const wallStrip = new THREE.Mesh(
    new THREE.BoxGeometry(26, 0.06, 0.05),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
  );
  wallStrip.position.set(0, 3.85, -7.08);
  scene.add(wallStrip);

  const wallSign = createWallSignSprite();
  wallSign.position.set(0, 2.75, -6.95);
  scene.add(wallSign);

  const worldGroup = new THREE.Group();
  scene.add(worldGroup);

  const desks = new Map<string, DeskEntry>();
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downPos = { x: 0, y: 0 };
  let hoveredBotId: string | null = null;
  let rafId = 0;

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

  const sync = (bots: ReadonlyArray<BotRecord>, selectedBotId: string | null) => {
    disposeGroup(worldGroup);
    worldGroup.clear();
    desks.clear();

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
        const entry = buildWorkstation(bot, bot.id === selectedBotId);
        entry.root.position.set(x, 0.06, z);
        podGroup.add(entry.root);
        desks.set(bot.id, entry);
      });

      worldGroup.add(podGroup);
    }
  };

  const hitTestBot = (clientX: number, clientY: number): string | null => {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(worldGroup.children, true);
    for (const hit of hits) {
      const botId = hit.object.userData?.botId;
      if (typeof botId === "string") return botId;
    }
    return null;
  };

  const onPointerDown = (ev: PointerEvent) => {
    downPos = { x: ev.clientX, y: ev.clientY };
  };

  const onPointerMove = (ev: PointerEvent) => {
    const hitId = hitTestBot(ev.clientX, ev.clientY);
    if (hitId !== hoveredBotId) {
      hoveredBotId = hitId;
      for (const entry of desks.values()) {
        entry.hovered = entry.botId === hitId;
      }
      container.style.cursor = hitId ? "pointer" : "grab";
    }
  };

  const onPointerUp = (ev: PointerEvent) => {
    const dx = ev.clientX - downPos.x;
    const dy = ev.clientY - downPos.y;
    if (dx * dx + dy * dy > 36) return;
    const hitId = hitTestBot(ev.clientX, ev.clientY);
    if (hitId) onSelectBot(hitId);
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

    for (const entry of desks.values()) {
      const p = t + entry.phase;
      if (entry.status === "running") {
        entry.character.position.y = 0.54 + Math.sin(p * 10) * 0.025;
        entry.leftArm.rotation.x = Math.PI / 2.6 + Math.sin(p * 18) * 0.22;
        entry.rightArm.rotation.x = Math.PI / 2.6 + Math.cos(p * 18) * 0.22;
        entry.screenMat.emissiveIntensity = 0.8 + Math.sin(p * 8) * 0.25;
        entry.ringMat.opacity = 0.65 + Math.sin(p * 5) * 0.25;
      } else if (entry.status === "waiting_approval") {
        entry.character.position.y = 0.54 + Math.sin(p * 4) * 0.02;
        entry.ringMat.opacity = 0.55 + Math.sin(p * 6) * 0.35;
      } else if (entry.status === "error") {
        entry.character.rotation.z = Math.sin(p * 14) * 0.04;
        entry.ringMat.opacity = 0.6 + Math.sin(p * 8) * 0.3;
      } else {
        entry.character.position.y = 0.54 + Math.sin(p * 1.8) * 0.01;
        entry.character.rotation.z = 0;
        entry.ringMat.opacity = entry.selected ? 0.9 : entry.hovered ? 0.6 : 0.16;
      }

      if (entry.selected) {
        entry.ringMat.color.setHex(0x38bdf8);
        entry.ringMat.opacity = 0.92;
      } else if (entry.hovered) {
        entry.ringMat.color.setHex(0x94a3b8);
        entry.ringMat.opacity = 0.72;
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

        ctrl.sync(initialArgs.bots as ReadonlyArray<BotRecord>, initialArgs.selectedBotId);

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            ctrl.sync(next.bots as ReadonlyArray<BotRecord>, next.selectedBotId);
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
