# CI runners: adding a machine that runs the checks

This guide tells you how to set up your own GitHub Actions runners with the
label `lyrica-ci`. At this time, all workflows run on the hosted runners of
GitHub, and your own runners are idle.

The guide follows `.github/runner/setup.sh`. [docs/ci.md](../ci.md) gives
the reasons for this setup and tells you what a runner can and cannot
connect to.

This guide has been used on real machines. On 2026-10-11, the script set up
two runner VMs. They ran each pull request and each push to `main` until CI
moved to the hosted runners of GitHub.

## The machine

- **Operating system.** Use a dedicated **Ubuntu 24.04** VM that contains
  nothing else. The script gives a warning on other systems. Keep all
  runners on 24.04. To move to a newer release, first try one VM with its
  own label, then move all runners at the same time.
- **Processor.** Use **x86-64**. The script accepts arm64, but the images
  and the pinned wheels of the model host are only for x86. Thus an ARM
  runner can run only the `check` and `e2e` jobs, and it needs its own
  label.
- **Size.** Use approximately 4 cores, 8 GB of memory and 150 GB of disk.
  The ROCm image build needs approximately 45 GB of free space.
- **Root volume.** The Ubuntu installer gives the root volume only a part
  of the disk. Before you run the script, give it the remaining space:
  `sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv`. Then `df -h /`
  shows almost the full disk.
- **Hostname.** Use a **unique hostname**. It becomes the name of the
  runner on GitHub. If you clone a prepared VM, give the clone a new
  hostname before you run the script.
- **Network.** The VM needs internet access. The firewall of the script
  prevents connections to the LAN and the tailnet. The VM never joins the
  tailnet.

Each job runs on the VM with the code of the branch that it checks. The job
runs as an ordinary user with passwordless sudo and Docker, which is
equivalent to root. For this reason the VM is dedicated and has its own
firewall.

The repository is public. A pull request from a fork can name these runners
in its own copy of a workflow. Thus do these two things
(docs/ci.md, "Who can run code on it"):

- Before a runner is online, go to Settings, Actions, General. Set
  "Approval for running fork pull request workflows from contributors" to
  "Require approval for all external contributors".
- While no workflow uses the runners, remove them from the repository.

## Set up a runner

1. On GitHub, open Settings, Actions, Runners, **New self-hosted runner**
   in the repository. Copy the registration token. The token is valid for
   one hour, and you can use it one time.
2. On the VM, run the script as root. Use a checkout, or the copy of the
   script in the project files:

   ```sh
   sudo bash .github/runner/setup.sh
   ```

   The script asks for the token at a hidden prompt. It does not accept the
   token as an argument, because `ps` shows arguments.

The script does these steps in sequence:

1. **Packages.** It installs the packages that the jobs need:
   `build-essential`, curl, git, jq, python3, iptables, and the Ubuntu
   Docker with the compose and buildx plugins. The jobs install the
   remaining packages with sudo, as they do on the GitHub runners.
2. **Package settings.** It tells needrestart to only list services,
   because needrestart restarted the runner during a job one time. It tells
   apt to wait a maximum of ten minutes for a busy dpkg lock. The `check`
   and `e2e` jobs write the same two settings. Thus runners from before
   2026-10-11 need no change.
3. **User.** It creates the `runner` user with passwordless sudo and Docker
   access.
4. **Runner.** It downloads the latest GitHub Actions runner into
   `/home/runner/actions-runner`. It checks the download against the
   checksum in the release notes. After that, the runner updates itself.
5. **Registration.** It registers the runner with the repository. The name
   is the hostname of the VM, and the label is `lyrica-ci`. It installs
   the runner as a systemd service.
6. **Firewall.** It installs `lyrica-ci-firewall`. This is an nftables
   table that the system applies at boot, before the runner starts. The
   table permits connections to the internet, to the DHCP resolvers on port
   53 and to DHCP. It rejects each new connection to a private, link-local
   or tailnet address. Connections that come to the VM, such as your SSH
   session, still get their replies.
7. **Start.** It starts the runner. It adds a weekly cron job that removes
   Docker images and build cache that were not used for one week.

**The `lyrica-fast` label.** No workflow asks for `lyrica-ci` or
`lyrica-fast` at this time. If the `check` and `e2e` jobs move back to
these runners ([docs/ci.md](../ci.md)), a runner on a fast machine also
needs the label `lyrica-fast`. `setup.sh` does not set it. Add it in the
labels of the runner on the Settings, Actions, Runners page of the
repository.

The script stops with "Done". In less than one minute, the runner shows as
Idle in Settings, Actions, Runners. It is safe to run the script again: a
registered runner keeps its registration, and the script applies the
firewall again.

## Day to day

### A queued job

A queued job means that all runners are busy or offline.

- One runner runs one job at a time.
- A newer push to a pull request cancels the older runs of that pull
  request.
- On `main`, only the newest merge runs. A run that waits for a runner
  gives its place to the next merge. A run that has started continues to
  its end.
- Each job runs only if the diff touches the files that the job checks
  ([docs/ci.md](../ci.md)).

### Out of disk

The host image jobs first check the free space. They need 45 GB for ROCm,
40 GB for the CUDA build of ComfyUI and 30 GB for speech. If the space is
not sufficient, they clear the Docker cache. If the space is still not
sufficient, they fail and give the free space. Increase the disk of the VM,
then increase the volume as shown in [The machine](#the-machine).

### Logs

Run `journalctl -u 'actions.runner.*'` on the VM. The log of each job is on
GitHub.

### Locked out of the VM

The firewall does not block SSH from the LAN, because replies to
connections that come to the VM pass. If you cannot connect, run this
command from the console of the hypervisor:

```sh
sudo nft delete table inet lyrica_ci
```

The command removes the table until the next boot or until
`systemctl restart lyrica-ci-firewall`.

### The nix job

- The job installs Nix on the runner the first time and keeps it. It uses a
  pinned installer and checks its hash.
- The job needs the internet for `releases.nixos.org`,
  `channels.nixos.org` and `cache.nixos.org`. The firewall permits these as
  it permits the other internet addresses.
- The Nix store does not grow without limit. At its end, each run keeps its
  builds as one generation of a Nix profile. It deletes all generations
  except the three newest and collects garbage. Thus the disk use stays at
  approximately the size of three runs.

A cancelled run or a restart of the VM can stop the first install before it
is complete. Later nix jobs then stop with "An earlier Nix install on this
runner stopped partway" and list the `/etc/*.backup-before-nix` files. To
repair this, do the multi-user uninstall steps of the Nix manual on the VM:

1. Put the backup files back in their locations.
2. Remove `/nix` and `/etc/nix`.
3. Remove the `nix-daemon` units and the `nixbld` users.
4. Run the job again.

### The host-stack job

The job installs the model host stack with `--no-gpu`. At its end, it
removes these items: the stack, its volumes, the egress and updater units
and rules, the folders and the deploy key of the updater, and the
`daemon.json` of Docker.

### More runners

Make a new VM from the same base image. Give it a new hostname, get a new
token and run the same script. Runners have no shared state.

### Removing a runner

On the VM:

1. Run `cd /home/runner/actions-runner && sudo ./svc.sh stop && sudo
   ./svc.sh uninstall`.
2. Run `sudo -u runner ./config.sh remove --token <a removal token from
   the Runners page>`.

As an alternative, delete the runner on the Runners page and discard the
VM.

### GitHub's runners

At this time, all workflows run on the hosted runners of GitHub
(`ubuntu-latest`). docs/ci.md, "Switching runners", tells you how to change
in the two directions.
