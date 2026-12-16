# Brief: several models folders on one model host

**Status:** Brief. Mockup next, then UI review, then the operator's
approval. Nothing is built yet.

**Thread:** "Support multiple model folders per host". **Branch:** one
`claude/*` branch per PR.

**Read first:** host/README.md, "The models folder" and "Updates";
host/API.md, "Status", "Downloads" and "Scan"; host/compose.yaml (the
`host-api` and `fetch` mounts); host/install.sh (`--models`, `FILES`,
`.env`); host/update.sh ("A models folder"); nix/host-module.nix
(`modelsDir`); host/src/server.ts (`status`); host/src/fetch/downloads.ts
(paths, `remove`); docs/ux.md, the Models row ("Hosts and endpoints",
Edit) and the Model host dashboard row.

## Why

The operator wants one host to read models from several drives. Large
NVMe drives cost much more per terabyte than two or three smaller ones.
Today a host has one models folder (`MODELS_DIR`), so a second drive only
helps through a bind mount made by hand under that folder (as on the
Blackwell host). That works for reading, but:

- downloads always go to the first drive's `lyrica/`;
- free space shows only the first drive;
- the operator must write the bind mounts by hand, on Debian and NixOS.

Principle 1 (the operator's own use now) and principle 2 (simple
boundaries): extra drives are named folders, mounted the same way as the
models folder, and each keeps its own `lyrica/` for downloads.

## The design in one sentence

The models folder stays the **main folder**, mounted at `/models` as today;
each **extra folder** has a short name and is mounted at `/models/<name>`
in every container that mounts `/models`, so a model in it has the ID
`<name>/<path>` and no model server, scanner or recipe changes.

## Folders

- **Main folder:** `MODELS_DIR`, as today. Its models keep their IDs.
- **Extra folders:** zero or more, each `name=/absolute/path`.
  - The name is the folder's label in the interface and the first part of
    its models' IDs. It is 1 to 32 characters of `a-z 0-9 - _`, starting
    with a letter or digit. When the operator gives no name, it is the
    path's last part, lowercased and cleaned (`/mnt/nvme2/models` gives
    `models`; a second `models` is refused, so give a name).
  - A name can't be renamed from the app: renaming changes every ID in
    the folder. To rename, remove the folder and add it again.
  - The name must not be an entry that already exists in the main folder,
    other than the empty folder that install made for it. The updater and
    install refuse it otherwise.
  - The same checks as the main folder's apply to each path (update.sh,
    "A models folder"): it exists, it is no system folder, it holds none of
    the host's own files, and nobody else can change it. Also: no folder
    is inside another (main included), and no two are the same.
- **Where they are written:** `.env` gets `MODELS_EXTRA=name=/path:name=/path`
  (a `:` in a path is refused, as in `PATH`). `install.sh --models-extra
  name=/path` (repeatable; `--models-extra ''` removes them all) sets it.
- **Mount point:** install makes `<main>/<name>` as an empty folder owned by
  root, mode 755, before the containers start. Docker can't make it
  itself, because `/models` is mounted read-only. When the extra folder
  is removed, install removes the mount point if it is empty.

## Container mounts

`install.sh` writes `compose.folders.yaml` in the host folder (not in git)
and adds it last to `COMPOSE_FILE`. It is generated from the merged
configuration of the files already chosen
(`docker compose config --format json`), so it names only services that
run on this host:

- every service with a `/models` mount (host-api, llama.cpp, vLLM, Maya,
  ComfyUI, sd.cpp, the speech servers, whisper.cpp, Koharu) gets
  `<path>:/models/<name>:ro` for each extra folder;
- `fetch` gets `<path>/lyrica:/models/<name>/lyrica` (read-write) for each,
  as it has `<main>/lyrica:/models/lyrica` today. fetch still sees no model
  file outside a `lyrica/` folder.

Mounts are bind mounts in long syntax with `create_host_path: false`, so a
drive that isn't mounted can't make Docker create an empty folder on the
system disk. A service whose folder is gone then fails to start, and the
host's status names the folder (see "A missing drive").

ComfyUI already looks up every model type in the whole of `/models`
(host/comfyui/extra_model_paths.yaml), and the scanners walk `/models`
recursively, so both see the extra folders with no change. The build
checks that on a real Docker: nested read-only bind mounts under a
read-only bind mount, on Debian 12 and NixOS.

## A missing drive

install writes a marker, `<path>/lyrica/.lyrica-folder` holding the name,
into each extra folder. A folder whose marker is missing or names another
folder is **missing**:

- host-api leaves it out of downloads and free space, and its status says
  `missing: true`;
- fetch refuses to write into it (the same check, inside fetch);
- its models are not listed, as with any file that is gone.

On NixOS the module adds `RequiresMountsFor=` for each extra path to the
Docker service, so the containers wait for drives that boot mounts.

## Status and free space

`GET /host/v1/status` gains `modelsFolders`, in order, main first:

```json
"modelsFolders": [
  { "name": "", "path": "/srv/models", "free": 512110190592, "size": 1000204886016 },
  { "name": "nvme2", "path": "/mnt/nvme2/models", "free": 1800000000000, "size": 2000398934016, "disk": 1 },
  { "name": "archive", "path": "/mnt/hdd/models", "free": 0, "size": 0, "missing": true }
]
```

- `free` and `size` come from `statfs` on the folder inside host-api.
- `disk` is set when two folders share one file system (same `st_dev`):
  they carry the same number, and totals count that disk once.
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
  drive, then restart the host.", and "1 missing" in warn on the dashboard tile.
  Its models show as missing, as any file that is gone.

## Downloads

A download goes into **one** folder, all its files together (a split GGUF,
a vLLM folder and a recipe's parts must be side by side), at
`<name>/lyrica/<source>/...` (main: `lyrica/<source>/...` as today).

- **Default: most free space.** host-api picks the present folder with the
  most free space that fits the download's size. With none big enough, the
  download is refused with `no_space`, naming the largest free space.
- **Folder** (optional): the download and upload requests take
  `folder: "<name>"` (`""` for the main folder). Lyrica's and the
  dashboard's download pages show a **Folder** select only while the host
  has two or more present folders: "Most free space" (the default), then
  each folder as "<name> · <GB> free" (the main folder is "Main"
  everywhere). Upload and Copy to host get the same select.
- On a host with several folders, a download's row says which folder it
  went to ("from Hugging Face · to `nvme2`").
- A starter's **not enough space** pill compares with the largest free
  folder (or the chosen one).
- A resumed download stays in the folder it started in (its path says so).
- Copy to host (copy-recipe-to-host) and uploads use the same choice.

## Delete, scan and other paths

- **Model IDs** stay "a path relative to `/models`". A model in an extra
  folder has `<name>/` in front. host/API.md says so in "Model IDs".
- **Scan** (`POST /host/v1/scan`) needs no change: it walks `/models`.
- **Delete from host** (fetch `remove`): a path is accepted when it starts
  with `lyrica/` or `<name>/lyrica/` for a present extra folder; the same
  no-symlink check runs from that `lyrica/` folder down, and empty folders
  are removed up to it.
- **Root-side paths.** On the host machine, `<main>/<name>/` is only the
  empty mount point: the file is at `<path>/...`. Anything that runs as
  root on a model ID (the planned delete through the updater for files
  Lyrica did not download, see the thread "Speed up model delete and move
  its bar") maps `<name>/rest` to `<path>/rest` first, then applies its
  checks to the real path.
- **Forget** (`POST /host/v1/forget`) works on a client's work in memory,
  not on files: no change.
- `modelsHostPath` (what the UI shows as a file's place on the host
  machine) maps the same way: a part's "shared folder" path shows the
  extra folder's real path.

## Changing the folders

- **Debian:** `host/install.sh --models-extra nvme2=/mnt/nvme2/models`, or
  from Lyrica: **Edit** on the host card, **Models folders** (see the
  mockup). The updater (`update.sh --models`) takes the main folder and the
  extra list together, checks every path as root, rewrites `.env` and
  `compose.folders.yaml`, restarts and rolls back on failure, as a move
  does today. No files move.
- **Edit drawer:** **Models folders** lists Main, then each extra folder:
  its name as mono text (fixed once saved), its path, its free space and
  Remove. **Add folder** opens a new row with Name and Path and the hint
  "This name will start every model ID in the folder and can't be changed
  once saved." A refused
  name's error says the allowed characters.
- **Confirm dialog:** "Change the models folders of <host>?", naming each
  change: "This will add `nvme4` and remove `nvme3`, taking its `12`
  models off every list. The host will pause once running jobs finish,
  then restart. No files will move.",
  Cancel and **Change**. This replaces today's "Move <host> to another
  models folder?" for a new main folder too.
- **State and failure:** the host reads **Changing folders** (blue) while
  the updater works, and "Folder change failed: <why>." after
  a failure, replacing today's **Moving** and "Moving to <folder> failed".
- **NixOS:** `services.lyrica-host.extraModelsDirs`, an attribute set of
  name to path (`{ nvme2 = "/mnt/nvme2/models"; }`), next to `modelsDir`.
  An attribute set, not a list, because each folder's name is part of its
  models' IDs and must stay the same when the list changes. The module
  makes the mount points (`systemd.tmpfiles`), the `lyrica/` folders
  (owned by 10001) and the markers, adds `RequiresMountsFor=`, and passes
  the list to install.sh. Lyrica's Edit shows the folders read-only there,
  with the muted line "Set by services.lyrica-host.modelsDir and
  extraModelsDirs on the host." in view under the list.
- The Blackwell host's hand-made bind mounts keep working (they are plain
  subfolders). To get downloads and free space there, the operator lists
  them in `extraModelsDirs` with the **same names** as the bind-mount
  folders, so the IDs don't change, and removes the bind mounts.

## Moving a model between folders: left out

Moving a model changes its ID (`nvme2/...` to `...`), so every list,
recipe and setting that names it would have to follow, and a cross-drive
move is a copy of up to hundreds of GB. The operator can move files by
hand and press Scan. Build it later only if the operator asks.

## Lyrica Local

Lyrica Local shows a host's model IDs and names, not the models folder or
free space (local/src/host.rs reads no `modelsFolder`). Models in an extra
folder appear with `<name>/` in their ID, as any subfolder does today. No
change in `local/`; the PR body says so.

## Docs to update in the build PR

host/README.md ("The models folder", "Security"), host/API.md (Model IDs,
status, downloads, upload, delete), docs/ux.md (Models row: host card facts
and Edit; dashboard row: facts, Overview tile, download pages),
docs/contracts.md if it lists the status fields, docs/architecture.md if it
names the mounts, docs/guides/host-installation.md and
host-operations.md (through the Operator docs thread), and this brief's
status.

## Tests

- install: `--models-extra` parsing, refused names and paths, the
  generated `compose.folders.yaml` for a CPU-only and an NVIDIA set of
  files (host/test/install.test.ts).
- update.sh: the list checked as root, a folder inside another refused,
  rollback.
- host-api: status with two folders on one disk and a missing one; a
  download placed by most free space and by `folder`; `no_space` naming
  the largest folder.
- fetch: writes into `<name>/lyrica/`, refuses a folder without its
  marker, deletes in an extra folder, refuses `<name>/` outside `lyrica/`.

## Reviews

PR review (host, install, the updater running as root, fetch's write
access). UI review for the Edit drawer, the facts line, the dashboard and
the Folder select. Operator docs thread for the guides.

## Handoff

- Done: this brief.
- Done: mockup v2 (https://claude.ai/artifact/XEjUjh4cGVDzZMTGfYQghq,
  source in the project's shared folder, mockups/models-folders/) with UI
  review's ten corrections applied.
- Next: the operator's approval; then the build (one PR). The delete
  through the root updater (PR #1563's follow-up) must map `<name>/rest`
  to the folder's real path; whichever PR merges second adds it.
- New labels for docs/ux.md's Names in use: Models folders, Add folder,
  Folder, Most free space, Main, Change, Changing folders, the missing
  line.
