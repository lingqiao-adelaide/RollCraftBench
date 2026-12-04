// Pictures of the game: what the agent sees (the level, optional coordinate ticks, and a toolbar strip
// like the game's), and the smaller frames recorded for watching an action play out.
import { type Canvas, type SKRSContext2D, createCanvas } from "@napi-rs/canvas";
import type { GameController } from "../engine/game/controller";
import { World } from "../engine/game/geom";
import { Fonts, Palette, css } from "../engine/game/palette";
import { drawScene } from "../engine/game/render";
import type { GameScene } from "../engine/game/scene";

// The same fonts on every machine (macOS would otherwise pick Marker Felt and Noteworthy), so screenshots
// are identical on a Mac and on a Linux server.
Fonts.marker = '"Permanent Marker", cursive';
Fonts.hand = '"Patrick Hand", cursive';

export type GridStyle = "none" | "ticks" | "lines";

export interface HudInfo {
  tools: { title: string; count: number; selected: boolean }[];
  attempt: number;
  maxAttempts: number;
  step: number;
  maxSteps: number;
  status: string;
  redrawsLeft: number | null;
}

/** Height of the level area for a given width (the level is 4:3). */
export const playHeight = (width: number) => Math.round((width * World.height) / World.width);

function drawPlayfield(ctx: SKRSContext2D, scene: GameScene, width: number) {
  const height = playHeight(width);
  ctx.fillStyle = css(Palette.paper);
  ctx.fillRect(0, 0, width, height);
  const camera = { x: World.width / 2, y: World.height / 2, scale: World.width / width, width, height };
  // The scene's own camera node is skipped, as in the game's view.
  drawScene(ctx as unknown as CanvasRenderingContext2D, scene, camera, 1, scene.cam);
}

function drawGrid(ctx: SKRSContext2D, width: number, style: GridStyle) {
  if (style === "none") return;
  const height = playHeight(width);
  const step = width >= 768 ? 100 : 50;
  const font = Math.max(9, Math.round(width / 85));
  ctx.save();
  if (style === "lines") {
    ctx.strokeStyle = "rgba(200, 40, 120, 0.22)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    for (let x = step; x < width; x += step) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, height); }
    for (let y = step; y < height; y += step) { ctx.moveTo(0, y + 0.5); ctx.lineTo(width, y + 0.5); }
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.fillStyle = "rgba(160, 20, 100, 0.85)";
  ctx.strokeStyle = "rgba(160, 20, 100, 0.85)";
  ctx.lineWidth = 1.5;
  ctx.font = `${font}px sans-serif`;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  for (let x = step; x < width; x += step) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 7); ctx.stroke();
    ctx.fillText(String(x), x, 8);
  }
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (let y = step; y < height; y += step) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(7, y); ctx.stroke();
    ctx.fillText(String(y), 9, y);
  }
  ctx.restore();
}

function drawHud(ctx: SKRSContext2D, width: number, top: number, hudHeight: number, hud: HudInfo) {
  ctx.fillStyle = "#efe6d2";
  ctx.fillRect(0, top, width, hudHeight);
  ctx.fillStyle = "#3a3328";
  ctx.fillRect(0, top, width, 2);
  const font = Math.round(hudHeight * 0.36);
  ctx.font = `${font}px "Patrick Hand", sans-serif`;
  ctx.textBaseline = "middle";
  let x = 10;
  const y = top + hudHeight / 2;
  for (const t of hud.tools) {
    const text = `${t.title} ×${t.count}`;
    const w = ctx.measureText(text).width + 16;
    ctx.fillStyle = t.count > 0 ? (t.selected ? "#ffe680" : "#fffaf0") : "#ddd3bf";
    ctx.strokeStyle = "#3a3328";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x, top + hudHeight * 0.18, w, hudHeight * 0.64, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = t.count > 0 ? "#2b2620" : "#8a8070";
    ctx.textAlign = "left";
    ctx.fillText(text, x + 8, y);
    x += w + 8;
  }
  ctx.textAlign = "right";
  ctx.fillStyle = "#2b2620";
  const redraws = hud.redrawsLeft !== null ? `  ·  redraws ${hud.redrawsLeft}` : "";
  ctx.fillText(`attempt ${hud.attempt}/${hud.maxAttempts}  ·  step ${hud.step}/${hud.maxSteps}${redraws}  ·  ${hud.status}`, width - 10, y);
}

/** What the agent sees: the level, the coordinate ticks, and the toolbar strip below the level. */
export function renderObservation(controller: GameController, o: { width: number; grid: GridStyle; hud: HudInfo | null }): Canvas {
  const height = playHeight(o.width);
  const hudHeight = o.hud ? Math.round(o.width * 0.055) : 0;
  const canvas = createCanvas(o.width, height + hudHeight);
  const ctx = canvas.getContext("2d");
  drawPlayfield(ctx, controller.scene, o.width);
  drawGrid(ctx, o.width, o.grid);
  if (o.hud) drawHud(ctx, o.width, height, hudHeight, o.hud);
  return canvas;
}

/** Just the level, for recorded and live frames. */
export function renderFrame(scene: GameScene, width: number): Canvas {
  const canvas = createCanvas(width, playHeight(width));
  drawPlayfield(canvas.getContext("2d"), scene, width);
  return canvas;
}
