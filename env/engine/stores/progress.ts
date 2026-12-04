import { Observable, storage } from "./store";

/** Saved player state. Keyed by level ID, so levels can be inserted or reordered without breaking saves. */
interface PlayerProgress {
  coins: number;
  completed: string[];
  /** Current attempt number per level; cleared when the level is beaten. */
  attempts: Record<string, number>;
  bestReward: Record<string, number>;
  /** Levels opened at least once: they can be rated in the list, and Explore lists them last. */
  played: string[];
}

export const Economy = {
  firstTryReward: 100,
  rewardLostPerRetry: 25,
  minimumReward: 20,
  rewardPerUnusedTool: 10,
  /** Fewer tries and leftover tools earn more coins. */
  reward(attempt: number, unusedTools: number): number {
    return Math.max(Economy.minimumReward, Economy.firstTryReward - Economy.rewardLostPerRetry * (attempt - 1)) + Economy.rewardPerUnusedTool * unusedTools;
  },
};

const empty = (): PlayerProgress => ({ coins: 0, completed: [], attempts: {}, bestReward: {}, played: [] });

/** Coins and level progress, shared by the whole game and saved on this device. */
export class ProgressStore extends Observable {
  private progress: PlayerProgress;
  private completed: Set<string>;
  private played: Set<string>;
  private readonly key = "rollcraft.progress.v2";

  /** `persistent: false` keeps progress in memory only (videos, the level verifier). */
  constructor(private readonly persistent = true) {
    super();
    this.progress = persistent ? { ...empty(), ...storage.json<Partial<PlayerProgress>>(this.key, {}) } : empty();
    this.completed = new Set(this.progress.completed);
    this.played = new Set(this.progress.played);
  }

  get coins(): number {
    return this.progress.coins;
  }

  attempt(levelID: string): number {
    return this.progress.attempts[levelID] ?? 1;
  }

  isCompleted = (levelID: string): boolean => this.completed.has(levelID);

  /** A level is open when it is the first level or the one before it is beaten. */
  isUnlocked(levelID: string, previous: string | null): boolean {
    return previous === null || this.isCompleted(previous) || this.isCompleted(levelID);
  }

  hasPlayed(levelID: string): boolean {
    return this.played.has(levelID) || this.isCompleted(levelID);
  }

  /** Every level tried or beaten. */
  get playedLevelIDs(): Set<string> {
    return new Set([...this.played, ...this.completed]);
  }

  markPlayed(levelID: string) {
    if (this.hasPlayed(levelID)) return;
    this.played.add(levelID);
    this.save();
  }

  recordRetry(levelID: string) {
    this.progress.attempts[levelID] = this.attempt(levelID) + 1;
    this.save();
  }

  completeLevel(levelID: string, reward: number) {
    this.progress.coins += reward;
    this.completed.add(levelID);
    this.progress.bestReward[levelID] = Math.max(this.progress.bestReward[levelID] ?? 0, reward);
    delete this.progress.attempts[levelID];
    this.save();
  }

  reset() {
    this.progress = empty();
    this.completed = new Set();
    this.played = new Set();
    this.save();
  }

  private save() {
    this.progress.completed = [...this.completed];
    this.progress.played = [...this.played];
    if (this.persistent) storage.setJSON(this.key, this.progress);
    this.changed();
  }
}

export const progress = new ProgressStore();
