import { World } from "./geom";
import { Palette, css, rgb, white } from "./palette";
import { SketchRandom } from "./sketch";

/** Generated paper texture: warm off-white with fibres and speckles. */
function make(width: number, height: number, seed: bigint): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const cg = canvas.getContext("2d")!;
  const rng = new SketchRandom(seed);
  const density = (width * height) / (512 * 512);
  cg.fillStyle = css(Palette.paper);
  cg.fillRect(0, 0, width, height);
  // Soft blotches, drawn wrapped around the edges so the texture tiles without seams.
  for (let i = 0; i < Math.trunc(60 * density); i++) {
    const r = rng.range(20, 90);
    const x = rng.next() * width, y = rng.next() * height;
    cg.fillStyle = css(rgb(0.85, 0.78, 0.62, rng.range(0.015, 0.035)));
    for (const dx of [-width, 0, width]) {
      for (const dy of [-height, 0, height]) {
        cg.beginPath();
        cg.ellipse(x + dx, y + dy, r, r, 0, 0, 2 * Math.PI);
        cg.fill();
      }
    }
  }
  // Fibres.
  cg.lineCap = "round";
  for (let i = 0; i < Math.trunc(260 * density); i++) {
    const x = rng.next() * width, y = rng.next() * height;
    const a = rng.range(0, 2 * Math.PI);
    const l = rng.range(4, 16);
    cg.strokeStyle = css(rgb(0.45, 0.38, 0.28, rng.range(0.04, 0.1)));
    cg.lineWidth = rng.range(0.5, 1.2);
    cg.beginPath();
    cg.moveTo(x, y);
    cg.quadraticCurveTo(x + (Math.cos(a + 0.6) * l) / 2, y + (Math.sin(a + 0.6) * l) / 2, x + Math.cos(a) * l, y + Math.sin(a) * l);
    cg.stroke();
  }
  // Speckles.
  for (let i = 0; i < Math.trunc(1400 * density); i++) {
    const x = rng.next() * width, y = rng.next() * height;
    const r = rng.range(0.3, 1.1);
    cg.fillStyle = css(white(rng.range(0.3, 0.6), rng.range(0.05, 0.16)));
    cg.beginPath();
    cg.ellipse(x, y, r, r, 0, 0, 2 * Math.PI);
    cg.fill();
  }
  return canvas;
}

let tile: HTMLCanvasElement | null = null;
let world: HTMLCanvasElement | null = null;

export const Paper = {
  /** A tile for UI backgrounds. */
  get texture(): HTMLCanvasElement {
    return (tile ??= make(512, 512, 7n));
  },
  /** One sheet covering the whole play area. */
  get world(): HTMLCanvasElement {
    return (world ??= make(World.width, World.height, 11n));
  },
};

/** The UI's paper as a CSS background. */
export function paperBackgroundURL(): string {
  return Paper.texture.toDataURL("image/png");
}
