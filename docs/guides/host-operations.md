# Model host administration

Use the [dashboard](model-hosts.md#the-dashboard) for a single host or
**Models → Hosts and endpoints** in Lyrica for paired hosts. Only an
administrator can manage a shared host.

[Pause](#pause) · [Logs](#logs) · [Update](#upgrade) ·
[Move model files](#move-to-another-models-folder) ·
[Unpair](#revoke-and-unpair) · [Uninstall](#uninstall)

## More than one host

[Pair](model-hosts.md#pair-it-with-lyrica) each host with a unique
name. In **Models → Tasks**, list copies of the same model in order of
preference. With fallback enabled, Lyrica can skip a host that is off,
paused, restarting or busy in under 30 seconds.

**Clean up** matches models on different endpoints by name. You can use one saved
Hub token for downloads on all hosts.

### Sharing a host

A personal host is visible only to the account that added it. A shared
host is available to all users on one Lyrica server. Each server
maintains its own model lists, users and sharing settings.

To connect several servers to one host, generate a new pairing code
for each server. Only the dashboard can issue codes or revoke pairings.

**Every paired server can change settings, delete downloads, pause the
host and update it.** They share GPUs, a queue and usage totals. They
keep separate conversations. Keep the servers on the same release.
An update installs the release of the server that requests it.

## Operating a host

### Pause

Choose **Pause** on the dashboard to free the GPUs for another task.
The host stops accepting work, finishes the current job, unloads
models, stops vLLM and ComfyUI and restarts the speech server if it
used a GPU. For automation, use `…/hosts/<endpoint id>/pause`.

A pause applies to all clients and survives a restart. Lyrica can try
the next model in a task list during the pause. **Resume** loads the
pinned models again.

### Logs

Run `docker compose logs host-api` from the active `host/` directory.
The event log contains IDs and counts. It omits prompts and pairing
codes. The model server containers have Docker logging disabled.

On an NVIDIA machine, list GPU processes with
`nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv`.

**A llama.cpp server that stops during a load.** The error is "exited with
code 1". `host-api` logs `load died`. The log has two values for each
GPU of the server. The first is the memory in use after the server was
gone. The second is the memory that the plan gave to the server there.

If memory is in use that no loaded model of the host (Models, on the
dashboard) accounts for, a different process holds it. An example is a
server that the llama.cpp router lost. `docker restart
lyrica-host-llamacpp-1` releases the memory.

### Upgrade

In **Models → Hosts and endpoints**, open the host's **⋯** menu and
choose **Update…**. For a shared host, sign in as an administrator.
Confirm the update to install the release or merge running on the
Lyrica server.

If **Update…** is disabled, check that the Lyrica server runs a release
from **Administration → Updates**, the host has its updater installed
and the versions differ. The tooltip identifies the missing condition.

From a terminal on the host, use `sudo lyrica-host-update --tag update/<name>`
or `sudo lyrica-host-update --commit <full-commit-on-main>`. An untagged
merge appears as `main-<commit>`.

The card shows **Fetching**, **Draining** and **Building**. The host
finishes active jobs, pauses and installs the release under
`/opt/lyrica-host/<commit>`. If `host-api` fails to report the new
commit within five minutes, the card shows **Rolling back** and the
updater restores the previous release. A previously paused host stays
paused.

If a crash or a restart of the machine stops an update, the updater runs
again at the next start. The card then shows the update as failed. The
host resumes, unless it was paused before the update. Start the update
again.

**The updater itself.** Update… does not change the updater or its units.
When a release changes them, run `git pull && host/install.sh` once from
the checkout. On NixOS, rebuild the system.

An NVIDIA host downloads the ComfyUI and Kokoro images. An AMD host builds
ComfyUI, and a host without NVIDIA builds Kokoro. During a ComfyUI build,
the updater retries a custom node download if it stays below 10 KB/s for
two minutes. The build fails after three unsuccessful attempts.

### Active release and checkout

After the first update, read `/var/lib/lyrica-host-update/current` for
the active directory. Run `sudo ./install.sh` there to change
settings. Each update copies the settings in
`/opt/lyrica-host/<commit>/host/.env` to the new release and keeps
the last release for rollback.

**Running the installer from your original checkout reinstalls that
checkout's commit and configuration.** To do this deliberately, update
the checkout and copy any changes to `.env`, including a new models
directory. The latest commit on `main` may be ahead of the release.

Both methods preserve pairing keys in the `data` volume. The installer
removes unused images belonging to the stack. Docker's build cache and
other applications' images stay in place. A rollback rebuilds or pulls
the images it needs.

### Install or uninstall an engine

An engine is a server that runs one kind of model
([the list](host-installation.md#choose-the-engines)). On a host that you
installed before 2026-12-25, run `install.sh` by hand one time first. On
NixOS, rebuild with the new release, then run it.

**When you uninstall an engine, its models stop until you install it again.**
Their files and settings stay.

1. In Lyrica, open Models → Hosts and endpoints and select **N engines** on
   the card of the host. Or open **Engines** on the dashboard of the host.
2. Select **Install…** or **Uninstall…** and confirm.
3. Wait. The host continues to serve while an engine downloads. Then it
   completes the jobs that run, pauses, and starts again.
4. Make sure that the engine is below **Installed**.

You can also start from a model. A model whose engine is not there shows
"needs vLLM" and **Install vLLM…**. On the download pages, a starter that
needs an engine has the button **Install engine and download…**. It installs
the two.

If the download fails or the disk is too full, nothing changes and the card
shows the cause. If the host does not start with the new engine, it goes back
to the engines before. If a power loss stops the change, select the same
**Install…** or **Uninstall…** again.

**From the command line:** `sudo lyrica-host-update --engines comfyui,kokoro`
with the full list. If `services.lyrica-host.engines` is set on NixOS, change
it there.

### Move to another models folder

Use one of these procedures:

- In Lyrica, select **Edit** on the card of the host in Models → Hosts and
  endpoints. Change the **Models folders** list and select **Change** in
  the dialog. On NixOS this list is read-only.
- On the host, run `sudo lyrica-host-update --models <folder>`.
- On any host, run `host/install.sh --models <folder>`. Add
  `--models-extra` for [extra folders](host-installation.md#extra-models-folders).

The updater pauses the host, and jobs that run are completed first. It
installs the same commit again with the new folder. If `host-api` does not
answer on the new folder in less than 5 minutes, the updater goes back to
the old folder. No files move. Models that are not in the new folder go out
of the lists.

**Refused folders.** The updater refuses these folders:

- a folder that is not there
- a system folder (all of `/var/lib` included), or a folder that holds one,
  such as `/nix` or `/var`
- `/home`, `/srv`, `/opt`, `/mnt` or `/media` itself
- a folder that contains the files of the host itself
- a folder that a different user can change

For the last rule, the folder and each folder above it must belong to root
or to the owner of the current folder. The group and others must have no
write permission. A sticky folder such as `/tmp` above it is permitted.
A `lyrica/` subfolder must be a folder, not a link and not a file.

**NixOS.** Also set the `modelsDir` of the module to the new folder at the
next rebuild. The module only creates the folder, thus nothing fails
before that.

The details are in
[host/README.md](../../host/README.md#the-models-folder).

### Hosts installed before the updater

From the original checkout, run `git pull && host/install.sh` once.
For a private repository, add the printed deploy key. This installs
the updater and refreshes `host-api` so the dashboard link, vision
projector and MTP file detection work. The updated host also waits for
memory to become available before loading another model.

### On NixOS

Use [Update…](#upgrade) for the host stack. To upgrade the updater
itself, rebuild the NixOS configuration. You can still use
`git pull && host/install.sh` from a checkout.

### Restarting host-api alone

A second run of `install.sh` can restart `host-api` and keep llama.cpp in
operation. When `host-api` starts, it unloads the models that llama.cpp
still holds. Then it loads the pinned models again.

If llama.cpp did not answer at that time, the host can refuse a model as
too large. `docker restart lyrica-host-llamacpp-1` corrects this.

The host loads a llama.cpp model only after llama.cpp measures it. If the
measurement fails, the host refuses the load (`not_measured`). If the host
refuses every model, run `docker restart lyrica-host-llamacpp-1`.

The host shows load progress from the reads of the disk in
`/proc/diskstats`. On btrfs, ZFS and other file systems whose device is
not in that file, the host shows no load progress and logs
`no load progress`. Such a load must finish in 10 minutes.

### After a firewall reload

After a firewall reload that flushes `INPUT`, run `sudo systemctl restart
lyrica-host-egress`. When you are not sure about the network layout, run
`host/test/stack/network.sh`. It checks the layout on the stack that runs.

**After `docker compose down`, start the stack with `install.sh`.** Do not
use `docker compose up`. Docker makes new bridges for the networks, and only
`install.sh` adds the firewall rules for them.

### Revoke and unpair

- To block a client from the host, open **Lyrica servers** on the
  dashboard and revoke the pairing. The client must pair again before
  it can use the host.
- In Lyrica, remove the endpoint under **Models → Hosts and endpoints**.
  If another endpoint on this server uses the same host, the pairing
  stays in place.
- In [Lyrica Local](local-client.md#host-data), open
  **Settings → Hosts → ⋯ → Unpair…**.

If the host was offline when you disconnected it, check its list of
paired clients when it comes back online. Revoke any remaining entry.

### Deleting a file

To remove a downloaded model, [delete it from the library](model-hosts.md#delete-a-model).
For automation, use [the file deletion API](../../host/API.md#the-download-record-and-deleting).
The host checks each file's recorded size and checksum.

### Tear down

**Removing the volumes deletes the host key.** Pair each server again
if you bring the stack back. To keep the host identity during a routine
upgrade, use [Update](#upgrade).

1. Run `docker compose down -v` in `host/`. This removes the stack and its
   volumes. The volumes include the key of the host, thus a new pairing is
   necessary later.
2. Run `sudo systemctl disable --now lyrica-host-egress
   lyrica-host-lan.timer`.
3. Run `sudo host/egress.sh remove`. This removes the rules.

The models folder stays. The updater, its key and its folders also stay.
To bring the stack back, run `host/install.sh`.
`host/install.sh --uninstall` ([Uninstall](#uninstall)) removes all items.

## Uninstall

1. In Lyrica, remove the host in Models, Hosts and endpoints.
2. On the host machine, run this command from the checkout:

   ```sh
   host/install.sh --uninstall
   ```

The script tells you what it removes and asks for your approval. It removes
these items:

- **The stack.** The containers, the volumes and the network of the stack,
  with the key of the host. Thus each paired Lyrica loses the host.
- **The images.** The script removes the images of the stack by ID or name,
  without `--force`. An image that a different container uses stays. The
  script does no prune. Thus the images of other programs and the build
  cache of Docker stay. On a shared machine, do not remove the build cache.
- **System files.** The egress rules, `/usr/local/sbin/lyrica-host-update`,
  `/etc/lyrica-host` (with a deploy key, if one was made),
  `/var/lib/lyrica-host-update` and the release trees in
  `/opt/lyrica-host`.
- **Units.** On Debian or Ubuntu, the egress units and the updater units.
  On NixOS, the module owns the units and the updater.

**Downloads.** The script asks before it deletes the `lyrica/` downloads in
the models folder. Your own model files adjacent to them stay.
`--delete-downloads` deletes the downloads and does not ask. `--yes` skips
the questions and keeps the downloads.

**After the script.**

- On NixOS, also remove `services.lyrica-host` (with `gpuUnlock` or
  `cmpUnlock`) from the configuration and rebuild.
- On Debian or Ubuntu, gpu-unlock stays until `host/gpu-unlock.sh --remove`
  and a restart of the machine. The CMP unlock stays until
  `host/cmp-unlock.sh --remove` and a restart.
- The checkout stays. Delete it when you no longer need it.
- If you added a deploy key, also remove it from the repository on GitHub.

## Use a model from your own programs

Your own programs can use one model on the host through the OpenAI API.

1. Run Update… on the host. The update installs the new port and the
   Tailscale settings.
2. Open **API access** on the dashboard, at the machine or with the
   password.
3. Select the **Model** and select **Turn on**.
4. Copy the key. The dashboard shows it only one time.

A person who has the key can use that model. Thus keep the key as
carefully as the password. **Regenerate key…** makes a new key, and **Turn
off…** stops the access.

Point the program to one of the **Address** lines of the section:

- **LAN:** `https://<LAN address>:7237/v1`. Port 7237 answers only while
  API access is on. Download the certificate of the host below
  **Certificate** and make the client trust it: `curl --cacert`,
  `SSL_CERT_FILE` for the OpenAI SDK of Python, `NODE_EXTRA_CA_CERTS` for
  Node.
- **Tailscale:** `https://NAME.<tailnet>.ts.net/v1`. This uses the
  certificate of Tailscale, thus you install nothing.

These rules apply:

- The served model stays loaded. The host refuses Unload while the model is
  served. To serve a different model, first turn API access off.
- The requests of your programs do not share the prompt cache with the
  chats of Lyrica, unless you select **Share prompt cache**.
- You can select a vLLM model, a Maya model, a Strata model or an
  embedding model only with **Share prompt cache** selected.

The details are in [host/README.md](../../host/README.md#api-access) and
[host/API.md](../../host/API.md#api-access).

## Verify a host

Check installation and pairing first. Run the remaining checks only for
the hardware and features you use.

1. **Install.** `host/install.sh` stops with the dashboard address and the
   fingerprint, and its own egress check passed. Then run
   `host/test/stack/network.sh`.
2. **Dashboard.** Set the dashboard password and open the dashboard from a
   different machine.
3. **Pairing.** Pair from Lyrica with Add model host. The fingerprints
   agree. The dashboard lists the server.
4. **A GGUF model.** Put a GGUF in the models folder and select Scan. Put
   the model in the local chat list and chat with it from a private thread.
   Check the context length, that the model unloads when idle, and the VRAM
   that the host measured after its first load.
5. **Speech.** Download the Kokoro and Whisper starters and pin them. Then
   dictate and use Read aloud in a thread.
6. **A vLLM model.** Use a safetensors folder with a memory share. The host
   must refuse a context that is too long for the share when you save it.
7. **Pause.** Pause the host while a different program uses the GPU.
   `nvidia-smi` shows no process of the host. Then Resume loads the pinned
   models again.
8. **Downloads.** Download a gated repository with a token, and one file
   from a link.
9. **Images.** Install the Z-Image Turbo starter recipe (Image models,
   **Download image model**, which opens on Starter recipes). Missing parts
   download after you confirm. Make an image, edit it and upscale it. Then
   install Krea 2 Turbo and make an image adjacent to a chat model that is
   not pinned. The chat model unloads first and loads again on the next
   chat. Edit an image with Qwen-Image 2.1 Turbo, then do a masked edit.
   Only the masked part must change. Templates that no real job used yet
   can need corrections to node names or input names in `host/workflows/`.
10. **Recall.** Download the Qwen3 Embedding 0.6B starter. Put it in the
    Embeddings row of Models, Tasks for the two columns. In a thread, ask
    about a subject that an earlier conversation gave in different words.
    Recall must find it. As an option, add a Qwen3 Reranker starter to the
    Reranking row. Make sure that Status, Memory shows "reranked by" that
    model.
11. **gpu-unlock.** This item is optional, for a GeForce RTX 20, 30 or 40
    card. Turn on gpu-unlock
    ([Full-rate tensor math](host-gpus.md#full-rate-tensor-math)) and restart the
    machine. Make sure that the kernel log shows `unlocked`. Measure the
    time of the same prompt and the same image before and after. Make sure
    that the unlock stays after a suspend and resume.
