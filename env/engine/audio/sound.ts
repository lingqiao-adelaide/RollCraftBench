// [research env] The game's sound effects, silenced: the headless environment has no audio.
// Same API as RollCraft_web/src/audio/sound.ts, so the vendored engine code is unchanged.
export type Effect =
  | "tap" | "push" | "place" | "line" | "pencil" | "rewind"
  | "hit" | "thud" | "glass" | "spring" | "explosion" | "bricks" | "rocket"
  | "win" | "lose" | "coin"
  | "add" | "delete";

export const Sound = {
  quiet: true,
  unlock() {},
  play(_effect: Effect, _volume = 1, _minGap = 0) {},
  pencil(_distance: number) {},
  fadePencil(_dt: number) {},
  stopPencil() {},
};

export const hitVolume = (_impulsePerMass: number): number => 0;
