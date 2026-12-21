# Connect a remote machine

Use SSH to let a thread work on another computer. For a Proxmox node,
use the [Proxmox connection](#connect-a-proxmox-node) instead. Each
connection belongs to one pool.

## Connect another computer over SSH

Use a dedicated account on the remote computer. The **Add machine**
page in **Settings** also supports **Account: Mine**. That choice gives
the agent your account's access and requires you to confirm the
machine name.

Set the highest permission mode the connection can use. New connections
start at **Ask**. The other limits are **Accept edits** and **Auto**.

Run the following example on the Lyrica server. Substitute the account,
machine name and SSH address. The command configures a dedicated remote
account for General threads.

```sh
lyrica admin ssh add --user ada office ada-lyrica@office.lan --pool general --limit ask
```

Use `--root <path>` to restrict file access. After setup, select the
machine under **Thread settings → Access → Machines**.

### Run the setup on the machine

The CLI makes a key pair and prints a setup block. Paste the block **on the
machine as a user with sudo**. If the machine has no sudo, install it
first, or paste the block as root with each `sudo ` removed.

The setup script configures the account and SSH service.

1. **Account.** If the machine does not have the account, the block makes
   it with `useradd`. The password is `*`, thus only the key of the agent
   can log in.
2. **Key.** It puts the public key into
   `/etc/ssh/authorized_keys/<account>`. Only root can change this file.
   A key that is already there stays.
3. **sshd configuration.** It adds a `Match User` block in
   `/etc/ssh/sshd_config.d/lyrica-<account>.conf`.
4. **Reload.** It runs `sshd -t && systemctl reload ssh`. If the unit has
   the name `sshd`, it uses that name. On OpenRC, it runs
   `rc-service sshd reload`.

Check the following platform differences before running the script.

- **NixOS.** Select **System: NixOS**. You then get a module for your
  configuration and a rebuild, not this block. If you paste this block on
  NixOS, it stops before it changes the system and tells you.
- **Alpine and similar systems.** On a system without `useradd` or
  `/bin/bash`, make the account yourself first.
- **`ssh.socket`.** On some systems, `ssh.socket` holds port 22: Ubuntu
  22.10 and later, and some Debian and Proxmox container images. There the
  block runs `systemctl try-restart ssh.service`, because a reload there
  kills sshd.
- **A failed `ssh.service`.** An older setup can leave `ssh.service` failed
  on such a system. Run
  `systemctl stop ssh.service && systemctl restart ssh.socket` to get
  logins back.
- **Key line.** The key line has `restrict`: no forwarding, no agent and no
  pty. It has no `from=` addresses. Thus the Lyrica server can move to a
  different network and keep its access.
- **A second run.** If you run the setup again, it replaces an older line
  for the same key.

#### Root access on the machine

The CLI also prints optional commands that give root access to the agent.

- **Sudo without a password.** Use this command only if you fully trust the
  models that you run. It adds `<account> ALL=(root) NOPASSWD: ALL` to
  `/etc/sudoers.d/lyrica`, and `visudo -c` checks the file.
- **Exact commands.** The Add machine page in Settings has one box for each
  command. It builds the same type of sudoers command from the boxes.
- **Sudo, with password.** You select a password for the account of the
  agent at a `passwd` prompt. SSH logins cannot use this password. The
  command adds `<account> ALL=(root) ALL`.

With **Sudo, with password**, you type that password on the card of each
root step and select Run. As an option, the harness keeps the password in
memory for a maximum of one hour.

- The password never goes into the chat.
- Usual agent commands cannot read it.
- A process of the account that is made to catch it can get it. Thus the
  password protects against mistakes. It does not protect against a model
  that tries to get root.
- Exact commands, or root steps in your own terminal, are stronger.

A root step that the agent cannot run on the machine comes to you on a
card. Run it with your password or in your own terminal.

- When the card offers sudoers lines, it also has one command to paste on
  the machine. The command adds the lines and keeps the other lines of the
  file. It installs the result only after `visudo -c` passes. Thus you
  never open an editor.
- On a NixOS machine, the card offers a module
  (`security.sudo.extraRules`). Add it to the imports of your
  configuration, then run `sudo nixos-rebuild switch`. Exact commands there
  name programs in `/run/current-system/sw`.

### Confirm the host key

Press Enter. The CLI connects and prints the host key fingerprint of the
machine. It tells you if the machine accepted the SSH key. Then it asks you
to confirm the fingerprint. Compare it with the output of this command on
the machine:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

The CLI saves nothing until you answer yes. If the address of a private
machine resolves to a location that is not on your network, the CLI asks
for a second confirmation.

### Use the machine

A thread gets a machine as it gets a folder. The tools of the agent then
accept the machine as a target.

**The first use of a machine asks.** The agent works in the sandbox first.
The first command of a thread on a machine asks, in all modes, also in
**Bypass permissions**. The card shows "<machine> isn't allowed in this
thread yet. Allow covers this reply only."

- Select **Allow** to let the agent use the machine for the rest of that
  reply.
- Select **Allow in this thread** to let the agent use the machine in that
  thread, and in its subagents, without this card again.
- After either answer, the **Mode limit** of the machine continues to apply.

If the agent names a machine that the thread does not have, Lyrica refuses
the command. The refusal tells the agent which machines the thread has.

**Commands that always ask.** A command that can destroy the machine always
asks with a warning, in all modes. Examples are a deletion of `/` or a home
folder, `mkfs`, `dd` to a device and `shutdown`.

**Commands that discard work.** These commands also ask: a recursive
delete, a force push, and git commands that discard work (`reset --hard`,
`clean`, the deletion of a branch or a stash).

- On a machine, they always ask.
- In the local sandbox, they also ask, with one exception. They do not ask
  if a user turned on **Allow bypass** (Settings, Permissions, New threads)
  and put the thread in **Bypass permissions**.

**MCP servers and bypass.** While Allow bypass is on, the drawer of each
MCP server (Settings, MCP servers) has its own **Allow bypass**. It is off
by default, and it asks before it goes on.

- With it on, threads in Bypass permissions use the tools of that server
  that change things, and the tools do not ask.
- Forms, attachments and open-world tools still ask.
- If you turn Allow bypass off, all servers ask again.

### The web UI

The same three steps are in the web UI, in Settings, Machines, **Add
machine** (SSH or Proxmox). There, too, the harness saves nothing before
you confirm the fingerprint.

- The row of each machine shows if the harness can connect to it.
- The ⋯ menu of the row has Replace key and Remove. It also has Use anyway
  if the address of a private machine left your network and the harness
  blocked the access.
- You can ask the agent in any thread how to add a machine. The agent tells
  you how to use the page and explains the setup block.
- Only you can add the machine. The agent must never ask for the key or the
  token in the chat. If it asks, do not give them.

### Requirements

**On the machine.** The machine needs OpenSSH 9.6 or later, or a
distribution build with the Terrapin correction (strict key exchange). If
you add an older machine, the result is "the server doesn't offer strict
key exchange; update its OpenSSH".

**On the Lyrica server.** Each SSH connection runs in its own sandbox.

- The server needs `bwrap`, `pasta`, `nft`, `unshare` and `bash`. The
  install script installs them, and the NixOS module includes its own.
- The network self-test must pass. When the journal shows "network is off
  for every thread", each machine call also fails. There is no fallback.

### Key changes and failed logins

**A changed host key.** If the host key of a machine changes, each call
fails until you confirm the new key. Use Replace key in the ⋯ menu.

**A failed SSH login.** The login fails after you install the machine
again. The page then shows the setup block of the current key again. Run
the block and select **Test**. As an alternative, **New key pair** makes a
new pair. The old key line stays on the machine until you remove it
manually.

### List and remove machines

- `lyrica admin ssh list --user ada` shows the pool, the limit and the
  confirmed key of each machine.
- `ssh remove --user ada <name>` removes one machine.

A removal in Settings, Machines does not change the machine. The dialog
offers commands to paste on the machine. They remove the SSH key, the
sudoers lines or the full account. On your own account, they remove only
the key. The daemon runs none of these commands.

**NixOS machines.** On a machine that was added as **System: NixOS**, the
sudo blocks are `security.sudo.extraRules` in the same module. To remove
the machine:

1. Remove the module from your configuration.
2. Rebuild. NixOS then removes the account, the key and the sudo rules of
   the agent.
3. Delete the home folder of the account. NixOS keeps this folder.

## Connect a Proxmox node

A **Proxmox machine** is a Proxmox VE node or cluster. The agent connects
to it through its HTTPS API with a token, and never through a shell. The
reference is [docs/workspace.md](../workspace.md#proxmox).

- The agent can list VMs and containers, and read their status and
  snapshots.
- The agent can start, shut down, stop or restart the guests that the
  token permits.
- The agent can do nothing else: no destroy, no create, no console and no
  snapshot changes. The file tools and the shell tools refuse a Proxmox
  machine.
- A Proxmox machine is in the same list as SSH machines, with a pool and a
  mode limit.

**The daemon refuses the Proxmox node that runs its own VM or container.**
There is no procedure to add that node at this time. The error gives the
reason: the address of the node is this computer or its gateway, or a guest
there has the name or the MAC address of this computer.

1. **Make a user, a role and a token.** On the Proxmox node, as root, make
   a user for the agent, a role that can only see and power VMs, and a
   privilege-separated token:

   ```sh
   pveum user add lyrica@pve --comment Lyrica
   pveum role add LyricaPower --privs "VM.Audit VM.PowerMgmt"
   pveum user token add lyrica@pve agent --privsep 1
   ```

   The last command prints the secret of the token one time. The token that
   the agent uses is `lyrica@pve!agent=<that secret>`.
2. **Give the permissions.** Give read access to all paths. Give power
   access only on the VMs that the agent can manage: one `/vms/<id>` at a
   time, or a `/pool/<name>`. A separated token has only the rights that
   the token and its user both have. Thus give each role to both:

   ```sh
   pveum acl modify / --roles PVEAuditor --users lyrica@pve --tokens 'lyrica@pve!agent'
   pveum acl modify /vms/101 --roles LyricaPower --users lyrica@pve --tokens 'lyrica@pve!agent'
   ```

   Never give the agent `PVEVMUser` or `Sys.PowerMgmt`. The console rights
   and the guest-agent rights of `PVEVMUser` run code in the guests.
3. **Record the certificate fingerprint of the node.** You compare it in
   the next step:

   ```sh
   openssl x509 -noout -fingerprint -sha256 -in /etc/pve/local/pveproxy-ssl.pem
   ```

   If there is no `pveproxy-ssl.pem`, use `pve-ssl.pem` in the same folder.
4. **Add the machine.** On the Lyrica machine, run this command:

   ```sh
   lyrica admin proxmox add --user ada hypervisor https://pve.lan:8006 --pool general --limit ask
   ```

   The command prints the setup above again. It shows the fingerprint of
   the certificate and asks you to confirm it. Then it asks for the token
   at a hidden prompt. It sends the token nowhere until you confirm the
   fingerprint. It saves the machine only after the token operates. If the
   address of a private machine resolves to a location that is not on your
   network, it asks a second time.

**Your own Proxmox user.** To use your own Proxmox user and not
`lyrica@pve`, select **Account: Mine** on the page and give the name of the
user (for example `root@pam`).

- The block that the page prints then makes only a privilege-separated
  token on that user, with the same two roles. Thus the token has only
  those rights, whatever rights your user has.
- The token that the agent uses is then `root@pam!lyrica=<its secret>`.
- The page lists the consequences before you can confirm.
- The page refuses a token on a different user. It also refuses a token
  that can do more than see and power VMs, such as one without privilege
  separation. It tells you what it found.

**Use.** A thread gets a Proxmox machine as it gets any machine.

| Action | Approval |
|---|---|
| List, status, snapshots | Never asks |
| Start, shut down | Asks as a command does, by the mode of the thread and the limit of the machine |
| Stop, restart | Always asks, with a warning |

**A changed certificate.** Proxmox renews its certificate. If the
certificate of the node changes, each call fails until you confirm the new
fingerprint. Use Replace key in the ⋯ menu of the row in Settings,
Machines. Replace key also accepts a new token. As an alternative, run
`ssh remove --user ada <name>`, then `proxmox add` again.

**The web UI and the list.**

- Add machine in Settings, Machines, with Proxmox as the type, is the same
  as the command.
- `lyrica admin ssh list --user ada` shows Proxmox machines with the SSH
  machines. `ssh remove --user ada <name>` removes one.
- A removal in Settings offers the `pveum` commands that delete the token
  of the agent on the node. If the Proxmox user was made for the agent, it
  also offers the command that deletes the user.
