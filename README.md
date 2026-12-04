# RollCraftBench

**A benchmark environment for vision-language-model agents that solve physics puzzles by hand.**

**RollCraft** is a hand-drawn 2D physics puzzle game: get the red ball into the green GOAL using a few
tools: push the ball, draw lines that become solid objects, drop blocks and balls, place TNT, rockets,
rivets and clocks. Levels combine seesaws, glass, springs, carts, boost and slow zones and no-drop zones,
so solving one means seeing the scene, predicting the physics, planning a short sequence of tool uses, and
executing it precisely.

**RollCraftBench** turns the game into a benchmark for vision-language-model agents. It runs the real
RollCraft engine headless and lets an agent play the way a person does: the agent sees screenshots and
acts through **function calls** that are performed as touch gestures (choose a tool, then press, drag and
release on the level), optionally with the imperfection of a human hand. This separates the abilities a
player needs: **perception** (pure vision, or exact positions as a control condition), **physical
reasoning and planning**, **motor execution** (seeded, human-like gesture noise), and **learning from
failed attempts**. Agents are written in Python with a small library; a web UI shows every session live,
and every action is recorded with its screenshot, video and measurements.

Levels: 14 tutorial levels (one mechanic each, included) and the game's official levels from the
RollCraft level server (cached on first use, so experiments rerun on identical levels).

**→ New here? Read the [research guide](docs/GUIDE.md)**: concepts, the Python library, building and
evaluating agents, analysing results, and experiment design.

![The web UI (a viewer; agents run from Python): what the agent saw and its proposed line (left), the live view with its next planned push (right), its streamed thinking (top), and the steps]((docs/ui.png)

- **Real game, real gestures.** Push the ball, draw lines, place blocks, balls, TNT, rockets, rivets and
  clocks, exactly as a player does, inside the game's own touch handling and physics.
- **Bring your own agent.** A small Python API (`Session`) to start a session, query the screenshot,
  object positions, the video and measurements of the last action, and act. Or use a built-in backend:
  any model on OpenRouter, Claude (API or Claude Code), any OpenAI-compatible VLM (vLLM, SGLang,
  DeepSeek), or a random baseline.
- **Watch and inspect.** Live view, the agent's streamed reasoning, its plan drawn over the level, the
  intended vs. actual finger path, and a replay of every action.
- **Controlled experiments.** Seeded humanization, pure-vision vs. privileged state, batch runs over
  levels × seeds, and a results summary with win rates and error bars.

## Contents

- [Research guide](docs/GUIDE.md) (separate document)
- [Quick start](#quick-start)
- [Write your own agent](#write-your-own-agent)
- [Built-in model agents](#built-in-model-agents)
- [Running experiments](#running-experiments)
- [The UI](#the-ui)
- [Environment reference](#environment-reference)
- [HTTP API](#http-api)
- [Run records and verification](#run-records-and-verification)
- [Project layout](#project-layout)

## Quick start

Needs **Node.js ≥ 20** and **Python ≥ 3.10** (macOS or Linux; on Ubuntu install Node from NodeSource or
nvm). No system graphics libraries: rendering uses `@napi-rs/canvas`.

```sh
git clone https://github.com/lingqiao-adelaide/RollCraftBench.git
cd RollCraftBench
./setup.sh                       # npm ci in env/, Python venv in agent/.venv, then a self-check
cd env && npm start              # environment server + UI at http://127.0.0.1:8765
```

Open http://127.0.0.1:8765 to play a level by hand and to watch and inspect every session. Agents run
from Python, in a second terminal (in the repository folder); their sessions appear in the UI live:

```sh
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-01 --backend random       # no model needed
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-02 --backend claude-code  # your Claude Code login, low cost
agent/.venv/bin/python agent/examples/template_agent.py --level bundled:tut-02 --watch  # a scripted agent, opens the UI
agent/.venv/bin/python agent/examples/vlm_agent.py --level bundled:tut-02 --watch       # a VLM via OpenRouter (openrouter_key.txt)
```

Levels: `bundled:tut-01` … `tut-14` (tutorial, included), `official:<ID>` / `cloud:<ID>` (any level on the
RollCraft server; `#2` picks the 3rd level of a pack), `file:my-level.json` (from `env/levels/custom/`).
Server levels are downloaded once and cached in `env/levels/cache/`, so experiments rerun offline on
identical levels. `ROLLCRAFT_SERVER` changes the level server.

## Write your own agent

`agent/rollcraft/session.py` is the research interface: start or join a session, query what your agent may
see, decide, act. Copy `agent/examples/template_agent.py` and replace its `decide()`.

```python
import sys; sys.path.insert(0, "agent")
from rollcraft import Session

s = Session.start("bundled:tut-02", seed=1, humanize=True, max_steps=20, open_ui=True)
# or join a session started in the UI:  s = Session.attach("20261204-173654-tut-02-1780")

while not s.done:
    png   = s.screenshot()                      # what a player sees (PNG bytes)
    world = s.state()                           # exact positions: goal, balls, objects (privileged)
    tools = s.inventory                         # e.g. {"push": 1, "draw_line": 1}

    points = [(400, 622), (560, 612), (830, 590)]           # your agent decides ...
    s.show(points=points, label="proposed bridge")          # ... shows its plan on the live view ...
    r = s.draw_line(points, reason="bridge to the goal")    # ... and acts

    r.ok, r.message, r.status                   # what the game said
    r.measurements["min_goal_distance"]         # how close the ball came to the goal (px)
    s.save_video(f"step{r.step}.mp4")           # the action as a video
print("won" if s.won else s.status)
```

| Query | |
|---|---|
| `screenshot()` · `save_screenshot(p)` · `screenshot_array()` | current PNG (what a player sees) |
| `state()` | goal, balls (center, radius, velocity), level objects, placed items, no-drop zones (privileged) |
| `text` · `status` · `done` · `won` · `attempt` · `inventory` · `size` · `functions` | |
| `measurements(step=-1)` | `duration`, `trajectory` (balls at `frame_fps`), `min_goal_distance`, `final_goal_distance`, `ball_travel` |
| `frames(step=-1)` · `frames_array()` · `save_video(p)` | the action's video (JPEG frames; `.mp4` with ffmpeg) |
| `step_record(step=-1)` · `history()` | full step records (gesture touch events, the game's recorded move) |

| Act (each returns `ActionResult(ok, message, status, step, measurements, gesture)`) |
|---|
| `push(angle, strength, ball=None)` · `draw_line(points)` · `place_block/ball/tnt/rivet/clock(x, y)` · `place_rocket(x, y, angle)` · `undo_line()` · `wait(s)` · `restart()` · `act(name, **args)` |

Every action takes `reason=`, shown in the UI with the step; `say(text)` updates the live agent panel.

| Watching in the UI | |
|---|---|
| `Session.start(..., open_ui=True)` · `open_ui()` | opens the live view in the browser and waits until it is connected |
| `wait_for_viewer(timeout)` · `viewers` | block until someone watches / how many watch |
| `say(text)` | the agent's thoughts in the live agent panel |
| `show(points=…, arrow=…, circle=…, box=…, label=…, color=…, add=False)` · `clear_marks()` | draw the agent's plan (e.g. proposed key points) over the live view before acting; saved with the next action and drawn on its picture later |
| `step_delay = 1.5` | pause after each action so a person can follow |
| `set_realtime(True)` | physics at real speed even when nobody watches (default: only while watched) |
| `display()` | Jupyter: the live UI embedded in the notebook |

HTTP equivalents: `GET /api/sessions/:id/state`, `GET /api/sessions/:id/steps/:n` (`-1` = last; with
`measurements`, `image_url`, `frame_urls`).

Coordinates are screenshot pixels of the level area (origin top-left, y down; `s.size` gives the area).
Angles are degrees counter-clockwise from pointing right, as seen on screen (90 = up).
`Session` sits on `RollcraftEnv` (`rollcraft/client.py`), a thin client with one method per HTTP route,
for when you want the raw observation dicts.

## Built-in model agents

`agent/run_agent.py` plays one episode with a model backend; `--session <id>` lets it continue a session
started in the UI. The loop is `rollcraft/runner.py`; the system prompt (`rollcraft/prompts.py`) has no
level-specific advice, so results measure the model, not the prompt.

```sh
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend openrouter        # OPENROUTER_API_KEY or openrouter_key.txt
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend openrouter --model anthropic/claude-sonnet-5.5
export ANTHROPIC_API_KEY=…
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03                               # Claude Opus 5.5, effort high
agent/.venv/bin/python agent/run_agent.py --level official:CH1YDV6SDS --effort xhigh --state   # + object positions
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-02 --backend claude-code --model sonnet --budget-usd 0.2
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-04 --backend deepseek           # key in deepseek_key.txt or DEEPSEEK_API_KEY
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-02 --backend openai \
    --model Qwen/Qwen2.5-VL-72B-Instruct --base-url http://localhost:8000/v1 --keep-images 4
```

- **Claude** (`backends/claude_api.py`): Messages API with a manual tool loop, one function call per turn,
  the screenshot returned inside each `tool_result`. Adaptive thinking with summarized display (the summary is
  shown in the UI), `effort` configurable (default `high`), streaming, automatic prompt caching; the history
  is append-only so the cache and earlier thinking stay valid. Server-side refusal fallbacks are **on** by
  default: if the model declines a turn the API reruns it on a fallback model; each step's meta records
  `served_by`. Use `--no-fallbacks` for strict single-model evaluations.
- **OpenRouter** (`--backend openrouter`, same module as below): any model on https://openrouter.ai with
  image input and tool calls, through one key (`OPENROUTER_API_KEY` or `openrouter_key.txt`). Default
  model `deepseek/deepseek-v4.1-flash` (vision, tools, low cost); choose another with `--model`.
- **OpenAI-compatible** (`backends/openai_compat.py`, also `--backend deepseek`): open VLMs behind vLLM/SGLang (serve with tool calling enabled,
  e.g. `vllm serve Qwen/Qwen2.5-VL-72B-Instruct --enable-auto-tool-choice --tool-call-parser hermes`), or
  any compatible API. Understands a JSON `{"name", "arguments"}` in the text from models without tool calling.
  `--keep-images N` keeps only the last N screenshots for small context windows.
- **Claude Code** (`backends/claude_code.py`, `--backend claude-code`): Claude through the `claude` CLI in headless
  mode, using your Claude Code login (no `ANTHROPIC_API_KEY`). Designed for low token use: every turn is a
  stateless call with no Claude Code tools, MCP servers or settings, and it carries only the current screenshot
  plus a text log of the last `--history` actions (default 8), so turns don't grow with the episode. The model
  answers with a JSON `{"name", "arguments"}`. Defaults: `--model haiku`, `--effort low`, `--budget-usd 0.5`
  (the episode stops when the CLI's summed `total_cost_usd` reaches it; on a subscription that is the
  API-price equivalent). Use `--model sonnet` or `opus` and a higher effort for stronger, costlier runs. The
  summary reports `cost_usd`. A 6-step test on tut-02 with Haiku cost about $0.005.
- **Random** (`backends/random_agent.py`): random calls; a floor for comparisons and a pipeline test.

## Running experiments

Run one batch per condition, each with its own results file, keeping levels, seeds and budgets the same;
then compare:

```sh
COMMON="--levels bundled:all --seeds 1 2 3 --backend claude-code"
agent/.venv/bin/python agent/run_batch.py $COMMON --out results/haiku-vision.jsonl
agent/.venv/bin/python agent/run_batch.py $COMMON --state --out results/haiku-state.jsonl
agent/.venv/bin/python agent/summarize.py results/*.jsonl --levels
```

`summarize.py` prints win rate ± standard error, steps to win, cost and output tokens per file, a
per-level grid with `--levels`, and why episodes ended without a win. Each results row has the session id,
whose full record is in `runs/<session>/` and at `http://127.0.0.1:8765/?run=<id>`.

| Question | Vary |
|---|---|
| Perception or physical reasoning? | `--state` (object positions as text) vs. pure vision |
| Effect of imprecise motor control | `--config '{"humanize": {"enabled": false}}'` vs. default |
| Model size / thinking | `--model`, `--effort` |
| Memory of earlier moves (claude-code) | `--agent-json '{"history": 0}'` vs. 8 |
| Image resolution / grid | `--config '{"obs_width": 512}'`, `'{"grid": "lines"}'` |
| Learning from failed attempts | `max_attempts` 1 vs. 3 |

Use at least 3 seeds (the seed drives the hand's imprecision), report the error bars, and treat any prompt
change as a new condition. A random-backend batch gives the floor; playing by hand in the UI (*Start session*) gives a human baseline.

## The UI

The UI is for watching and inspecting; agents are written and run in Python (see above), never from the page.

- **New session**: pick a level (Bundled, Official from the server, or by ID), adjust the environment
  settings, then *Start session* to play it by hand, or let an agent join it: *Copy Session.attach(…)* in
  the run header copies the line for your Python code (or use `run_agent.py --session <id>`).
- **Runs**: every session, live (red dot) or finished, read from `runs/`.
- **Open a run by link**: `http://127.0.0.1:8765/?run=<session id>`.
- **Run view**: left, the screenshot the agent saw before the selected step with the action drawn over it:
  the intended points/arrow (orange, dashed) and the finger's actual path (pink; green dot = press, square =
  release). Right, the result, or the live view while the session runs; *Replay action* plays the recorded
  frames of that step. Below: the step list (function call, result message) and the selected step's details:
  the agent's text and thinking summary, tokens, the move as the game recorded it, the touch events.
  Arrow keys move between steps.
- **Call a function by hand** (live sessions): choose a function and click on the right picture to fill in
  coordinates (for a push: click the ball, then where the arrow should end). Useful for human baselines and
  for checking what a call does.
- **Live**: while a run is open in the UI, its physics runs at real speed (`realtime_when_watched`), so you
  watch each action play out; with nobody watching it runs as fast as possible (batch experiments stay fast).
  *Always real-time* keeps real speed regardless. The **agent panel** above the pictures streams the model's
  thinking summary and text as they are generated (*thinking*, with elapsed seconds), then the call it makes
  (*acting*); the action appears in the step list as *running…* the moment it starts.

## Environment reference

Screenshot: the level (4:3) at `obs_width` pixels (default 1024 × 768), small magenta coordinate ticks every
100 px on the edges, and a toolbar strip below (tools left, attempt, step, status). Coordinates are
screenshot pixels of the level area, origin top-left, y down. Angles are degrees counter-clockwise from
pointing right as seen on screen (90 = up). Each result also comes with a short text (result of the call,
tools left, status).

| Function | Game operation performed |
|---|---|
| `push(angle, strength, ball_x?, ball_y?)` | Push tool: press on the red ball, drag away from it (length = strength; full = 190 px at 1024), release |
| `draw_line(points)` | Draw Line tool: one stroke through the points (2–64), at hand speed; becomes a rigid body |
| `place_block(x, y)` · `place_ball` · `place_tnt` · `place_rivet` · `place_clock` | that tool: press, settle onto the spot, release |
| `place_rocket(x, y, angle)` | Rocket tool: tap to place, then drag its ↻ handle round to the angle (5° steps) |
| `undo_last_line()` | the *Redraw line* button (limited per attempt) |
| `wait(seconds)` | nothing; the game keeps running |
| `restart_level()` | the restart button (new attempt) |

Only the tools the level provides are offered. The game itself decides whether an operation works (a spot not
free, a stroke blocked by terrain, …), exactly as for a player, and the result message says what happened.

**Episode rules.** The game is paused while the agent thinks (turn-based). After each call the environment
runs the game until things settle (`settle: "world"`: nothing moves; `"tools"`: as soon as the game unlocks
the tools, the ball having rested 0.35 s, which allows timing moves while other things still move). When the
tools run out and everything stops, the attempt is lost; the agent may call `restart_level` while attempts
remain. Statuses: `playing`, `attempt_lost`, `won`, `lost`, `out_of_steps`.

### Human-like imperfection

`humanize.enabled` (default on). The gesture model (`env/src/gestures.ts`), with sizes in screenshot pixels:

- taps land off target by Gaussian `position_sigma` (3 px), approaching from a little further off;
- pushes: direction noise `angle_sigma` (1.5°), relative strength noise `strength_sigma` (4%), a slight bow in the drag;
- strokes: corners rounded over `corner_rounding` (6 px), slow sideways `wobble` (2.5 px, sum of random sine
  waves, fading at the ends) and `tremor` (0.5 px), endpoints off by `position_sigma` with the error blended
  along the stroke, minimum-jerk speed profile at `draw_speed` (450 px/s ±20%), short hesitation at the start;
- rocket aim: direction noise `angle_sigma` (then the game snaps to 5°).

Everything is seeded by `seed`, so a run is reproducible. With humanization off, gestures go exactly
where asked (but are still gestures, run through the game's touch handling).

### Settings (`config`)

| Key | Default | |
|---|---|---|
| `obs_width` | 1024 | screenshot width |
| `grid` | `"ticks"` | `"none"`, `"ticks"`, `"lines"` |
| `hud` | true | toolbar strip under the level |
| `humanize` | see above | `{enabled, position_sigma, angle_sigma, strength_sigma, wobble, tremor, corner_rounding, draw_speed}` |
| `seed` | 1 | |
| `max_steps` / `max_attempts` / `allow_restart` | 40 / 3 / true | budget |
| `settle` / `settle_timeout` / `settle_min` | `"world"` / 20 / 0.3 | when a call returns (game seconds) |
| `include_state` | false | also give object positions as text (privileged; off for a pure vision test) — see below |
| `show_name` / `show_hint` | true / false | tell the level's name / the designer's hint |
| `realtime_when_watched` / `realtime` | true / false | physics at real speed while the UI watches / always |
| `record_frames` / `frame_fps` / `frame_width` | true / 15 / 512 | frames of each action for replay |

### Object positions (`include_state`)

With `include_state: true`, every observation's text ends with a list of what is where, in the same
screenshot pixels as the function arguments, and `observation.state` has the same as JSON. Level objects
keep their index and type from the level file, and their box is where they are *now* (a tilted seesaw,
broken glass, bricks left, a moving cart):

```
Objects (screenshot pixels: origin top-left, x right, y down; box = [left, top, right, bottom]; …):
- goal: center (705, 83), radius 50
- red ball (pushable): center (721, 697), radius 15, at rest
- #0 seesaw: box (304, 544)–(747, 735), angle -21°, lowerLimit=-0.4 upperLimit=-0.05
- #2 glass: box (437, 336)–(797, 412), breakSpeed=700
- drawn line (added): from (362, 608) to (697, 616), moving (0, 35)
- rocket (added): center (300, 600), angle 45°, waiting
- ground: top at y=721
```

Off by default, so the agent must find everything in the picture; turn it on to separate perception
from physical reasoning (e.g. compare the same model with and without it).

## HTTP API

| | |
|---|---|
| `GET /api/levels?source=bundled\|official` | level lists |
| `GET /api/levels/preview?source=&id=&width=` · `/api/levels/json?…` | picture / file of a level |
| `POST /api/sessions` `{level: {source, id}, config, agent}` | start; returns `session_id`, `functions`, first `observation` |
| `POST /api/sessions/:id/act` `{name, arguments, meta}` | one call; returns `ok`, `message`, `observation`, `step` |
| `GET /api/sessions/:id/observation` · `/functions?format=raw\|anthropic\|openai` | |
| `GET /api/sessions` · `GET /api/sessions/:id` | run summaries / full record |
| `POST /api/sessions/:id/settings` `{realtime, agent}` · `DELETE /api/sessions/:id` | |
| `POST /api/sessions/:id/agent_status` `{state, text}` | the agent's live status for the UI (`RollcraftEnv.status()`) |
| `WS /ws?session=:id` | live JPEG frames (binary); `{type: "action"}` when a call starts, `{type: "step"}` when it ends, `{type: "agent"}` status |
| `GET /api/sessions/:id/state` | object positions now (for scripts, whatever `include_state` says) |
| `GET /api/sessions/:id/steps/:n` | one step's record (`-1` = last), with `measurements`, `image_url`, `frame_urls` |
| `POST /api/sessions/:id/marks` `{marks}` · `GET /api/sessions/:id/live` | shapes drawn on the live view · viewers, pacing, agent status |

An observation: `image` (PNG, base64), `image_width`, `image_height`, `level_height`, `text`, `status`,
`done`, `won`, `step`, `attempt`, `phase`, `inventory`, and `state` with `include_state`. Anything passed as
`meta` (the agent's text, model, token use) is stored with the step and shown in the UI.

`HOST=0.0.0.0` exposes the API (anyone who can reach it can create and play sessions) to the network;
on a shared server keep the default `127.0.0.1` and use an SSH tunnel (`ssh -L 8765:localhost:8765 server`).

## Run records and verification

`runs/<session>/run.json` has the config, the level file, the function definitions and every step: the call,
`meta`, result, gesture (touch events with times, in screenshot pixels), the game's recorded move, game
time, status. `img/sNNN.png` is the screenshot after step N (step 0 = the start), exactly as the agent saw
it; `frames/sNNN/` the frames of the action; `agent_transcript.jsonl` the model conversation (without images).

`cd env && npm run verify` (`-- --official` for the server's Official levels, `--human` for humanized
gestures) replays each level's recorded solution through the function calls and reports wins and **gesture
fidelity**: whether each move the game records is exactly the one asked for. Currently every push, block,
ball, TNT, rocket and clock move is reproduced exactly; rivets placed onto lines can differ by a few points,
because lines are drawn as fresh strokes and the rivet snaps onto them.

Win counts are only indicative: the recorded solutions are timing-sensitive, and the web game's own replay
(`RollCraft_web/scripts/verify-*.ts`) already fails some of them (tut-04, tut-09, tut-14, and 13 of 26
Official levels at the time of writing). Through the function-call interface, 13 of 14 bundled levels win
(tut-09's recorded solution loses in the engine itself).

## Project layout

```
env/                        Node/TypeScript environment server + UI
  engine/                   the RollCraft game engine (copied from RollCraft_web; see engine/README.md)
  levels/                   bundled/ tutorial levels · cache/ downloaded from the server · custom/ your own
  src/server.ts             HTTP API, WebSocket live view, serves the UI
  src/env.ts                a session: function calls -> gestures -> physics -> screenshot + text + record
  src/actions.ts            the function definitions given to the agent
  src/gestures.ts           the gesture/humanization model
  src/state.ts              object positions (`state`)
  src/measure.ts            per-action measurements (ball trajectory, distance to the goal)
  src/render.ts             screenshots and frames;  levels.ts  level loading;  shims.ts  engine shims
  ui/                       the inspection UI (plain HTML/JS/CSS)
  scripts/verify.ts         replays recorded solutions through the function-call interface
agent/                      Python
  rollcraft/                the package
    session.py              Session: query, act, watch in the UI          <- write your own agent with this
    client.py               RollcraftEnv: low-level HTTP client (standard library only)
    runner.py               run_episode(): the loop that lets a model backend play
    prompts.py              what model agents are told (no level-specific advice)
    backends/               claude_api.py · claude_code.py · openai_compat.py (vLLM, DeepSeek) · random_agent.py
  examples/                 template_agent.py (scripted) · vlm_agent.py (VLM via OpenRouter) ·
                            openrouter_agents.py (model presets) · evaluate.py (levels × seeds -> results)
  run_agent.py              CLI: one episode with a model backend
  run_batch.py              CLI: many levels × seeds -> results/*.jsonl
  summarize.py              CLI: win rates per results file / level
runs/                       one folder per session: run.json, screenshots, frames, agent transcript
```

The game engine in `env/engine/` is vendored from the RollCraft web game with three small patches (silent
sound, no React, game-time clock); see `env/engine/README.md` for how to update it, then run `npm run verify`.
