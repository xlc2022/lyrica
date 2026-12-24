# Install Lyrica

Lyrica runs as a system service on Linux. You need administrator access
to the server and a browser on the same network. You can use an existing
model endpoint, a cloud provider or a [GPU host](model-hosts.md).

If you already have an account, see [Using Lyrica](conversations.md).
To use a model host directly from a Linux desktop, see
[Lyrica Local](local-client.md).

## Before you start

<a id="what-the-machine-needs"></a>

Allow space for the operating system, two releases, database snapshots
and user files. These are planning estimates. Local model requirements
vary with the model, context length and number of simultaneous requests.

| Workload | Minimum estimate | Recommended |
| --- | --- | --- |
| Server with models elsewhere | 2 vCPUs, 4 GB RAM, 32 GB disk | 4 vCPUs, 8 GB RAM, 64 GB disk |
| Server and local GPU host | 8 cores, 32 GB RAM, 1 TB NVMe, 24 GB NVIDIA GPU | 16 cores, 64 GB RAM, 2 TB NVMe, 48 GB NVIDIA VRAM |

Install on a VM or physical server. For a Debian or Ubuntu container,
complete the [Proxmox LXC configuration](install-debian.md#proxmox-lxc)
first. The sandbox needs user namespaces, FUSE and access to `/dev/net/tun`.

## Install

### On NixOS

Enable `services.lyrica` in your system flake and rebuild. The module
includes Node.js and the sandbox utilities. The flake supports
`x86_64-linux` and `aarch64-linux` (64-bit ARM).

[Install on NixOS](install-nixos.md) covers an existing flake, a new
UEFI installation, module options and host checks.

### On Debian or Ubuntu

Use an amd64 or arm64 system with systemd. The installer builds a release
from a clean Git checkout. It creates service accounts, installs system
packages and starts `lyricad`. Install Node.js 24 first.

[Install on Debian or Ubuntu](install-debian.md) includes package
requirements, commands and the optional local search engine.

## First run

### Note the addresses and the fingerprint

On Debian and Ubuntu the installer prints the setup address, code and
certificate fingerprint. On NixOS, or to display them again, run this on
the server as root.

```sh
lyrica admin setup-code
```

```text
Setup code: XXXX-XXXX
Open:       https://<address>:7340
Certificate fingerprint (SHA-256), to compare with the browser's warning:
  <fingerprint>
```

Use the current code. Restarting the service before setup finishes
generates a new one. Keep it private until you have created the
administrator account.

<a id="set-her-up-in-the-browser"></a>

### Set up Lyrica in the browser

1. Open a printed HTTPS address. Compare the certificate's SHA-256
   fingerprint in the browser with the value in the terminal. **Stop if
   they differ.**
2. Enter the setup code and choose a passphrase for `self.db`. Save the
   passphrase in a secure location. **Start unlocked** lets the server
   [store a sealed copy](server-administration.md#save-the-passphrase)
   on supported systems.
3. Choose the displayed agent name. This leaves the persona unchanged.
4. Enter the first administrator's login, password, display name and
   pronouns. Select **Create**. The server creates the databases and
   signs you in.
5. To connect to a tailnet, enter an auth key and hostname. You can skip
   this step and [configure access later](server-access.md).
6. Add models, or skip this step:
   - **Model host**: enter the name, the addresses and the pairing code
     from the host's dashboard. Select **Pair**. Compare the fingerprint
     with the dashboard.
   - **Local endpoint** or **Cloud endpoint**: enter a name, the
     OpenAI-compatible URL and the API key, if the server needs one.
     Select **Add**.

   Setup selects the first chat model of each one. The first local
   model answers General and Private threads. A cloud model answers
   General threads. A later local model answers only threads that have
   no model yet.

   If no conversation model appears, the endpoint is already saved.
   Make a chat model available on the server, then select **Read its
   models** beside the endpoint. You can also choose a model later
   under **Models → Tasks**. Select **Add another** to add more
   endpoints, then **Continue**.
7. Review the addresses and startup settings. Select **Start a chat**.

If the code fails, check the current code in the terminal. Repeated
incorrect attempts increase the delay between retries.

### Set up Lyrica in a terminal

Alternatively, run `lyrica admin init` from an interactive terminal on
the server. For SSH, allocate a terminal with `ssh -t`. The command
prompts for the passphrase, agent name and administrator credentials.
It reads secrets at hidden prompts.

Restart the service with `systemctl restart lyricad`. Unlock the server
in a browser, then configure models and any tailnet connection.

<a id="unlock-her"></a>

### Unlock Lyrica

After a restart, enter the server passphrase on the unlock page unless
**Start unlocked** is enabled. Then sign in with your account password.
These credentials serve different purposes. The passphrase opens the
server database. Your password opens your account.

After three failed unlock attempts the delay doubles with each failure,
up to 15 minutes. For scripts, `POST /api/unlock` requires a matching
`Origin` header. A missing or incorrect origin returns `403`. A pending
delay returns `429` with `Retry-After`.

<a id="give-her-models"></a>

## Add models

If you skipped model setup, open **Models → Hosts and endpoints**.
Choose **Add endpoint** for a provider or an OpenAI-compatible server.
Choose **Add model host** for a [paired GPU machine](model-hosts.md#pair-it-with-lyrica).

Under **Models → Tasks**, choose a **Conversation** model for the
column you intend to use. Private threads require a local model.
See [Model configuration](model-setup.md) for credentials, presets,
dictation and image models.

## Send a test message

Select **New thread** and choose **General** or **Private**. Send a
short message. If the reply does not start, check the endpoint status
and the model list for that thread type. See [Using Lyrica](conversations.md)
for projects, permissions and memory.

<a id="check-the-deploy"></a>

## Check the installation

Run the checks **after unlocking**. On NixOS, run
[the host check](install-nixos.md#checks-of-check-hostsh).
On Debian or Ubuntu, [check the sandbox](install-debian.md#verify-the-sandbox).
**Administration → Status** reports a failed network self-test. See
[Verify the installation](verify-installation.md) for troubleshooting.

<a id="save-the-passphrase"></a>
<a id="reach-her-from-other-machines"></a>
<a id="reach-lyrica-from-other-machines"></a>
<a id="give-her-folders-and-a-network"></a>
<a id="folders"></a>
<a id="give-her-web-search"></a>
<a id="send-her-browsing-through-mullvad"></a>
<a id="route-browsing-through-mullvad"></a>
<a id="give-her-nix-and-nixos-lookups"></a>
<a id="give-her-ebay"></a>
<a id="give-her-repositories"></a>
<a id="connect-git-repositories"></a>
<a id="git-accounts"></a>
<a id="give-her-claude-on-your-claude-plan"></a>
<a id="give-her-another-computer"></a>
<a id="connect-another-computer-over-ssh"></a>
<a id="give-her-a-proxmox-node"></a>
<a id="connect-a-proxmox-node"></a>
<a id="image-models"></a>

## Configuration and maintenance

| Task | Guide |
| --- | --- |
| Manage accounts, save the passphrase, update or restore the server | [Server administration](server-administration.md) |
| Set up HTTPS, Tailscale or phone notifications | [Remote access](server-access.md) |
| Enable image generation or connect a Claude plan | [Image models](model-setup.md#image-models) · [Claude plans](model-setup.md#use-claude-on-your-claude-plan) |
| Grant folders, configure internet access or enable a VPN | [Thread access](thread-access.md) · [Mullvad](thread-access.md#route-browsing-through-mullvad) |
| Connect a repository and set up webhooks | [Git repositories](git-repositories.md) |
| Run commands on another computer | [SSH](remote-machines.md) · [Proxmox](remote-machines.md#connect-a-proxmox-node) |

[All guides](README.md)
