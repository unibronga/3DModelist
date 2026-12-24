# 3DModelist

**Drop in a reference picture — get a low-poly 3D model back.**

[Русская версия](README.ru.md) · [MIT License](LICENSE)

![3DModelist: a captain's chest — versions, a mark on the model, sizes checked against the spec](docs/screenshot.png)

3DModelist is a desktop studio that turns a reference image into a clean,
game-ready low-poly model. A Claude agent builds the model in Blender, stage by
stage, while you watch: the spec, the blocking, the frames it renders, the
files it exports. You answer in a chat when it asks — "ok", or what to change.

It is an open, local alternative to hosted "image to 3D" services. You bring
your own Claude account and, if you want, your own generator key — so a prop
built by script costs nothing beyond your Claude subscription, and a character
through a generator costs what the generator charges ($0.2–1.1), not a credit
bundle.

## Two ways to get the shape

| Route | Best for | Cost |
|---|---|---|
| **Agent by script** | rooms, furniture, props, crates, rocks, anything you can describe with dimensions | included in your Claude plan (or API tokens) |
| **Generator** | characters and organic shapes — Tripo P2 (clean quad mesh), Trellis 2, Hunyuan 3.1 | paid per run on [fal.ai](https://fal.ai), price shown on the button |

Either way the agent takes it from there: scale in real meters, the model on
the floor, flat matte materials from the reference palette, a check against the
reference from four angles, and export to `.blend` + GLB.

## What you see

- **The model** takes the whole middle — orbit it, switch between colors, grey
  clay, and clay with wireframe. Everything is shown matte: gloss on flat facets
  reads as a defect.
- **Live model and history.** Every time the agent reruns its scene script,
  the studio exports a quick snapshot from Blender: the model shows up in 3D
  while it is being built, and each step stays as a version in **History**
  (at the bottom of the task's right panel). Open any version from the same camera angle,
  or ask the agent to restore it.
- **Marks on the model.** Press **Mark** (M), click a part — it is highlighted
  under the cursor — and type what to fix. Marks go to the agent with your next
  message: the part's name, the point in Blender coordinates and a snapshot of
  the view with numbered marks.
- **Improve the model** — a block on a finished model: check it (holes, flipped
  faces, debris), fix normals, repair (seams, holes), clean up, fewer faces,
  retopology (an even quad mesh), sharp facets or smooth shading. A windowless
  Blender computes each step while the model is "scanned" in the view; steps
  can be undone, and **Save as a new model** keeps the original untouched.
- **Check tools** on the right of the view: the task's reference floating over
  the model (drag, resize, zoom, fade it to overlay), model parts (hide, select,
  double-click to frame), **Center** (C) to bring the model back to the middle
  of the view at the same angle, views that match the agent's sheet (front, back,
  sides, top, 3/4), a floor grid in meters, a 1.8 m person for scale, light
  strength and rotation, and a **Normals** view where flipped faces turn red.
- **Numbers against the spec**: size (width × depth × height, as in Blender) and
  triangles above the model turn green when they match the spec and orange when
  they don't.
- **The chat** with the agent on the right, under the task's name and a plain
  status ("Agent is working…", "Waiting for your reply"). The agent stops at the
  spec and waits for your "ok" (or, with **Skip spec approval** ticked, just
  shows it and goes on), then keeps going until you say stop. How the
  model is built (agent or generator, which models) folds into one line above
  the chat; the spec, the agent's frames and **Delete task** are in the task's
  ⋯ menu (deleted tasks go to the Trash; finished files stay).
- **Tooltips on every button** — a card as in 3DPainter: name, shortcut and
  what the button does.
- **Orientation cube** in the top-right corner of the view (as in 3DPainter,
  axes as in Blender): click a face, edge, corner or axis to snap the view,
  drag to orbit.
- **Under the model**: Download (GLB, FBX or OBJ — the studio converts with
  Blender when needed), Show folder, and **Model is done** / **Reopen**. A done
  task keeps only its references and download buttons on the right.
- **One selection on the left** — a task or a finished model, and the right
  side always shows that one. A finished model shows the task it came from,
  its references and download buttons.
- **Animate a finished model** — the Animation tab on the right. Build the
  skeleton by hand: press on the model and drag to grow a bone, drag from its
  end to grow the next; move joints from any side (the model turns see-through,
  left side blue, right side green, Mirror builds both at once, ⌘Z undoes).
  The app finds the model's left and right itself and turns it to face front;
  if it faces away, "Turn around 180°" turns the skeleton with it. A
  quick start is "Human from points" (chin, wrist, elbow, knee, groin), then
  edit it the same way; "Bind to the model" lets a
  windowless Blender compute which bone holds which part (generator meshes cut
  along seams too). Check it with the Bend slider and bone colouring. Motions
  live in packs: click a bone for rotation rings, release to set a key on the
  frame; a timeline under the model — a row per bone, drag a key to move it
  (Esc cancels), smooth / even / jump, mirror pose, copy and paste pose, loop. Export a pack or all motions as GLB (Godot, web), FBX
  (Unity, Unreal) or .blend. Bone names follow Unity Humanoid; looping motions
  get a `-loop` suffix so Godot loops them. **Task for the agent**: a button on
  a motion opens a chat in place of the timeline — write "make a looping run"
  or "make the arm swing smoother", pick a Claude model, and the agent sets the
  keys on your skeleton; "Undo" restores the keys from before its change.
  The agent does not work blind: after each answer a windowless Blender
  renders a contact sheet of the motion — several frames from the front, side
  and back on a floor — plus measurements (how far the arms are from the body,
  how wide the feet go, whether a toe sinks below the floor); the agent looks
  at it, checks its anatomy list and fixes the motion, up to two rounds.
  **Mitten fingers**: one button adds two bones per hand — the four fingers
  together and the thumb — placed by the shape of the hand, so a character can
  make a fist or hold something; "Human from points" adds them by itself.
  Hair and the head never follow the arms. After binding and after every motion
  the app measures how far the mesh stretches in every frame and warns when it
  does; the soles are kept on the floor, and a motion can start or end exactly
  in the pose of another one — the app checks the match and says so.
  Everything exported is in real metres and stands on the floor.
  Binding a model made of many pieces (jacket, shirt, belt, trousers) computes
  the weights on one solid shell around the whole body and evens them out
  between touching parts, so clothes no longer tear apart when the body bends.
  The model itself is untouched:
  everything lives in `anim/<model>/` in the workspace.
- **Works with [3DPainter](https://github.com/unibronga/3Dpainter)** — File ▸
  Open a model from 3DPainter (or drop a `.3dpaint` on the window): its layers
  are merged exactly as 3DPainter exports them and the painted model lands in
  finished models. A painted face becomes its own "Face" material with the
  neutral expression, and the expression atlases plus their description ride
  along in every download as one zip. Zones (named sets of faces) come in as
  their own materials named after the zone, and the mesh keeps its name in
  every GLB. Animate it, then File ▸ Save the model to
  3DPainter: the same project file gets the skeleton and motions, while its
  layers, face and paint variants stay byte for byte, so 3DPainter opens it
  for more painting. Open the repainted project here again and the paint is
  updated, the skeleton and motions are kept. The project carries them on its
  own: opened on another computer or under another file name, the skeleton
  (bone order and ends included), the binding and every motion with its keys
  and easing are rebuilt from the file.
- **Your choice of agents** per task: the modeler (Fable, Opus or Sonnet —
  "always the latest", a specific version, or any model name you type), how
  hard it thinks, and an optional reviewer (any of them, Haiku included) that
  looks at the renders with fresh eyes before delivery. With an API key the
  list of versions is fetched from Anthropic, so new models show up on their own.
- **Your language**: English, Deutsch, Français, Nederlands, Español,
  Українська, Русский — switched on the fly. The agent answers in the language
  you write to it.
- **Light, dark or system theme**, and an interface size slider (80–140%).

## Requirements

| What | Why | Where to get it |
|---|---|---|
| **Claude Code** (`claude` CLI) | the agent itself | [install guide](https://docs.claude.com/en/docs/claude-code/setup) |
| a **Claude subscription** (Pro / Max) *or* an **Anthropic API key** | pays for the agent | sign in with `claude` → `/login`, or [console.anthropic.com](https://console.anthropic.com/settings/keys) |
| **Blender** 4.2 or newer — for the script route | where the agent builds the model (runs headless) | [blender.org](https://www.blender.org/download/) |
| **Python 3** | the agent's helper tools | preinstalled on macOS (`xcode-select --install` if missing) |
| a **fal.ai key** — optional | only for the Generator route | [fal.ai/dashboard/keys](https://fal.ai/dashboard/keys) |

No Blender add-on is needed, and you never have to open Blender yourself:
3DModelist starts it headless with its own small server script when the agent
needs it. If you already use the official Blender Lab MCP add-on, that works
too — the protocol is the same.

## Download

Builds for macOS (Apple Silicon) are attached to each
[release](https://github.com/unibronga/3DModelist/releases). The app is not
signed, so macOS asks for confirmation on first launch: right-click the app →
**Open** → **Open**.

## First launch

A welcome window walks you through setup, one step at a time:

1. **Workspace** — a folder for references, scene scripts, models and renders.
   *Prepare folder* lays out the pipeline kit the agent works with (see below).
   You can pick a folder you already use: missing files are added, nothing is
   overwritten.
2. **Claude** — *By subscription* uses the login of your `claude` CLI (the app
   can open Terminal with `claude` for you to `/login`); *By API key* bills your
   Anthropic account per token, and each task shows what it cost.
3. **Blender** — optional. It is where the agent builds models by script. You
   never need its window: 3DModelist starts Blender headless when the agent
   begins work and shuts it down when you quit. With generators it is
   optional too, but recommended: generators return the figure in their own
   units and sideways, and with Blender the studio puts it in meters (the
   height you enter), facing front, on the floor. Without it you get the raw file.
4. **Generators** — optional fal.ai key, checked without spending anything.

Everything can be changed later in **Settings** (bottom left). Keys stay on
your machine, in `~/Library/Application Support/3DModelist/settings.json`
(readable only by you). The page never receives them back — only "set, …abcd".

## Run from source

You need [Node.js](https://nodejs.org/) 20 or newer.

```bash
git clone https://github.com/unibronga/3DModelist.git
cd 3DModelist
npm install
npm start            # builds the page and serves it at http://127.0.0.1:8770
```

Other commands:

```bash
npm run desktop      # the same inside an app window
npm run dev          # page with hot reload on :5274 (run `npm run server` alongside)
npm run dist         # macOS installer (.dmg) into release/
npm run icon         # rebuild the app icon from build/icon-source.png
npm run i18n         # check that all seven dictionaries have the same keys
```

## How it works

```
page (three.js) ──► local server (Node, no deps) ──► claude -p   ← the agent, one process per turn
                           │                              │
                           │                              └──► tools/bl ──► TCP :9876 ──► Blender
                           ├──► fal.ai queue (generators, only on your click)
                           └──► workspace/  refs · scenes · models · renders · out · runs
```

- **One turn = one process.** The agent runs as `claude -p` in the workspace.
  When it stops — at the spec gate, with a question, or done — your reply
  resumes the same session, so it remembers the whole task.
- **The pipeline kit** (`kit/`) is what makes a folder a workspace:
  `CLAUDE.md` with the rules, seven skills (reference → spec, modeling, look,
  review, export, Blender session, generators) with their lessons learned,
  `lib/artist.py` — a library of Blender helpers (primitives, props, cameras,
  contact sheets, export), the Blender bridge and the server script.
- **Generators are never run by the agent.** A paid run happens only when you
  press the button with the price on it; the request id is saved at once, so
  a restart waits for the same run instead of paying twice.
- The agent's environment is built from a whitelist: a stray
  `ANTHROPIC_API_KEY` or proxy variable from your terminal cannot silently
  change who pays.

## Control from another Claude session (MCP)

Another Claude Code session — say, the one working on your game — can drive
the open window: create tasks, enter the brief and references, start the
agent, wait, look at the result and export it into the game folder. Every
action happens in the visible window (fields fill, buttons get pressed), so
you can watch and take over at any moment; the line under Blender in the left
column says when Claude is connected and what it is doing.

1. **Settings ▸ Claude access**: tick **Turn on Claude access**. The server
   listens on `127.0.0.1:5291` only and needs the key.
2. Add the folders Claude may read references from and export into (the
   workspace is always allowed).
3. Press **Copy** and run the line in Terminal in the other project's folder:

   ```bash
   claude mcp add --transport http 3dmodelist http://127.0.0.1:5291/mcp --header "Authorization: Bearer <key>"
   ```

Tools: `get_state`, `list_tasks`, `list_models`, `open_task`, `open_model`,
`new_task`, `fill_task_form`, `add_references`, `start_task`, `send_message`,
`approve_spec`, `stop_task`, `wait_for_task`, `get_messages`, `get_spec`,
`screenshot_window`, `screenshot_viewport`, `export_model`, `mark_done`,
`delete_task` (only with `confirm: true`), `blender_status`.

Animation of a finished model: `open_animation`, `build_skeleton` (five points
in metres or in screenshot pixels), `bind_skeleton`, `bend_check`,
`list_motions`, `create_motion`, `delete_motion`, `ask_animator`,
`wait_for_animator`, `stop_animator`, `get_motion_messages`,
`screenshot_motion`, `motion_sheet`, `export_animation` (GLB, FBX, .blend into
a folder), `save_to_painter`.

Models from disk, without file dialogs: `open_model_file` (.glb, .gltf, .fbx,
.obj), `open_from_painter` (a painted 3DPainter project; `save_to_painter`
without a folder then writes back into it) and `replace_model_file` — a new
version of the same mesh, for example now painted, keeps its skeleton, binding
and motions; a different mesh is refused with a report. Pictures of a motion
can be taken from any side including below, close up on a bone or a box, up to
2048 px, and with back faces in magenta. The motion agent looks at the same
views before it answers; `wait_for_animator` returns that as `self_check`.

`fill_task_form` also fills the whole paid generator form and returns the
price, but the paid button is pressed only by you, in the window. "Improve
model", drawing bones one by one and editing single keys are not exposed.
Tests: `node tests/mcp-chain.mjs` and `node tests/mcp-anim.mjs` (own temp
folder, a stand-in agent; the second one needs Blender and a finished model).

## Project layout

```
server/        local server: tasks, agent runner, live model versions, fal.ai, Blender, settings
src/           the page: viewer (three.js), marks, task form, chat, settings
electron/      desktop shell — starts the server and shows its page; MCP server (mcp.cjs)
kit/           pipeline kit copied into a workspace
scripts/       icon preparation, dictionary check
tests/         MCP tests with a stand-in agent
build/         app icon
```

## Status

Early, and used in production by its author for low-poly interiors and level
props. macOS is the tested platform.

## License

[MIT](LICENSE)
