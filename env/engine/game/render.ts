import { World } from "./geom";
import { LabelNode, type Matrix, type Node, ShapeNode, SpriteNode, identity, multiply } from "./node";
import { type Color, Fonts, css } from "./palette";
import { Paper } from "./paper";

/** What the view shows: the world point in its middle, and world points per view point. */
export interface Camera {
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
}

interface Item {
  node: Node;
  m: Matrix;
  alpha: number;
  z: number;
  order: number;
}

/** Every visible node with its transform, in drawing order (by z, then tree order). */
function flatten(root: Node, skip: Node | null): Item[] {
  const items: Item[] = [];
  let order = 0;
  const visit = (node: Node, m: Matrix, alpha: number, z: number) => {
    for (const child of node.children) {
      if (child.hidden || child === skip) continue;
      const a = alpha * child.alpha;
      if (a <= 0.001) continue;
      const cm = multiply(m, child.localMatrix);
      const cz = z + child.z;
      items.push({ node: child, m: cm, alpha: a, z: cz, order: order++ });
      visit(child, cm, a, cz);
    }
  };
  visit(root, identity, 1, 0);
  return items.sort((a, b) => a.z - b.z || a.order - b.order);
}

const color = (c: Color, alpha: number) => css({ ...c, a: c.a * alpha });

/** Draws a scene (any node tree in world coordinates, y up) into a canvas through `camera`. */
export function drawScene(ctx: CanvasRenderingContext2D, root: Node, camera: Camera, dpr: number, skip: Node | null = null) {
  const k = dpr / camera.scale;
  const base: Matrix = [k, 0, 0, -k, dpr * (camera.width / 2) - camera.x * k, dpr * (camera.height / 2) + camera.y * k];
  for (const item of flatten(root, skip)) {
    const n = item.node;
    const m = multiply(base, item.m);
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    if (n instanceof ShapeNode) {
      if (!n.path || n.path.isEmpty) continue;
      const path = n.path.path2D();
      if (n.fill.a > 0) {
        ctx.fillStyle = color(n.fill, item.alpha);
        ctx.fill(path);
      }
      if (n.stroke.a > 0 && n.lineWidth > 0) {
        ctx.strokeStyle = color(n.stroke, item.alpha);
        ctx.lineWidth = n.lineWidth;
        ctx.lineCap = n.lineCap;
        ctx.lineJoin = n.lineJoin;
        if (n.dash) ctx.setLineDash(n.dash);
        ctx.stroke(path);
        if (n.dash) ctx.setLineDash([]);
      }
    } else if (n instanceof LabelNode) {
      if (!n.text) continue;
      ctx.transform(1, 0, 0, -1, 0, 0);
      ctx.font = `${n.fontSize}px ${n.font === "marker" ? Fonts.marker : Fonts.hand}`;
      ctx.textAlign = n.hAlign;
      ctx.textBaseline = n.vAlign === "center" ? "middle" : n.vAlign === "baseline" ? "alphabetic" : n.vAlign;
      ctx.fillStyle = color(n.color, item.alpha);
      ctx.fillText(n.text, 0, 0);
    } else if (n instanceof SpriteNode) {
      const image = n.image ?? (n.name === "paper" ? Paper.world : null);
      if (!image) continue;
      ctx.globalAlpha = item.alpha;
      ctx.imageSmoothingEnabled = !n.nearest;
      ctx.transform(1, 0, 0, -1, -n.anchorX * n.width, (1 - n.anchorY) * n.height);
      ctx.drawImage(image, 0, 0, n.width, n.height);
      ctx.globalAlpha = 1;
      ctx.imageSmoothingEnabled = true;
    }
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/** A picture of the whole world, `width` pixels wide (the level list's cards, posters, uploads). */
export function renderWorld(root: Node, width: number, background: string): HTMLCanvasElement {
  const height = Math.round((width * World.height) / World.width);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  drawScene(ctx, root, { x: World.width / 2, y: World.height / 2, scale: World.width / width, width, height }, 1);
  return canvas;
}
