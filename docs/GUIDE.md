# RollCraftBench research guide

This guide explains how to use RollCraftBench to study agents: what the benchmark measures, how an
episode works, how to write an agent with the Python library, how to run a fair evaluation, and how to
analyse the results. The [README](../README.md) has the installation steps and a complete reference.

**Contents**

1. [RollCraft and the benchmark](#1-rollcraft-and-the-benchmark)
2. [Core concepts](#2-core-concepts)
3. [Setup and a first session](#3-setup-and-a-first-session)
4. [The Session library](#4-the-session-library)
5. [Building an agent](#5-building-an-agent)
6. [Evaluating agents](#6-evaluating-agents)
7. [Analysing results](#7-analysing-results)
8. [Designing experiments](#8-designing-experiments)
9. [Troubleshooting](#9-troubleshooting)
10. [API reference](#10-api-reference)

---

## 1. RollCraft and the benchmark

### The game

**RollCraft** is a hand-drawn 2D physics puzzle game. Each level has a red ball, a green **GOAL** circle,
fixed terrain, and objects that behave physically: seesaws, glass that shatters when hit hard, bricks,
springs, carts, rockets, TNT, boost and slow zones, and red no-drop zones. The player gets a small,
level-specific set of tools, each with a limited count:

| Tool | What the player does | Function |
|---|---|---|
| Push | drag from the red ball and release to launch it | `push(angle, strength)` |
| Draw Line | draw a stroke; it becomes a solid object under gravity | `draw_line(points)` |
| Block | drop a very heavy square | `place_block(x, y)` |
| Ball | drop an extra blue ball (it also counts if it reaches the goal) | `place_ball(x, y)` |
| TNT | place an explosive that goes off when hit | `place_tnt(x, y)` |
| Rocket | place a rocket and turn it by its handle | `place_rocket(x, y, angle)` |
| Rivet | pin a drawn line so it swings | `place_rivet(x, y)` |
| Clock | a timer that sets off nearby TNT and rockets | `place_clock(x, y)` |

A level is solved when a ball enters the goal. Most levels need a short sequence of well-chosen,
well-executed actions. Typical examples: draw a bridge and then push; drop a block on a seesaw to throw
the ball; break glass, then roll through.

### Levels

| Set | Reference | Content |
|---|---|---|
| Tutorial (bundled) | `bundled:tut-01` … `bundled:tut-14` | one mechanic each: push, line, seesaw and block, angles, blue ball, no-drop zone, boost/slow zones, glass, TNT, rocket, spring, cart, clock, rivet |
| Official | `official:all`, `official:<ID>` | the game's curated levels from the RollCraft level server (25 levels at the time of writing), combining several mechanics |
| Community | `cloud:<ID>` | any shared level by its ID |
| Your own | `file:my-level.json` | level files in `env/levels/custom/` |

Server levels are downloaded once and cached in `env/levels/cache/`, so an experiment reruns on exactly
the same levels, offline.

### What the benchmark measures

RollCraftBench asks whether an agent can **look at a scene, predict physics, plan a sequence of tool uses,
and carry it out with a hand**. It separates these abilities:

- **Perception.** Only a screenshot is given by default. Exact object positions (`include_state`) can be
  given as a controlled condition.
- **Physical reasoning and planning.** Agents must predict the outcome of an action before taking it, and
  revise the plan after an attempt fails.
- **Motor execution.** Every action is performed as a real touch gesture inside the game's own touch
  handling. With `humanize` on (the default), gestures carry seeded, human-like imprecision: taps land a
  few pixels off, pushes vary slightly in angle and strength, and strokes wobble. A good agent must be
  robust to this, as a human player is.
- **Learning within an episode.** Each action returns a new screenshot, its video, and measurements (the
  ball's trajectory, its closest approach to the goal), so agents can correct themselves between attempts.

The environment is **turn-based**: the game pauses while the agent thinks, so slow models aren't penalised
for latency. After each action, the game runs until everything settles.

---

## 2. Core concepts

| Term | Meaning |
|---|---|
| **Session** | One play-through of one level with one configuration. It has an ID such as `20261204-173654-tut-02-1780`, is recorded in `runs/<id>/`, and can be watched in the UI. |
| **Step** | One action (function call). Step 0 is the start of the level. `max_steps` (default 40) bounds the episode. |
| **Attempt** | When the tools run out and everything stops without a win, the attempt is lost (`attempt_lost`). The agent may call `restart()` while attempts remain (`max_attempts`, default 3). A restart counts as a step. |
| **Status** | `playing` · `attempt_lost` · `won` · `lost` (out of attempts) · `out_of_steps`. The episode is over (`done`) when the status is `won`, `lost` or `out_of_steps`. |
| **Observation** | What a player sees: a screenshot (the level plus a toolbar strip below it) and a short text (the last result, tools left, attempt, status). |
| **State** | Exact positions of everything, in pixels. This is privileged information, for controlled conditions and analysis. |
| **Measurements** | What happened during an action: the ball trajectory, the closest and final distance to the goal, and how far the ball travelled. |

**Coordinates** are screenshot pixels of the level area: origin at the top-left, x to the right, y
downwards. The default level area is 1024 × 768; `s.size` gives it. Small magenta ticks on the screenshot
mark every 100 px. **Angles** are degrees counter-clockwise from pointing right, as seen on screen: 0 =
right, 90 = up, 180 = left, -90 = down.

The game itself decides whether an operation works, as it would for a player. A block can't be placed on
an occupied spot, a stroke stops where it hits terrain, a ball can't be dropped in a red zone. A refused
operation returns `ok=False` with the reason. It still uses a step, but not a tool.

---

## 3. Setup and a first session

```sh
git clone https://github.com/lingqiao-adelaide/RollCraftBench.git
cd RollCraftBench
./setup.sh                     # Node packages, Python venv (agent/.venv), self-check
cd env && npm start            # keep this running: server + UI at http://127.0.0.1:8765
```

In a second terminal, from the repository folder, open a Python shell with the library on its path:

```sh
agent/.venv/bin/python
```

```python
import sys; sys.path.insert(0, "agent")
from rollcraft import Session

s = Session.start("bundled:tut-01", open_ui=True)   # opens the browser on the live session
print(s.text)
# Level: "Push"
# Attempt 1 of 3; step 0 of 40.
# Tools left: push ×2.
# Status: Everything has settled; you can act.

s.state()["balls"][0]["center"], s.state()["goal"]["center"]   # where the ball and the goal are
r = s.push(angle=60, strength=0.7, reason="first try")
print(r.ok, r.message, r.status, r.measurements["min_goal_distance"])
```

Watch the push play out in the browser. Each action appears in the step list. Click it to see what the
agent saw, the intended action (orange) and the finger's actual path (pink), and use *Replay action*.

You can also start a session in the UI (*Start session*), press **Copy Session.attach(…)** in the run
header, and join it from Python. The agent then continues from wherever the session stands.

---

## 4. The Session library

The library lives in `agent/rollcraft/`. Researchers normally need only `Session`, which wraps the HTTP
API of the environment server.

### 4.1 Starting and joining

```python
s = Session.start(
    "bundled:tut-03",         # or "official:<ID>", "cloud:<ID>", "file:my.json"
    seed=1,                   # drives the hand's imprecision: same seed, same gestures
    humanize=True,            # False: gestures go exactly where asked; or a dict of noise parameters
    max_steps=20, max_attempts=3,
    include_state=False,      # True: the observation text also lists object positions
    open_ui=True,             # open the live view and wait for it to connect
    agent_name="my-agent",    # shown in the UI and the run record
)
s = Session.attach("20261204-173654-tut-02-1780")   # join a live session started elsewhere
s.close()                                           # end it (the record stays in runs/)
```

Any environment setting can be passed to `start()`. See [Settings](../README.md#settings-config) in the
README for the full list: `obs_width`, `grid`, `settle`, `show_hint`, `frame_fps`, and more.

### 4.2 Querying

| Call | Returns |
|---|---|
| `s.screenshot()` | PNG bytes of the current screen: what a player sees. `save_screenshot(path)`; `screenshot_array()` gives an H×W×3 array (needs Pillow and NumPy). |
| `s.text` | the player-visible text: last result, tools left, attempt, status |
| `s.status`, `s.done`, `s.won`, `s.attempt`, `s.step_count` | episode progress |
| `s.inventory` | tools left, by function name: `{"push": 1, "place_block": 1}` |
| `s.functions` | the actions this level allows, as JSON-schema function definitions, ready for LLM tool calling |
| `s.size` | `(width, height)` of the level area in pixels |
| `s.state()` | exact positions (privileged, see below) |
| `s.measurements(step=-1)`, `s.trajectory(step=-1)` | what happened during an action |
| `s.frames(step=-1)`, `s.save_video(path, step=-1)` | the action's video: JPEG frames, or an `.mp4` if ffmpeg is installed; `frames_array()` gives a T×H×W×3 array |
| `s.step_record(step=-1)`, `s.history()` | full records of steps (see [section 7](#7-analysing-results)) |
| `s.observe()` | refreshes and returns the raw observation dict |

`s.state()` on tutorial level 3 returns:

```json
{
  "units": "screenshot pixels: origin top-left, x right, y down; box = [left, top, right, bottom]; ...",
  "goal":  {"kind": "goal", "center": [705, 83], "radius": 50},
  "balls": [{"kind": "red ball (pushable)", "center": [721, 697], "radius": 15, "moving": false}],
  "level_objects": [{"id": 0, "kind": "seesaw", "box": [304, 544, 747, 735], "angle": -21, "moving": false,
                     "props": {"lowerLimit": -0.4, "upperLimit": -0.05}}],
  "placed": [{"kind": "ground", "box": [-5, 721, 1032, 776]}],
  "no_drop_zones": []
}
```

Level objects keep their index (`id`) and type from the level file, and their box is where they are
*now*: a tilted seesaw, broken glass, a moving cart. Things the agent added appear under `placed`.

### 4.3 Acting

Every action is one tool use, performed as a gesture, and returns an `ActionResult`:

```python
r = s.place_block(640, 300, reason="drop on the seesaw's high end")
r.ok            # True: the game accepted it (False: a spot taken, a stroke blocked, ...)
r.message       # "Placed a block at (640, 300)."
r.status        # "playing" | "attempt_lost" | "won" | "lost" | "out_of_steps"
r.step          # 1: the step number
r.measurements  # see 4.4
r.gesture       # the touch events actually performed (after humanization)
```

| Action | Notes |
|---|---|
| `push(angle, strength, ball=None)` | `strength` 0.06–1.0 (the drag length). Only red balls, only when everything is at rest. `ball=(x, y)` picks one of several red balls. |
| `draw_line(points)` | 2–64 key points `[(x, y), ...]`, drawn in order as one stroke at hand speed. Limited ink per line; the stroke stops where it would enter something solid, and must start in free space. It becomes a rigid body that falls unless it is pinned with a rivet. |
| `place_block(x, y)` · `place_ball(x, y)` · `place_tnt(x, y)` · `place_rivet(x, y)` · `place_clock(x, y)` | centre of the item. Blocks and balls fall under gravity. |
| `place_rocket(x, y, angle)` | placed, then turned by its handle to `angle` (5° steps) |
| `undo_line()` | the *Redraw* button: takes back the last line and rewinds the world (limited per attempt) |
| `wait(seconds)` | lets the game run (0.5–30 s), e.g. to watch something slow |
| `restart()` | a new attempt, after `attempt_lost` |
| `act(name, **arguments)` | any function by name, e.g. a call returned by an LLM |

Pass `reason=` with every action. It is saved with the step and shown in the UI, which makes runs far
easier to read later.

### 4.4 Measurements and video

After each action, `r.measurements` (or `s.measurements(step)`) describes what happened:

```python
{
  "duration": 1.975,             # game seconds the action took (gesture + settling)
  "min_goal_distance": 563,      # closest any ball came to the goal's edge (px); <= 0 means inside
  "final_goal_distance": 564,    # the same, at the end of the action
  "ball_travel": 3,              # total distance the balls moved (px)
  "trajectory": [                # the balls sampled 15 times per game second
    {"t": 1.008, "balls": [{"kind": "red ball (pushable)", "center": [721, 697], "velocity": [0, 0]}]},
    ...
  ],
}
```

These are useful as feedback for the agent ("the ball stopped 120 px short"), as features for learning,
and as graded scores in analysis (how close a failed attempt came).

`s.frames()` returns the action's video as JPEG frames (15 fps, 512 px wide by default; set `frame_fps`
and `frame_width` in the config). Video-capable models can be given the frames directly.

### 4.5 Watching in the UI

| Call | Effect |
|---|---|
| `s.open_ui()` / `start(..., open_ui=True)` | opens the live view and waits for it to connect |
| `s.say(text)` | shows the agent's current thinking in the agent panel |
| `s.show(points=…, arrow=…, circle=…, box=…, label=…, color=…, add=False)` | draws the agent's plan over the live view before acting, e.g. the key points of a proposed line. The shapes are saved with the next action and drawn on its picture later. |
| `s.clear_marks()` | removes the drawn shapes |
| `s.step_delay = 1.5` | pauses after each action so a person can follow |
| `s.set_realtime(True)` | real-speed physics even when nobody watches (by default only while watched) |
| `s.display()` | embeds the live UI in a Jupyter notebook |

While nobody watches, the physics runs as fast as possible, so batch evaluations stay fast. Opening a run
in the UI switches it to real speed.

---

## 5. Building an agent

### 5.1 The agent interface

The examples and the evaluation script use one small interface:

```python
class MyAgent:
    def reset(self, s: Session) -> None:
        """A new episode begins (optional)."""

    def decide(self, s: Session) -> tuple[str, dict, str]:
        """Return (function name, arguments, reason) for the next action."""

    def observe(self, result: ActionResult) -> None:
        """The result of that action (optional)."""
```

The episode loop is then:

```python
agent.reset(s)
while not s.done:
    name, args, reason = agent.decide(s)
    result = s.act(name, reason, **args)
    agent.observe(result)
```

Three runnable examples are in `agent/examples/`:

| File | What it shows |
|---|---|
| `template_agent.py` | a scripted agent that needs no model: uses `state()`, measurements, `show()`, saving videos |
| `vlm_agent.py` | a vision-language model through **OpenRouter** (or your own endpoint): tool calling from `s.functions`, a cheap stateless prompt |
| `openrouter_agents.py` | one-line factories for OpenRouter models, for `evaluate.py` |
| `evaluate.py` | runs any agent with this interface over levels × seeds and writes a results file |

### 5.2 A vision-language-model agent (OpenRouter)

[OpenRouter](https://openrouter.ai) gives one OpenAI-compatible API for hundreds of models. Create a key
and put it in `OPENROUTER_API_KEY` or in `openrouter_key.txt` in the repository folder (git ignores
`*_key.txt`).

```sh
export OPENROUTER_API_KEY=sk-or-...
agent/.venv/bin/python agent/examples/vlm_agent.py --level bundled:tut-02 --watch
agent/.venv/bin/python agent/examples/vlm_agent.py --level bundled:tut-02 --model anthropic/claude-haiku-5.5
```

The default model is `deepseek/deepseek-v4.1-flash`, which accepts images, supports tool calls and costs
very little. Any OpenRouter model whose input includes images and that supports tools will work, for
example `anthropic/claude-sonnet-5.5`, `google/gemini-4-hydrogen`, `openai/gpt-6.2-sol` or
`qwen/qwen3-vl-235b-a22b-instruct`. Browse them at https://openrouter.ai/models. To run an open model
on your own GPU instead, serve it with vLLM and pass `--base-url http://localhost:8000/v1 --model <name>`.

The core of `VLMAgent.decide()`:

```python
tools = [{"type": "function", "function": {"name": f["name"], "description": f["description"],
                                           "parameters": f["parameters"]}} for f in s.functions]
image = "data:image/png;base64," + base64.b64encode(s.screenshot()).decode()
resp = client.chat.completions.create(model=model, tools=tools, messages=[
    {"role": "system", "content": SYSTEM_PROMPT},
    {"role": "user", "content": [{"type": "image_url", "image_url": {"url": image}},
                                 {"type": "text", "text": task + history + s.text}]},
])
call = resp.choices[0].message.tool_calls[0].function
return call.name, json.loads(call.arguments), resp.choices[0].message.content
```

Each turn sends only the current screenshot and a short text log of earlier actions and their measured
outcomes, so the cost per turn stays flat. Starting from here, you can try:

- **More visual history:** include the last *k* screenshots, or frames of the last action.
- **Plan, then act:** ask for a full plan first, draw it with `s.show()`, then execute it step by step.
- **Self-critique:** after a failed attempt, ask the model to explain the failure from the measurements
  before it acts again.
- **Sampling and verification:** sample several candidate actions and choose with a second prompt.
- **Grounding help:** give `include_state=True` as a condition, or draw `grid="lines"`.

### 5.3 Built-in model backends

For standard model comparisons you don't need to write an agent. `agent/run_agent.py` runs a
full-featured agent loop with several backends:

```sh
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend openrouter                  # default model
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend openrouter --model anthropic/claude-sonnet-5.5
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend claude-code                 # your Claude Code login
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend anthropic                   # Anthropic API, extended thinking
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend openai --base-url http://localhost:8000/v1 --model <name>
agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03 --backend random                      # baseline
agent/.venv/bin/python agent/run_agent.py --session <id> --backend openrouter                          # continue a session from the UI
```

Unlike `vlm_agent.py`, these backends keep the whole conversation, with every screenshot, in context
(`--keep-images N` limits it). The exception is `claude-code`, which is stateless and low-token.

### 5.4 Non-LLM agents

The library is not tied to language models. `state()`, `measurements()` and `restart()` support:

- **Search and optimisation.** Try an action, read `min_goal_distance`, restart, and adjust: black-box
  optimisation over push angle and strength, or over line key points. Restarts are limited by
  `max_attempts` and `max_steps`; raise them for search experiments and report the budget used.
- **Learned policies.** Train on screenshots (`screenshot_array()`) or on state, with
  `final_goal_distance` as a shaped reward.
- **Human baselines.** Play in the UI (*Start session*, then *Call a function by hand*). The run is
  recorded in the same format as an agent's.

---

## 6. Evaluating agents

### 6.1 Your own agent

`agent/examples/evaluate.py` runs any agent with the interface above over levels × seeds. It uses a fresh
agent for every episode:

```sh
agent/.venv/bin/python agent/examples/evaluate.py \
    --agent openrouter_agents:deepseek_flash --name deepseek-flash \
    --levels bundled:all --seeds 1 2 3 --config '{"max_steps": 30}' --out results/deepseek-flash.jsonl
```

`--agent` is `module:Class`, or `module:factory` for a function that builds the agent. Modules are found
in `agent/examples/` and `agent/`. `agent/examples/openrouter_agents.py` has factories for several
OpenRouter models (`deepseek_flash`, `claude_haiku`, `claude_sonnet`, `qwen3_vl`, `gemini`). Adding one is
a single line:

```python
def my_model() -> VLMAgent:
    return openrouter_agent("provider/model-id")       # any OpenRouter model with image input and tools
```

An agent that crashes ends its episode, with the error recorded as `stop_reason`, but the evaluation
continues.

### 6.2 Built-in backends

```sh
agent/.venv/bin/python agent/run_batch.py --levels bundled:all official:all --seeds 1 2 3 \
    --backend openrouter --model anthropic/claude-sonnet-5.5 --out results/sonnet.jsonl
```

### 6.3 The results file

Both write one JSON line per episode:

```json
{"level": "bundled:tut-03", "seed": 1, "backend": "custom", "model": "claude-haiku", "session": "20261204-...",
 "status": "won", "won": true, "steps": 3, "attempt": 1, "stop_reason": "won", "tokens": {"input": 5210, "output": 380}}
```

The `session` field links every row to its full record in `runs/<session>/` and to the UI at
`http://127.0.0.1:8765/?run=<session>`.

---

## 7. Analysing results

### 7.1 Summary tables

```sh
agent/.venv/bin/python agent/summarize.py results/*.jsonl --levels
```

```
condition       model          episodes   won       win rate steps/win   cost $   out tok
haiku           haiku                42    17     40% ±  8%        4.1    0.000     51230
sonnet          anthropic/...        42    26     62% ±  7%        3.4    0.000     88412

level            haiku    sonnet
bundled:tut-01     3/3       3/3
...
Why episodes ended without a win: out_of_steps 21, lost 20
```

(The numbers above are illustrative.) Each results file is one condition. ± is the binomial standard error.

### 7.2 Run records

Every session writes `runs/<session>/`:

| File | Content |
|---|---|
| `run.json` | the level file, config, function definitions, and every step record |
| `img/sNNN.png` | the screenshot after step N (step 0 = the start), exactly as the agent saw it |
| `frames/sNNN/*.jpg` | the video of step N |
| `agent_transcript.jsonl` | the model conversation, for built-in backends (without images) |

A step record contains `index`, `attempt`, `call` (name and arguments), `meta` (your `reason`, model,
token use, drawn plans), `ok`, `message`, `gesture` (the touch events performed, with times),
`engine_actions` (the move as the game recorded it), `sim_time`, `status` and `measurements`.

Loading every step of every run into a table:

```python
import json, glob
import pandas as pd

rows = []
for path in glob.glob("runs/*/run.json"):
    run = json.load(open(path))
    for st in run["step_records"][1:]:                    # skip step 0, the start
        m = st.get("measurements") or {}
        rows.append({"session": run["id"], "level": run["level"]["key"], "agent": run["agent"].get("backend"),
                     "step": st["index"], "attempt": st["attempt"], "function": st["call"]["name"],
                     "ok": st["ok"], "status": st["status"],
                     "min_goal_distance": m.get("min_goal_distance"), "reason": st["meta"].get("reasoning", "")})
steps = pd.DataFrame(rows)
steps.groupby("function")["ok"].mean()        # how often each kind of operation is accepted
```

### 7.3 Failure analysis

The numbers tell you *how often* an agent fails. The recordings tell you *why*. Open failed sessions in
the UI and sort each failure into a few types, for example:

| Failure type | Typical evidence |
|---|---|
| Misperception | the reason names objects or positions that aren't there |
| Wrong physical prediction | a plausible plan, but the trajectory goes elsewhere |
| Execution error | the right plan, but the pink finger path differs from the orange intention enough to matter (compare with `humanize` off) |
| Invalid operation | `ok=False`: a spot taken, a stroke blocked, no ink left |
| No adaptation | the same failed action repeated after a restart |

Counting these per condition is usually the core of a finding.

---

## 8. Designing experiments

**One file per condition.** Keep levels, seeds, budgets and the prompt identical, and change one thing.

| Question | Conditions |
|---|---|
| Is perception the bottleneck? | screenshot only vs. `include_state=True` |
| How much does motor imprecision cost? | `humanize` on vs. off (same seeds) |
| Does the model learn within an episode? | `max_attempts` 1 vs. 3; success by attempt number |
| Does more visual context help? | stateless (one screenshot) vs. last *k* screenshots vs. action videos |
| Scaling | model size, or reasoning effort, within one family |
| Image resolution and grounding aids | `obs_width` 512 vs. 1024; `grid` ticks vs. lines |
| Level knowledge | `show_hint` off vs. on (the designer's hint) |

**Seeds and variance.** The seed fixes the hand's imprecision. Models also vary from run to run. Use at
least 3 seeds per level and report the standard error. On 14 tutorial levels × 3 seeds (42 episodes),
differences below about 10–15 points are within noise.

**Baselines.** Always include the random backend (the floor) and, if you can, a human playing the same
levels in the UI under the same settings.

**Fairness and reproducibility.**
- The default prompt has no level-specific advice. If you change it, treat that as a new condition.
- `include_state` and `show_hint` give privileged information. Report when they are used.
- Record the model version and the commit of this repository with your results.
- Server levels are cached, so reruns use identical levels.

**Cost control.** Lower `max_steps`, use a stateless prompt (as `vlm_agent.py` does), choose a cheap
model for development, and run the full set only for final numbers. With `--backend claude-code`,
`budget_usd` caps each episode.

---

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| `Can't reach the environment server` | start it: `cd env && npm start`; pass `server=` if it runs elsewhere |
| `No API key: set OPENROUTER_API_KEY ...` | export the key or put it in `openrouter_key.txt` |
| `ok=False` with "overlaps something" or "blocked" | the game refused the operation; choose free space (see `state()["placed"]`) |
| `This attempt is over` | the status is `attempt_lost`: call `restart()` |
| A tool call with bad arguments | the result message says which argument is missing or wrong; give it back to the model |
| The model answers without a tool call | `vlm_agent.py` also reads `{"name": ..., "arguments": {...}}` from the text; otherwise it waits |
| Runs on a remote server | keep `HOST=127.0.0.1` and use `ssh -L 8765:localhost:8765 server`, then open the UI locally |
| Physics looks too fast in the UI | it runs at real speed only while the run is open; tick *Always real-time* or call `s.set_realtime(True)` |

---

## 10. API reference

### `Session`

| Member | Description |
|---|---|
| `Session.start(level, server=…, agent_name=…, open_ui=False, **config)` | new session |
| `Session.attach(session_id, server=…, agent_name=…)` | join a live session |
| `id`, `url` | session ID; link to it in the UI |
| `text`, `status`, `done`, `won`, `attempt`, `step_count`, `inventory`, `functions`, `size` | current observation |
| `observe()` | refresh the observation |
| `screenshot()`, `save_screenshot(p)`, `screenshot_array()` | current image |
| `state()` | exact positions (privileged) |
| `measurements(step=-1)`, `trajectory(step=-1)` | what happened during an action |
| `frames(step=-1)`, `frames_array(step=-1)`, `save_video(p, step=-1)` | an action's video |
| `step_record(step=-1)`, `history()` | full step records |
| `push`, `draw_line`, `place_block`, `place_ball`, `place_tnt`, `place_rivet`, `place_clock`, `place_rocket`, `undo_line`, `wait`, `restart`, `act` | actions; each returns an `ActionResult` |
| `open_ui()`, `wait_for_viewer()`, `viewers`, `say()`, `show()`, `clear_marks()`, `step_delay`, `set_realtime()`, `display()` | watching in the UI |
| `close()` | end the session |

### `ActionResult`

`ok`, `message`, `status`, `step`, `measurements`, `gesture`. It is truthy when `ok` is true.

### Other modules

| Module | Contents |
|---|---|
| `rollcraft.levels(source)` | list levels: `"bundled"` or `"official"` |
| `rollcraft.client.RollcraftEnv` | the low-level HTTP client: one method per route, raw dicts |
| `rollcraft.backends.make_backend(cfg)` | build a built-in model backend |
| `rollcraft.runner.run_episode(env, cfg, obs)` | the built-in agent loop |
| `rollcraft.prompts` | the system prompt and task text |

The HTTP API (for agents in other languages) is listed in the [README](../README.md#http-api).
