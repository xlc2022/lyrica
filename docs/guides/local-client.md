# Lyrica Local for Linux

Lyrica Local connects a Linux desktop directly to one or more
[model hosts](model-hosts.md). Use it to chat, work on files, create or
edit images and translate text in images with Headless Koharu.

Chats and files stay in an encrypted store beside the program. The host
receives the content needed to run each model. Lyrica Local works
without a Lyrica server, cloud accounts or a web browser. It has no
cross-chat memory or internet browsing tools.

## Requirements

- Linux 6.7 or later with Landlock support.
- A Wayland or X11 desktop with EGL or GL. See the
  [runtime libraries](../../local/README.md#build-and-run).
- A model host reachable on the LAN or tailnet on port 7236.
- Stable Rust, a C and C++ compiler and CMake to build the app.

The **Run** tool also needs unprivileged user namespaces. If the system
blocks them, as on some Ubuntu installations, **Settings** explains why
the tool is unavailable. Chat and file editing still work.

## Build the app

From the directory containing your clone of the Lyrica repository, run
these commands as your desktop user.

```sh
cd lyrica/local
cargo build --release
mkdir -p ~/lyrica-local
cp target/release/lyrica-local ~/lyrica-local/
```

Use a dedicated, writable directory. The app creates
`.lyrica-local/` there. Files you place alongside the program are
available for import.

### On NixOS

Import `nixosModules.local-client` from the Lyrica flake on a desktop
without `lyricad`. If you already import `nixosModules.default`, the
option is available. Add this setting and rebuild the system.

```nix
services.lyrica.localClient.enable = true;
```

This enables `programs.nix-ld` and supplies the runtime libraries. Keep
the binary in a writable directory outside `/nix/store`.

## First start

1. Run `~/lyrica-local/lyrica-local`.
2. Choose a passphrase and type it again under **Repeat**. You need it each time
   you start the app. **Losing the passphrase means losing access to
   your chats and files.**
3. On the [host dashboard](model-hosts.md#the-dashboard), select
   **Pair with Lyrica** and note the code.
4. In the app, open **Settings → Hosts → Pair host…**. Enter the host
   address and the code.
5. Under **Models**, select a model for each task. Select a chat model
   and send a short message to check the connection.

If the app cannot confine itself with Landlock, it stops at startup.
The `--no-landlock` option disables this protection. With confinement
disabled, the window displays a warning.

If a host’s key changes, check the host address and get a fresh code
from its dashboard. Choose **Settings → Hosts → ⋯ → Pair again…**.
Check the new fingerprint against the dashboard. Existing chats and
tasks keep their model choices on that host. If a model is no longer
available, select another one in the chat header or **Settings → Models**.

## Change refusal ablation

On a [Maya model](host-library.md#set-up-a-maya-model) with a refusal
direction, ablation reduces how often the model refuses a request. It
starts on and can change answer quality.

- In **Settings → Models**, select the model for **Conversation**.
  Change **Refusal ablation by default** to set your preference for
  that copy in Lyrica Local.
- For one chat, open **Chat actions → Thread settings** and change
  **Refusal ablation**. Choose **Restore defaults** to follow the
  model's default again.

The next message uses the new setting. For vision and drafting, use
the host dashboard. Those settings apply to everyone using the model.

## Change a chat's LoRA strengths

The host dashboard sets which LoRA adapters a chat model loads. To change
their strength for one chat:

1. Open **Chat actions → Thread settings**.
2. Under **LoRAs**, type a strength from 0 to 2 for an adapter and press
   Enter. 0 turns the adapter off for this chat. An empty field uses the
   model's strength.

The next message uses the new strengths. Chats with different strengths
on one model take turns, and each reads its prompt again. **Restore
defaults** clears this chat's strengths and its refusal ablation.

## Read answers aloud

1. In **Settings → Models**, select a voice model for **Read aloud**.
2. Optional: select a **Voice** for each language and type a **Speed**
   from 0.25 to 4.
3. Hover over an answer and choose the speaker icon (**Read aloud**).
   Choose it again (**Stop reading**) to stop.

The sound plays on the desktop's sound server (PulseAudio or PipeWire).

## Change the negative prompt for one image

In **Images**, select a recipe through the image tier or choose an image
to edit. Open **Negative prompt** to see what the recipe avoids. Select
**Override for this image** and enter different text or empty the field.
The override ends when you start the job or switch recipes. The host's
saved settings stay the same. You can also ask for a one-time override
in chat.

## Upscale an image

In **Settings → Models**, select a recipe for **Image upscaling**. Then
ask in a chat for an image in the store to be upscaled. The result is
saved in `images/`.

Videos and Dictation are only in the web interface.

## Files

**Import deletes the originals by default.** Copy files into the app's
directory, open **Files → Import…** and select the files to encrypt.
A file whose name is taken in the store is added as `name-2`.
Clear **Delete originals** to keep the unencrypted files. To save an
unencrypted copy later, open the file's **⋯** menu and choose **Export…**.

Under **Settings → Run approval**, choose **Ask** to review each shell
command before it runs. **Allow** lets commands run without a prompt.
Commands work on a temporary copy of the files, have no network access
and can run for up to 120 seconds. New and changed files go back into
the encrypted store.

Commands need unprivileged user namespaces and Landlock, also with
`--no-landlock`. If the system blocks or lacks them, the app turns
commands off. The default AppArmor rules of Ubuntu block the namespaces.

## Host data

**Deleting a chat can leave text in the host's memory.** Deleting a
chat, locking Lyrica Local or quitting sends a cleanup request to each
paired host. The request covers work from this client since its previous
request, including other chats. Models stay loaded. When you choose
a Maya or Strata model, or a vLLM model on a host that is not updated, the chat
header and **Settings → Models** show a reminder.

| Service | What happens on a compatible host |
| --- | --- |
| llama.cpp | The host asks to clear every prompt slot of each model the client used. Busy slots clear after the current request finishes. Copies in the RAM prompt cache can remain until new prompts replace them or the model unloads. |
| vLLM | The host asks to clear all prompts of each chat model the client used, in GPU memory and in system RAM. A busy model clears at the first moment when no request is running. |
| Maya | The host cannot clear the prefix cache on request. It can retain chat text until the model unloads. |
| Strata | The host cannot clear the last conversation on request. It stays until another conversation replaces it or the model unloads. |
| Headless Koharu | The host asks the translation server to discard this client's scans. |

The host keeps usage totals and the pairing record. Offline or older
hosts may miss the request. [Update each host](host-operations.md#upgrade)
to enable cleanup. A host that is off, or a computer that loses power,
gets no cleanup request.

**Copy puts text on the desktop's clipboard.** Lock does not clear the
clipboard. A successful [API response](../../host/API.md#forget)
acknowledges the request before cleanup finishes. Administrators can check
the [host log](host-operations.md#logs) for failed erasures.

To disconnect a host, open **Settings → Hosts → ⋯ → Unpair…** or
[revoke the pairing](host-operations.md#revoke-and-unpair) on its dashboard.

## Update the app

Quit the app, update the repository, then repeat the
[build and copy steps](#build-the-app). Replace only the binary. Keep
the `.lyrica-local/` directory in place.
