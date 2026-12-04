// Browser APIs the vendored engine uses, provided in Node by @napi-rs/canvas (prebuilt for Linux
// x64/arm64 and macOS, no system libraries needed). Import this before anything from engine/.
import { createCanvas, GlobalFonts, Path2D } from "@napi-rs/canvas";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fonts = join(here, "..", "fonts");
// The engine asks for "Permanent Marker" and "Patrick Hand" (the web game's fonts on non-Apple systems).
GlobalFonts.registerFromPath(join(fonts, "permanent-marker-latin-400-normal.woff2"), "Permanent Marker");
GlobalFonts.registerFromPath(join(fonts, "patrick-hand-latin-400-normal.woff2"), "Patrick Hand");

const g = globalThis as Record<string, unknown>;
g.Path2D ??= Path2D;
Object.defineProperty(g, "localStorage", { value: undefined, configurable: true, writable: true }); // Node 26 warns on access otherwise
g.document ??= {
  createElement(tag: string) {
    if (tag !== "canvas") throw new Error(`shim: document.createElement("${tag}") is not available`);
    return createCanvas(1, 1);
  },
};

/** Game time for the engine's `now()` (see engine/README.md). Set by the environment. */
export function setEngineClock(clock: (() => number) | null) {
  g.__rollcraftNow = clock ?? undefined;
}
