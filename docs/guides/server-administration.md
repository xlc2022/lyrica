# Lyrica server administration

Use the account menu at the bottom of the sidebar to open
**Administration**. For terminal access, run `lyrica admin` on the
server as root or through sudo. The launcher runs the command under
the `lyrica` service account. It uses `/var/lib/lyrica` even if you
start it from another directory.

[Accounts](#accounts-and-encryption) · [Service logs](#logs) ·
[Updates](#updates) · [Rollback](#rollback) ·
[Migration](#move-to-a-new-server) · [Uninstall](#uninstall)

## Accounts and encryption

### Save the passphrase

A server can start unattended if systemd can seal the database
passphrase. Keep a separate copy of the passphrase for recovery.

1. Open **Administration → Start unlocked**.
2. Enter the server passphrase and select **Save**.

At startup, `lyricad` uses `systemd-creds decrypt --user` to unseal
the credential in `/var/lib/lyrica/credentials/`. If this fails, use the
unlock page. A disabled button indicates why the system cannot save a
credential. Select **Forget** to require a manual unlock after each restart.

On Debian or Ubuntu, check **Administration → Status** before saving the
passphrase. If it reports an older service unit, rerun
[`install.sh`](install-debian.md#install-and-start-the-service) first.
An older unit may fail to start the server if systemd cannot open the
credential. Routine updates leave existing service units in place.

### Change the passphrase

Keep the old passphrase for any existing snapshots of `self.db`.

1. Open **Administration → Start unlocked → Change passphrase…**.
2. Enter the current passphrase, then enter the new one twice.
3. If the server cannot replace a saved credential, it removes the
   saved copy and displays a warning. Save the new passphrase again
   if you want the server to start unlocked.

The service keeps running. Use the new passphrase at the next unlock.

To make the change in a terminal, stop the server first. The command
prompts for both passphrases and reports whether it removed a saved
credential.

```sh
sudo systemctl stop lyricad
sudo lyrica admin passphrase
sudo systemctl start lyricad
```

### Save the data key of a user

Each user can save their data key in **Settings → Unlock and lock**.
This mounts their home workspace at startup and lets sleep run before
they sign in.

### Set the password of a user

Open **Administration → Users**. Choose **Change password…** beside
the account. Enter the new password and confirm with your own password.

The user's data stays intact. All their devices sign out. The user sees
who set the password until they change it in **Settings → Password**.
The server keeps recovery copies of user keys in `self.db`. Anyone with
the server passphrase and access to the database can recover user data.

### Wipe the memory

**A wipe removes every user's General and Private threads, projects,
memories, thread files and Nix stores.** It preserves accounts,
passwords, models, endpoints, settings and the persona. Backups and
update snapshots still contain the old data.

1. Open **Administration → Reset → Wipe memory…**.
2. Leave **Keep universal skills** selected to preserve universal skills;
   project skills go with their projects. Clearing it deletes every skill for
   all accounts.
3. Confirm the scope and enter your password. The server stops active
   work and lists any tasks it is waiting for before continuing.

The terminal command **always deletes skills**. Stop `lyricad` before
running `sudo lyrica admin wipe`. Enter the server passphrase, an
administrator's login and password, and the word `wipe`. The server
removes each user's thread files the next time that user unlocks.

### Delete a user

**Deleting an account removes its login, threads, projects, memories,
files and settings.** Have the user export any pages or skills they
want to keep from **Memory** or **Settings → Skills** first.

1. Open **Administration → Users** and select **Delete user…** beside
   the account. You cannot delete your own account.
2. Select the confirmation checkbox and enter your password. The server
   stops the user's active tasks before deleting the account.

Recipients keep any shared threads they accepted. Encrypted copies may
remain in backups and update snapshots until they expire.

To remove an account from a terminal, stop `lyricad` and run
`sudo lyrica admin user remove <login>`. Confirm the server passphrase,
administrator credentials and the login to remove.

## Services and storage

| Component | Location or service | Purpose |
| --- | --- | --- |
| Server | `lyricad.service` | Serves the web application and local socket. Stores encrypted state in `/var/lib/lyrica`. |
| Active release | `/opt/lyrica/current` or `/nix/var/nix/profiles/lyrica` | Selects the software to run. |
| Tailscale | `lyrica-tailscaled.service` | Provides a separate device using userspace networking and a proxy at `127.0.0.1:1056`. |
| Caddy | `lyrica-caddy` | Serves the configured domain. The daemon manages it over a Unix socket. |
| Updates | `lyrica-update` and `lyrica-rollback` | Root switches releases and takes database snapshots. The build runs as `lyrica-build`. |

Keep scheduled backups of the server and test recovery. An update
snapshot covers the databases for that switch. It cannot replace a
backup of the machine and its files.

### Logs

- Run `journalctl -u lyricad`, `journalctl -u lyrica-caddy` or
  `journalctl -u lyrica-tailscaled`.
- Each request logs one line with the route pattern and the status. The
  logs never contain message text or memory text.
- The TLS errors of Caddy go to `/run/lyrica-caddy/tls.log`, not to the
  journal. A DNS plugin can put its token in such an error.

### Kernel updates

Kernel updates are important for the built-in Caddy. Caddy receives HTTPS
from the network, thus a TCP defect in the kernel affects it first.

- CVE-2026-98432 is corrected in Linux 6.1.190, 6.12.113 and 6.18.56. The
  `linux-image` 6.12.113-1 of Debian 13 and 6.1.190-1 of Debian 12 have the
  correction.
- Keep the kernel up to date and restart the machine into the new kernel.
  On Debian, run `apt upgrade`. On NixOS, run `nix flake update` and
  `nixos-rebuild switch`.
- The unit of Caddy turns Multipath TCP off. This closes the known attack
  path, but it does not correct the kernel.

### Restart

Run `systemctl restart lyricad`.

- The daemon stops all turns and sleep, unmounts the home
  workspaces and discards the keys.
- With no saved passphrase, the daemon starts locked.
- A restart ends browser sessions. All users log in
  again.

### Terminal clients

- `lyrica chat` opens a conversation with the agent.
- `lyrica mem` shows and edits memory.
- The two commands ask for your Lyrica login and password, and they keep
  nothing on the disk.
- Root can run them with no more setup.
- To let a different account run them, add the account to the
  `lyrica-clients` group. On Debian and Ubuntu, run
  `usermod -aG lyrica-clients <account>`. On NixOS, add `"lyrica-clients"`
  to `users.users.<account>.extraGroups`. Then log out and log in again.

The commands are in [daemon.md](../daemon.md#terminal-clients).

### The agent name

To rename the agent, change **Administration → Agent name → Name**.
Existing threads and memories retain the previous name. This setting
leaves the persona files unchanged.

### Sleep

Set the default time in **Administration → Sleep**. Sleep runs at
04:00 by default in each user's time zone. Check **Settings → Profile →
Time zone**. Until the browser supplies a time zone, the server uses
its own. Sleep can run only when the user's key is available.

On the **Sleep** page, select **Change…** on a pool to choose its own
schedule or **Only on request**. Select **Sleep now** to start a run.
The page also lists previous runs.

Model cleanup, workspace cleanup and resolution of idle project threads
use the server's time zone.

### Where the data is

- All data is in `/var/lib/lyrica`.
- `self.db` and each `users/<id>/` directory are encrypted at rest.
- A copy that you make while the service is stopped is a backup. The backup
  is of no use without the passphrase.
- With the passphrase, the data of all users opens through the recovery
  copies. Thus keep the passphrase as carefully as the backup.
- The snapshots of the updater are in `/var/lib/lyrica-snapshots`. Only
  root can read them. The updater keeps only the newest snapshot, which it
  made before the release that runs.
- A restore keeps the databases that it replaced in a `<time>-set-aside`
  folder there. The next restore replaces that folder, and its earlier
  contents are then gone.
- If a restore was cut off and something was written before the updater put
  the databases back, those files are in a
  `<time>-from-unfinished-restore-…` folder there. Nothing removes it
  automatically.

### Updates

**Installs from before 2026-12-26.** The current release does not read
databases made before 2026-12-26. `lyricad` then refuses to start with,
for example, "this user database has schema 32; this release needs 33 or
later".
Such an install cannot update by any procedure on this page.
Install again with empty databases.

**Upgrading from Chromium-only browsing.** On Debian and Ubuntu, use
[Upgrading from a checkout](#upgrading-from-a-checkout) for the first
release with Camoucat. On NixOS, [rebuild the system](install-nixos.md#updates-and-rollback).
An application update alone leaves the sandbox tools unchanged.
Sign in to websites again in each thread that needs a login.

Open **Administration → Updates**. **Check** looks for a release and
displays its notes. **Update** installs the selected release. Releases
use annotated `update/<name>` tags on `main`.

Choose **Latest merge** only if you need changes that have reached
`main` since the last release. That commit may have had less testing.

From a root terminal, run **one** of the following commands. Replace
the quoted placeholder with a release tag or the full commit ID on `main`.

```sh
lyrica-update --tag 'update/<name>'
```

```sh
lyrica-update --commit '<full-commit-id>'
```

The updater fetches the release from GitHub, builds it as `lyrica-build`
and runs a smoke test in a temporary home directory. It waits up to ten
minutes for active turns to finish. If work is still running, the current
release stays in place.

After the turns finish, the updater stops `lyricad`, takes a database
snapshot, switches releases and starts the service.

#### Check the new release

If you did not save the passphrase, unlock the server. Follow progress
in **Administration → Updates**. The release must pass health checks
for ten minutes after unlock. The updater records its state in
`/var/lib/lyrica-update`.

- A failed check or repeated crash triggers an automatic rollback.
  The notice stays in **Notifications** for one week.
- If the machine restarts during the check, `lyrica-probation.service`
  starts a new ten-minute period after the next unlock. If it restarts
  before the check, the update shows as failed with "stopped unexpectedly".
  Start the update again.
- Switching releases with a rebuild or rollback ends the check.

**Packages.** An update installs no packages. When a release needs a new
package, install it manually or run `install.sh` from a checkout.

**Units.** Updates never write units again, because `lyricad.service`
defines the confinement of the daemon.

- On Debian and Ubuntu, Administration → Status reports installed units
  that are different from the new release or missing. Run `install.sh` from
  a current checkout to update them.
- On NixOS, the module manages the units. Do a flake update and
  `nixos-rebuild switch` to update them.

**Failures.** If Check or Update fails with "The updater hasn't started",
run `systemctl status lyrica-update.path` and
`journalctl -u lyrica-update` to find the cause. A fetch that hangs stops
after 10 minutes.

**The updater itself.** The updater changes only when `install.sh` runs
again, or on NixOS with a rebuild. It never changes through an update.

### Rollback

- In Updates, **Roll back** in the ⋯ menu of the previous release goes back
  to that release.
- As root, `lyrica-rollback` goes back to the previous release. This is the
  only other release that the system keeps. After a rollback, it is the
  newer release that you left.
- Each update keeps only the release that runs and the release before it.
  On NixOS, these are the last two generations of the profile, and a rebuild
  with a changed package also keeps only two.
- If the previous release cannot read the databases, the rollback restores
  the newest snapshot that the release can read. It asks first, and
  `--yes` skips the question. If no snapshot is readable, it refuses and
  gives the oldest release to which it can go back.
- If the snapshot is damaged or the disk has no room for a copy of the
  databases, the rollback fails and the server continues on the release
  that runs. Updates shows the cause. Correct it, then roll back again.
- On Debian and Ubuntu, the rollback refuses a release built for another
  major version of Node.js, and gives the reason.

### Upgrading from a checkout

This procedure is for Debian and Ubuntu. On NixOS, use the flake update in
[On NixOS](install-nixos.md#updates-and-rollback).

Use this procedure to bring an older install up to date manually. It is
also the only procedure that installs new packages and units, because an
Update installs none. As root:

```sh
cd /root/lyrica && git pull
daemon/deploy/install.sh
```

- The build needs approximately 2.5 GB of free disk space. The script
  checks this first.
- The script downloads and builds everything first. The server continues to
  run until then, and starts again if the script fails.
- The script installs that commit as a release in the same way: the turns
  finish, then a snapshot, the switch and a restart. The restart logs out
  all users.
- It builds Caddy again only if a pin changed.
- It installs the packages, units and tools that the install does not have.

Also update the model hosts of Lyrica. Then their recipes agree with the
release of the daemon
([Operating a host](model-hosts.md#operating-a-host)).

The header of the home page shows the git commit that runs. The header
contains the greeting, then the date, the time and "<version> · <build>".
The version is the name of the update tag, for example "2026-11-08". For
the latest merge, the version is "main-<commit>".

## Move to a new server

Use backup files to move the settings of the deployment to a different
machine, or to build the current machine again.

A backup contains settings, not data. Users and passwords, threads,
projects, memories, files and history do not move. Threads, projects and
memories have their own exports. The tailnet does not move.

1. **Export the server settings.** On the old server, go to Administration,
   **Backup**, **Export…**. Keep **Secrets** selected. Type a passphrase of
   12 characters or more two times and select **Export**. This saves
   `lyrica-server-<date>.lyrica`.
2. **Export the user settings.** Each user does the same for their own
   settings in Settings, **Backup**.
3. **Install the new server.** Set it up as in [First run](getting-started.md#first-run) and
   make the users again.
4. **Import the server settings.** Go to Administration, **Backup**,
   **Import…**. Select the file, type the passphrase and select **Server
   identity**. With the server identity, paired model hosts answer and you
   do not pair them again.
5. **Import the user settings.** Each user imports their own file in
   Settings, **Backup**.
6. **Join the tailnet again.** Use a new auth key (Administration,
   **Tailnet**).

**Contents of the server file.**

- the endpoints and model hosts that are shared with all users, with their
  keys
- the identity of the server
- the agent name and the persona
- the sleep time
- Web search, with the Mullvad configuration
- the name and the DNS settings of Web access

With Secrets cleared, the file is plain text and has no keys, no sign-ins
and no identity. Keep the passphrase in a different location from the file.
Without the passphrase, you cannot open the file.

**Rules for the import.**

- Select **Server identity** only when the new server replaces the old
  server. Stop the old server. Two servers that run must not have the same
  identity.
- Plan sign-ins and a Mullvad configuration operate on one server at a
  time.
- The import includes Web access only while the mode of the new server is
  Only this machine. The import never changes the mode.
- An import adds and replaces by name. It never deletes.

## Uninstall

**Deleting `/var/lib/lyrica` permanently removes all users' threads and
memories from the server.** To keep a copy, stop `lyricad` and back up
the directory before continuing. Keep the server passphrase separately.
If you are retiring the [model hosts](host-operations.md#uninstall)
as well, remove them first.

### NixOS

Remove `services.lyrica` from the system configuration and rebuild.
This preserves the state directories listed below. Review them before
removing any data.

### Debian and Ubuntu

To remove the software and keep the data, run the uninstaller as root
from the installed release or a checkout.

```sh
/opt/lyrica/current/daemon/deploy/uninstall.sh
```

This removes the service units, `/opt/lyrica` (including the releases,
tool directory and updater repository), the updater, local launchers,
Caddy, the Kiwix start script, `/etc/lyrica`, caches and the SearXNG
container. If `lyricad` does not stop, the script removes nothing and
tells you to stop it first.

The following data and accounts remain by default.

| Directory or account | Contents |
| --- | --- |
| `/var/lib/lyrica` | Account data, threads, files and memories |
| `/var/lib/lyrica-snapshots`, `/var/lib/lyrica-update` | Update snapshots and state |
| `/var/lib/lyrica-caddy` | Certificates and Caddy state |
| `/var/lib/lyrica-tailscale` | Lyrica's Tailscale device |
| `/var/lib/lyrica-kiwix` | Local ZIM archives |
| `lyrica`, `lyrica-build`, `lyrica-caddy` | Service accounts |

**To permanently delete all the data and accounts in the table**, run
`uninstall.sh --purge` in place of the command above. If you already
removed the installed release, use the script in a checkout.

The script leaves system packages and the Tailscale apt repository in
place. Check other services before removing any dependencies, including
bubblewrap, gocryptfs, Node.js, Tailscale or `kiwix-tools`. The Tailscale
repository files are `/etc/apt/sources.list.d/tailscale.list` and
`/usr/share/keyrings/tailscale-archive-keyring.gpg`.

Remove the device from the Tailscale admin console and revoke any deploy
key you added on GitHub.
