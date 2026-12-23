export interface AvatarChoice {
  readonly id: string;
  readonly label: string;
  readonly accent: string;
  readonly src: string;
}

function svgUri(body: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${body}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export const AVATAR_CHOICES: ReadonlyArray<AvatarChoice> = [
  {
    id: "duck_ceo",
    label: "Goofy Duck",
    accent: "#f59e0b",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#2a2212"/>
      <circle cx="32" cy="34" r="18" fill="#fbbf24"/>
      <path d="M24 17c2-6 8-7 10-2 3-4 8-2 6 3" fill="#fbbf24"/>
      <circle cx="24" cy="30" r="5" fill="#fff"/>
      <circle cx="40" cy="30" r="5" fill="#fff"/>
      <circle cx="25" cy="31" r="2.2" fill="#111"/>
      <circle cx="41" cy="31" r="2.2" fill="#111"/>
      <rect x="18" y="25" width="12" height="10" rx="3" fill="none" stroke="#1f2937" stroke-width="2"/>
      <rect x="34" y="25" width="12" height="10" rx="3" fill="none" stroke="#1f2937" stroke-width="2"/>
      <line x1="30" y1="30" x2="34" y2="30" stroke="#1f2937" stroke-width="2"/>
      <ellipse cx="32" cy="40" rx="9" ry="5" fill="#f97316"/>
      <path d="M29 51l3 8 3-8-3-3z" fill="#ef4444"/>
    `),
  },
  {
    id: "octo_dev",
    label: "Panicked Octo",
    accent: "#ec4899",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#2b1424"/>
      <path d="M16 44c0-14 6-26 16-26s16 12 16 26z" fill="#f472b6"/>
      <path d="M15 44c-3 5 1 10 5 8m7-6c-1 6 3 10 6 8m6-8c1 6 5 10 8 8m2-10c3 5 7 4 6-1" stroke="#ec4899" stroke-width="5" stroke-linecap="round" fill="none"/>
      <circle cx="25" cy="31" r="4.5" fill="#fff"/>
      <circle cx="39" cy="31" r="4.5" fill="#fff"/>
      <circle cx="26" cy="30" r="2" fill="#111"/>
      <circle cx="38" cy="32" r="2" fill="#111"/>
      <ellipse cx="32" cy="39" rx="3.5" ry="2.5" fill="#831843"/>
      <path d="M47 18c2 3 3 5 1 7s-4-1-1-7z" fill="#38bdf8"/>
    `),
  },
  {
    id: "fox_arch",
    label: "Headphone Fox",
    accent: "#f97316",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#2a1910"/>
      <polygon points="14,16 24,24 18,32" fill="#ea580c"/>
      <polygon points="50,16 40,24 46,32" fill="#ea580c"/>
      <circle cx="32" cy="36" r="16" fill="#f97316"/>
      <path d="M18 39c6 8 22 8 28 0-4 10-24 10-28 0z" fill="#ffedd5"/>
      <path d="M14 34c0-12 8-18 18-18s18 6 18 18" fill="none" stroke="#94a3b8" stroke-width="3.5"/>
      <rect x="11" y="29" width="6" height="12" rx="3" fill="#475569"/>
      <rect x="47" y="29" width="6" height="12" rx="3" fill="#475569"/>
      <path d="M22 33l6 1-6 2m20-3l-6 1 6 2" stroke="#111" stroke-width="2" stroke-linecap="round"/>
      <circle cx="32" cy="40" r="2.5" fill="#111"/>
    `),
  },
  {
    id: "owl_docs",
    label: "Caffeinated Owl",
    accent: "#8b5cf6",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#1f1733"/>
      <ellipse cx="32" cy="36" rx="17" ry="18" fill="#8b5cf6"/>
      <polygon points="17,22 23,14 27,23" fill="#7c3aed"/>
      <polygon points="47,22 41,14 37,23" fill="#7c3aed"/>
      <circle cx="24" cy="31" r="7.5" fill="#fef08a"/>
      <circle cx="40" cy="31" r="7.5" fill="#fef08a"/>
      <circle cx="24" cy="31" r="3.5" fill="#111"/>
      <circle cx="40" cy="31" r="3.5" fill="#111"/>
      <circle cx="25" cy="29.5" r="1.2" fill="#fff"/>
      <circle cx="41" cy="29.5" r="1.2" fill="#fff"/>
      <polygon points="32,34 29,40 35,40" fill="#f59e0b"/>
      <rect x="42" y="44" width="11" height="9" rx="2" fill="#e2e8f0"/>
    `),
  },
  {
    id: "tin_clanker",
    label: "Tin Clanker",
    accent: "#3b82f6",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#122033"/>
      <line x1="32" y1="18" x2="36" y2="9" stroke="#94a3b8" stroke-width="2.5"/>
      <circle cx="37" cy="8" r="3" fill="#ef4444"/>
      <rect x="16" y="18" width="32" height="30" rx="8" fill="#64748b"/>
      <rect x="20" y="24" width="24" height="10" rx="4" fill="#0f172a"/>
      <circle cx="26" cy="29" r="3" fill="#38bdf8"/>
      <circle cx="38" cy="29" r="2" fill="#facc15"/>
      <rect x="23" y="39" width="18" height="5" rx="2" fill="#cbd5e1"/>
      <line x1="28" y1="39" x2="28" y2="44" stroke="#334155" stroke-width="1.5"/>
      <line x1="36" y1="39" x2="36" y2="44" stroke="#334155" stroke-width="1.5"/>
    `),
  },
  {
    id: "bat_ops",
    label: "Bat Ops",
    accent: "#6366f1",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#16182c"/>
      <polygon points="18,26 19,10 28,22" fill="#1e293b"/>
      <polygon points="46,26 45,10 36,22" fill="#1e293b"/>
      <circle cx="32" cy="36" r="16" fill="#1e293b"/>
      <path d="M21 38c3 7 19 7 22 0v6c-5 5-17 5-22 0z" fill="#fde68a"/>
      <polygon points="22,30 28,32 23,34" fill="#f8fafc"/>
      <polygon points="42,30 36,32 41,34" fill="#f8fafc"/>
      <line x1="27" y1="42" x2="37" y2="41" stroke="#111" stroke-width="2" stroke-linecap="round"/>
    `),
  },
  {
    id: "cat_qa",
    label: "Judgmental Cat",
    accent: "#10b981",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#112620"/>
      <polygon points="16,28 18,12 29,22" fill="#94a3b8"/>
      <polygon points="48,28 46,12 35,22" fill="#94a3b8"/>
      <circle cx="32" cy="36" r="16" fill="#cbd5e1"/>
      <line x1="21" y1="32" x2="28" y2="33" stroke="#0f172a" stroke-width="2.8" stroke-linecap="round"/>
      <line x1="36" y1="33" x2="43" y2="32" stroke="#0f172a" stroke-width="2.8" stroke-linecap="round"/>
      <polygon points="32,37 29,40 35,40" fill="#fb7185"/>
      <path d="M27 43c2 2 4 1 5-1 1 2 3 3 5 1" fill="none" stroke="#334155" stroke-width="2" stroke-linecap="round"/>
    `),
  },
  {
    id: "frog_intern",
    label: "Frog Intern",
    accent: "#22c55e",
    src: svgUri(`
      <rect width="64" height="64" rx="16" fill="#112818"/>
      <circle cx="22" cy="24" r="8" fill="#4ade80"/>
      <circle cx="42" cy="24" r="8" fill="#4ade80"/>
      <ellipse cx="32" cy="38" rx="18" ry="14" fill="#4ade80"/>
      <circle cx="22" cy="24" r="5" fill="#fff"/>
      <circle cx="42" cy="24" r="5" fill="#fff"/>
      <circle cx="23" cy="24" r="2.2" fill="#111"/>
      <circle cx="43" cy="24" r="2.2" fill="#111"/>
      <path d="M21 41c6 4 16 4 22 0" fill="none" stroke="#14532d" stroke-width="2.5" stroke-linecap="round"/>
    `),
  },
];

const AVATAR_BY_ID = new Map(AVATAR_CHOICES.map((a) => [a.id, a.src]));

export function resolveAvatarSrc(avatarId: string): string {
  return AVATAR_BY_ID.get(avatarId) ?? AVATAR_CHOICES[4]!.src;
}
