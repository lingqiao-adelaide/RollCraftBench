# Vendored RollCraft engine

A copy of the game engine from `RollCraft_web/src` (game rules, physics, tools, level format), so this
folder runs on its own. Files are copied unchanged except:

- `audio/sound.ts`: a silent stub with the same API (no audio when headless).
- `stores/store.ts`: the React hooks (`useStore`, `useSetting`) removed, so React isn't needed.
- `game/scene.ts`: `now()` reads `globalThis.__rollcraftNow` when set, so the rocket-aiming grace
  period uses game time rather than wall-clock time (the environment simulates faster than real time).

Browser APIs the engine touches (`document.createElement("canvas")`, `Path2D`) are provided by
`src/shims.ts` with `@napi-rs/canvas`.

To update from the game: copy the same files again and re-apply the three patches above.
