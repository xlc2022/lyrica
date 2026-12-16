# Verify a new installation

[Create the administrator account](getting-started.md#first-run) and
unlock the server. Use a test thread and files you can discard.

## Check the server

On NixOS, run [the host check](install-nixos.md#verify-the-installation).
On Debian or Ubuntu, [check the sandbox](install-debian.md#verify-the-sandbox).
For a container, also check the [Proxmox LXC configuration](install-debian.md#proxmox-lxc).

Run these commands on the server as root.

```sh
systemctl status lyricad
journalctl -u lyricad -b --no-pager -n 50
```

The service should be active. In **Administration → Status**, check for
a network warning. If the sandbox self-test fails, commands lose network
access until the problem is fixed.

| Symptom | Check |
| --- | --- |
| The installer stops during a build | Check the Node.js version and the last lines of the release or Caddy build log. If a checksum differs, verify the download before retrying. |
| The browser shows a different certificate fingerprint | Stop before entering the code. Check the address and run `lyrica admin setup-code` on the server again. |
| A sandbox cannot start | Run the [namespace and network tests](../workspace.md#host-requirements) as the `lyrica` user. On Ubuntu, check the kernel log for AppArmor denials. Review the affected program's profile before changing system-wide policy. |
| A thread cannot open an uploaded file | Check that FUSE and gocryptfs are available and that the service reports `NoNewPrivs: 0`. |
| The server's Tailscale device is offline | Check `systemctl status lyrica-tailscaled` and the device status in **Administration → Tailnet**. |

## Test a conversation

1. [Send a message](getting-started.md#send-a-test-message). Wait for a reply.
2. Attach a small text file with a distinctive sentence. Ask the agent
   to read it. Compare the reply with the file.
3. [Grant a test directory](thread-access.md#folders) and ask the agent to
   list it from a shell. Check that the files match.
4. If the thread needs internet access, enable **Internet** and ask the
   agent to fetch an address you control.

## Check optional services

| Service | Expected result |
| --- | --- |
| [Built-in Caddy](server-access.md#built-in-caddy) | Open the configured name in a second browser. The browser accepts the certificate and displays the sign-in or unlock page. |
| [Git](git-repositories.md) | A repository selected for a thread appears under `/workspace/repos`. With internet access and a GitHub account, `gh pr list` lists pull requests there. |
| [SearXNG](searxng.md) | **Administration → Web search** reports **Reachable**. A search in a thread returns results. |
| [Claude plan](model-setup.md#use-claude-on-your-claude-plan) | Sign in, select a plan model for a test thread and send a message. The reply names the selected model. |
| [ChatGPT Images](model-setup.md#image-models) | Sign in to the plan endpoint and **Settings → Codex**. Put ChatGPT Images first for the image task and request an image. |

A service restart interrupts active sessions. During a maintenance
window, restart `lyricad` and verify that it starts locked unless you
[saved the passphrase](server-administration.md#save-the-passphrase).
Test [updates](server-administration.md#updates) and
[rollback](server-administration.md#rollback) on a spare installation
before relying on them for recovery.
