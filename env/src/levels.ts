// Where levels come from: the game's bundled tutorial levels (copied into levels/bundled), and the
// RollCraft level server (Explore's Official list, or any level by its ID). Downloaded levels are
// cached in levels/cache, so an experiment can be re-run offline on exactly the same level.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Json } from "../engine/levels/json";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "levels");
const bundledDir = join(root, "bundled");
const cacheDir = join(root, "cache");

export const LevelServer = {
  url: (process.env.ROLLCRAFT_SERVER ?? "https://rollcraft-server.onrender.com").replace(/\/$/, ""),
};

export type LevelSource = "bundled" | "official" | "cloud" | "file";

/** Names a level: `{source: "bundled", id: "tut-03"}`, `{source: "cloud", id: "CH1YD-V6SDS"}` (any level on
 *  the server; `#2` picks the 3rd level of a pack), or `{source: "file", id: "my-level.json"}` in levels/custom. */
export interface LevelRef {
  source: LevelSource;
  id: string;
}

export interface LevelListing {
  source: LevelSource;
  id: string;
  name: string;
  group: string;
  tools?: string[];
  objectTypes?: string[];
  difficulty?: Record<string, number>;
  likes?: number;
  levelCount?: number;
}

/** Server level IDs: 10 characters of Crockford base32 (look-alikes forgiven, dash optional). */
export function normalizeCloudID(input: string): string | null {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const id = [...input.toUpperCase()]
    .filter((c) => !/\s/.test(c) && c !== "-")
    .map((c) => (c === "O" ? "0" : c === "I" || c === "L" ? "1" : c))
    .join("");
  return id.length === 10 && [...id].every((c) => alphabet.includes(c)) ? id : null;
}

function bundledCatalog(): { worlds: { id: string; name: string; levels: string[] }[] } {
  return JSON.parse(readFileSync(join(bundledDir, "catalog.json"), "utf8"));
}

export function listBundled(): LevelListing[] {
  const out: LevelListing[] = [];
  for (const world of bundledCatalog().worlds) {
    for (const id of world.levels) {
      const json = JSON.parse(readFileSync(join(bundledDir, `${id}.json`), "utf8"));
      out.push({
        source: "bundled", id, name: json.name, group: world.name,
        tools: Object.keys(json.inventory ?? {}),
        objectTypes: [...new Set<string>((json.objects ?? []).map((o: { type: string }) => o.type))],
      });
    }
  }
  const customDir = join(root, "custom");
  if (existsSync(customDir)) {
    for (const f of readdirSync(customDir).filter((f) => f.endsWith(".json")).sort()) {
      try {
        const json = JSON.parse(readFileSync(join(customDir, f), "utf8"));
        out.push({ source: "file", id: f, name: json.name ?? f, group: "Custom (levels/custom)", tools: Object.keys(json.inventory ?? {}) });
      } catch {
        // Skip unreadable files; loading one by name reports the error.
      }
    }
  }
  return out;
}

async function getJSON(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(`${LevelServer.url}/${path}`, { ...init, signal: AbortSignal.timeout(90_000) });
  if (r.status === 404) throw new Error("There's no level with that ID on the server.");
  if (!r.ok) throw new Error(`Level server answered ${r.status} for ${path}`);
  return r.json();
}

let officialCache: { at: number; items: LevelListing[] } | null = null;

/** Explore's Official list on the server (cached for 10 minutes). */
export async function listOfficial(refresh = false): Promise<LevelListing[]> {
  if (!refresh && officialCache && Date.now() - officialCache.at < 600_000) return officialCache.items;
  const { items } = await getJSON("v1/feed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sort: "newest", section: "official", limit: 100 }),
  });
  const out: LevelListing[] = [];
  for (const it of items as any[]) {
    const count = it.levelCount ?? 1;
    if (it.kind === "pack" && count > 1) {
      for (let i = 0; i < count; i++) out.push({ source: "official", id: `${it.id}#${i}`, name: `${it.name} (${i + 1}/${count})`, group: "Official", difficulty: it.difficulty, likes: it.likes });
    } else {
      out.push({ source: "official", id: it.id, name: it.name, group: "Official", difficulty: it.difficulty, likes: it.likes, levelCount: count });
    }
  }
  officialCache = { at: Date.now(), items: out };
  return out;
}

/** The level file (JSON) for a reference. Server levels are downloaded once and then read from the cache. */
export async function loadLevelJSON(ref: LevelRef, o: { refresh?: boolean } = {}): Promise<Json> {
  if (ref.source === "bundled") {
    if (!/^[\w-]+$/.test(ref.id)) throw new Error(`Bad level id '${ref.id}'`);
    const file = join(bundledDir, `${ref.id}.json`);
    if (!existsSync(file)) throw new Error(`No bundled level '${ref.id}'`);
    return JSON.parse(readFileSync(file, "utf8"));
  }
  if (ref.source === "file") {
    if (!/^[\w.-]+\.json$/.test(ref.id)) throw new Error(`Bad level file name '${ref.id}'`);
    return JSON.parse(readFileSync(join(root, "custom", ref.id), "utf8"));
  }
  const [rawID, indexText] = ref.id.split("#");
  const id = normalizeCloudID(rawID);
  if (!id) throw new Error(`'${ref.id}' is not a level ID (like CH1YD-V6SDS)`);
  const index = indexText ? Number(indexText) : 0;
  mkdirSync(cacheDir, { recursive: true });
  const cached = join(cacheDir, `${id}.json`);
  let info: any;
  if (!o.refresh && existsSync(cached)) {
    info = JSON.parse(readFileSync(cached, "utf8"));
  } else {
    info = await getJSON(`v1/levels/${id}`);
    writeFileSync(cached, JSON.stringify(info, null, 1));
  }
  const levels: Json[] = info.kind === "pack" ? info.pack?.levels ?? [] : [info.level];
  const level = levels[index];
  if (!level) throw new Error(`Level ${id} has no level #${index}`);
  return level;
}

/** A stable key for a level reference (used in run records). */
export function levelKey(ref: LevelRef): string {
  if (ref.source === "official" || ref.source === "cloud") {
    const [raw, idx] = ref.id.split("#");
    return `cloud:${normalizeCloudID(raw) ?? raw}${idx ? `#${idx}` : ""}`;
  }
  return `${ref.source}:${ref.id}`;
}
