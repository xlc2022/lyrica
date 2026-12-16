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
2. Choose a passphrase of at least 12 characters. You need it each time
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

## Files

**Import deletes the originals by default.** Copy files into the app's
directory, open **Files → Import…** and select the files to encrypt.
Clear **Delete originals** to keep the unencrypted files. To save an
unencrypted copy later, open the file's **⋯** menu and choose **Export…**.

Under **Settings → Run approval**, choose **Ask** to review each shell
command before it runs. **Allow** lets commands run without a prompt.
Commands work on a temporary copy of the files, have no network access
and can run for up to 120 seconds. New and changed files go back into
the encrypted store.

## Host data

When you delete a chat, lock the app or quit, the app tells each host to
forget its work. The host then erases the prompt slots of the llama.cpp
models that served the app, and deletes its Headless Koharu scans. The
models stay loaded. Copies in the RAM prompt cache of llama.cpp stay
until newer prompts replace them, and the prefix cache of a vLLM model
stays. Run **Update…** on each host to get this function.

A successful response to [the cleanup request](../../host/API.md#forget)
means the host accepted it. It cannot confirm that all copies of the
text have left memory. The pairing record and usage counts remain.
An offline or older host may keep cached data. See
[what a host keeps](../../local/README.md#what-a-host-keeps).

To disconnect a host, open **Settings → Hosts → ⋯ → Unpair…** or
[revoke the pairing](host-operations.md#revoke-and-unpair) on its dashboard.

## Update the app

Quit the app, update the repository, then repeat the
[build and copy steps](#build-the-app). Replace only the binary. Keep
the `.lyrica-local/` directory in place.
