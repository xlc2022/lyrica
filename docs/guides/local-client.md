# Lyrica Local: a desktop app for your model hosts

Lyrica Local is a desktop app for Linux. It connects directly to your
model hosts. It does not use `lyricad`. Use it for these tasks:

- several chats
- simple coding tasks on the files in its store
- images: create and edit
- image text translation (Headless Koharu)

Lyrica Local has no memory system, no internet access and no browser
engine. It uses no cloud service. It keeps all of its data in the folder
that holds the binary, and it seals that data with your passphrase.

The reference is [local/README.md](../../local/README.md).

## Requirements

- Linux 6.7 or later. The app uses Landlock to stay in its folder. On an
  older kernel, the app stops and tells you. `--no-landlock` starts it
  without this confinement, and the window then shows a warning.
- A Wayland or X11 desktop with EGL or GL.
- For commands (the `run` tool): unprivileged user namespaces. Ubuntu
  blocks them by default (AppArmor). Then the model does not get `run`,
  and Settings tells you why.
- A model host that the desktop can reach on port 7236, on the LAN or on
  the tailnet ([model-hosts.md](model-hosts.md)).

## Build the app

You need Rust (stable), a C and C++ compiler and CMake.

```sh
cd lyrica/local
cargo build --release
mkdir -p ~/lyrica-local
cp target/release/lyrica-local ~/lyrica-local/
```

Give the binary a folder of its own. The app writes its sealed store
(`.lyrica-local/`) into that folder.

## On NixOS

NixOS has no standard program loader. Thus set this option and rebuild:

```nix
services.lyrica.localClient.enable = true;
```

- On a server that runs `lyricad`, the option is part of
  `nixosModules.default`.
- On a desktop without `lyricad`, import `nixosModules.local-client` from
  the flake.
- The option turns on `programs.nix-ld` with only the libraries that the
  app needs. Then the binary runs from any folder.
- There is no Nix package. A folder in `/nix/store` is read-only, and the
  app must write in its folder.

## First start

1. Start the binary: `~/lyrica-local/lyrica-local`.
2. Type a passphrase of 12 characters or more. The app makes the store.
   Each later start asks for the passphrase again. Keep it safe: without
   it, nobody can open the store.
3. On the dashboard of the model host, select **Pair with Lyrica**. Write
   down the code.
4. In the app, go to **Settings → Hosts → Pair host…**. Type the address
   of the host and the code.
5. In **Models**, select a model for each task.

The app pairs as one more client of the host, in the same way as `lyricad`
([host/PAIRING.md](../../host/PAIRING.md)). The host shows it in its list
of paired servers. To remove it, unpair it in the app or revoke it on the
dashboard of the host ([Revoke and
unpair](model-hosts.md#revoke-and-unpair)).

When you delete a chat, lock the app or quit, the app tells each host to
forget its work. The host then erases the prompt slots of the llama.cpp
models that served the app, and deletes its Headless Koharu scans. The
models stay loaded. Copies in the RAM prompt cache of llama.cpp stay
until newer prompts replace them, and the prefix cache of a vLLM model
stays. Run **Update…** on each host to get this function.

## Files

- **Import…** seals the plain files that you put into the folder of the
  app. By default, it then deletes the plain files.
- **Export…** writes a plain copy beside the binary.
- **Run approval** (Ask or Allow) in Settings sets whether each command
  waits for your click. A command runs without network access, on a copy
  of its files, for a maximum of 120 seconds.

## Update the app

Pull the repository, build again and copy the new binary over the old
binary. The store stays in `.lyrica-local/`.
