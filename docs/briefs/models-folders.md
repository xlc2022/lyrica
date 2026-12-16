# Brief: several models folders on one model host

**Status:** The operator approved the design and mockup v5 (2026-12-16).
Part 1 (folders, mounts, resolve, status, downloads, Edit) is built; part 2
(Move to…) is next (see Handoff).

**Thread:** "Support multiple model folders per host". **Branch:** one
`claude/*` branch per PR.

**Read first:** host/README.md, "The models folder" and "Updates";
host/API.md, "Model IDs", "Status", "Downloads" and "Scan"; host/compose.yaml
(the `host-api` and `fetch` mounts); host/install.sh (`--models`, `FILES`,
`.env`); host/update.sh ("A models folder", `delete_request` from PR
#1563's follow-up); nix/host-module.nix (`modelsDir`); host/src/server.ts
(`status`); host/src/backends.ts (the presets); host/src/images.ts and
host/src/sdcpp.ts (part paths); host/src/fetch/downloads.ts (paths,
`remove`); host/comfyui/extra_model_paths.yaml; docs/ux.md, the Models row
("Hosts and endpoints", Edit) and the Model host dashboard row.

## Why

The operator wants one host to read models from several drives. Large
NVMe drives cost much more per terabyte than two or three smaller ones.
Today a host has one models folder (`MODELS_DIR`), so a second drive only
helps through a bind mount made by hand under that folder (as on the
Blackwell host). That works for reading, but:

- downloads always go to the first drive's `lyrica/`;
- free space shows only the first drive;
- the operator must write the bind mounts by hand, on Debian and NixOS;
- a model can't move to another drive without changing its ID.

Principle 1 (the operator's own use now) and principle 2 (simple
boundaries): extra drives are folders mounted the same way as the models
folder, each with its own `lyrica/` for downloads, and a model's ID does
not say which drive it is on.

## The design in one sentence

A host has an ordered list of models folders; a model's ID is its path
inside whichever folder holds it, so the folders read as one, and a model
can move between them without its ID changing.

## Folders

- **The list:** the main folder (`MODELS_DIR`, as today), then zero or more
  extra folders, in order. The order decides which copy wins when two
  folders hold the same path (see "Duplicates").
- **Names are labels only.** Each extra folder has a short name for the
  interface ("nvme2"); the main folder is "Main". A name is 1 to 32
  characters of `a-z 0-9 - _`, defaults to the path's last part, and can be
  changed at any time: it is in no ID.
- **Checks:** the same as the main folder's for every path (update.sh, "A
  models folder"): it exists, it is no system folder, it holds none of the
  host's own files, and nobody else can change it. Also: no folder is
  inside another, and no two are the same.
- **Where they are written:** `.env` gets
  `MODELS_EXTRA=name=/path:name=/path` (a `:` in a path is refused, as in
  `PATH`). `install.sh --models-extra name=/path` (repeatable;
  `--models-extra ''` removes them all) sets it.

## Container mounts

- The main folder stays at `/models`. Extra folder *n* (1, 2, ...) is at
  `/models-extra/<n>`. The mount path doesn't use the name, but
  `MODELS_EXTRA` (names and paths) is in host-api's and fetch's
  environment, so every change, a rename too, reinstalls and restarts.
- `install.sh` writes `compose.folders.yaml` in the host folder (not in
  git) and adds it last to `COMPOSE_FILE`. It is generated from the merged
  configuration of the files already chosen
  (`docker compose config --services`), so it names only services that
  run on this host:
  - every service with a `/models` mount (host-api, llama.cpp, vLLM, Maya,
    ComfyUI, sd.cpp, the speech servers, whisper.cpp, Koharu) gets
    `<path>:/models-extra/<n>:ro` for each extra folder;
  - `fetch` gets `<path>/lyrica:/models-extra/<n>/lyrica` (read-write), as
    it has `<main>/lyrica:/models/lyrica` today. fetch still sees no model
    file outside a `lyrica/` folder;
  - ComfyUI's built-in `extra_model_paths.yaml` has fixed entries
    `lyrica_extra_1` to `_8` at `/models-extra/1` to `/8`, each with every
    model type at `.`; ComfyUI skips a directory that doesn't exist
    (`folder_paths.recursive_search`), and finds a part by its ID in any
    folder, `/models` first.
- Mounts use Compose's short syntax, so Docker makes an empty mount point
  for a drive that isn't mounted; the marker check (A drive that isn't
  mounted, below) keeps reads and writes out of it.
- host-api and fetch get `MODELS_EXTRA`; the speech servers take any path
  under `/models` or `/models-extra` (host-api sends them the resolved path).

## One lookup from ID to file

host-api keeps a map from each ID to the folder that holds it, built by the
scan (`scanTextModels`, `scanParts`, `projectorFiles`, the Koharu and
speech checks, each now run over every folder in order). Every place that
turns an ID into a path calls one function, `resolve(id)`, which returns the
path inside the containers (`/models/<id>` or `/models-extra/<n>/<id>`):

- llama.cpp's preset (`model`, `mmproj`, `lora-scaled`, `model-draft`) and
  vLLM's and Maya's `--model`;
- image parts for sd.cpp's arguments, part sizes and Koharu's files
  (ComfyUI resolves its own names through its paths file);
- the speech servers and whisper.cpp: host-api sends the resolved path;
- delete, move and Copy to host.

`host/src/folders.ts` holds `Folders` (`resolve`, `scan`, `status`); every
server gets `modelAt(id)`. No other code joins a models folder with an ID;
host/test/folders.test.ts checks every use of `modelsDir`.

## Duplicates

When two folders hold the same path, the first folder in the list wins.
The others are **duplicates**: not served, listed in status, and shown on
the dashboard as one warn line, "2 files are in two folders: Main's copy
is used. Delete one copy of each.", with **Show files** listing the paths in
view. A move never makes a
duplicate: it is refused when the target folder already has the path.

## A drive that isn't mounted

install writes a marker, `<path>/lyrica/.lyrica-folder` holding the
folder's own path on the host machine, into each extra folder new to
`MODELS_EXTRA` (built: a listed folder with no marker gets none, since
every update runs install.sh and an empty mount point must stay unmarked). A folder
whose marker is missing or holds another path is **not mounted** (one word
for it everywhere; "missing" means a model that is gone):

- host-api leaves it out of the scan, downloads and free space, and its
  status says `unmounted: true`;
- fetch refuses to write into it (the same check, inside fetch);
- its models are missing, as any file that is gone, and come back by
  themselves (same IDs) once the drive is mounted and the host restarts.

On NixOS the module adds `WantsMountsFor=` for each extra path to the
Docker service, so the containers wait for drives that boot mounts but
still start without one that fails.

## Status and free space

`GET /host/v1/status` gains `modelsFolders`, in order, main first:

```json
"modelsFolders": [
  { "name": "Main", "path": "/srv/models", "free": 512110190592, "size": 1000204886016 },
  { "name": "nvme2", "path": "/mnt/nvme2/models", "free": 1800000000000, "size": 2000398934016, "disk": 1 },
  { "name": "nvme3", "path": "/mnt/nvme3/models", "free": null, "size": null, "unmounted": true }
]
```

- `free` and `size` come from `statfs` on the folder inside host-api.
- `disk` is set when two folders share one file system (same `st_dev`):
  they carry the same number, and totals count that disk once.
- Each model in `GET /v1/models` and the host's own lists gains `folder`
  (the folder's name), for the interface.
- `modelsFolder` stays for one release with the main folder only, so an
  older lyricad still reads it (expand, then contract).

Lyrica and the host dashboard show (sizes in mono, in the unit the facts
line uses today):

- one folder: as today, "models folder `/srv/models` · 512 GB free";
- two or more: "models folders `/srv/models` +2 · 2.9 TB free" (the address
  pattern: the main folder, the rest as +n), the total over present disks,
  each folder's name, path and free space in the tooltip;
- each folder's free space in view as well: at the end of its row in the
  host's Edit drawer, and listed in the dashboard's **Models folders**
  tile, since a download must fit in one folder and the total can be more
  than any one has;
- a missing folder: a warn line on the host card and the dashboard,
  "Models folder `nvme3` not mounted at `/mnt/nvme3/models`. Mount the
  drive, then restart the host.", and "1 not mounted" in warn on the
  dashboard tile;
- a model's folder: on a host with two or more folders, its row's facts
  include the folder's name ("in `nvme2`") in the dashboard's Text models
  (part 1) and with Move to… in Lyrica (part 2).

## Downloads

A download goes into **one** folder, all its files together (a split GGUF,
a vLLM folder and a recipe's parts must be side by side), at
`lyrica/<source>/...` inside that folder. The ID is the same whichever
folder it lands in.

- **Default: most free space.** host-api picks the present folder with the
  most free space that fits the download's size. With none big enough, the
  download is refused with `no_space`, naming the largest free space.
- **Folder** (optional): the download and upload requests take
  `folder: "<name>"`. Lyrica's and the dashboard's download pages show a
  **Folder** select only while the host has two or more present folders:
  "Most free space" (the default), then each folder as
  "<name> · <GB> free". Upload and Copy to host get the same select.
- On a host with several folders, a download's row says which folder it
  went to ("from Hugging Face · to `nvme2`").
- A starter's **not enough space** pill compares with the largest free
  folder (or the chosen one).
- A download whose path already exists in another folder is refused, as
  a duplicate would be.
- A resumed download stays in the folder it started in.

## Moving a model

**Move to…** in a model's ⋯ (Lyrica: a host copy's row in Text models and
an image recipe's host block; the dashboard: the Text models and Image
models rows), on a host with two or more present folders.

- **Dialog:** "Move <model> to another folder?", a **Folder** select of the
  other present folders with their free space, then "This will copy <n>
  files (<GB>) to <folder>, then delete them from <folder>. The model stays
  usable during the copy.", Cancel and **Move**. Refused before it starts
  when the target lacks the room or already holds one of the paths.
- **What moves:** every file of the model, as `GET /host/v1/models/files`
  lists them (PR #1563's follow-up): its shards or folder, projector,
  draft model and LoRAs it names, or an image recipe's parts. A part
  another recipe also uses moves too; its ID doesn't change, so the other
  recipe still finds it.
- **How:** each file is copied to `<target>/<id>.lyrica-part`, its size
  checked, renamed to `<target>/<id>`, then the source is deleted. Files
  under `lyrica/` move through fetch (which has `lyrica/` in every
  folder). Other files move through the root updater, as the follow-up's
  `delete_request` does: a `move_request` with the same path checks on
  both ends. host-api switches the ID's folder when the last file lands.
- **While it runs:** a loaded model keeps running (its open files stay
  readable after the source is deleted, until it unloads). The row reads
  "Moving `42%`" in place of its state; Downloads lists it under In
  progress as "<model> · moving to `nvme2`" with Cancel. Cancel or a
  failure deletes the partial copies and leaves the source as it was.
- One move at a time per host; others wait in the queue as downloads do.

## Delete, scan and other paths

- **Scan** (`POST /host/v1/scan`) walks every present folder in order.
- **Delete from host** uses the scanned folder for the entire model.
  Both dialogs show its name and return the preview on confirmation.
  The host checks the folder and file metadata again before deleting.
  Fetch's `remove` takes the folder and the path under `lyrica/`. The updater's
  `delete_request` takes the path and, for an extra folder, `root` (its
  host path, checked against `MODELS_EXTRA` in `.env` and the folder's
  marker), and checks from there. The no-symlink check runs from the
  folder down.
- **Forget** (`POST /host/v1/forget`) works on a client's work in memory,
  not on files: no change.
- `modelsHostPath` (a part's place on the host machine) becomes the
  resolved folder's real path plus the ID.

## Changing the folders

- **Debian:** `host/install.sh --models-extra nvme2=/mnt/nvme2/models`, or
  from Lyrica: **Edit** on the host card, **Models folders**. The updater
  (`update.sh --models`) takes the main folder and the extra list
  together, checks every path as root, rewrites `.env` and
  `compose.folders.yaml`, restarts and rolls back on failure, as a move of
  the folder does today. No files move. A rename restarts too.
- **Edit drawer:** **Models folders** lists Main, then each extra folder:
  its name (an input), its path, its free space and Remove. **Add folder**
  opens a new row with Name and Path.
- **Confirm dialog:** "Change the models folders of <host>?", then what
  will happen: "This will add `nvme4`, remove `nvme3` and rename `nvme2`
  to `fast`. Models only in a folder that goes will leave every list. The
  host will pause once running jobs finish, then restart. No files will
  move.", Cancel and **Change**. (lyricad doesn't know which folder holds
  each model, so the dialog gives no count.) This replaces
  today's "Move <host> to another models folder?" for a new main folder
  too.
- **State and failure:** the host reads **Changing folders** (blue) while
  the updater works, and "Folder change failed: <why>." after a failure,
  replacing today's **Moving** and "Moving to <folder> failed".
- **NixOS:** `services.lyrica-host.extraModelsDirs`, a list of
  `{ name; path; }` (`[ { name = "nvme2"; path = "/mnt/nvme2/models"; } ]`;
  a plain path string is allowed, its name then the path's last part),
  next to `modelsDir`. The module writes the list to
  `/etc/lyrica-host-folders`, which install.sh reads in place of
  `--models-extra` (install.sh, not tmpfiles, makes the `lyrica/` folders
  and markers: tmpfiles would make them on the root drive under a drive
  that failed to mount), adds `WantsMountsFor=`, and the updater refuses a
  change to the extra folders there. Status reports
  `modelsFoldersSetBy: "nixos"`. Lyrica's Edit shows the folders read-only there, with the
  muted line "Set by services.lyrica-host.modelsDir and extraModelsDirs on
  the host." in view under the list.
- The Blackwell host's hand-made bind mounts keep working (they are plain
  subfolders of the main folder). Moving them to `extraModelsDirs`
  changes those models' IDs once (the bind-mount folder's name leaves
  them); after that, IDs no longer change.

## Lyrica Local

Lyrica Local shows a host's model IDs and names, not the models folder or
free space (local/src/host.rs reads no `modelsFolder`), and IDs don't
change. No change in `local/`; the PR body says so.

## Docs to update in the build PR

host/README.md ("The models folder", "Security"), host/API.md (Model IDs,
status, models, downloads, upload, move, delete), docs/ux.md (Models row:
host card facts, Edit, model rows' Move to…; dashboard row: facts,
Overview tile, download pages, model rows; Names in use),
docs/contracts.md if it lists the status fields, docs/architecture.md (the
mounts and `resolve`), docs/guides/host-installation.md and
host-operations.md (through the Operator docs thread), and this brief's
status.

## Tests

- install: `--models-extra` parsing, refused names and paths, the
  generated `compose.folders.yaml` and ComfyUI paths file for a CPU-only
  and an NVIDIA set of files (host/test/install.test.ts).
- update.sh: the list checked as root, a folder inside another refused,
  rollback; `delete_request` with an extra folder's `root` (built); `move_request` (part 2).
- host-api: scan over two folders with the same ID in both (first wins,
  duplicate listed); `resolve` used by the llama.cpp preset, vLLM and
  sd.cpp arguments; status with two folders on one disk and a missing one;
  a download placed by most free space and by `folder`; `no_space` naming
  the largest folder; a move keeps the ID and switches the folder; a
  cancelled move leaves the source.
- fetch: writes into an extra folder's `lyrica/`, refuses a folder without
  its marker, deletes and moves there.
- A test that no host source joins a models folder with an ID outside
  `resolve`.

## Reviews

PR review (host, install, the updater running as root on the list, the
move through root, fetch's write access, the marker check). UI review for
the Edit drawer, the facts line, Move to…, the dashboard and the Folder
select. Operator docs thread for the guides.

## Handoff

- Done (part 1, branch claude/project-thread-nxngzy): `host/src/folders.ts`,
  install.sh `--models-extra` and `compose.folders.yaml`, the updater's
  `extra`, fetch's folder choice, status `modelsFolders`/`duplicates`,
  NixOS `extraModelsDirs`, Lyrica's host card, Edit list and dialog, the
  Folder select (downloads, uploads, starters, Copy to host), the
  dashboard. UI review's v5 notes on Move to… (a Folder select with free
  space and a disabled too-small folder, the loaded-model wording, Cancel
  on the row, where Move to… lives, image models) go into the mockup
  before part 2.
- Done earlier: this brief; mockup v5
  (https://claude.ai/artifact/XEjUjh4cGVDzZMTGfYQghq, source in the
  project's shared folder, mockups/models-folders/). UI review's ten
  corrections were applied in v2. v5 moves from IDs with the folder name
  in front to IDs that don't name a folder, at the operator's ask, so a
  model can move without its ID changing.
- Next: the build. Suggested split: (1)
  folders, mounts, `resolve`, status, downloads and the Edit drawer; (2)
  Move to…, on top of PR #1563's follow-up (`GET /host/v1/models/files`,
  the root updater's file requests).
- New labels for docs/ux.md's Names in use: Models folders, Add folder,
  Folder, Most free space, Main, Change, Changing folders, Move to…,
  Moving, the missing line, the duplicates line.
