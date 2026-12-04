import { Sound } from "../audio/sound";
import type { LevelSpec } from "../levels/spec";
import { Economy, type ProgressStore } from "../stores/progress";
import { Observable } from "../stores/store";
import { ToolRegistry, type ToolInfo } from "./registry";
import { GameScene } from "./scene";

export type GameMode =
  /** A bundled level: earns coins, counts attempts. */
  | "campaign"
  /** A released level from the level creator, or a downloaded one: completion is saved, but no coins. */
  | "custom"
  /** Play-testing a draft in the level creator: a win reports the moves through `onSolved`. */
  | "test"
  /** Replays recorded moves with no player input (videos, the level verifier). */
  | "replay";

export type Phase =
  /** Something is moving; tools are locked. */
  | { kind: "moving" }
  /** The ball is at rest; tools can be used. */
  | { kind: "ready" }
  | { kind: "won"; reward: number }
  | { kind: "lost" };

export const isOver = (p: Phase) => p.kind === "won" || p.kind === "lost";

/** Owns the state of one level session and connects the scene to the UI. */
export class GameController extends Observable {
  readonly spec: LevelSpec;
  /** 1-based position of the level in the whole game (campaign), or in its collection. */
  readonly number: number;
  readonly store: ProgressStore;
  readonly mode: GameMode;

  /** What a custom level's number is shown with, e.g. "My Level 3" or "Shared 2". */
  collectionName = "My Level";
  /** The level's name for likes and difficulty votes; null when it can't be voted on. */
  voteKey: string | null = null;
  /** Test mode: called with the recorded moves when the player beats the level. */
  onSolved: ((actions: string[]) => void) | null = null;

  scene: GameScene;
  inventory: Record<string, number>;
  phase: Phase = { kind: "moving" };
  attempt: number;
  selectedTool: string | null = null;
  /** The tool whose last use can be taken back right now. */
  retryableTool: string | null = null;
  /** Take-backs left this try, per tool. */
  retries: Record<string, number>;
  /** The view is zoomed in on part of the level. */
  isZoomed = false;

  /** Coins the player had before the last win, for the count-up animation. */
  coinsBeforeWin = 0;
  unusedToolsAtWin = 0;

  constructor(spec: LevelSpec, o: { number?: number; store: ProgressStore; mode?: GameMode; autoplay?: string[] }) {
    super();
    this.spec = spec;
    this.number = o.number ?? 0;
    this.store = o.store;
    this.mode = o.mode ?? "campaign";
    this.inventory = { ...spec.inventory };
    this.retries = GameController.initialRetries(spec);
    this.attempt = this.mode === "campaign" ? this.store.attempt(spec.id) : 1;
    this.scene = this.makeScene(o.autoplay ?? []);
    this.markPlayed();
  }

  private static initialRetries(spec: LevelSpec): Record<string, number> {
    const retries: Record<string, number> = {};
    for (const id of Object.keys(spec.inventory)) {
      const retry = ToolRegistry.info(id)?.retry;
      if (retry) retries[id] = retry.count(spec.limits);
    }
    return retries;
  }

  private makeScene(autoplay: string[]): GameScene {
    const scene = new GameScene(this.spec, this.mode === "replay" ? "replay" : "play");
    scene.autoplay = autoplay;
    scene.controller = this;
    return scene;
  }

  /** Tells the UI something changed. */
  notify() {
    this.changed();
  }

  // MARK: - Queries used by the scene and UI

  get canUseTools(): boolean {
    return this.phase.kind === "ready";
  }

  get totalSupply(): number {
    return Object.values(this.inventory).reduce((a, b) => a + b, 0);
  }

  supply(tool: string): number {
    return this.inventory[tool] ?? 0;
  }

  retriesLeft(tool: string): number {
    return this.mode === "replay" && this.scene.followLog === null ? 0 : this.retries[tool] ?? 0;
  }

  /** Tools shown in the inventory bar: those the level provides. */
  get availableTools(): ToolInfo[] {
    return ToolRegistry.all.filter((t) => this.spec.inventory[t.id] !== undefined);
  }

  /** The level's ID online (of its pack, for a level in one), if it is online. */
  get cloudID(): string | null {
    const key = this.voteKey;
    if (!key || !key.startsWith("cloud:")) return null;
    const id = key.slice(6, 16);
    return id.length === 10 ? id : null;
  }

  /** Under the level's name in a video: how to find the level. */
  get videoCaption(): string | null {
    if (this.cloudID) return `Level ID ${this.cloudID.slice(0, 5)}-${this.cloudID.slice(5)}`;
    if (this.mode === "campaign" && this.number > 0) return `Level ${this.number}`;
    return null;
  }

  /** The moves of this try so far can be made into a video. */
  get canMakeVideo(): boolean {
    // Testing a draft: only once it is solved (until then it isn't released or online to share).
    if (this.mode === "test" && this.phase.kind !== "won") return false;
    return this.mode !== "replay" && this.scene.recordedActions.length > 0;
  }

  // MARK: - Player actions

  select(tool: string) {
    if (this.supply(tool) <= 0) return;
    this.selectedTool = this.selectedTool === tool ? null : tool;
    this.changed();
  }

  restart() {
    this.markPlayed();
    if (this.mode === "campaign") {
      this.store.recordRetry(this.spec.id);
      this.attempt = this.store.attempt(this.spec.id);
    } else {
      this.attempt += 1;
    }
    this.inventory = { ...this.spec.inventory };
    this.retries = GameController.initialRetries(this.spec);
    this.retryableTool = null;
    this.selectedTool = null;
    this.phase = { kind: "moving" };
    const old = this.scene;
    const fresh = this.makeScene([]);
    // Keep looking at the same part of the level.
    fresh.viewSize = old.viewSize;
    fresh.zoom = old.zoom;
    fresh.focus = old.focus;
    fresh.applyCamera();
    this.scene = fresh;
    this.changed();
  }

  /** Takes back the last use of `retryableTool`: the world is rewound and the tool returned. */
  retryLastTool = () => {
    const tool = this.retryableTool;
    if (!tool || this.retriesLeft(tool) <= 0 || this.scene.undoLastToolUse() !== tool) return;
    this.retryableTool = null;
    this.retries[tool] = (this.retries[tool] ?? 0) - 1;
    this.inventory[tool] = (this.inventory[tool] ?? 0) + 1;
    Sound.play("rewind");
    this.selectedTool = tool;
    this.phase = { kind: "moving" };
    this.changed();
  };

  setZoomed(zoomed: boolean) {
    this.isZoomed = zoomed;
    this.changed();
  }

  // MARK: - Scene callbacks

  offerRetry(tool: string) {
    this.retryableTool = tool;
    this.changed();
  }

  /** Something happened that can't be rewound (an explosion). */
  withdrawRetry() {
    if (this.retryableTool === null) return;
    this.retryableTool = null;
    this.changed();
  }

  consume(tool: string) {
    this.retryableTool = null;
    this.inventory[tool] = (this.inventory[tool] ?? 0) - 1;
    if (this.supply(tool) === 0 && this.selectedTool === tool) this.selectedTool = null;
    this.phase = { kind: "moving" };
    this.changed();
  }

  /** Opened: from now on it counts as played. */
  private markPlayed() {
    if (this.mode === "campaign" || this.mode === "custom") this.store.markPlayed(this.spec.id);
  }

  ballRestChanged(resting: boolean) {
    if (this.phase.kind !== "moving" && this.phase.kind !== "ready") return;
    const next = resting ? "ready" : "moving";
    if (this.phase.kind !== next) {
      this.phase = { kind: next };
      this.changed();
    }
  }

  levelWon() {
    this.retryableTool = null;
    this.unusedToolsAtWin = this.totalSupply;
    this.selectedTool = null;
    this.markPlayed();
    Sound.play("win");
    if (this.mode !== "campaign") {
      if (this.mode === "custom") this.store.completeLevel(this.spec.id, 0);
      if (this.mode === "test") this.onSolved?.(this.scene.recordedActions);
      this.phase = { kind: "won", reward: 0 };
      this.changed();
      return;
    }
    const reward = Economy.reward(this.attempt, this.unusedToolsAtWin);
    this.coinsBeforeWin = this.store.coins;
    this.store.completeLevel(this.spec.id, reward);
    this.phase = { kind: "won", reward };
    // Coins clink as they are counted up on the result card.
    if (reward > 0 && typeof window !== "undefined") window.setTimeout(() => Sound.play("coin"), 900);
    this.changed();
  }

  levelLost() {
    this.selectedTool = null;
    this.markPlayed();
    Sound.play("lose");
    this.phase = { kind: "lost" };
    this.changed();
  }
}
