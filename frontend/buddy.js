// Playbook teammate character: one original clay-style buddy in four positions.
// buddySvg() returns static SVG markup built only from the values below, never from user input.

const TEAMMATES = [
  { id: "zip",  name: "Zip",        role: "Striker",    color: "#E5484D", shade: "#B3262D", accessory: "headband", line: "Lives for goals" },
  { id: "gus",  name: "Gus",        role: "Goalkeeper", color: "#22A69A", shade: "#157A70", accessory: "gloves",   line: "Nothing gets past" },
  { id: "cap",  name: "Cap",        role: "Captain",    color: "#4FAF5A", shade: "#2F7D3A", accessory: "armband",  line: "Leads the team" },
  { id: "moss", name: "Coach Moss", role: "Coach",      color: "#3F7BE0", shade: "#2A57A8", accessory: "cap",      line: "Small reps daily" },
];

const BALL = (cx, cy) =>
  `<circle cx="${cx}" cy="${cy}" r="7" fill="#FFFFFF"/>` +
  `<path d="M${cx} ${cy - 3.5} L${cx + 3.3} ${cy - 1} L${cx + 2} ${cy + 3} L${cx - 2} ${cy + 3} L${cx - 3.3} ${cy - 1} Z" fill="#1C2430"/>`;

function buddySvg(mate, mood = "ready", size = 120) {
  const { color, shade, accessory } = mate;
  const parts = [`<ellipse cx="62" cy="113" rx="34" ry="4.5" fill="#000000" opacity="0.22"/>`];

  if (mood === "sleepy") {
    parts.push(
      `<path d="M18 108 Q16 74 44 70 Q62 66 84 70 Q108 76 106 108 Z" fill="${color}"/>`,
      `<ellipse cx="44" cy="80" rx="12" ry="5" fill="#FFFFFF" opacity="0.28"/>`,
      `<line x1="62" y1="69" x2="62" y2="56" stroke="${shade}" stroke-width="4" stroke-linecap="round"/>`,
      BALL(62, 52),
      `<ellipse cx="62" cy="90" rx="24" ry="12" fill="#FBF3E4"/>`,
      `<path d="M50 90 Q54 94 58 90" stroke="#1C2430" stroke-width="2.6" fill="none" stroke-linecap="round"/>`,
      `<path d="M66 90 Q70 94 74 90" stroke="#1C2430" stroke-width="2.6" fill="none" stroke-linecap="round"/>`,
      `<ellipse cx="32" cy="104" rx="11" ry="7" fill="${color}"/><ellipse cx="92" cy="104" rx="11" ry="7" fill="${color}"/>`,
      `<text x="96" y="62" font-size="11" font-weight="700" fill="${shade}" font-family="sans-serif">z</text>`,
      `<text x="104" y="52" font-size="8" font-weight="700" fill="${shade}" font-family="sans-serif">z</text>`
    );
  } else {
    parts.push(
      `<path d="M32 102 L32 56 Q32 22 62 22 Q92 22 92 56 L92 102 Q92 110 84 110 L74 110 Q68 110 68 104 L68 98 Q62 94 56 98 L56 104 Q56 110 50 110 L40 110 Q32 110 32 102 Z" fill="${color}"/>`,
      `<path d="M84 40 Q92 52 92 70 L92 102 Q92 110 84 110 L80 110 Q86 100 86 80 Q86 56 84 40 Z" fill="${shade}" opacity="0.55"/>`,
      `<ellipse cx="46" cy="38" rx="10" ry="6" fill="#FFFFFF" opacity="0.32"/>`,
      `<line x1="62" y1="23" x2="62" y2="10" stroke="${shade}" stroke-width="4" stroke-linecap="round"/>`,
      BALL(62, 8)
    );
    if (accessory === "cap") {
      parts.push(`<path d="M36 38 Q62 14 88 38 Z" fill="#1D3557"/><path d="M80 36 Q98 36 100 42 L82 42 Z" fill="#1D3557"/>`);
    }
    if (accessory === "headband") {
      parts.push(`<path d="M33 40 Q62 30 91 40 L91 47 Q62 37 33 47 Z" fill="#FFFFFF"/>`);
    }
    parts.push(`<path d="M40 58 Q40 46 62 46 Q84 46 84 58 Q84 74 62 74 Q40 74 40 58 Z" fill="#FBF3E4"/>`);
    if (mood === "happy") {
      parts.push(
        `<path d="M48 61 Q53 55 58 61" stroke="#1C2430" stroke-width="3" fill="none" stroke-linecap="round"/>`,
        `<path d="M66 61 Q71 55 76 61" stroke="#1C2430" stroke-width="3" fill="none" stroke-linecap="round"/>`,
        `<path d="M57 67 Q62 71 67 67" stroke="#1C2430" stroke-width="2.4" fill="none" stroke-linecap="round"/>`
      );
    } else {
      parts.push(
        `<ellipse cx="53" cy="60" rx="4.6" ry="5.6" fill="#1C2430"/><ellipse cx="71" cy="60" rx="4.6" ry="5.6" fill="#1C2430"/>`,
        `<circle cx="54.6" cy="58" r="1.5" fill="#FFFFFF"/><circle cx="72.6" cy="58" r="1.5" fill="#FFFFFF"/>`
      );
    }
    if (accessory === "gloves") {
      parts.push(
        `<ellipse cx="28" cy="78" rx="11" ry="12" fill="#FF8A3D"/><ellipse cx="96" cy="78" rx="11" ry="12" fill="#FF8A3D"/>`,
        `<path d="M20 80 L36 80" stroke="#FFFFFF" stroke-width="2.4" opacity="0.8"/><path d="M88 80 L104 80" stroke="#FFFFFF" stroke-width="2.4" opacity="0.8"/>`
      );
    } else {
      parts.push(
        `<ellipse cx="30" cy="80" rx="9" ry="12" fill="${color}"/><ellipse cx="94" cy="80" rx="9" ry="12" fill="${color}"/>`,
        `<ellipse cx="28" cy="76" rx="3.5" ry="4" fill="#FFFFFF" opacity="0.25"/>`
      );
    }
    if (accessory === "armband") {
      parts.push(
        `<rect x="86" y="76" width="16" height="8" rx="2.5" fill="#FFD23F"/>`,
        `<text x="94" y="82.6" font-size="6.5" font-weight="800" text-anchor="middle" fill="#1C2430" font-family="sans-serif">C</text>`
      );
    }
    if (accessory === "cap") {
      parts.push(
        `<path d="M46 76 Q62 90 78 76" stroke="#E8EEF4" stroke-width="1.6" fill="none"/>`,
        `<rect x="57" y="84" width="10" height="6" rx="3" fill="#FFD23F"/>`
      );
    }
    if (accessory === "headband") {
      parts.push(`<text x="62" y="96" font-size="15" font-weight="800" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" opacity="0.92">9</text>`);
    }
  }

  return `<svg width="${size}" height="${size}" viewBox="0 0 120 120" role="img" aria-label="${mate.name}, the ${mate.role.toLowerCase()}">${parts.join("")}</svg>`;
}