# core

Core holds the keys, the users and the persona store. It does not depend on
the agent of Pi. Only `workspace/mcp.ts` uses the MCP client of Pi
(`@earendil-works/pi-mcp`).

## The files

### `db.ts`

`db.ts` opens SQLCipher databases (`better-sqlite3-multiple-ciphers`,
`cipher=sqlcipher`, `legacy=4`), optionally read-only. It holds the
schemas. An incorrect key throws.

### `keyring.ts`

`Keyring` keeps unlocked keys only in process memory.

- **`self.db`** has the passphrase of the operator as its key (the own KDF
  of SQLCipher).
- **User keys.** Each user has a random 256-bit data key. It is wrapped
  with AES-256-GCM under Argon2id of their password. The wrapped key is in
  the `users` table of `self.db`, because it is necessary before `user.db`
  can open. An incorrect password fails the GCM tag check.
- **Subkeys.** `subkey(userId, purpose)` derives a separate 256-bit key
  (HKDF-SHA256) for each purpose (`pool:general`, `pool:private`, `tombstone:general`, `tombstone:private`, `home`)
  from the data key of the user. Purposes never share a key.

**"Save credentials".** `saveUserKey`, `forgetSavedKey`, `loadSavedKey`,
`saveSelfPassphrase` and `unlockSaved` go through a `CredentialStore` that
lyricad sets.

- **`credentials.ts`** (`SystemdCredentials`) seals with
  `systemd-creds encrypt --user`.
- Its async load runs `systemd-creds decrypt --user` into a stdout pipe at
  start.
- A load that fails or is empty returns no secret. It logs only the name
  and the error class.
- See [docs/daemon.md](../docs/daemon.md#saving-credentials).

### `users.ts`

`Users` has these functions:

| Function | What it does |
|---|---|
| `createUser` | Creates a user. The first user must be an administrator. |
| `authenticate` | Checks the password and also unlocks the key. Argon2 also runs for unknown logins. |
| `changePassword` | Wraps the same key again. Thus the data is not encrypted again. |
| `setPassword` | An administrator sets the password of a different user, with the recovery copy of the key of that user in `self.db`. |
| `setAdmin` | Administrators only. The last administrator cannot be demoted. |
| `updateProfile` | The user or an administrator. |
| `listUsers`, `userDb` | List the users, and get the database of a user. One connection per user is shared until the user is locked or deleted; a caller never closes it. |

**Links.** `link` joins two users of the same person (it checks the two
passwords). `unlink` undoes it, and `linked` lists them. Links are in the
`user_links` table of `self.db`.

**Stay unlocked.** `stayUnlocked` / `setStayUnlocked` keep the selection of
the user about logout in their `user.db`.

**Login and profile.** A user signs in with a **login** name. The
**profile** (display name, five pronoun forms, and previous names with the
date on which each ended) is separate and is kept in `self.db`. Thus it can
be edited and rendered while the user is locked.

### `profile.ts`

`profile.ts` has the `Profile` type (with the accent colour and the
monogram of the web UI) and the she/he/they pronoun presets.

### `shims/node-domexception/`

This shim replaces the deprecated `node-domexception` package through the
`overrides` of the root `package.json`. Thus installs no longer warn about
it. `fetch-blob` (below `@google/genai`, through `gaxios` and `node-fetch`)
still imports it. The shim returns the built-in `DOMException` of Node, as
the package did.

### `mentions.ts`

`mentions.ts` has pure functions.

**`toStored(text, speaker)`** changes `{user}`, `{user:obj}`,
`{user:poss}`, `{user:poss-pro}` and `{user:refl}` into `[[u:ID]]`,
`[[u:ID:obj]]` and so on. There is no subject pronoun form: `{user:subj}`
throws, and the name token goes in the subject position.

**`render(text, profiles)`** changes tokens into the current name and
pronouns. A pronoun that starts a sentence gets a capital letter. Tokens
for unknown users stay as they are.

**`queryTokens(query, profiles)`** returns the names of the users (current
or previous) that it finds in a search query, as `{ name, userId }`.

- It does not change the query. The caller searches for the word OR the
  token. Thus "Al-ion" still matches (for a user with the name Al).
- A current name has precedence over the previous name of a different
  person.

### `persona.ts`

`PersonaStore` holds the persona files.

- `importSeed` copies `persona/` into `self.db` on the first run.
- Each version of each file is a row in `persona_revisions`. The latest row
  for each path is current.
- `apply` (administrators only) adds a revision.
- `read` returns the core files plus the topics, which are parsed from the
  front matter of the matrix.
- With `decide`, administrators approve a sent proposal (which applies it)
  or reject it. A proposal whose file changed after it was drafted needs
  `overwrite`.

**Proposals.** `PersonaProposals` is the only way in.

- `propose` accepts the own view of the thread (the owner comes from it).
- A proposal starts as a draft in the `user.db` of that user
  (`persona_drafts`). The user can edit it, drop it or `send` it on. The
  record says who sent it and if they edited it.
- The own proposal of an administrator from General is sent immediately.
- A proposal from Private, of any user, stays a draft with the mark
  `private` until its user sends it on.

### `store/`

`store/` holds the pool databases and the privacy boundary (`Memory`,
`openThreadView`, `openOwnerView`, `PoolStore`). See
[docs/memory.md](../docs/memory.md#in-code).

### `workspace/`

`workspace/` is where the file tools and the command tools of the agent
run. See [docs/workspace.md](../docs/workspace.md).

- **`Workspace`** mounts the gocryptfs home of each user (`mountHome`,
  `unmountHome`). It gives a thread its target (`targetFor`) and its
  folders. It has `inheritSettings` for subagents, and `saveUpload`.
- **`AllowedPaths`** keeps the folders that each user can grant, in
  `self.db`. Only an administrator changes them.
- **`WorkspaceSettings`** keeps thread settings, network defaults and
  machines (SSH and Proxmox) in the `user.db` of the user.
- **`net.ts`** builds the `pasta` options and the nftables rules for the
  network of a sandbox.
- **`Sandbox`** (bubblewrap) and **`SshTarget`** implement the tool
  operations of Pi and do not depend on Pi.
- The client of `SshTarget` (ssh2) runs in `ssh-helper.ts`, a sandboxed
  child for each connection. It uses the frames in `ssh-frames.ts`.

### `models/`

`models/` holds endpoints, profiles and the model router. See
[docs/models.md](../docs/models.md). `index.ts` (`Models`) is the facade;
`router.ts`, `store.ts`, `ledger.ts` and `plan-limits.ts` hold its parts,
and docs/architecture.md lists what each does.

### `types/`

`types/` holds the vocabulary that core, the extension, the API and the
web interface share: `threads.ts` (`Pool`, `Interface`, pronouns,
subagent roles, message parts), `models.ts` (`Task`, `THREAD_TASKS`,
`ModelRef`, presets, `CallContext`, answer settings), `workspace.ts`
(permission modes, grants, network, machines, root steps) and
`memory.ts` (origins and sleep). It has no imports outside the folder
and no Node or browser modules; `types/tsconfig.json` checks this in
`npm run typecheck`. The web interface reaches it through
`daemon/src/api.ts`. A type moved here stays exported from the module
that defined it before, so existing imports still work.

## On disk

These files are below `LYRICA_HOME`:

```text
self.db                 users (login, admin, profile, wrapped key, recovery copy), persona_revisions, workspace_paths,
                        user_links, shared endpoints
users/<id>/user.db      settings (incl. network defaults), endpoints, model presets and thread models,
                        thread workspaces, machines (SSH and Proxmox), Git accounts
users/<id>/general.db   general pool: threads, entries, pages, lines, WAKE, journal, index
users/<id>/private.db   private pool, same tables
users/<id>/home.crypt/  the encrypted home workspace (gocryptfs)
users/<id>/home/        where it is mounted while the user is unlocked
```

## Sandbox tests

`test/sandbox.test.ts` and the `bin/test/bench.test.ts` of the repository
need these tools: bubblewrap, gocryptfs, FUSE (`/dev/fuse`), pasta and nft
(with `/dev/net/tun`).

- The tests must run as an unprivileged user, because root hides permission
  bugs. As root, they are skipped.
- CI runs them as its normal user, with `LYRICA_SANDBOX_TESTS=require`.
  Thus they cannot be skipped.
- `require` also needs passwordless `sudo -n` and an IPv4 address that is
  not loopback.

In a root cloud session, create a user. Then run the tests as that user
from a copy of the checkout:

```sh
apt-get install -y bubblewrap gocryptfs fuse3 openssh-server passt nftables imagemagick
chmod 666 /dev/fuse /dev/net/tun   # some containers ship them 0600
useradd -m lyricatest
echo 'lyricatest ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/lyricatest   # require needs sudo -n
rsync -a --exclude .git ./ /home/lyricatest/lyrica/ && chown -R lyricatest: /home/lyricatest/lyrica
su lyricatest -c 'cd ~/lyrica && LYRICA_SANDBOX_TESTS=require npx vitest --run'
```
