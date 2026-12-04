/** A color as red, green, blue, alpha (each 0…1), like UIColor. */
export interface Color {
  r: number;
  g: number;
  b: number;
  a: number;
}

export const rgb = (r: number, g: number, b: number, a = 1): Color => ({ r, g, b, a });
export const white = (w: number, a = 1): Color => ({ r: w, g: w, b: w, a });
export const clear: Color = { r: 0, g: 0, b: 0, a: 0 };

export function withAlpha(c: Color, a: number): Color {
  return { ...c, a };
}

export function css(c: Color): string {
  return `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${c.a})`;
}

/** A darker shade, for outlines (as `UIColor.darker`). */
export function darker(c: Color): Color {
  const max = Math.max(c.r, c.g, c.b), min = Math.min(c.r, c.g, c.b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === c.r) h = ((c.g - c.b) / d) % 6;
    else if (max === c.g) h = (c.b - c.r) / d + 2;
    else h = (c.r - c.g) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  const s = max === 0 ? 0 : d / max;
  return hsb(h, Math.min(1, s * 1.2), max * 0.6, Math.max(c.a, 0.9));
}

function hsb(h: number, s: number, v: number, a: number): Color {
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][((i % 6) + 6) % 6];
  return { r, g, b, a };
}

/** Colors of the paper-and-pen look: warm paper, graphite ink, and marker colors. */
export const Palette = {
  paper: rgb(0.985, 0.965, 0.915),
  /** Around the play area (letterbox), a shade darker than the paper. */
  outside: rgb(0.94, 0.91, 0.84),
  grid: rgb(0.47, 0.62, 0.84, 0.22),
  ink: rgb(0.17, 0.19, 0.25),
  terrain: rgb(0.91, 0.85, 0.73),
  terrainHatch: rgb(0.55, 0.42, 0.28, 0.55),
  terrainEdge: rgb(0.3, 0.24, 0.18),
  ball: rgb(0.93, 0.37, 0.24),
  /** Balls the player can't push (e.g. ones added with the Extra Ball tool). */
  passiveBall: rgb(0.24, 0.4, 0.86),
  target: rgb(0.22, 0.62, 0.34),
  coin: rgb(0.97, 0.77, 0.2),
  block: rgb(0.62, 0.65, 0.71),
  line: rgb(0.18, 0.36, 0.72),
  plank: rgb(0.86, 0.64, 0.38),
  invalid: rgb(0.86, 0.25, 0.22),
  highlight: rgb(1.0, 0.9, 0.3),
  orange: rgb(1, 0.5, 0),
  white: rgb(1, 1, 1),
};

/** The handwriting fonts. Marker Felt and Noteworthy ship with Apple devices; elsewhere look-alikes. */
export const Fonts = {
  marker: '"Marker Felt", "MarkerFelt-Wide", "Permanent Marker", "Comic Sans MS", cursive',
  hand: 'Noteworthy, "Patrick Hand", "Comic Sans MS", cursive',
};

/** CSS for the paper UI. */
export const UIColors = {
  appBackground: css(Palette.outside),
  paper: css(Palette.paper),
  panel: "rgb(255,252,244)",
  ink: css(Palette.ink),
  coin: css(Palette.coin),
  accentGreen: css(Palette.target),
  marker: css(Palette.ball),
  pen: css(Palette.line),
  highlight: css(Palette.highlight),
  stickyNote: "rgb(255,240,158)",
  greenFill: "rgb(189,230,179)",
  yellowFill: "rgb(255,232,120)",
  redFill: "rgb(250,194,179)",
  blueFill: "rgb(194,217,247)",
  invalid: css(Palette.invalid),
};
