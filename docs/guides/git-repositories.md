# Work with Git repositories

Add a Git account once, then choose which repositories each thread may
use. A thread gets a separate checkout, so work on another branch can
continue in a second conversation.

## Git accounts

1. Open **Settings → Git accounts**. Select GitHub, Forgejo, Gitea or
   Other.
2. Enter the host, login and [access token](#tokens). Use the pool that
   contains the thread. GitHub accounts are available in General only.
   Adding an external server to Private requires confirmation.
3. Save the account. Lyrica verifies the credentials with the host.
4. Open **Thread settings → Access → Repositories** or
   **Project settings → Access** and select the repository.

To rotate a token, open the account and select **⋯ → Replace token**.
**Remove** is in the same menu. If Lyrica asks you to confirm an external
host, verify its address before selecting **Use anyway**.

### Tokens

Make each token fine-grained, for the repositories that the agent works on,
with no admin rights.

- For most work, give **Contents** and **Pull requests** read and write.
- For work on the harness repository, also give **Issues** read and write
  and **Actions** read.
- A fine-grained token cannot write to a repository that a different
  personal account owns. An example is the harness code in your account.
  For a public repository of this type, use a classic token with only
  `public_repo`
  ([workspace.md](../workspace.md#working-on-lyricas-code)).
- That classic token has access to each public repository that the account
  of the agent can write to. Thus keep that account a collaborator on that
  one repository only.
- The token stays in `lyricad` and never goes into the sandbox. But each
  command in a thread that has the repository can use the token on that
  host.

### Forgejo and Gitea certificates

A Forgejo or Gitea host needs a certificate that the public trusts.
Examples are a certificate from Let's Encrypt or from `tailscale cert`,
which Tailscale Serve uses. You cannot add a host with a certificate from
your own authority at this time. `lyricad` checks the account against the
host, and it trusts only the authority list of Node.

### Webhooks

The **Webhook** section shows in the drawer of a Forgejo or Gitea account
whose host is on the network of the server. It contains a URL on the
tailnet address of the server and a secret. There is one URL and one secret
for each account.

Without a webhook, `lyricad` polls every 2 minutes. With a webhook, the
forge tells `lyricad` when a pull request changes. To use it, add the URL
and the secret as a webhook on the repository:

- Keep the content type `application/json`. `lyricad` refuses a
  form-encoded body.
- Select these events: pull request, pull request reviewed, pull request
  comment and status.
- For one day after the last webhook of a repository, `lyricad` polls it
  only every 10 minutes. Thus an event that you did not select can wait
  that long.
- The forge machine must be on the same tailnet, because the URL uses the
  tailnet name of Lyrica.
- Forgejo and Gitea refuse to deliver to a private address, unless the
  `app.ini` of the forge permits it. Add the tailnet name of Lyrica or
  `100.64.0.0/10` to `[webhook] ALLOWED_HOST_LIST`. Keep `external` in the
  list if the forge sends other webhooks to public hosts. For example:
  `ALLOWED_HOST_LIST = external,100.64.0.0/10`. Then restart the forge.

GitHub continues to use polling. Its account drawer has no Webhook section.

## Repositories in a thread

Each thread clones its repositories into `/workspace/repos`. The `gh` and
`tea` command line clients use the account for the matching host.
Review the [repository permissions](../workspace.md#git-accounts-and-repositories)
before granting write access.

### Dependencies

The harness installs the dependencies of each clone in the sandbox
([docs/workspace.md](../workspace.md#dependencies)).

- If the project has an **Install** command (Project settings → Code), the
  harness uses it.
- If not, the lockfile selects npm, pnpm, yarn, uv or a Python `.venv`.
- npm and the Python venv are already in the sandbox. `install.sh` installs
  `python3-venv`.
- For the other installers, put the installer where the sandbox can find
  it. On NixOS, add `pnpm`, `yarn` or `uv` to `sandboxPackages`.
- On Debian or Ubuntu, install it into the tool prefix: `npm install -g
  --prefix /opt/lyrica/tools pnpm`, or a binary in `/opt/lyrica/tools/bin`.
  This keeps the `/usr` of the machine as it is. A program in `/usr` also
  operates.

Until the installer is there, the turn gets the message "dependencies
didn't install". If the installer is missing, the message includes "a
program it needs isn't installed in the sandbox".

### Checks

In a thread with a repository, the agent reads the `AGENTS.md` (or
`CLAUDE.md`) of each checkout and obeys its rules.

To make the threads of a project prove their work, list the commands
of the project below **Checks** in Project settings → Code. Examples are
`npm run typecheck` and `npm test`. The maximum is 8 commands.

- When a code thread completes a turn that changed files, each check runs
  in the sandbox, in each checkout. Each check has 10 minutes.
- The thread shows **Checks** passed or failed.
- A failure goes back to the agent for a repair, for a maximum of 3 rounds.
- After that, the agent reports the work as not done. In a project, the
  harness tells the project chat which checks fail.

The details are in [docs/workspace.md](../workspace.md#project-checks).

## Contributing to Lyrica

See [repository access for Lyrica development](../workspace.md#working-on-lyricas-code)
for the collaborator account, branch rules and code ownership. Give each
deployment its own GitHub account.
