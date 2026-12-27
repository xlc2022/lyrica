# Contracts

These are the interfaces between components, as built. Feature
threads build against them. If a thread needs a contract to change, it says so
in its pull request, and the design thread updates this page. Signatures are
sketches; names may move, but the boundaries may not.

## Stack and layout

- TypeScript (ESM) on Node 24 LTS, 24.15 or later (22.22.2 or later on 22 still runs it), using npm workspaces.
- Pi pinned exactly: `@earendil-works/pi-coding-agent@1.11.0` (with `pi-ai` and `pi-mcp` at the same version).
- SQLCipher through `better-sqlite3-multiple-ciphers`. Argon2id through
  `@node-rs/argon2`.
- Tests with `vitest`. Type checks with `tsc --noEmit`.
- The web UI is React with TypeScript, built with Vite.

```text
core/        keyring, users, stores, model router (no Pi dependency)
extension/   the Lyrica Pi extension (depends on core)
daemon/      lyricad: auth, session hosting, HTTP/SSE API, scheduler
host/        the model host: a Docker Compose stack for a GPU machine
local/       Lyrica Local: a Rust desktop client for model hosts, without lyricad
nix/         the NixOS package and modules
web/         web chat, control panel, memory browser, sleep sidebar
persona/     seed, imported into self.db on first run
bin/         launchers and admin commands
evals/       continuity and tool-use scenarios, run with `npm run evals`
```

## Vocabulary

| Term | Meaning |
|---|---|
| **User** | One account with its own login and data: one of the owner's, or another person's. Either an administrator or a normal user. Linked users belong to the same person. |
| **Pool** | `general` or `private`. Each user has one of each. |
| **Interface** | Where a thread lives: `web`, `cli`, `matrix`, `forum` or `sleep`. |
| **Thread** | One conversation. It belongs to one user, one pool and one interface. |
| **Entry** | One stored Pi session entry in a thread. |
| **Page, line, WAKE, journal** | Memory (see [memory.md](memory.md)). A page is one subject; a line is one fact on a page. |

IDs and citations:
- An entry is `e:<thread>#<n>`, a whole thread is `t:<thread>`, a line is
  `l:<hex>`, and a page is `p:<slug>`.
- A citation into the other pool carries its pool: `[general/p:…]`. Only
  private memory may cite general memory, never the reverse.

## core/keyring

```ts
new Keyring(home, argon2?, kdfIter?)                      // tests only pass cheap Argon2 and kdfIter 1
unlockSelf(passphrase: string): Promise<void>            // self.db only; a wrong passphrase (SQLITE_NOTADB) is WrongPassword, any other open error is thrown as it is
unlockUser(userId: string, password: string): Promise<void>
saveUserKey(userId) / forgetSavedKey(userId) / hasSavedKey(userId)   // "save credentials"
saveSelfPassphrase(p) / forgetSelfPassphrase() / hasSavedPassphrase()
changeSelfPassphrase(current, next): Promise<void>        // rekeys self.db; wrong current is WrongPassword
unlockSaved(): Promise<boolean>                           // at start: the saved passphrase
loadSavedKey(userId): Promise<boolean>                    // at start: each saved user key
closeSelf(): void                                         // locks self.db again
// core/src/bootstrap.ts:
bootstrap(keyring, { passphrase, name?, seed, admin: { login, password, profile } }): Promise<User>
  // self.db, the persona seed, self.name, the first administrator (key in memory); admin init and
  // POST /api/setup both call it; on any failure self.db and users/ are removed
// core/src/persona.ts: selfName(self) (default "Lyrica"), setSelfName(self, name), checkName(name) (1–40, one line)
// CORE_LIMIT (12,000 characters of SOUL, STYLE and REGISTER as coreText joins them, measured with a 40-character name);
// PersonaStore.apply and PersonaProposals.propose refuse a core file that would go over it
hasUserKey(userId: string): boolean
subkey(userId: string, purpose: "pool:general" | "pool:private" | "home"): Buffer  // HKDF-SHA256
lockUser(userId: string): void                          // calls each onLock listener first, then drops the key
onLock(fn: (userId: string) => void): void               // Users closes the user's shared user.db here
```

- Pool databases (Memory) and the encrypted home workspace (Workspace) each
  use their own `subkey`. Never use the raw data key for them.

- Each user has a random 256-bit data key, wrapped by Argon2id of their
  password. Changing the password rewraps the key. The data is never
  re-encrypted for a password change.
- self.db's passphrase goes through SQLCipher's own key derivation (PBKDF2,
  256,000 rounds). Tests set `kdfIter` (and `LyricadOptions.kdfIter`) to 1
  so each open is quick; a self.db opens only with the count it was made
  with. Nothing outside tests sets it.
- Keys live only in daemon memory, or in systemd credentials when saved:
  sealed with `systemd-creds encrypt --user` (systemd 256 or later), the
  secret on stdin. At start lyricad runs
  `systemd-creds decrypt --user --name=lyrica_<name> <file> -`, reading plaintext only from stdout into
  memory. Missing, failed or empty credentials stay locked; logs contain
  only the credential name/id and error class, never stderr or secrets.
- Wiping memory (`POST /api/u/:userId/admin/wipe` with `WipeRequest { password, understood, keepSkills? }`, administrators, the administrator's own password; `GET` the same path for what still runs; `lyrica admin wipe` while lyricad is stopped) answers `WipeResult { wiped, busy: WipeBusy[], filesLeft? }` (`filesLeft`: some thread files couldn't be removed, and the next unlock and the nightly sweep try again). While anything runs it only sends stops (`wiped: false`); otherwise core's `wipePools(keyring, users)` deletes every pool and marks every user, `finishWipe(self, userId, userDb)` clears `WIPED_USER_TABLES` once their key is here, and `homeWiped` clears the home mark once their thread folders are gone (`wipePending`, `homeWipePending` read the marks). `KEPT_USER_TABLES` names the rest; a new user.db table goes in one of the two. `POST`/`GET /api/u/:userId/me/wipe` (any user, their own password) is the same for that user alone, through `wipePools(keyring, users, userId)`. With `keepSkills`, `wipePools(…, keepSkills)` sets each pool aside as `<pool>.keep.db` and `Memory.carrySkills(userId)` (called by lyricad's finish, at once or at the next unlock) copies its active universal skills into the fresh pool with `SkillLibrary.restore` and deletes it; project skills and drafts go. See [daemon.md](daemon.md#wiping-memory).
- Deleting a user (`POST /api/u/:userId/admin/users/:targetId/delete` with `DeleteUserRequest { password, understood }`, administrators, the administrator's own password, never themselves; `GET` the same path for what of theirs still runs; `lyrica admin user remove <login>` while lyricad is stopped) answers `DeleteUserResult { deleted, busy: WipeBusy[] }`. While their work runs it only sends stops (`deleted: false`); otherwise lyricad locks them, `Users.deleteUser` removes every self.db row naming them, `Keyring.dropSavedKey` removes a saved key, and `Users.removeUserFiles` removes `users/<id>/`, retried at the next unlock if it fails. See [daemon.md](daemon.md#deleting-a-user).
- Changing the self.db passphrase (`POST /api/u/:userId/admin/passphrase/change` with `PassphraseRotate { current, next }`, administrators; `lyrica admin passphrase`) rekeys self.db in place and re-saves a saved passphrase (if the re-save fails, the saved copy is removed and the response carries a note to save it again); a wrong `current` is `403`. See [daemon.md](daemon.md).

## core/users

```ts
class Users {
  createUser(login, password, profile: Omit<Profile, "previousNames">, { admin }): Promise<User>  // first user must be admin
  authenticate(login, password): Promise<User>               // also unlocks the user's key; Argon2 runs for unknown logins too
  changePassword(user, oldPassword, newPassword): Promise<void>  // rewraps the same data key; clears passwordSetBy
  setPassword(actor: User, actorPassword, target: User, newPassword): Promise<void>  // admin, confirming their own password (AuthError); the key from its recovery copy, under the new password
  checkPassword(user: User, password): Promise<boolean>     // is it theirs; unlocks nothing
  passwordSetBy(userId): { by?; at } | undefined             // an administrator set it and the user hasn't changed it since; no `by` once that administrator is deleted
  setAdmin(actor: User, target: User, admin: boolean): void  // refuses to demote the last admin
  updateProfile(actor: User, target: User, change): Profile  // self, or an admin; a rename appends to previousNames
  listUsers(actor: User): User[]                             // admins see everyone, others themselves
  checkDelete(actor: User, target: User): User               // Forbidden unless an administrator deletes another user, so one always remains
  deleteUser(actor: User, target: User): void                // one self.db transaction, secure delete on: the row (wrapped key, recovery copy) and every row naming them; marks them in `delete.pending`
  pendingDeletes(): string[] / removeUserFiles(userId)       // deleted users whose `users/<id>/` is still on disk; removes it (home unmounted) and clears the mark
  link(a: User, aPassword, otherLogin, otherPassword): Promise<void>  // the same person's users; both passwords
  unlink(actor: User, other: User): void
  linked(userId): string[]
  stayUnlocked(userId): boolean / setStayUnlocked(userId, on)   // in user.db, default on
  get(id): User | undefined; find(login): User | undefined; all(): User[]
  userDb(userId): UserDb                                     // the user's user.db (Locked while locked); see below
  closeUserDb(userId): void                                  // at Lock (Keyring.onLock), deleteUser and removeUserFiles
}
type UserDb = Borrowed                                       // core/db.ts: Omit<Db, "close">, a connection its owner closes
```

- **One user.db connection per user.** `userDb` opens the user's user.db
  at first use (migrating it once per process) and every caller shares
  that connection until the user is locked or deleted; a caller never
  closes it, and its type has no `close`. Each borrow checks the key is
  here, so a locked user's database can't be read through it. The pool
  databases are not shared this way: each view opens its own connections
  (core/store, below), because a wipe deletes pool files, and a shared
  connection would keep a wiped pool readable until it closed.

```ts

interface Profile {
  displayName: string;                       // changeable at any time
  pronouns: { subj: string; obj: string; poss: string; possPro: string; refl: string };
  previousNames: { name: string; until: string }[];   // appended on rename
  accent?: string;                           // the user's colour in the web UI, "#rrggbb"
  monogram?: string;                         // one or two letters
  timeZone?: string;                         // IANA name ("Europe/Vienna"), checked by checkProfile; unset: the server's
}
```

- **Where things live.** `self.db` holds a `users` index: login, admin flag,
  profile and wrapped key. It also holds global `settings` (such as
  `sleep.time`), the persona's revisions, `user_links`, and the
  `persona_proposals` that users have sent on (`PersonaStore.proposals`,
  `decide`).
  - The wrapped key has to be readable before the user's own databases can
    open. Beside it, `recovery_wrap`: the same data key under the server's
    recovery key (`settings` 'recovery.key', made once), so an administrator
    can set a new password without losing data (DESIGN.md, "Users").
    `password_set_by` and `password_set_at` record an administrator's reset
    until the user changes the password. Schema changes are migration steps
    (`core/migrations`, "Schema versions").
  - The profile and admin flag must stay readable and editable while the user
    is locked, so the admin panel and `render` keep working.
  - Each user's `user.db` holds that user's settings. Their memory lives in the
    pool databases.
- The theme (device, light or dark) is a display setting in `user.db`.
- **Persona proposals start in the originating user's `user.db`**, encrypted
  with that user's key, where only they can read, edit, drop or send them on:
  `PersonaProposals.propose(view, threadId, …)` (the owner comes from the
  thread view), `drafts`, `edit`, `drop`, `send`. Sending copies the proposal
  to `self.db` with `sent_by`, `edited` and its base revision, and `decide`
  refuses a stale one unless told to overwrite. A proposal from an
  administrator's own General conversation or dream is sent at once; one
  from a Private thread view, an administrator's too, stays a draft marked
  `private` (`Draft.private`), since an approved change reaches every
  prompt, cloud ones included. There is no other way to write a proposal
  into `self.db`.
- **A browser session holds only linked users.** Logging in as a user not
  linked to the session's users ends the session first. Each user's "stay
  unlocked after logout" choice lives in their `user.db` (default on).
- The **login name** is separate from the display name, so renaming never
  affects signing in.
- Pronoun presets are she/her, he/him and they/them, plus a custom option that
  fills in all five forms.
- `subj` is used only in live prompts (for example, "Sam's pronouns are
  they/them"). It is never substituted into stored memory.

## core/shares

```ts
class ThreadShares {                                          // thread_shares in self.db: a copy in transit between two users
  send({ from, to, title?, pool, unlogged, localOnly, entries: ExportedEntry[] }): string  // refuses from === to; a private thread is local-only
  forUser(to): PendingShare[]                                 // { id, from, to, title?, pool, unlogged, localOnly, entryCount, createdAt }, newest first
  get(id, to): ShareContents | undefined                      // with its entries; the recipient only
  remove(id, to): boolean                                     // accepted or declined
}
```

- `thread_shares` is self schema step 2 (`core/migrations`, expand only;
  `THREAD_SHARES_SCHEMA` in `core/src/db.ts`).
- The entries are what `exportEntries` gives: the conversation alone, each
  with whether it was written unlogged, chained so Pi reaches the first. The
  recipient's `lyricad` imports them into a thread of the pool they choose; a
  private share goes only to Private, and a local-only share's copy is
  local-only (`core/models.setLocalOnly`).

## core/mentions

```ts
toStored(text: string, speaker: UserId): string              // {user}, {user:obj}… → [[u:ID]], [[u:ID:obj]]…
render(text: string, profiles: (id) => Profile | undefined): string   // tokens → current names and pronouns; a deleted user → FORMER_USER ("a former user"), they/them
queryTokens(query: string, profiles: Map<UserId, Profile>): …  // see below
THREAD_MENTION                                                // [t:<id>], [e:<id>#<n>], [general/t:<id>]
renderThreadMentions(text, titleOf: (id, pool?) => string | undefined): string   // each mention → current title, or "a forgotten thread"
```

- **Thread mentions** stay IDs in everything stored; only display swaps in
  the title. The web shows the title as a link; text with no link (Read aloud) goes
  through `renderThreadMentions`. A mention in a general thread never
  resolves a private thread.

- Every write of a line or page goes through `toStored`, and every read path
  goes through `render`. See [memory.md](memory.md#names-and-pronouns).
- **Search must keep the literal words.** A user's name in a query (current or
  previous) adds that user's token as an *alternative*. It never replaces the
  word.
  - Example: with a user named Al, "Al-ion battery" must still match lines that say "Al-ion".
  - `queryTokens` returns the name matches found in the query, as names and
    user IDs. The Memory thread builds the full-text query from them, as
    word OR token.

## core/store: the privacy boundary lives here

```ts
class Memory {                                // new Memory(keyring, users)
  openThreadView(userId, pool): PoolView      // conversations, tools and sleep
  openOwnerView(userId): OwnerView            // memory browser only
}
interface PoolView { pool; own: PoolStore; reads: PoolReader[]; close() }
// general: own = general.db, reads = []
// private: own = private.db, reads = [general.db through a read-only connection]
searchView(view, query, opts) / resolve(view, id) / readView(view, id)   // across a view's pools; readView refuses a journal entry and sleep's threads
```

`openThreadView` is the **only** place that hands out store handles for
conversation work. Context assembly, tools and sleep receive a `PoolView` and
nothing else. No code path gives a general view a private handle.
`createLyricaExtension` refuses any view that `openThreadView` didn't make.

`PoolReader` (read-only) and `PoolStore` (adds writes) methods, by area:

| Area | Methods |
|---|---|
| Threads | `createThread({ interface, parent?, subagent?, child?, unlogged?, title?, project? })` (a child of a child is refused), `setProject`, `foldThread(projectId, threadId, childrenOnly?)` (existing `daughters` become project siblings, preserving entries, steps and wake-ups), `detachThread(id)` (a child thread that is not a subagent or a project's thread loses its parent and `child`, its entries kept), `setGoal`, `projectOf`, `projectThreads`, `listThreads({ includeHidden?, parent?, children? })` (`children: true` lists the non-subagent child threads), `daughters(id)` (those and theirs, at any depth), `getThread` (`Thread.child`), `setHidden`, `setUnlogged`, `appendEntry(threadId, { piId, role, data, text }, at?, { unlogged? })` (`unlogged` stores one entry unlogged in a logged thread, for an imported share), `loadEntries`, `lastPiId(threadId)` (the last entry's Pi ID after the session header, a new entry's parent, read without loading the thread), `entryWindow`, `entryPage({ before?, from?, roles?, limit })` (entries carry `pinned`; each row is read whole, images and all, so a caller asks for the few entries it needs), `entriesWithCall(threadId, callId)` → `{ n, data }[]` (the agent's replies and tool results whose stored JSON names that tool call, matched in SQL so a long thread isn't read whole; the fold and suggestion routes check the matches), `setTitle`, `exportThread`, `forgetThread(id, author, { children?, keepMemories? })` (forgets its subagents' threads; other child threads go too with `children`, else they are kept with no parent and `child` cleared; without `keepMemories`, every line citing the thread or its entries goes but a user's, each page left empty with no words of a user, a project's pages with the project, and the dreams that read any of it; `keepMemories`, for sleep's own threads, removes no line and leaves a text-free thread tombstone `t:<thread>`), `forgetThreads(ids, author, opts)` (the same for several, deepest first, in one transaction, their search rows dropped in one pass and the index merged once; a thread already gone is skipped), `getThreadTombstone(id)` → `{ deletedAt } \| undefined`, `branchThread(threadId, n, { title? })`, `truncateThread(threadId, fromN, author)` → `{ removed, pins, subagents }`, `subagentsSince(threadId, fromN)`, `copyEntries(from, to, { upTo? })` (a thread's entries into another, for forks and branches), `exportEntries(threadId)` → `ExportedEntry[]` (the conversation alone, for Share with: `conversationOnly` drops the agent's context, memory tool calls and results and thinking, and strips citations; `MEMORY_TOOLS` names the tools; each entry keeps its `unlogged` flag, and a Pi `parentId` left out is replaced by its nearest ancestor that travels), `importEntries(threadId, entries)` (into an empty thread of this pool, as its own entries, indexed unless written unlogged; an entry without the flag, from a share stored before it existed, is unlogged, and a parent missing from the entries before it becomes the entry just before), `entriesMentioning(needle)` → `{ thread, n }[]` (where an upload is still mentioned), `threadsMentioning(needles)` → thread IDs whose entries or draft hold one, `pathsMentioned(threadId)` → the `/workspace` and `/shared` paths its entries (but reasoning and image bytes) and draft name (`workspacePaths`; the files a child thread takes when detached), `rewriteMentions(threadId, needles, rewrite)` → `{ entries, draft }` (a renamed file's mentions: every string of the matching entries but reasoning and image bytes, and the draft, in one transaction, re-indexing changed entries; docs/workspace.md "Renaming keeps links"), `recordRename({ thread \| null, swaps }[])`, `pendingRenames()` and `applyRenames()` → memory IDs (`renames`, respelled into the citing lines by sleep as author `sleep`; docs/sleep.md "Renamed files"), `countEntries(threadId, role)` (such as its compactions) |
| Pins | `pinEntry(threadId, n, pinned)`, `pins(threadId?)` → `PinnedEntry[]` (one thread's, or the pool's), oldest first |
| Reactions | `react(threadId, n, emoji, by, on)` → `Reaction[]` (`{ emoji, by: string[] }`, `by` user IDs or `LYRICA_REACTS`); `entryPage` entries carry `reactions`. Pool schema step 2 (`entries.reactions`, JSON) |
| Skills | `skills` → `SkillLibrary` for this pool (core/src/skills.ts): a skill is universal (`project` absent) or belongs to one project chat (`project`). `all()` (active and waiting; declined drafts stay out; waiting first, then name and project), `declinedCalls()` (their save_skill calls, for the cards), `active()` (every active skill of the pool), `visible(project?)` (active universal skills, plus a project's own when it is given, one name each and the project's own winning), `read(name, project?)` (the project's own first when a project is given; otherwise universal), `byCall(call)`, `hasProject(id)`; a store's also `put(input)` (the person's own universal skill, active at once, replacing a universal skill of that name), `propose(input, thread, call, project?)` (the agent's draft: always waiting beside the active skill of its name and scope; a project thread's draft keeps its project chat; one draft of a name waits at a time, so the same thread replaces its own and another thread's is refused), `approve(name, scope?, call?)` (a draft from a project thread takes `"project"` or `"universal"`; replaces the active skill of that name and scope; outside a project it is universal; `call`, the save_skill call of the draft the person read, throws `DraftReplaced` when another waits by now), `decline(name, call?)`, `remove(name)` (every version in every scope), `importSkill(draft, project?)` (theirs and active; project must exist in the pool; `{ name, duplicate }`, renaming to `name-2` in that scope rather than replacing anything), `restore(skills)` (kept through a wipe: active universal skills only; project skills dropped). `exportSkills(skills)` writes `project:` for a project skill; `parseSkills(text)` reads it; `checkImport({ general, private }, texts, pool?)` reports project skills whose project chat isn't in the pool they would go to; `importSkills({ general, private }, texts, pool?)` imports each to `pool` or its exported pool (private when absent), keeps a project skill only when its project chat is in that pool, and skips it otherwise. lyricad's `GET …/skills` → `Skills` (with `declined`, those calls; `projectTitle` on a project row), `POST …/skills` (`SkillChange`) → `SkillInfo`, `POST …/skills/:pool/:name/approve` (`SkillApprove`, scope and call as above) and `…/decline` (`SkillDecline`), each 409 on `DraftReplaced`, and `DELETE …/skills/:pool/:name` (each → `Skills`) reach a shown pool's store through its thread view (docs/daemon.md, "Memory browser and settings"); `POST …/skills/export` → `SkillsExport`, `POST …/skills/import/check` (`SkillsImport`) → `SkillsImportCheck` and `POST …/skills/import` (`SkillsImport`) → `SkillsImportResult` use them through the owner view. `checkSkill` and `SKILL_LIMITS` (name 64, description 200, body 8000, 100 per pool). The key of `skills` is `(name, state, project)`. |
| Artifacts | `artifacts` → `ArtifactLibrary` for this pool (core/src/store/artifacts.ts; pool step 17's `artifacts` and `artifact_versions`): `list({ threads? })` → `Artifact[]` (`id`, `pool`, `title`, `kind`: `html`, `svg`, `markdown` or `react`, `thread?`, `path?`, `version`, `size`, `createdAt`, `updatedAt`), newest change first; `get(id)`; `byPath(thread, path)`; `movePath(thread, from, to)` (a file or folder renamed in the Files panel); `versions(id)` → `{ n, author, size, createdAt }[]`, newest first; `read(id, n?)` → `{ kind, n, bytes, built? }`; a store's also `create({ title, kind, thread?, path?, bytes, built?, author })`, `addVersion(id, { bytes, built?, author, path?, title? })`, `publish({ thread, threads?, path, kind, title?, artifact?, bytes, built?, author })` → `{ artifact, created }` (a version of `artifact` when it belongs to `thread` or one of `threads`, else of the artifact `thread` published from `path`, else a new one; the same bytes add no version; another kind is refused), `restore(id, n, author)` (that version again as a new one), `rename(id, title)`, `delete(id)`, `forgetThread(thread)`. `author` is `lyrica` or `user`. A version is at most `ARTIFACT_LIMIT` (16 MiB), a title at most 120 characters, and a version never changes once written. `forgetThread` deletes a thread's artifacts with it, its memories kept or not. `artifactKind(name)`, `artifactExtension(kind)` and `titleFromName(name)` map file names; `ArtifactError` is a problem with what was given. |
| Command output | `outputs` → `CommandOutputs` for this pool (core/src/store/outputs.ts; pool step 18's `command_outputs`, deleted with the thread): `save(thread, CommandOutput, output)` (replaces; then empties the thread's oldest outputs past `OUTPUT_LIMITS.threadBytes`, 256 MiB), `get(thread, id)`, `text(thread, id)`, `byCall(thread, call)`, `list(thread, kind, q?)`, `lastNumber(thread, "c" \| "j")`. `CommandOutput` is `{ id, call?, kind: "call" \| "job", name?, place, command, cwd, startedAt, endedAt?, state, exitCode?, reason?, bytes, dropped }`. `KeptOutput` keeps one command's first `headBytes` (1 MiB) and its end within `keepBytes` (16 MiB), `cutMarker` marking the cut; `sortOutputs`, `outputPage`. Reached by `Workspace` through `WorkspaceOptions.outputs(t, fn)`, which lyricad gives the thread's own view |
| Drafts | `draft(threadId)` → `{ text, updatedAt }` or undefined, `setDraft(threadId, text)` (empty deletes it); one per thread, gone with the thread. Pool schema step 3 (`drafts`) |
| Projects and scope | `projectPages(includeHidden?, query?)` (owner view only, logged projects with optional page metadata and line counts), `projectFor(threadId)` (the project chat a thread belongs to), `mainPageOf(projectId)`, `mainPage(projectId, author, run?)` (`p:project-<id>`, made if it isn't there), `setProjectInstructions(projectId, text, author)` (on the main page, apart from its lines; a user only), `outsideMemory(projectId)` / `setOutsideMemory(projectId, on)` (`threads.outside_memory`, off for a new project), `inAreas(id, areas)`. `Areas` is a list of project IDs and `null` (outside projects). `scopeOf(view, threadId)` → `Scope { project?, stores: { prefix, store, areas }[] }` is what a thread may read: its project's area, plus `null` in each readable pool when it is outside projects or its project's Outside memory is on (docs/memory.md, "What a conversation is given") |
| Lines since | `linesSince(since, areas)`: lines written after `since` in `areas`, oldest first (the wake phase's lines since the last WAKE) |
| Writing memories | `createPage({ title, summary, project?, slug? }, author, run?)` → page ID, `editPage(id, { title?, summary? }, author, run?)`, `aboutPage(author, run?)` (`p:about-user`, made if it isn't there), `addLine(pageId, text, { author, thread?, sources?, replaces?, run? })` → line ID (`replaces` puts the words in that line's place, its ID kept and the old words a revision; `thread` is recorded on the revision), `mergeLines(ids, text, author, run?)` (sleep: one line in the first one's place with every source the lines had; a user's line is refused), `moveLines(ids, toPage, author, run?)`, `putWake(text, author, run?)`, `addJournal(text, author, read?)` (`read`: the IDs of what the dream was shown, kept in `dream_reads`; a deletion removes the journal entries whose dream read what went, docs/memory.md "Deletion"), `forgetDreams(ids, author)` → count (plain code, for a private pool's dreams that read deleted general memory; `dreamReads(prefix)` and the other pool's `wasDeleted(id)`, which follows a line sleep folded into another, are what `dreamsOnDeleted(view)` reads). A line or page a user wrote or edited (`user`) is changed only by a user. For agent writes, `addLine` resolves branch copies to the original message ID and refuses excluded sources, including on corrections. Every write obeys `MEMORY_CAPS` (`core/src/store/caps.ts`: line 500, page 16,000, about 16,000, index 25,000 characters): one past a cap throws, saying what to merge or shorten, and nothing is cut. `run` records how the memory was before, in `sleep_runs.undo`, for Undo. Every write (lines, pages and edits, WAKE, journal, sleep items, project instructions) passes text, title and summary through `removeSecrets` (core/src/secrets.ts) first; matches become `[secret removed]`. Nothing carries a tag (docs/memory.md, "No tags") |
| Any memory, by ID | `get(id, { raw? })` (a page comes with its `lines`, each `{ id, text, origin, author, user, sources, createdAt, updatedAt }`, and its `text` is the lines rendered; a line comes with its `page` and `sources`), `edit` (a page's title, summary and lines, one line per row: an unchanged row stays its line, a new row is the user's line, a missing line is deleted), `restore`, `delete`, `deleteMany` (a line the user deletes leaves a text-free tombstone and excludes its source messages from new memories; a page takes its lines; any user deletion clears every run's `undo`) |
| Reading for the prompt | `getWake`, `pageIndex(areas)` → `{ id, title, summary, project?, updatedAt }[]`, `projectsIndex()` → each project's main page title and summary, `pageSection(lineId, radius)` → the line with its neighbours and its page's title, `counts(areas?)` → `{ pages, lines }`, `listJournal`, `journalHistory({ limit, offset, q })` → `{ entries, total }`, `userIntroduced` |
| Search | `search(query, { kinds, limit, areas, excludeThread, keepBefore, vector, text, hide })`, returning `{ id, kind, snippet, score, at, origin, page?, title? }` over lines and logged entries, never the journal, by words from two FTS5 tables (`search_lines`, `search_entries`, each ranked by BM25 and merged by score when both kinds are asked for) (`areas`: only pages and conversations of those projects, or outside projects for `null`; `searchView(scope, query, { …, vectors })` runs it over each store of a thread's scope with that store's areas and that pool's vector (`vectors: { general?, private? }`), merging the stores' word lists by score and their meaning lists by model before the fusion (`ranked(query, opts)` → `{ words, meaning? }` is a store's two lists before `fuse`); `wordsOnlyPools(scope, vectors)` names the pools it searched by words alone; `text: true`: each hit also carries its whole searched text as `text`, for automatic recall's reranker, docs/memory.md "Reranking"; `vector: { model, values }`: the query's vector; hits by meaning from `nearest(model, values, limit, kinds?, accept?)`, cosine at or above `VECTOR_FLOOR`, only of `kinds` and of what `accept` takes (search passes the areas and `hide`) before the cut, one scan widened up to `SCAN` (2,000) only while kept hits turn out empty, scanned in memory with the same results as a scan of the table (`store/vector-cache.ts`; `warmVectors(model)`, awaited before a search with `vector`, brings the pool's vectors into memory without holding the event loop; `forgetVectors(pathPrefix)` lets go of what is held under a user's folder), join the keyword hits by reciprocal rank fusion, `RRF_K`, docs/memory.md "Recall by meaning"; `origin`: who wrote a memory, or `user` or `lyrica` for a user or assistant entry, unset for a tool result; a user-role entry lyricad wrote, such as a message from another agent thread, a watch, a wake-up or a routine, is `lyrica`; `at`: when an entry was said or a line last changed);  a store's `unembedded(model, limit, excludeThreads?)` → `{ id, kind, text, seen, row }[]` (indexed items with no vector from `model`, read by the index of `search_rows.model`, never sleep's entries nor those of `excludeThreads` or the lines citing them; a message by its spoken words, empty for one with none; `seen`, `row`: the index text and row as read), `putVectors(model, [{ id, kind, vec?, refused?, seen?, row? }])` (float32 vectors; `vec` left out marks an item skipped, `refused` one whose text the model refused; a row with `seen` is stored only if the index row `row` still holds that id and text; another model's rows are dropped, and their items wait for this model), `vectorCount(model)` → `{ done, refused, left }` (items the model has been through, a vector or skipped, of those the ones it refused, and those left, never counting sleep's entries); `searchMessages(query, { limit, before?, threads? })` → `MessageHit[]` (`thread`, `n`, `role`, `text`, `createdAt`): the user's messages and the agent's replies from the same index, every word of `query` as a word or a word's start (`searchWords`), newest first, before `before`, in `threads`; an entry a rewind removed while a branch keeps its copy is found at the copy |
| Lineage | `cameFrom`, `usedIn`, `restsOn(threadId)` (whether a line cites the thread or one of its messages, or a page came out of it as a project), `formerProjects(id)` (the deleted projects a page, or a line's page, came out of, as `t:<thread>`), `revisions`, `revisionHistory(id, { limit, offset, q })` → `{ entries, total }` (newest first), `isExcludedSource(entryId)` (whether the canonical message ID is excluded from new memory extraction, [Tombstones](memory.md#tombstones)), `editedSince(since)` |
| Recall counts | `countRecalls(ids, how, at?)` (a store's; `how` is `"recalled" \| "searched" \| "opened"`; lines and pages only, per UTC hour, rows older than `RECALL_DAYS` (31) dropped), `recallCounts(since)` → `RecallCount[]` (`{ id, hour, recalled, searched, opened }`, oldest first). Deleting a memory deletes its rows. IDs and numbers only (docs/memory.md, "Recall counts") |
| Sleep runs | `startSleepRun`, `updateSleepRun`, `recordSleepRun` (a skip), `listSleepRuns`, `sleepRunHistory({ limit, offset, q })` → `{ entries, total }`, `getSleepRun`, `watermark`, `sleepMaterial(since, until)` → `{ threads (each with its `project`), edited, changed (pages) }`, `deletedSince(since, until)` (memory, a thread or turns, by anyone but sleep in that window), `holds(id)` (whether a cited ID still leads to a memory, a thread or an entry), `sleepChanges(from, to)` → `{ lines (made), edited (lines it rewrote, merged or moved), pages, journal, wake? }`; `startSleepRun(reason, until, startedAt?)` and `recordSleepRun(reason, skip, at?, startedAt?)` take the time the run began, before its renamed-files step; `undoableRun()` (the newest run not skipped, once ended), `sleepUndoBlock(runId)` → why not, in words, and `undoSleepRun(runId, author)` → `{ removed, restored }` (a person only; docs/sleep.md "Undo"; the run becomes skipped as `undone`); `sleepFocus()` → `{ text, setAt }`, `setSleepFocus(text, author)` (a person only, at most `SLEEP_FOCUS_LIMIT` 300 characters, empty clears) and `clearSleepFocus(before)` (`sleep_focus`; docs/sleep.md "Focus") |
| Sleep items | `addItem`, `listItems`, `getItem`, `startItem(id, threadId)`, `dismissItem`, `itemForThread`. Items, like the journal and WAKE, store `{user}` as a mention token, and the readers give it back as the name |

IDs:
- `e:<thread>#<n>` for an entry, `t:<thread>` for a thread;
- `l:<hex>` for a line, `p:<slug>` for a page;
- `j:<date>-<hex>` for a journal entry, `wake` for WAKE;
- from a private view, general memories carry `general/`.

The extension extracts each entry's searchable `text`, which keeps core free
of Pi. Calls to the memory tools, their results, and the per-turn message
aren't indexed, so recall doesn't echo itself.

Authors are `lyrica`, `sleep` or `user:<id>`.

**Editing.** Every `edit` stores a revision. `restore(id, revisionId, author)`
brings back an earlier version as a new revision. Each edit:
- keeps or creates mention tokens: the input is stored form, or `{user}`
  placeholders;
- re-derives citations;
- updates the search index in the same transaction.

Sleep reads `editedSince(watermark)` so it can treat user edits as
authoritative.

**User-introduced memories.** Through the owner view, a user adds pages and
lines (`createPage`, `addLine`, `edit` with `author: user:<id>`), with any
inline links (`t:`, `e:`, `p:`) or none. Each line and page records its
origin (`lyrica`, `sleep` or `user`) and whether a user wrote or edited it
(`user`), and the browser filters on it. The agent and sleep never change,
merge, move or delete a user's line or a user's page fields: the store
refuses. The one exception is `applyRenames`: a renamed file's paths are
respelled in a user's lines too, as a revision by sleep that keeps the
renames, and the line stays the user's.

**Owner view.** `openOwnerView(userId)` gives the signed-in user read and write
access to both of their own pools, for the memory browser.
It is never passed to the extension, a Pi session or sleep.
`exportMemories(owner, refs)` and `importMemories(owner, files, { pool?,
author, keepOrigin?, arriving?, rename? })` move pages with their lines in
and out as Markdown, only through it (docs/memory.md, "Export and import"). `exportBundle(owner, pool, threadId, { children,
memories })` and `importBundle(owner, pool, file, { ids, memories, author,
attachTo? })` (`core/src/store/bundle.ts`) move a thread or project with its
child threads (`bundleThreads` lists them, `bundledMemories` gives the
memories a file of them carries, `ArtifactLibrary.bundledBytes` the size of
a thread's artifacts), entries as stored (`wholeEntries`, `importThread`), the lines
that cite them, on their pages, and its artifacts, the import in one
transaction; with `memories` off the entries are `conversationEntries`. Only
the owner view does either. The caller sets local-only before it calls
`importBundle` (daemon/src/transfer.ts). A thread's files travel as tar
streams made and unpacked inside the sandbox (`Workspace.bundleFiles`,
`unbundleFiles`, `dropThreadFolder` for a failed import).

**Pages can describe folders.** A page has an optional `folders` list of host
paths or machine locations (`<machine>:<root>`). Sleep sets it. `forFolders(paths)` returns the pages
whose folders contain or equal any of the given paths, which is how opening a
folder brings back what the agent knows about it.

**Unlogged threads** (see [memory.md](memory.md#threads-that-arent-logged))
are enforced in the store:
- `create` with an unlogged `parent` always makes an unlogged child, and
  `setUnlogged(false)` is refused on a thread whose parent is unlogged.
- Entries record whether they were written while unlogged. Search, sleep and
  catch-up never see those entries.
- **Removing turns.** `truncateThread` deletes entries from `fromN` on the
  way forgetting does: index rows go, each line with one of those entries
  (or of the subagent threads started in them) as a source goes, with a page
  left empty, subagent threads started in
  those turns are forgotten, and the turns' command output and the artifact
  versions published since go. An entry that still has a
  copy in a branch keeps its lines and search rows, and `entryWindow` finds
  it through the copy. Entry numbers are never reused: `threads.cut` holds
  the highest removed number and `appendEntry` numbers past it.
- **Branches.** `branchThread` makes a child thread (not a subagent) holding
  the entries up to and including `n`, plus that reply's tool results,
  copied as an export copies them (`orig` keeps the source ID). The source
  is unchanged; a branch of an unlogged thread is unlogged.
- Lines can't be saved from an unlogged thread.

**Pins** are a column on the entry (`entries.pinned`), so they live in the
thread's pool: a branch's `copyEntries` copies them, `truncateThread`
removes and counts them, and `sleepMaterial` lists each thread's new pinned
entries (`threads[].pinned`). Sleep skips excluded messages in both the entry range and pins.

**Projects.** `createThread({ ..., project: true })` and
`setProject(id)` make a project of a top-level thread (a child or subagent
is refused; a branch of a plain thread counts as top-level, as it does in the
thread list; there is no way back). `Thread.project` marks it. A project's threads are its child threads; `projectOf(id)`
gives the project chat for the chat or any of its threads, and
`projectThreads(id)` the chat and its threads.
- `projectSlug(projectId)` names the project's main page, `p:project-<id>`;
  `mainPageOf(projectId)` returns it once it exists, and `mainPage` makes
  it. Its `instructions` (at most 5,000 characters) are kept apart from its
  lines: they change only through `setProjectInstructions(id, text, author)`
  (makes the page if needed), by the user or `lyrica` (the `threads
  instructions`; refused for `sleep`).
- A page's `project` is stored on it. A project's threads read and write its
  pages only (`scopeOf`); `foldThread` moves the lines citing only the
  folded thread to a page of the project with the same title.
- `branchThread` of the project chat or one of its threads makes a thread of
  the project (`child`, parent the project chat), so depth stays 1.
- `forgetThread` on a project with `children` also forgets the project's
  pages, a user's words on them too, unless `keepMemories` is set. A project
  forgotten any other way loses its instructions, and its pages become pages
  outside projects in the same pool (`project` NULL).
- `sleepMaterial` marks each thread of a logged project with `project`.

`lyricad` anchors such a branch where its source hangs, or for a branch of
the project chat where it branched (anchors live in `user.db`).

## core/models: the cloud boundary lives here

```ts
type Task = "chat" | "subagent.cheap" | "subagent.strong" | "compaction" | "title" | "watching"
          | "embedding" | "rerank" | "sleep.tidy" | "sleep.dream" | "sleep.wake" | "vision" | "image.fast" | "image.create" | "image.edit" | "image.translate" | "image.upscale" | "video"
          | "speech.transcribe" | "speech.speak";
// vision (Look at images): its own list only, of models with vision; no task follows it. The look tool (extension/src/look.ts)
// calls it for a thread's or subagent's model without vision: the images and the agent's question in, words out.
// The Files panel's Auto-name (POST …/files/auto-name, daemon/src/auto-name.ts) calls it too, one image (or clip's poster) per call, up to three at once, only for names a
// machine made up unless the user ticks Overwrite existing names, with the thread's context.
// chat is named Conversation in the interface (TASK_NAMES). There is no coding task: a thread with a
// repository talks on its chat list, and the coder role on subagent.strong.
type ThinkingLevel = "off" | "low" | "medium" | "high";
const DEFAULT_THINKING: ThinkingLevel = "medium";  // threads think at it unless the person chooses

interface Endpoint {
  id: string;                               // permanent (UUID); the name is a label
  name: string;
  kind: "cloud" | "local";                  // declared by whoever adds it, never inferred
  api: "openai-compatible" | "claude-console" | "host" | "chatgpt" | "codex" | "grok" | "claude";  // a model host is local; a plan is cloud and personal; Claude Console is cloud
  baseUrl: string; apiKey?: string;         // only an OpenAI-compatible endpoint carries its key in the catalog
  consoleKey?: { last4?: string };          // existence and optional masked-display suffix only
  signedOut?: boolean;                      // a plan whose refresh its provider (OpenAI, xAI or Claude Code) refused; the router skips it
  shared: boolean;
  addresses?: string[]; fingerprint?: string;   // a host's addresses, in order, and its pinned key
  unencrypted: boolean;                     // local, plain HTTP, outside this machine and the tailnet
  downSince?: string; stale: boolean;       // stale: unreachable for STALE_DAYS (14)
}
interface Capabilities { contextWindow?; tools?; vision?; embedding?; rerank?; image?; edit?; upscale?; video?; animate?; motion?; videoEdit?; reasoning?: ("low" | "medium" | "high")[];
                         transcribe?: boolean; speak?: { voices: Voice[]; instruct?: true }; useFor?: "fast" | "quality" | "both" }
interface Voice { id; language }                             // language: a primary tag, "en" or "zh"
interface Offering extends Capabilities {   // one model on one endpoint, with a permanent id
  id; endpointId; modelId; displayName?; manual: boolean;
  status: "listed" | "missing" | "gone"; missingSince?;      // gone: missing for GONE_DAYS (30)
  disabled?: true;                                           // switched off in its endpoint's list: only offerings(userId, endpointId) returns it
  digest?; identity?: ModelIdentity; downloaded?; size?; recipe?; separate?;   // reported by a host; useFor inherited from Capabilities
  extend?; longestSeconds?; sound?;                          // a host video recipe that adds to clips (and chains them), its longest video, and whether it renders sound
  upscalesClips?;                                            // a host upscale recipe that upscales whole clips too (its listing does `upscale_video`)
  opensThinking?;                                            // a host's chat template writes <think> itself
  alwaysThinks?;                                             // LM Studio or OpenRouter says it can't turn thinking off, or a host reports levels with no off (a reasoning_effort template)
  price?: { input; output; reasoning?; cacheRead?; cacheWrite?; free };   // OpenRouter's pricing, US dollars per million tokens
  retiresAt?;                                                // OpenRouter's expiration_date
  maxOutput?;                                                // OpenRouter's top_provider.max_completion_tokens
  lmStudio?;                                                 // LM Studio listed it on its own API at the last discovery
  llamaServer?;                                              // a plain llama-server described it on /props at the last discovery: its one level is the template's switch
  server?: "llama.cpp" | "vllm";                             // the server a model host runs it on (its /host/v1/models `server`)
  engine?: "maya" | "strata";                                // what the host runs in llama.cpp's place (its `engine`): never sent `id_slot`
}
type ModelRef = { offeringId: string };
type Entry = ModelRef[] | { same: Task };                   // an ordered list, or another task's list
type Profiles = Partial<Record<Task, Entry>>;              // a preset's or column's table
type Column = "private" | "general";                       // the Tasks table's two columns
type PresetScope = "private" | "general";                  // what a preset may hold
interface Preset { id; name; scope: PresetScope; builtin: "local" | "cloud" | null; entries: Profiles; updatedAt }
interface ColumnState { column; preset: Preset | null; fromPreset: Preset | null; entries: Profiles }

interface CallContext {
  userId; pool; localOnly: boolean;         // always true for private
  threadId?: string;                        // set by callContext; the router reads this thread's local-only switch again before each call to a cloud model
  preset?: string;                          // the thread's own preset; absent is its column. Ignored in private and local-only threads unless the preset is private
  overrides?: Partial<Record<Task, ModelRef[]>>;   // the thread's own lists, which beat the preset
  thinking?: ThinkingLevel;
  thinkingUnset?: boolean;                  // nobody chose the level (thread or user default): it is DEFAULT_THINKING
  fallback?: boolean;                       // Fallback; false: only a list's first entry answers; absent is on
  contextLimit?: number;                    // the most context the thread plans for, below its model's window; inherited by children
  loras?: ThreadLoras;                      // { offering, list: [{ file, strength }] }: the thread's LoRA strengths for that host copy only; inherited by children
}
interface Need { tools?; tokens?; imageTier?: "fast" | "quality"; imageMask?; imageReferences?; animate?; motion?; videoEdit?; extend?; seconds?; loras?: string[];
               sampling?: boolean; first?: string[]; after?: string[] }   // what the call needs from a model; sampling: it sets its own JobSettings; first/after: offering IDs tried before/after the list for one call
interface Resolution { ref: { offeringId }; endpoint; offering; label; profile: string;   // the preset's name, or "Custom"
                       source: "thread" | "preset" | "column"; skipped: { label; reason }[]; remaining: number }
interface Pace { promptTokens; readTokens?; outputTokens; window; ttftMs; genMs; processed }   // counts and times only; a request refused before it read anything isn't counted
interface CallRecord { at; pool; threadId; task; offeringId; label; displayName?; endpointName; kind; fallback?; note?; pace?: Pace; audioSeconds? }
interface AnswerSettings { temperature?; topP?; topK?; minP?; repeatPenalty?; presencePenalty?;
                           frequencyPenalty?; maxTokens?; seed?; stop?: string[];
                           voices?: Record<language, voiceId>; speed? }   // the last two for speak models
type SettingSource = "shared" | "yours";                   // absent: the server's default
type Hub = "huggingface" | "modelscope" | "civitai";
interface ModelIdentity { basename?; sizeLabel?; finetune?; baseModels?: { name?; organization?; repoUrl? }[]; card?: { baseModel?: string[]; baseModelRelation? } }
interface LibraryEntry { key; name; defaultName?; base?: { key; name }; starred; copies: { offeringId; label; rawName; displayName?;
                         endpointId; endpointName; kind; shared; status; downloaded; capabilities; flagged?; size? }[] }
type Use = { where: "preset"; presetId; name; task } | { where: "column"; column; task }
         | { where: "thread"; pool; threadId; task } | { where: "workflow"; name };
interface CleanupItem { endpoint?; offering?; label;   // exactly one of endpoint and offering: what Remove deletes
                         usedIn: Use[]; otherUsers: number; suggestion?: { offeringId; label } }

class Models {                                              // new Models(keyring, users)
  // Endpoints and IDs
  addEndpoint(actor, { name, kind, baseUrl, apiKey? }, { shared? }): Endpoint   // shared: administrators only; baseUrl: no scheme → http:// (local) or https:// (cloud), no path → /v1, a user name or password refused
  addClaudeConsole(actor, { name, apiKey }, { shared? }): Promise<Endpoint>  // verifies the native list before saving; URL and cloud kind fixed
  claudeConsoleFetch(ctx, id): typeof fetch  // General only; native Messages transport, reads this user's current endpoint key at send
  editEndpoint(actor, id, { name?, baseUrl?, apiKey?: string | null }): Endpoint   // keeps IDs and API; no URL changes on a host, plan or Claude Console
  removeEndpoint(actor, id)                                 // each model leaves a tombstone
  releaseHost(ep): Promise<"unpaired" | "in_use" | "failed">   // after removing a host: DELETE /pair/v1 there unless another endpoint (host_pins) pins its key
  endpoints(userId) / endpoint(userId, id) / offerings(userId, endpointId) / offering(userId, offeringId)
  label(userId, id) / find(userId, idOrLabel): ModelRef? / findEndpoint(userId, idOrLabel)
  addModel(actor, endpointId, { modelId } & Capabilities): Offering
  setCapabilities(actor, offeringId, { [cap]?: value | null }): Offering   // by hand wins over discovery
  setDisabled(actor, offeringIds, disabled)                 // off: leaves every preset and column list, and only its endpoint's list shows it
  // Discovery and health
  discover(actor, endpointId): Promise<Offering[]>          // GET /v1/models; a host's /host/v1/models and confirmed recipes
  listError(endpointId): string | undefined                 // why the list read again after a change (install, copy, rename, saved settings, daily reread) failed, until a read succeeds; EndpointInfo.listError for editors
  probe(userId, endpointId, timeoutMs?): Promise<{ state: "up" | "down"; warning? }>
  pageStatus(userId, endpointId, budgetMs = 3000): Promise<{ state; warning?; status?; error?; unpaired? }>   // a probed cloud endpoint is asked at most every 90 s
  reportUp(userId, endpointId) / reportDown(endpointId)     // the health cache: HEALTH_MS = 30 s
  sameModel(userId, offeringId): { offeringId }[]           // same base name and kind, other endpoints
  // Redirects and clean-up
  replace(actor, fromId, toId) / removeOffering(actor, offeringId) / resetIds(actor, endpointId): string / merge(actor, fromId, intoId)
  cleanup(userId): CleanupItem[] / prune(now?) / notice(userId): string[] / tell(userId, line) / dismissNotice(userId)   // tell: adds a line once
  workflowSpec(userId, spec) / reindex(userId)              // Delegation: labels to offering IDs; re-index shared_refs
  // Presets, columns, thread choices and resolve
  presets(userId): Preset[] / preset(userId, id): Preset | undefined
  addPreset(userId, { name, scope }, from: Column): Preset  // a new preset copying a column's table; it does not make the column follow it
  editPreset(userId, id, { name }): Preset / removePreset(userId, id)   // built-ins can't be renamed or removed
  savePreset(userId, id, column) / useColumnPreset(userId, column, id)   // Save to, and following a preset
  column(userId, column): ColumnState / setColumnTask(userId, column, task, value?: Entry | ModelRef)   // editing a followed column makes it Custom
  setThreadModel(userId, pool, threadId, task, list?: ModelRef[] | ModelRef) / checkThreadList(ctx, task, list, stored?): ModelRef[]
  usable(ctx, task, list): ModelRef[]                       // a list taken over from elsewhere, checked, without its switched-off models; may be empty
  setThreadPreset(userId, pool, threadId, preset: string | null) / threadPreset(userId, threadId)
  isLocalOnly(userId, threadId): boolean    // whether the general thread is switched to local-only now
  setLocalOnly(userId, pool, threadId, on) / forgetThread(userId, pool, threadId, { wordsStay? }?)   // wordsStay: memory still holds words of it (restsOn), so its local-only switch stays
  callContext(userId, pool, threadId): CallContext
  childContext(parent, childThreadId, { tier } | { model }): CallContext   // a child under its parent's rules
  inheritContext(parent, childThreadId, { chat? }): CallContext          // a branch: the parent's local-only, preset, thinking, context limit, LoRA strengths, ablate and lists (`usable`)
  resolve(task, ctx, need?, { evenIfDown?, except?, exceptModels? }?): Resolution   // throws CloudModelForbidden, NoModel or Offline
  resolveLive(task, ctx, need?, { probeMs?, probeLast?, exceptModels? }): Promise<Resolution>   // probes first when there is a fallback; asks again before Offline
  callWithFallback(task, ctx, need, call: (r) => Promise<T>, { probeMs? }?): Promise<T>   // the next untried model on isUnreachable; Offline when none answers
  resolveModel(task, ctx, need?): { offeringId }             // resolve(…).ref
  conversationRoute(ctx): string                           // the chat list's stable key for the saved list and routing switches, not endpoint health
  allowed(ctx): { endpoint; offerings }[]                   // local endpoints only when restricted
  textModels(ctx): { id; label; local; vision; paid }[]    // listed chat models the agent may name; paid: metered Claude Console or a known nonzero price
  nextImageModel(ctx, action, need, afterEndpoint): Resolution | undefined // current task list; no probes; next eligible endpoint
  // Images (memory only; caller stores and records results)
  image(ctx, request: ImageRequest, { signal?, beforeSend?: (resolution) => Promise<void> }?): Promise<{ images: GeneratedImage[]; resolution; stopped?; stopCode? }>
  //   stopped and stopCode: message and code when a batch made one image at a time (Codex) ended short of its count; images holds those it made (ImagesCut)
  // ImageInput { bytes: Uint8Array; type: "image/png" | "image/jpeg" | "image/webp" }
  // ImageRequest: create { prompt, tier: "fast" | "quality", size?: { width, height } | aspectRatio?: "w:h" (a host keeps its recipe's area in that shape; a cloud model gets about 1 MP), count?, references?: ImageInput[], loras?: LoraAsk[], ...JobSettings }
  //   | edit { prompt, image: ImageInput, mask?: ImageInput, replace?: boolean, count?, references?: ImageInput[], loras?: LoraAsk[], ...JobSettings }
  //     count: 1 to MAX_IMAGE_COUNT (16), else "image count is 1 to 16"; a cloud provider's own `count` (OpenAI-compatible 10,
  //     ChatGPT 16) refuses more before sending ("this image endpoint makes at most <n> images a call")
  //     JobSettings { steps?: 1-150; cfg?: 0-30; seed?: 0 to MAX_SEED (2^48); sampler?, scheduler?: ComfyUI names; shift?: 0-20; guidance?: 0-30;
  //     negativePrompt?: at most 4096 characters, "" clears, omitted inherits } (JOB_SETTINGS) replace the recipe's for this job only (validateSampling, samplingFields); need.sampling skips a cloud model
  //     ("this image provider does not take steps, CFG, a seed or other sampling settings"; setsJob), so only a model host gets them
  //     LoraAsk { name; strength: -4 to 4 } (at most MAX_LORAS, 4): need.loras skips a model that lacks one ("it takes no LoRAs",
  //     "it has no LoRA called …", and passedOver says so); the host gets the files matchLora finds in the offering's loras (its takesLoras)
  //     replace (with a mask): what's under it becomes something new; host recipes get it, cloud providers ignore it
  //   | upscale { image: ImageInput, scale?, maxSize?, colorMatch?: COLOR_MATCH (lab, wavelet, wavelet_adaptive, hsv, adain, none), seed?: 0 to MAX_UPSCALE_SEED (2^32 - 1) }; each has action: "create" | "edit" | "upscale"
  // GeneratedImage { bytes: Uint8Array; type: "image/png"; width; height; seed? }; no prompt metadata
  // Create passes imageTier to resolution: recipes and cloud offerings skip a useFor tag of only the other tier.
  // Edit passes imageMask: the ChatGPT plan, and a host recipe whose listing says mask: false, are skipped for masks before any input is sent.
  // Create and edit pass imageReferences (how many): a host recipe whose listing takes fewer, or a cloud adapter without references, is skipped before any input is sent.
  // CLOUD_IMAGE_PROVIDERS selects by endpoint.api: openai-compatible (key, any marked model) or chatgpt (the user's own Codex, setCodexImages).
  // A chatgpt plan's only image offering is PLAN_IMAGE_MODEL ("chatgpt-images", recipe "ChatGPT Images"), made by codexImage.
  // Each adapter declares create/edit/mask/references/sizes/count and low/high tier mappings; upscale is host-only.
  // Content refusal throws HostRefused("image_refusal", fixed message; codexImage quotes Codex's declining reply) and stops fallback. Limits/outages fall back.
  // image_no_output means the run succeeded but produced no file. It stops fallback and makes no policy claim.
  // Cloud useFor/image/edit are offerings.hand JSON in self.db (shared) or user.db (personal); no schema step.
  // beforeSend runs on every resolved attempt, including fallbacks, before any image or prompt is sent; a refusal stops the call.
  // Videos (memory only; caller stores and records results)
  video(ctx, request: VideoRequest, { signal?, beforeSend?, onProgress?, first? }?): Promise<{ video: GeneratedVideo; resolution }>
  // onProgress (image() takes it too): JobProgress { queued; progress?: 0-1; busyWith?; loading? } as a model host's job goes (models/progress.ts withProgress, exported):
  // the call carries X-Lyrica-Job: <random token> and GET /host/v1/jobs/<token> is read every 2 s until it ends; a host that
  // hasn't known the job after 5 reads isn't asked again. Cloud models report none.
  // VideoRequest { prompt; image?: ImageInput (its first frame, or with drive the subject who moves); drive?: Uint8Array (an MP4 of at most 1 GiB, MAX_CLIP_BYTES); extend?: Uint8Array (a clip's end to add `duration` seconds to, an MP4 of at most 256 MB, MAX_EXTEND_BYTES, sent with `tail: true`: the answer is only the new seconds; with no image, drive or size); source?: Uint8Array (a clip to edit as the prompt says, an MP4 of at most 1 GiB, with no image, drive, extend or size; `duration` takes its first seconds); size?: { width, height } (multiples of 16, 256-2048) or aspectRatio?: "width:height" (the recipe's area in that shape); duration?: seconds, 1 to LONGEST_VIDEO_SECONDS (60); and JobSettings, as for images, in place of the recipe's; loras?: LoraAsk[], as for images }
  // GeneratedVideo { bytes (H.264 MP4); type: "video/mp4"; width; height; frames; fps; duration; audio; seed?; poster: GeneratedImage }
  // The `video` task's list; only a model host's recipe that does `video` (or `animate`, with an image; or `motion`, with drive; or `edit_video`, with source; or `extend`,
  // with extend) answers, so no clip or first frame reaches a cloud model. A recipe whose `longestSeconds` is under `duration` is skipped
  // ("it makes videos of at most N s"); a host recipe that chains clips (MiniMax H3) answers up to 60 s as one clip.
  // POST /host/v1/videos/create with explicit fields only; two hours at most, per 5 s asked (videoTimeout), since a chain gives each clip two hours.
  // Host image and video jobs send their files, and read their results, as bytes in a multipart form (models/job-files.ts
  // postJob, readAnswer; host/API.md, "Sending files").
  upscaleVideo(ctx, request: VideoUpscaleRequest { video: Uint8Array (an MP4 of at most 1 GiB, MAX_CLIP_BYTES); scale?: 1-4; maxSize?: 256-8192; colorMatch?; seed?: 0 to MAX_UPSCALE_SEED }, { signal?, beforeSend?, onProgress?, first? }?): Promise<{ video: GeneratedVideo; resolution }>
  // The `image.upscale` task's list; only a host recipe that lists `upscale_video` (Offering.upscalesClips) answers ("it doesn't
  // upscale clips"). POST /host/v1/videos/upscale with explicit fields only; two hours at most (VIDEO_TIMEOUT_MS).
  firstVideoModel(ctx): { name; longestSeconds?; extend; sound } | undefined   // the Videos list's first usable model, for the image tool's duration and prompt; no call
  hasVideoModel(ctx): boolean   // the Videos list holds a model that can make a clip of any kind (from a prompt, a first frame, a driving clip or a clip to edit), its host away or not: the image tool offers its clip actions by it (imageReach); no call
  loraModels(ctx, "image.fast" | "image.create" | "image.edit" | "video", asks: LoraAsk[]): { ids; names }   // local models taking every LoRA asked, list order first, for `first`; names: every LoRA they take (loraName); no call
  readImage(ctx, request: { image: ImageInput; as: "comic" | "picture" }, { signal?, beforeSend?, first? }?): Promise<{ scan: string; lines: ReadLine[]; resolution }>
  letterImage(ctx, request: { offeringId; scan; language (a BCP 47 tag); lines: LetterLine[] }, { signal?, beforeSend? }?): Promise<{ image: GeneratedImage; lettered: Lettered[]; resolution }>
  // The `image.translate` task's list (Image translation); only a translation pipeline on a model host (Offering.translates, a host's
  // Headless Koharu) answers ("it isn't a translation pipeline"). readImage posts /host/v1/koharu/read; ReadLine is { line (from 1, reading
  // order), box: [x, y, width, height], vertical, kind: "text" | "sfx", text, language?, crop? }: a comic's text as the host's OCR read
  // it; a picture's ("" text) with crop, its box as PNG bytes in memory, which the image tool has the thread's vision model read
  // (extension/src/look.ts readLines). letterImage posts /host/v1/koharu/letter to that offering only (Need.only), LetterLine { line, to,
  // size?, fit? } (1 to MAX_READ_LINES, 500; each line once; to 1 to MAX_LETTER_CHARS, 2000; size LINE_SIZES 4 to 400 pixels; fit "shrink"
  // | "none"), and answers Lettered { line, size, fit, overflows, small } per line from the Koharu-Lettered header; a host that let the scan go
  // answers not_found.
  imageModels(ctx): { name; actions: ("create" | "edit" | "translate" | "upscale")[]; references?; hosts: string[] }[]   // the models on the Images lists that can do their task, with the local hosts each is on, for the image tool's model and host fields; no call
  modelsOnHost(ctx, tasks: Task[], host: string, named?: string[]): { ids; hosts; known }   // the models on a local host a name asks for: those of `named` there, or the tasks' listed models there, for `first`; no call
  // Thinking and call records
  defaultThinking(userId) / setDefaultThinking(userId, level) / setThinking(userId, threadId, level | null)
  setThreadAblation(userId, threadId, boolean | null)    // thread.ablate.<thread>, on or off, null follows the copy; inherited by children. forgetThread removes it.
  setThreadLoras(userId, threadId, ThreadLoras | null)   // settings key thread.loras.<thread>; checkLoras: up to 8, each once, 0 to 2; follows Replace, merge and Reset IDs for the files the new copy loads; forgetThread removes it
  thinkingFor(resolution, asked, unset?): { level; note? }   // asked defaults to DEFAULT_THINKING ("medium"), also the per-user default; unset (CallContext.thinkingUnset) or an opensThinking model with no levels drops the can't-think note
  mandatoryThinking(offering) / mustThink(offeringId)   // a model whose provider refused thinking off: medium or the nearest level; in memory for the run
  sawThinking(userId, offeringId, { pool, threadId, task })   // a model with no levels thought anyway: clears the can't-think note on that call and drops it from later ones; in memory for the run
  recordCall(userId, { pool, threadId, task, resolution, note?, audioSeconds?, images?, clip? }, { retry? }) / recentCalls(userId, { limit?, threadId?, threadIds?, pool?, speech?: false }): CallRecord[]
  callHistory(userId, { limit, offset, q, pools, threadIds? }): { entries: CallRecord[]; total }
    // GET models/calls/history?project=&pool= restricts both pool and project threads; hidden project pool is 404.
  recordPace(userId, threadId, pace, task?, pool?) / speedsByOffering(userId): Map<offeringId, { tokPerSec?; promptTokPerSec? }>   // medians over the last 20 calls
  usage(userId, pool, threadIds): { threadId; label; kind?: "local" | "cloud"; tokens; input; output; gpuMs?; cached?; measured? }[]
    // Calls plus durable folded counts plus subagent runs at every depth; pool AND thread filtered.
  addCallTotals(userId, pool, threadId, label, kind, input, output): void   // adds one call's counts to call_totals without a call record
  // Hosts and pairing
  pairHost(actor, { name, addresses, code }, { shared?, endpointId? }): Promise<Endpoint>   // endpointId: pair again, IDs kept
  setHostAddresses(actor, id, addresses): Endpoint / fetchFor(endpoint): typeof fetch | undefined   // undefined for a plain endpoint
  hostStatus(userId, id) / hostControl(actor, id, "pause" | "resume" | "restart")   // hostControl answers the whole status after
  hostUpdate(actor, id, { tag?, commit }): Promise<HostStatus>   // the daemon's running version: an update/… tag and its commit, or the commit alone (latest merge); a shared host needs an administrator
  // editEndpoint(actor, id, { name?, baseUrl?, apiKey?, paused? }): paused pauses a plain endpoint or plan (Endpoint.pausedAt); the router skips it
  // Speech: the only way audio reaches a model
  embed(ctx, texts, { query?, signal?, timeoutMs?, only?, beforeSend? }): Promise<{ model; vectors: Float32Array[]; resolution }>   // the Embeddings list, POST /embeddings (OpenAI shape), at most EMBED_BATCH texts; query wraps each in queryText; model is the offering's model ID; only: that offering ID and no fallback (the embedder); CloudModelForbidden, NoModel, Offline
  rerank(ctx, query, texts, { signal?, timeoutMs? }): Promise<{ model; scores: number[] }>   // the Reranking list (a Qwen3-Reranker: Capabilities.rerank), one POST /completions with every text's prompt as a list, read by each choice's `index`, for a yes or no each (core/src/models/rerank.ts); an answer without a verdict for each text throws, at most RERANK_BATCH texts; each score 0 to 1, in order; NoModel when the list is empty; records nothing
  rerankModel(ctx): string | undefined   // the model ID the Reranking list resolves to, without calling it
  hasList(task, ctx): boolean   // whether the context has a list for the task (thread, preset or column), whether or not its machines answer
  embeddingModel(ctx, { evenIfDown? }): { model; offeringId; local } | undefined   // the model the Embeddings list resolves to (evenIfDown: past what failed lately) and whether its endpoint is local, without calling it
  indexModel(userId, pool): { model; offeringId; local } | undefined   // the model a pool's vectors are made with: the first of its own list (Private's column for private), even while down; the embedder's and the query's
  queryVectors(ctx, text, pools, { signal?, timeoutMs? }): Promise<{ general?; private? }>   // a query's vector for each pool from its indexModel, each model asked once, in ctx (a cloud model stays forbidden where ctx is restricted); a pool whose model is forbidden, away or slow is left out and searched by words alone
  localOnlyThreads(userId): string[]        // the user's general threads switched to local-only, and deleted ones whose words memory still holds; their words never reach a cloud model (extension localOnlyWords)
  transcribe(ctx, wav, { language?, signal? }): Promise<{ text; resolution; audioSeconds? }>   // the Dictation list; with no General one, the Private column's; CloudModelForbidden, NoModel, Offline
  speak(ctx, text, { voice?, speed?, language?, instruct?, signal? }): Promise<{ audio: ReadableStream<Uint8Array>; resolution; voice? }>   // raw PCM, SPEECH_FORMAT; instruct (a tone) only to a model with speak.instruct
  speaksWithTone(ctx): boolean   // the context's Read aloud model takes a tone, even while its machine is down
  speechModel(task, ctx): { label; kind } | { reason: "none" | "down"; problem }
  dictationContext(ctx): CallContext        // ctx as given when it has a Dictation list; otherwise local-only
  // Settings
  offeringSettings(userId, offeringId): { ablate?: boolean; values: AnswerSettings; sources: Partial<Record<keyof AnswerSettings, SettingSource>>;
                                          dropped: (keyof AnswerSettings)[]; defaults: ModelDefaults;   // the sampling the model reports as its own
                                          contextWindow: { value; source: "host" | "hand" | "discovered" | "assumed" } }   // assumed: DEFAULT_CONTEXT, 131,072; a turn refuses it (ContextUnknown)
  refreshServed(userId, offeringId, timeoutMs = 1500): Promise<void>   // what a model host or LM Studio serves the model with (context, parallel slots, vision, thinking), read again (before each turn, on Settings)
  rereadLocal(actor): Promise<void>   // the user's local endpoints discovered again, once per daemon run (lyricad, on the first unlock); shared ones as an administrator
  rereadDaily(now?): Promise<void>   // each endpoint not read for a day discovered again, for unlocked users with readDaily on; shared ones by an administrator (lyricad, hourly)
  readDaily(userId): boolean / setReadDaily(userId, on)   // Read model lists daily; on by default
  setOfferingSettings(actor, offeringId, change, scope: "shared" | "mine" = "mine")   // null clears a value; voices change only for the languages given
  // ablate is personal only. For a supporting host copy, textLibrary returns copies[].ablate, default true.
  // Library, tokens, downloads, delete
  textLibrary(userId, { search?, kind?, endpointId?, capability?, offset?, limit? }): { total; entries: LibraryEntry[] }
  setDisplayName(actor, offeringId, displayName: string | null): Promise<void>
  displayNames(userId)                          // current overrides by offering ID, original label and endpoint/model ID
  star(userId, offeringId, on) / starredIds(userId): Set<offeringId> / notThisModel(actor, offeringId, separate = true)
  hubTokens(userId): { hub; shared; last4 }[] / setHubToken(actor, hub, token, { shared? }) / removeHubToken(actor, hub, { shared? })
  hubFiles(actor, hostId, { source, repo, revision? }) / startDownload(actor, hostId, body) / downloads(actor, hostId) / cancelDownload(actor, hostId, downloadId)
  // A single .gguf, .safetensors or .bin. Arbitrary .bin files require a trusted source.
  startUpload(actor, hostId, { name, size }) / uploadPiece(actor, hostId, uploadId, offset, bytes)   // host/API.md "Uploads"
  deleteCopy(actor, offeringId, { confirm?, preview? }): Promise<{ usedIn: Use[]; folder?: string; files?: { path; size; downloaded }[]; preview?: string; deleted?: string[]; left?: { files; reason } }>
                                                            // Return the host's preview on confirmation. A stale preview leaves the offering in place.
  imageLibrary(userId, hostId): { recipes; parts (by role) } / recipe(actor, hostId, recipeId, action)
  copyRecipe(actor, fromHostId, recipeId, toHostId, { check?, folder? })   // recipe action { do: "copy-to", host, check?, folder? }; both hosts manageable;
                                                            // the source's export to the target's import (host/API.md, "Copying a model to another host"),
                                                            // then each of its `copies` carried in 32 MiB pieces (parts/content → uploads), never written to disk;
                                                            // downloads(actor, hostId) marks a carried upload copyFrom (the source's name) and copyStopped (why);
                                                            // a file the target wouldn't start to take is listed there as failed with its error, by lyricad, until copied again or cleared
  // Recipes live in the host's recipes.json; optional useFor: "fast" | "quality" | "both", absent reads as both.
  // recipe action { do: "change", change: { op: "useFor", useFor } } forwards to the host's PATCH and refreshes offerings.
  // A recipe with adaptive edit sizing reports editMegapixels (1–4, default 4). A manager changes this copy's
  // unmasked edit limit with { do: "change", change: { op: "defaults", defaults: { editMegapixels } } }.
  // Discovery caches useFor in offerings' existing found JSON; no database schema change.
  // Host management and serving
  manageHost(actor, hostId, method, path, body?)            // only models/load|unload|pin|reload, gpus/<n>, memory, scan, usage,
                                                            // and workflows[/import|copy|nodes|<name>[/revisions[/<n>[/restore]]]]
                                                            // and recipes/<id>/workflow (host/API.md, "Custom workflows"), rediscovering after a change
  workflowHosts(actor, ctx): { id, name }[]                 // hosts with recipes the actor manages, for the models tool; [] when private or local-only
  servingSettings(userId, offeringId) / setServingSettings(actor, offeringId, settings) / reloadModel(actor, offeringId)
  // Maya extras.vision, extras.mtp ("built-in") and extras.dspark gate vision?: boolean, mtp?: boolean
  // and dspark?: "auto" | "on" | "off". Omit mtp for automatic. See host/API.md for calibration results.
  // extras.mtp "dflash" comes with extras.draftTokens, the most draftMax may be; mtp: false turns it off on vLLM too.
  // settings may carry stretch: { type: "yarn"; factor; originalContext } (host models only); servingSettings returns
  // recommended: { native, stretched?, factor?, originalContext?, source: { hub, repo, revision, at } } | null
  lookupRecommended(actor, offeringId, repo?)               // reads the card through the host's fetch service; administrator (shared) or owner
  // setServingSettings(…, { anyway: true }) saves a stretch above the card's factor (host code above_recommended otherwise)
  hostCopies(actor, ctx): { offering, name, host }[]       // host chat models the actor can manage; [] for a private or local-only ctx
  localCopies(actor, ctx): { offering, name, host }[]      // LM Studio chat models on local endpoints the actor can manage; [] likewise
  localContext(userId, offeringId): { served?, max? } | null   // an LM Studio model's loaded context and maximum; null if not LM Studio
  loadLocalContext(actor, offeringId, contextLength)        // LM Studio: unload, load with context_length, discover; restores on refusal
  setContextLimit(userId, threadId, tokens | null)          // a thread's own context limit (thread_choices.context); ≥ 1024
  downloadHosts(actor, ctx): { id, name }[]                 // hosts model_files and download_model can reach; [] for a private or local-only ctx
  hostDashboard(userId, hostId): string                     // a direct link, at the address that last answered
}
// Also exported: CloudModelForbidden, NoModel, Offline (a NoModel: code "offline", task, tried), PlanWaiting (endpointId, until), ContextUnknown (offeringId, model, canSet), isUnreachable(err),
// HostRefused (with `code`), PairingFailed, HostIdentityChanged, namesTranscriber(modelId);
// SPEECH_FORMAT (s16le, 24 kHz, mono), SPEECH_CONTENT_TYPE, MAX_CLIP_SECONDS (600), MAX_CLIP_BYTES, MAX_SPEAK_CHARS, wavData, wavSeconds, pcmSeconds, LANGUAGE;
// STALE_DAYS, GONE_DAYS, HEALTH_MS, CAPABILITIES, ANSWER_SETTINGS, TASKS, TASK_NAMES (each task in words, for messages), THINKING_LEVELS; isRestricted,
// checkTask, baseName, acceptedSettings(endpoint), payloadFields(…); fingerprint, normaliseCode, pairingProofs,
// hostOrigin; probeUrl(baseUrl, apiKey, timeoutMs?, fetchImpl?), discoverModels, addressesOutside.
```

- **The boundary.** `isRestricted(ctx)` is `pool === "private" || localOnly`,
  and a private thread is always local-only (`setLocalOnly(…, false)` and
  `setThreadPreset` to a general preset on one throw). In a restricted
  context `allowed` returns local endpoints only, `resolve` uses the Private
  column whatever `ctx.preset` says, and a cloud model throws
  `CloudModelForbidden`. Nothing
  falls back across the local/cloud line: outside a general column a list
  keeps to one kind (local where restricted, cloud in the Cloud preset,
  else its first model's). A private preset, and the Private column's
  Custom entries, refuse any cloud model
  (`CloudModelForbidden`) on every write path, including `savePreset`,
  `replace` and `merge`.
- **Offline** is the one shape for "every model in a task's list is away",
  for chat, images and speech alike: `Offline extends NoModel` with
  `code: "offline"`, the `task`, and `tried` (labels and reasons, in list
  order, never text). `resolve` throws it when the list is set and a model
  was skipped only because its machine is down (health cache) or stale;
  a list where nothing fits the call stays `NoModel`. `resolveLive` asks
  the down machines again, once, in order, before throwing it, so one that
  has come back answers. `callWithFallback` runs a call on each model in
  turn: an `isUnreachable` failure (connection refused, reset or timed out,
  a reply cut off, a host's `unreachable`, `paused`, `busy`, `restarting`,
  `unavailable`, `unpaired` or `identity_changed`) marks it down and tries
  the next (a host's `model_unavailable` marks only that model down, for
  HEALTH_MS, and the host stays up for its others; so does `too_big`, a
  model its GPU can never hold, whose reason says retrying won't help); any
  other failure is thrown as is; when none answers it throws
  `Offline` naming every model tried, and never goes round twice. A chat
  turn moves on for the same codes: `replyFailure(text)` is the `HostRefused`
  behind a failed Pi reply's text, and `passOver(endpointId, offeringId, err)`
  marks what failed and says whether another model should answer.
- **Kind is pinned** where an endpoint is made: `addEndpoint` takes it as
  declared, `pairHost` makes a host local, `editEndpoint` can't change it,
  and `replace` and `merge` refuse to cross kinds. `probe` only warns when a
  local endpoint resolves outside loopback, private or tailnet ranges.
  **Claude Console** (`api: "claude-console"`) fixes both Cloud and
  `https://api.anthropic.com/v1`. Discovery and health use native `/models`,
  and the allowed Pi runtime uses `anthropic-messages`. The key never
  enters Pi or Claude Code; core adds it with `anthropic-version` to the
  fixed Models and Messages requests, with redirects disabled. Endpoint
  merges and settings imports cannot change a Claude Console endpoint to
  or from another API. There is no automatic conversion of a Custom endpoint.
  Claude Console keys require a reader with Claude Console support: earlier
  versions read this endpoint API as OpenAI-compatible. A stored key that is
  not a workspace key is refused before any request, and a refusal keeps
  Anthropic's retry guidance so a spend limit is not retried.
- **Subscription plans** (ChatGPT, Codex, Grok; the Claude plan, `api: "claude"`, keeps no tokens in core and is described under "The Claude plan" below). `addPlan(actor, { name, plan, credential })` (personal only),
  `planCredential(userId, id)`, `planAccount(userId, id)` (explicit email or
  account ID only; never tokens), `setPlanCredential(userId, id, credential |
  null)` (null signs it out), `setPlanCatalog(list)` (discovery, from Pi's
  catalogue; set by `lyricad`), `setCodexImages(run)` (ChatGPT Images'
  runner, installed by lyricad: `codexImage` in the user's
  `Workspace.codexBox`; its last argument, `check`, throws if the image may no
  longer be made, and runs at the image's turn), `reportPlanLimit(id, until?)` (limited
  until `until`; without one, an hour, doubled each time the plan is still
  limited within 15 minutes of the guess running out, up to six; a refusal
  during the wait keeps the guess) and `installationId()` (self.db). The
  sign-in is kept in the plan's `api_key` column as JSON; its tokens never leave
  core except into Pi's credential store (`PlanCredentials`, extension);
  image calls consume the resolved access token inside core/models.
- **Endpoint display.** `EndpointInfo` adds optional `keyLast4` (only a
  key longer than four characters, never a plan, and for a shared endpoint
  only to administrators), `planAccount` (an explicit
  email or account ID supplied by sign-in, not decoded from a token) and
  `cloudCapabilities: ("Text" | "Vision" | "Image")[]` for cloud rows.
  Gone offerings do not count; Image needs a marked image/edit offering,
  its provider adapter and a key for an OpenAI-compatible endpoint. Grok
  has no image adapter. A plan's facts hide `PLAN_URLS`. Endpoint names
  accept letters, digits and `-`, up to 40 characters, preserving case.
- **What never crosses.** Full API keys stay in core (`EndpointInfo.hasApiKey`
  and its optional masked-display suffix `keyLast4`). A key belongs in the
  API key, not the URL: a base URL with a user name or password is refused.
  `EndpointInfo.baseUrl` shows whoever can edit the endpoint (its owner, or
  an administrator for a shared one) the stored URL with credential-named
  query values and any user name and password as `•••`; another user of a
  shared endpoint gets only its origin (scheme, host, port), since a path
  can carry a key (`daemon/src/redact.ts`). Both are worked out on each
  read, so endpoints saved earlier are covered without a migration.
  Hub tokens leave core only as `X-Hub-Token` to a host, never in a response,
  log or call record. Call records hold model metadata, never prompt text.
- **Lists.** The entry that decides a task is the thread's list, else the
  thread's preset, else its column's, after one level of `same`, else
  chat's (not for `embedding` or the image tasks). `resolve` follows
  redirects, drops tombstoned entries, and skips a model
  that is gone, on a stale or down endpoint, or unfit for the `need`
  (tools, context window, image or edit). `checkThreadList` and
  `setColumnTask` refuse a list the router would refuse, before anything is
  written; a switched-off model the stored list already held is dropped instead,
  unless that leaves the edited list empty.
- **Hosts** are called only through `fetchFor`: undici, with a connector that
  checks the pinned key before any byte is sent, no session resumption,
  the first address that answers used, the last one that did tried first and
  the next started after 300 ms without an answer. A changed key ends the call with
  `HostIdentityChanged`'s message and marks the host down; `paused`,
  `restarting` and `unpaired` answers mark it down too, and so do `busy` and
  `unavailable` on a request that runs a model. A
  `/v1` POST is tagged with `X-Lyrica-Job` (a random token unless the
  caller set one). The queue limit is 15 minutes, or an hour with
  automatic DSpark calibration. The transport lets the caller set the
  wait for response headers on model loads, pins, reloads, inference,
  image jobs and video jobs. A
  host's refusal is a `HostRefused` carrying the host's own `code`. Lyrica's
  key and certificate live in `self.db` (`host_identity`). `undici` 8.13.1
  is a direct dependency of core for this.
- **Maya context.** The host passes the selected length to the supervisor
  as `maxModelLen`. Omitting `contextLength` fits the largest estimated
  window in 1024-token steps from 262144 to 1048576, capped at the
  trained limit. Explicit lengths can be smaller. Each parallel chat
  gets a full cache. The host verifies `context_length` or `meta.n_ctx` on
  load. A missing, invalid or smaller window fails the load with
  `model_unavailable`. The model list reports the verified budget until
  the next load, including after a settings change.
- **Strata.** A host with it marks the Muse Glimmer GGUFs it serves
  `engine: "strata"`. They take one request at a time. The host verifies the
  context as for Maya.
- **Maya companions.** The host reports `capabilities.vision` for an
  enabled tower, `capabilities.dspark` for the drafter and
  `capabilities.ablate` for a matching refusal direction. The latter
  two are discovered, never inferred from a name or user edits.
  `PUT …/offerings/:id/settings` takes `{scope: "mine", values: {ablate: boolean | null}}`
  on supported host copies only. Null restores true. This preference
  stays separate from sampling and shared serving settings. Maya also
  defaults to on when a client omits `ablate`. Explicit false wins.
  `ThreadSettings.ablate?` is `{value: boolean | null, default: boolean}`
  for a supported conversation model. `ThreadSettingsChange.ablate`
  accepts true, false or null. The runtime sends `ablate` on each
  supported chat request, resolving the thread override before the
  current user's copy default. Other models omit it. Local resolves
  the same precedence from its sealed store.
- **Settings** per offering are layered: a shared offering's values in
  `self.db` (administrators), the user's own in `user.db` over them. Only
  values that are set are sent, and only those the endpoint's API takes
  (`acceptedSettings`: everything for local endpoints, hosts and OpenRouter;
  OpenAI's set for other cloud endpoints); `dropped` names the rest.
  Settings follow redirects and are pruned with their offerings.
- **Where things live.** In `self.db`: `endpoints`, `offerings`,
  `offering_settings`, `hub_tokens` (shared), plus
  `offering_redirects`, `redirect_pending`, `shared_refs`,
  `shared_refs_indexed`, `host_pins` and `host_identity`. In each
  `user.db`: the same first four (the user's own), `model_presets`,
  `model_columns`, `thread_models`, `thread_choices`, `local_only_threads`,
  `starred_offerings`, `model_calls` and `call_totals`, with the default thinking level
  and the notice in its `settings`. Shared rows change only with an
  administrator actor. A `user.db` is migrated, has pending shared redirects
  applied, and is indexed into `shared_refs` and `host_pins` the first time
  it is opened in a process.
- **Watching.** `watching` ("Watching threads") is a text task: a new
  preset starts it following `subagent.cheap`, and a stored preset with
  no entry for it reads as following `subagent.cheap` too (unless that
  itself follows another task). It is a thread task (`THREAD_TASKS` in
  core/src/types/models.ts) for project chats only: the project chat can choose
  its own, and `PATCH …/settings` choosing it for any other thread is 400.
- **Images in a thread.** `image.fast` (Fast images), `image.create`
  (Quality images), `image.edit`, `image.translate`, `image.upscale` and `video` are thread
  tasks too: a thread can choose its own model for
  each, as for the text tasks, and a private or local-only thread only
  local ones. The drawer's `video` row shows the first recipe that makes
  any kind of clip; each call still passes over one that can't make its
  kind.
  `TaskModel.name` is what to call the model (a recipe's name, else its
  model ID). `TaskModel.fallbacks` counts the models after the shown one
  in its list that could still answer (0 while Fallback is off); a thread's
  own pick is a list of one, so it replaces the preset's whole list.
  `ThreadSettings.thinkingSet` says whether the thread chose its
  `thinking`; false follows the user's default.
- **Speech.** `speech.transcribe` and `speech.speak` have lists of their
  own (neither follows chat) and take models with the `transcribe` or
  `speak` capability, reported by a host or set by hand. `transcribe` and
  `speak` follow the same boundary as `resolve`; a general context with no
  Dictation list (thread or column) runs local-only (`dictationContext`),
  so the Private column's list answers and a cloud model hears a voice
  only when it was picked. A plain endpoint's model
  whose ID names a transcription model (`namesTranscriber`) is marked
  `transcribe` when its list is read.
  Both run through `callWithFallback`: an endpoint that can't answer is
  marked down and the next model in the list answers; a list with nothing
  that can answer throws `Offline`.
  Voices and speed are layered shared then yours, per language. Never audio
  or text in a record or log; records carry `audioSeconds`.
- **The speech wire** (lyricad to an endpoint, OpenAI's shapes; a host
  passes them through, host/API.md): `POST /v1/audio/transcriptions`,
  multipart `file` (`audio/wav`), `model`, `language?`, `response_format:
  "json"` → `{ text }`; `POST /v1/audio/speech`, JSON `{ model, input,
  voice?, speed?, instruct?, response_format: "pcm" }` → raw s16le mono 24 kHz PCM,
  streamed. A host's `/host/v1/models` entry has `kind` `transcribe` or
  `speak`, with `capabilities.transcribe: true` or `capabilities.speak:
  { voices: [{ id, language }], instruct?: true }` (`instruct`: each request
  may ask for a tone). Away (`isUnreachable`): no answer, a
  host's away codes, or 5xx or 429 from a plain endpoint; a host's
  `model_unavailable` (one model's server is off) skips only that model.
- **Planned:** `X-Lyrica-Priority: background` for sleep and cheap subagents
  (not sent; hosts use their defaults; it needs the task in Pi's request
  preparation).

## delegate

```ts
new Delegation({ users, memory, models, workspace?, cwd, limits? })  // one per lyricad
createDelegateExtension(thread, delegation, budget?)   // adds `delegate` (and `ask_parent` in a subagent)
delegation.events                                      // typed EventEmitter for the live view
delegation.store                                       // roles and saved workflows, in user.db
delegation.forget(userId, pool, threadId)              // before forgetThread: stops its runs
delegation.forgetSubagents(userId, pool, threads)      // before truncateThread: stops runs with a subagent among them
delegation.atWork(userId, pool, threadId)              // whether a subagent works in that thread, or can only be continued later (a held call's yes stays with it)
delegation.stopAll(userId?)                            // Lock and shutdown
delegation.stopRuns(userId, pool, threadId)            // Stop in a project chat: the runs it started
```

One model-facing tool: `delegate({ action?, ... })`.
The built-in coder comes first in its role list (strong, writes, high
thinking; read/write/edit/bash/recall/read_memory). It uses the parent's
`subagent.strong` model list, preset and context limit, and recall through
its existing thread view, without persona; its task is its first message.
A step's optional `title` (at most 60 characters) names its thread `<role>: <title>` in place
of the task's first line. Without a role, a
write-capable step in a thread with a repository selects coder; otherwise worker.
Custom roles override built-ins by name.
- The default action runs work: `task` with an optional `role` and `tier`;
  or `tasks: [...]` (parallel), `chain: [...]`, `loop`, `council`, or
  `workflow: name`. Any of these can be `background: true` (always, in a
  project chat), and a run can set `workers` (1 to 8) when the person asked
  for more or fewer at once. A foreground run still working after
  `limits.foregroundMs` carries on in the background.
  `role`, `tier`, `model` and `fork` beside `tasks` or `chain` are for each step
  that doesn't give its own; `loop`, `council` and `workflow` refuse a `model`.
  The agent picks a tier; a step's `model` is only one the person or a saved
  workflow named, resolved by `Models.find`, else `matchModel` over
  `Models.textModels(ctx)`; a name that fits no one model fails with the
  closest; a cloud one with a local `sameModelName` twin runs on the twin unless
  `singledOut(the person's latest message, it, all)`. A name that
  `meansClaude` in words and isn't `namedOutright` runs, on a fresh step, on
  `claudePlanModel(name, models)` (`core/src/models/match.ts`), a
  Claude plan model the thread may use, in the step's role; a cloud
  `isClaudeModel` named in words fails unless the person's latest message
  singles it out. `action: "models"` lists
  them local first, each local or cloud, with vision and paid where they apply,
  and `claudePlan` on the Claude plan's.
  `folders` narrows granted host folders only, not sandbox repository paths;
  an invalid folder returns that distinction and advises omitting `folders`
  to read the parent's checkouts. Read-only roles, narrowed runs and writers
  in a worktree share those clones read-only, with the parent's repositories
  marked `readOnly` (the relay refuses a push or an API write); an
  unnarrowed writer keeps the parent's repositories. This does not change
  repository inheritance.
- The other actions are `status`, `wait`, `stop` and `message`, each on a
  run ID, and only on runs the calling thread started. `message({ id,
  message, thread? })` joins a working subagent's turn, answers its open
  question, or continues a finished, failed, stopped or interrupted one in
  its own thread, with its model and workspace worked out again from the
  parent's current settings. A task may set `fork: true` to start from a
  copy of the parent's conversation.
- A subagent also has `ask_parent({ question, wait? })` (`wait: false`
  sends a note and keeps working, up to `limits.notes` per stretch), and
  read-only memory (`registerMemoryTools({ readOnly: true })`).
- `new Delegation({ ..., approve? })`: a subagent's tool calls ask under the
  strictest mode of its thread and its ancestors, read at each call
  (`effective`), through `approve(SubagentApproval, signal)`, which
  `lyricad` shows in the subagent's thread and its parent's; the first answer
  wins, and a timeout, Stop or abort refuses. With no `approve`, the call is
  refused.
- `delegation.message(parent, runId, { text, from? }, { thread?, budget })`
  is also how a user's message reaches a subagent, from its card in the
  parent's chat; the parent gets a note. `subagent_runs` records `pick` and
  `narrowing` (with any `cwd`, where its sandbox commands start) so a
  subagent can be continued.
- Subagents aren't listed in the thread list; child threads (forks, copies)
  nest under their parent.
- **Routine tool** (`threads` in hosted threads): `action: "routine"`
  with `routineAction: "add" | "edit" | "list" | "pause" | "resume" | "remove"`.
  Add takes `schedule`, `note`, optional `newThread` (false by default),
  `title` (80 characters, one line) and `description` (300 characters, purpose
  tooltip, separate from execution instructions). Edit takes `routineId`
  and either or both metadata fields, preserving omitted fields and every
  execution field; an empty field clears that label. Fields given to add must
  be nonempty text; credentials are removed before length/line validation,
  and invalid input is rejected.
  `parseSchedule` validates it; `every` gets its `from` at creation.
  List returns only the calling thread's IDs, labels (a row without a title is
  just its ID; without a description, saved-instructions/destination wording), schedule descriptions, next
  times for active routines, paused state and destination choice, without
  notes. Pause, resume and remove take numeric `routineId`; tool mutations always include the
  calling thread ID. Add refuses more than 10 routines including paused
  ones. Errors return plain text with `isError: true`.
- **Routine storage and firing** (`core/src/routines.ts`,
  `daemon/src/routines.ts`): `parseSchedule`, `nextRun(schedule, after,
  zone?)` and `describe` supply wall-time schedule maths in the user's time
  zone (`core/src/zone.ts`: `zoneOf(profile)`, the server's when unset;
  `wall`, `zonedTime`, `localDate`, `localTime`). `addRoutine` and
  `pauseRoutine` take the zone; `rezoneRoutines(zone)` moves every
  non-`every` routine's next run when the user changes zone. Expand-only pool step 6 adds `routines`
  (`id`, `thread`, JSON `schedule`, `note`, `new_thread`, `paused`,
  `next_at`, `last_at`, `created_at`), encrypted with the thread's pool;
  forgetting its thread deletes it. Expand-only pool step 15 adds nullable
  `title` and `description`; the minimum reader stays unchanged. `RoutineMetadata`
  and `checkRoutineMetadata` validate display labels independently of notes.
  `addRoutine(…, zone?, metadata?)` accepts labels; `editRoutine(threadId, id,
  metadata)` updates only supplied metadata (null or empty clears a label),
  confined to that source thread.
  `PoolReader.routines` includes paused routines; `PoolStore.addRoutine`, `pauseRoutine`, `removeRoutine` and
  `advanceRoutine` store and advance them. A fire sets `last_at` and adds a
  note-free fired row to `wakeups`, the shared rolling-day ledger:
  `wakeupsFired` counts both kinds against `WAKEUP_LIMITS.perDay`
  (24 per source thread). Expand-only pool step 11 adds nullable
  `wakeups.source`: `addWakeup(…, source?)` and `settleWatch` store CI and
  review wakes as `forge`, `Wakeup.source` carries it,
  `wakeupsFired(thread, since, source?)` counts one kind (unset: agent-set and
  routines'), forge wakes fire under their own `FORGE_WAKES_PER_DAY` (48),
  and `removeWakeups(thread)` without an id keeps them.
  `Routines.load` / `drop` enable / disable a user's firing at unlock / Lock;
  the daemon tick calls both schedulers unless an update drains. It sends
  `HostedThread.send(note, { routine: "[Routine, <describe>]\n\n" })`;
  ordinary messages cannot carry `ROUTINE`. A fresh thread stays in the
  same pool and project or thread list, inheriting source workspace and
  model context plus project new-thread choices, including the same
  Conversation seeding as a project child start. Queued
  threads, paused routines and paused or hidden projects wait. Routine
  turns share the child at-once budget; a last run that works, or whose note waits for a model, or the daily cap advances without
  firing. Missed runs otherwise fire once with their due count. Wake-ups
  at the cap wait. Last-run destination tracking is in memory and is cleared on
  Lock or restart; interrupted turns do not resume after a restart.
- **Routine web routes**: `GET /api/u/:userId/routines` lists that signed-in
  user's routines across both own pools, sorted in the UI by pool and thread.
  `GET /api/u/:userId/threads/:pool/:threadId/routines` lists one thread;
  `PATCH …/routines/:id` with `{ paused: boolean }` pauses or resumes;
  `DELETE …/routines/:id` removes it. Both mutations return the thread's
  remaining list. `RoutineInfo` carries `id`, `pool`, `threadId`,
  `threadTitle`, optional `title` and `description`, `newThread`, `schedule`
  (the `describe()` text), `nextAt`, `paused`, never notes. Labels are never
  inferred from execution instructions; web fallbacks independently use
  "Routine" and its ID for a missing title, and saved instructions
  here/in a new thread for a missing description. Each route uses session/key checks and only the requested
  user's own thread view; an absent thread or a routine from another
  thread is 404; non-boolean `paused` is 400. `ThreadSettings.routines`
  carries the same metadata; web mutations publish the existing `settings`
  event to refresh open thread views. Stored routine messages have
  `from: { kind: "routine", schedule }` and their note as the text part,
  with the daemon's mark removed; live messages carry the mark until stored.
- **CI wakes** (`core/src/forge/{types,github,forgejo,decide}.ts`,
  `daemon/src/forge-watch.ts`, `core/src/workspace/relay.ts`): a pull
  request a run opens through its relay is watched and wakes its thread.
  `SandboxSpec` and `RelaySpec` gain `onPullCreate(pr: { repo, number })`,
  called once after a relayed `POST /repos/{owner}/{repo}/pulls` (GitHub)
  or `POST /api/v1/repos/{owner}/{repo}/pulls` (Forgejo/Gitea) succeeds,
  or a GitHub GraphQL `createPullRequest` mutation (`gh pr create`) whose
  answer's `pullRequest.url` is the credential's repository, passing only
  those two facts — never the request or response body. The relay asks
  upstream for an uncompressed answer on these requests, since gh's client
  asks for gzip.
  `WorkspaceOptions.onGitRename(userId, from, to)` → `ForgeWatcher.renamed`
  moves the watches to an account's new name; a poll of a watch whose thread
  no longer has that repository through that account in its pool ends it.
  `RelaySpec.forge[].now()` (`SandboxSpec.held(repo, host)`, `Workspace.heldNow`)
  gives the token and read-only state the thread holds now, or nothing (403), at each request.
  `Workspace.onPullCreate` routes it to `ForgeWatcher.record`, which stores
  a watch in pool step 7's `watches` table (thread, repo, kind, host,
  account, number, head, head_since, notified_heads, seen_reviews,
  webhook_at, created_at) through `PoolStore.addWatch`, at most 10 per
  thread (an eleventh is not watched; the thread is told once). A run in
  a subagent's thread records it for the thread that delegated to it, and
  a pull request already watched isn't added twice. `threads watch` with
  `pr` calls `ThreadsHost.watch(from, repo, number)` → `ForgeWatcher.watch`,
  which accepts only an open pull request of one of the thread's
  repositories with a usable account, and returns the line shown to the agent;
  the action is offered only while `ThreadsHost.watchable(from)` is true:
  the user has a GitHub, Forgejo or Gitea account. It does not follow the
  thread's repositories, so a repository added or removed does not change
  the agent's tools (and a local model does not read its whole conversation
  again).
  `notified_heads` holds keys `head:hash` of the finished checks' ids and
  results (or `head:none`), the last 50, so a re-run that finishes on the
  same head wakes again (a GitHub re-run is a new check-run id; a commit
  status, `gh:status:<context>`, keeps its id and counts only when its
  result changes). GitHub snapshots also read
  `/commits/{sha}/check-suites`: a suite not yet completed that has runs
  is a pending check, and a `stale` conclusion reads as cancelled. A
  401 or 403 for the pull request (or a 404), its checks, statuses or
  suites ends the watch with one note (`tokenUnreadable`). Any other failed page fails the
  poll, logged with its HTTP status, and it is tried again after 2 minutes.
  `ForgeWatcher.load` / `drop` enable / disable polling at unlock / Lock;
  the daemon tick calls it unless an update drains. Each poll turns the
  forge's API pages into one snapshot with `githubPullRequest` or
  `forgejoPullRequest`, then `decideWatch({ number, account, now, last, poll })`
  returns `{ next, stop, note }`; `PoolStore.settleWatch` saves the next
  state (or removes the watch) and records the note's wake-up in one
  transaction, and the note fires as `HostedThread.send(note, { wakeup:
  wakeupMark(setAt) })` through the existing wake-up guards — never a body,
  never comment or log text. A merged or closed pull stops the watch
  with one note (`ended`), or silently when the watching account merged
  it (`mergedBy`). One request at a time per token; `Retry-After` and
  GitHub's `x-ratelimit-reset` are honoured, and a 403 that says a rate limit
  was reached is waited out like a 429; polling slows to 10 minutes
  while fewer than a fifth of the token's hourly requests remain, or after
  a webhook for that repository in the last 24 hours.
- **Forge webhook** (`daemon/src/lyricad.ts`): a Forgejo or Gitea account
  whose host resolves into the deployment's network (10/8, 172.16/12, 192.168/16,
  100.64/10, fd00::/8 (with loopback and RFC 1918, as inOwnNetwork) — re-checked at each use) gets a Webhook row in its
  Settings drawer: `POST https://<tailnet-name>/hooks/forge/<account>` and a
  per-account random secret, stored like its token
  (`git_accounts.webhook_secret`). The route answers only on the
  `tailscale serve` listener (`Request.via === "tailnet"`), verifies
  `X-Forgejo-Signature` / `X-Gitea-Signature` (HMAC-SHA256, constant time)
  against that account's secret, reads the repository name from the body
  and drops it, then nudges `ForgeWatcher.webhook` to poll that
  repository's watches at once. Anything unsigned gets 401 and does
  nothing; a forged or replayed hook can at worst cause one extra poll.
- **Child threads** (`createThreadsExtension(thread, host?: ThreadsHost, meter?)`,
  never in a subagent's thread): one model-facing tool, `threads({ action,
  ... })`: `start` (`title`, `task`, `request` — a project chat’s only: the person’s own words for the work,
  quoted exactly from their messages here (`quotesPerson`, at most `REQUEST_MAX`), carried to the child’s first
  message as its own part, apart from the task (`handoff`, docs/delegation.md, "Child threads"); the daemon's
  entry point enforces the cap, the no-file check, this source and the quote, so no caller upstream of it can
  talk a refused request into a thread — optional narrower `folders`,
  `readOnly`, `internet`, `base: true` for a project’s original checkout, and `preset` naming a model preset (by name, any case, or ID; `StartRequest.preset`) that the child follows instead of the parent's preset, with the model picks it copied from the parent cleared and New threads › Model not applied; its local-only switch stays as inherited, so a private or local-only child refuses a general preset, and a preset with no model the child can talk on is refused before the child is made, as is a `preset` naming none but naming (or looking like, `endpoint/model`) a model, pointed to `model`; and `model` naming a model the person named (`StartRequest.model`), matched as the `model` action matches it and set as the child's `chat` model in place of New threads › Model, a cloud model refused for a private or local-only child and a preset's name pointed to `preset`, both before the child is made; in a project a title matching an open thread's, or naming the same `#number`, is refused, naming it; `ThreadsHost.start` returns the child's `shared`, its `/shared/<id>` from `forThread(child).family().handover`, and the result names it as the one part of `/shared` the child writes), `message` (to a child, by ID or current title
  (`pickThread`; a title two threads share is refused; from a project chat to one of its threads, an optional `request`: the person's words, checked as a start's is (`cleanRequest`, `quotesPerson`, in `ChildThreads.message`, refused from anywhere else with `FORWARD_SOURCE_REFUSED`), sent as `forwarded(words, text)` from `core/src/forwarded.ts`, `text` then being optional; a forward that quotes the person's latest chat message (`latestPersonWords`), written after the card opened, answers the thread's open question card as typed words do (never a permission card), and any other message or start task carrying `FORWARD_HEAD` anywhere, format characters aside (`posesAsForward`), is refused, `FORWARD_MARK_REFUSED`), or `to: "parent"`
  from a child; a child's message with no `to` and no `id`, or whose `id`
  names its parent, goes to the parent), `list` (`ChildInfo` with `ChildStatus`, and `worktrees` (branch and path) for a project thread's own worktrees), `read` (`id`,
  `last`: the latest messages of a listed, logged thread, or of one of the agent's subagent threads (`PoolReader.latestEntries`), `READ_DEFAULT`
  10, `READ_MAX` 30, formatted by `formatEntry`; a parent's read of a child still working ends with `CHILD_WAKES`, as does `turn-tools`' refusal of a third identical `threads read`) and `stop` (`id`: a
  parent's child, `ThreadsHost.stop`), and `routine` (above). `later` (`minutes`, clamped to 1 to
  `WAKEUP_LIMITS.maxMinutes`, and `note`; or `cancel: true`) sets a
  wake-up for the calling thread through `ThreadsHost.later` /
  `cancelLater`: pool step 4's `wakeups` table (thread, due, note, set and
  fired times; a fired one keeps no note and goes after a day),
  `PoolStore.addWakeup`, `fireWakeup`, `removeWakeups`, `PoolReader.wakeups`
  and `wakeupsFired`. It fires as `HostedThread.send(note, { wakeup:
  wakeupMark(setAt, dueAt?) })`, marked `[Wake-up, set …Z(, due …Z)]`
  (`WAKEUP`), which only `lyricad` writes; `Message.from.kind` is
  `wakeup`. `ThreadSettings.wakeups`, `ThreadSummary.wakeAt`, the
  `wakeups` thread event and `DELETE …/threads/:pool/:id/wakeups/:id`
  carry times and IDs, never the note. A user's message that starts with
  the mark is refused (400). `steps` (`steps: ThreadStep[]`,
  `{ text, state: "todo" | "doing" | "done" }`, through `cleanSteps` and
  `STEPS_LIMITS`) replaces the calling thread's checklist in pool step 5's
  `thread_steps` (`PoolReader.steps`, `PoolStore.setSteps`) and calls
  `ThreadsHost.stepsChanged`, which publishes the `steps` thread event and
  tells the parent's card; `ThreadSummary.steps` and `ChildInfo.steps`
  carry it. It is offered only while `ThreadsHost.checklistsOn` is true
  (`Display.checklists`, default on; changing it reloads the user's
  sessions). Each thread is sent only the actions it can use and their
  fields (`paramsFor`): `start` and `stop` where it can start children,
  `suggest` in a project chat and a project's thread, `fold`, `draft` and
  `reopen` only in a project chat, `list` and `read` everywhere but an ordinary child, `resolve` in a project chat and a
  project's thread, and only `message` (with `to` and `question`) in an
  ordinary child; `needsYou` only in a project's thread.
  Any other action fails Pi's validation. Its results
  and guidance mention threads as `[t:<id>]`. A child thread is
  `createThread({ parent, child: true })`, hosted like any thread, with the
  parent's pool, models (`models.inheritContext`) and workspace
  (`inheritSettings`), which can only narrow. An explicit project New threads
  › Model pick replaces the inherited `chat` list, unless the start names a `model` or `preset`.
  The project seeds these choices only at creation; later edits are independent.
  `ThreadsLimits`
  (`DEFAULT_THREADS_LIMITS`): 3 starts per request, 6 for a thread whose
  model runs in the cloud (`cloudPerRequest`, `ThreadsHost.perRequest(from)`;
  a project chat takes its project's **Thread starts** in place of both),
  and at most 32 children working at once per user, checked on start and when
  a parent's message wakes an idle child; child-triggered parent turns share this budget with routines. A
  parent's message is the child's next turn, marked with
  `fromParent(id)` (`FROM_PARENT`), which only `lyricad` writes; a child's
  update reaches the parent through `Delegation.deliver` as a notice with
  status `update`, and every delivery's details carry an `id`. A child on
  a task from its parent whose turn ends idle with an error, or without an
  update since the task, gets the parent the same kind of notice
  (`ChildThreads.ended`, fed by `lyricad`'s turn events); without an
  update, the notice carries the child's last assistant message (clipped
  to 4,000 characters, never an unlogged thread's) marked as its report. A child's
  `message({ to: "parent", text, question: true })` (a string `question` is
  sent as the message, after any `text`, and asked, except true, false, yes
  or no in any case, which are that boolean), a project's `needsYou`,
  its report when its turn ends idle, and the daemon's failure or
  didn't-start notes wake an idle parent for one turn. Plain progress and
  subagent results don't wake an idle parent. Child deliveries carry
  `childDelivery: true` so `deliverVia` appends them with `triggerTurn: false`;
  during a child-triggered parent turn `joinRunning: true` steers a question,
  `needsYou` or failure note into that turn; a report that comes during it
  wakes the parent again after. A report's wake waits `CHILD_WAKE_MS`
  (60 s, `LyricadOptions.childWakeMs`) from the first one, so reports close
  together wake it once; a question, `needsYou` or failure note starts it at
  once. `ChildThreads` coalesces pending/running wakes per parent,
  reserves an at-once slot, waits through project pause/hidden, drops a
  wake none of whose children delivered a notice after the parent's last
  assistant entry (one with `stopReason: "error"` doesn't count; past 40
  replies and notices it wakes anyway), and invokes
  `HostedThread.wakeChild`: a hidden custom message with `triggerTurn: true`
  ("Read the child thread notices since your last reply, …"),
  through the ordinary model preparation, turn events and storage. Pending
  wake metadata is in memory only; stored notices survive a restart, and
  at unlock `ChildThreads.recover` wakes each parent for one that asked for
  a wake (`details.wakes`) and that it hasn't answered.
  `noticed` prevents repeated error wakes until a child reports or the
  user writes there. `ChildThreads.watchIdle(now)`, called by the daemon
  tick unless an update drains, wakes an idle project chat with
  `IDLE_NOTE` through `wakeChild` (see docs/delegation.md, Idle projects);
  `ChildThreads.personWrote`, from lyricad's onTurn on a turn the person
  started, resets its count for that project. A reply from a child-triggered parent to its source
  child goes through `HostedThread.appendParent`, saved after the child's
  current turn without a turn or steer; the next turn reads it.
  `message` returns a `Delivery`: `started`, `running`, `queued` (an idle
  thread past the at-once limit: saved, woken when a slot frees), `saved`
  (a child-woken parent past `MAX_WAKE_ROUNDS` replies to its source child),
  `held` (a card waits on the person there: an open question or a
  permission card; the message is saved through `appendParent` and starts
  nothing, so no thread's yes stands in for the person's; a forward of the
  person's latest words closes an open question first, so it is held only by
  a permission card. A bare
  `needs_you` is not a card, so the message goes through, and the project
  chat's reply clears it),
  or, to a parent, `wakes` or `update`. `HostedThread.childWakeTurn` marks
  the child-started turn whose replies count as rounds.
  Pending child wakes also wait while `ThreadHost.draining` is true.
- **Question cards** (principles 1 and 6): `threads({ action: "ask",
  question, options: { label, consequence }[], recommended, context? })` is
  offered in every hosted thread except an ordinary child, which asks its
  parent with `message({ question: true })`. Subagents have no `threads` tool.
  `ASK_LIMITS` and pure `cleanAsk` (`core/src/threads.ts`) enforce a question
  of 1–800 characters, optional context up to 1200, 2–4 options with labels
  of 1–40 and consequences of 1–200 characters, case-insensitively unique
  labels, and an integer recommended index in range. Strings are trimmed.
  `normalizeThreadArguments` (core) runs in the tool's `prepareArguments`,
  before Pi validates, and in `cleanAsk` when a stored call is read back.
  It accepts only: `options` or `steps` as a JSON string of an array; a
  `recommended` naming exactly one option's label; a bare-string step as
  `{ text, state: "todo" }`; and step state aliases (ignoring case:
  in_progress, in progress, active, started → doing; pending, not started →
  todo; complete, completed, finished → done); and an option label over 40
  characters, cut at the last whole word within 40 when its whole wording,
  a period and the consequence fit in 200 characters as the new consequence.
  A string over its limit gets an error naming the field, its length and the
  limit. Any other malformed `ask` or `steps` call gets an error naming the
  field and position, the received type (never the text), what is allowed,
  and one valid example.
  When a reply ends with a question next to 2–4 list items (before or after
  it), the thread can ask, no question is open and the run made no `ask`
  call, the extension sends one hidden follow-up (`lyrica-ask-nudge`,
  `display: false`, `deliverAs: "followUp"`) asking the agent to use a card if the choice blocks further work. It stays in the conversation where it was, as every hidden nudge does: taking one out at the next turn changed the request from that point on, so a local model read that whole turn again, and a Claude plan session forked (principle 8).
  Ask once on the card, recommend the first option, continue reversible work
  on that option, and end the turn before an irreversible step. Answers
  arrive in later turns. Routine and wake-up turns may ask in their thread.
  Pool step 8 adds `questions(thread, n, asked, closed, answer)`: only a
  pointer to the tool call's entry and its times and outcome. Words are read
  from the encrypted log with `PoolReader.readAsk` (`askOfCall`: a `threads`
  ask's own words, `rootAsk` for a `run_as_root` call, or `secretAsk` for a
  `run_with_secret` call, which `isQuestionCall` also counts as question
  cards; an option with `secret: true`, Run, needs what the person types on
  the card, so Notifications leave it out and only the run route answers
  it; `readStep(thread, n)` reads the card's stored `details.root`); `questions` lists the
  states and `openQuestion` returns the open one. `PoolStore.askQuestion`
  withdraws a previous question; `closeQuestion` records an option index,
  `"words"` or `"withdrawn"`. At most one question is open per thread.
  A question change briefly attaches encrypted user.db to the pool
  connection: its pointer and `child_threads.needs_you` change in the same
  transaction. A project's ask sends its existing waiting notice and wakes
  the project chat; answering or withdrawal updates the parent's card at
  once. Resolve and the person's Stop withdraw a
  question (`HostedThread.stop(true)`); a parent's `threads stop`, lock,
  project pause, disposing an idle session and restarting the daemon
  preserve it. While a card is open another thread can't resolve the
  thread away. `needs_you` is a stored flag, never read back out of
  message text, so a status message's `needsYou` survives an edit or
  rewind. It moves when a question opens or closes, when the person
  writes, answers or resolves, and when the project chat answers a thread
  whose only wait is the `needsYou` status it posted
  (`ChildThreads.message`); a sibling's reply settles nothing, and an open
  card holds until the person answers it. Removing its tool call removes the
  pointer with the turn.
  `ThreadSummary.question?: { n: number; asked: string }` carries only the
  open pointer. `MessagePage.questions?: QuestionState[]` carries the saved
  states (`n`, `asked`, optional `closed` and `answer`), including closed
  ones, so a log card can show its outcome. A new ask or close publishes
  settings/child refreshes to open views. The three question tools return
  `details.question: n`, and their `tool_end` event carries that card's
  `question: QuestionState` (with `kept` on a root step), so the live card
  can be answered before the turn ends and its message is on the page.
  `POST /api/u/:userId/threads/:pool/:id/questions/:n/answer { option }`
  returns 204, 404 for an unknown question or one in another thread, 409
  once closed or while another answer to it is being sent, and 400 for an option out of range or a `secret` option. An answer refused because no turn can start (400, no model set) leaves the question open. It sends the chosen
  `<label>` as a user message prefixed `[Answer to q:<n>]` and starts a
  turn normally; while a turn runs it joins that turn as the person's steer
  (taken after the current tool call or reply, kept in the thread on Stop),
  never the follow-up queue. `ANSWER`, beside `FROM_PARENT` and `WATCHING`, guards that
  prefix: only lyricad writes it, and typed/API messages starting with it
  are refused with 400 or `MarkedText` by `HostedThread.send`. The reader
  strips the mark for display; `Message.from.kind` remains `user`. A typed
  message closes an open question as `"words"` and keeps the text unchanged.
  `POST …/questions/:n/run?keep=<minutes>` answers Run on a root step's or
  a secret's card: its body is the secret or sudo password as raw bytes (at
  most 16 KB, never JSON); an empty body on a root step uses the password
  kept for that machine. It starts the run (`runFromCard`), closes the card
  with Run, sends `Run (background command j<n>: you're told when it ends)`
  marked as the answer (kept in the thread when no turn can start), and returns `{ job }`; 400 when nothing was typed or
  kept, 404 for a card without Run, 409 when closed or already starting.
  `DELETE …/questions/:n/run` forgets the password kept for the card's
  machine. An open root step's `QuestionState.kept` is the minutes left on
  that password.
  `NotificationType` gains `question`, with id
  `question:<pool>/<thread>/<n>` and `decision: true`. Title is the question,
  detail what the card says: the ask's own context (the agent's reason) when it has
  one, else `<recommended label>: <recommended consequence>`. An option's
  action carries its consequence as a `title` tooltip and POSTs to that
  answer route with `{ option }`, recommended first, then the others in
  order; its `thread` supplies Open thread. A card with Run (a root step, or
  a secret) is not answered from the row: it has one action instead, **Show card**
  (its tooltip names the field from `Notification.run?`: the secret's name,
  or Password on a root step), which loads the card in place from `GET …/threads/:pool/:id/question/card` and
  answers there — Run by the run route, Done and Not now by the answer
  route. There is no bulk question action.
  Display filters apply as to other decisions, including the private pool.
  `NotificationType` gains `limit` (daemon/src/plan-waits.ts): id
  `limit:<endpoint>/threads` for the threads waiting on a limited plan (its
  `thread` when there is one, else `threads: { pool, id, title }[]`) and
  `limit:<endpoint>/sleep/<pool>` for sleep, each with `until` (the reset)
  and one action, **Fall back** (with a `title` tooltip; `NotificationAction.title?` is new): `POST …/endpoints/:id/fall-back` →
  `{ ok }` (404 for no such plan, 409 when it isn't limited), which makes
  the router skip the plan until it resets (`Models.fallBackFromLimit`,
  `planFallingBack`) and carries the waiting turns (`Wakeups.resumeNow`),
  held messages (`HostedThread.planOver`)
  and sleep (`Sleep.resumeWaiting`) on at once. `POST …/endpoints/:id/clear-limit`
  → `EndpointInfo` (404 for no such plan, 409 when it isn't limited, 403
  for a shared plan unless an administrator) forgets the limit, as the user
  says it was false (`Models.clearPlanLimit`), and carries the waiting
  turns and sleep on at once, on the plan. `WakeupInfo.planLimit` marks
  a turn waiting for its plan; `ThreadSettings.planWait { endpointId,
  name, until, next? }`, set while such a turn or a held message waits,
  names the plan and the model the thread would use.
  While a plan is limited and not falling back, `prepareTurn` throws
  `PlanWaiting(endpointId, until)` (core models) before any request; the
  hosted thread says the wait once, holds wakes and messages until just
  after `until`, and tells its parent through
  `ThreadsHost.planWaiting(userId, pool, thread, plan, until)`, once and
  with no wake.
  A turn on a model whose context window nothing reports (no server
  value, none by hand or from discovery; not a plan's) makes `prepareTurn`
  throw `ContextUnknown(offeringId, model, canSet)` before any request;
  `canSet` is `Models.mayChange(userId, endpointId)` (own endpoint, or an
  administrator on a shared one). The hosted thread holds its messages,
  emits `context_unknown { ask: ContextAsk }` (also in `hello.contextAsk`)
  and waits with no retry. `POST …/threads/:pool/:id/context
  { contextWindow }` (a whole number, 1 to 10,000,000; 400 otherwise, 409
  with no question waiting) sets the offering's `contextWindow` by hand
  through `setCapabilities` (403 for a non-administrator on a shared
  endpoint), emits `context_unknown { answered }` and sends what waits;
  with no `contextWindow` it is Not now: the question stays, marked
  `dismissed`, in `context_unknown { ask }` and `hello`, and the messages
  keep waiting; a later Save still answers it. A new message, Stop, or settings that pick
  another model for the thread drop the question, and what waits is tried with that model.
- **Modes:** a thread in Plan mode starts only read-only roles; anything
  else is refused before a thread is made. A read-only subagent there runs
  in Plan mode itself.
- **Thread worktrees:** `StartRequest.base?: boolean` keeps a project child's
  original checkout. The base checkout is not exclusive: `children.ts` only records
  `{ base: true }` (`setThreadWork`) and refuses no second holder. Resolved queued threads
  do not start until reopened. Code children, including those requested outside projects, use
  shared `makeWorktrees`, `worktreeGrants`, `removeWorktrees` in
  `core/src/workspace/worktree.ts`. `ThreadWorkspace.threadWork?: ThreadWork`
  holds `{ base?, worktrees: { repo, path, branch }[], reason?, cleaned? }`,
  saved only through `WorkspaceSettings.setThreadWork` in encrypted `settings`
  keys `workspace.threadWork.<id>`; no schema change. It is internal placement,
  never accepted from a settings request. `folderThread` stops at this child,
  so its folder holds the uniquely named sandbox alias
  `/thread-workspaces/<child>/worktrees/<repo>`; a subagent still shares
  its parent's folder. `SandboxSpec.workdirAlias` mounts the same folder at
  that unique path; `ExecutionTarget.worktreeRoot?()` returns it for placement
  (otherwise `cwd()`). Git’s repository-wide records then distinguish threads.
  Original checkouts are read-only with writable `.git`
  grants, the one permitted grant nesting; most-specific grants govern access
  and ancestor narrowing. `prepareWorktrees` restores resolved parts on their
  saved branches before tools run (from current HEAD if a merged branch was
  deleted), waiting for `Workspace.removeThreadWorktrees` if an earlier cleanup
  is still running. `Workspace.unsavedWork` lists a project thread's
  checkouts (its worktrees, or the base checkout it holds) with files not
  committed or commits on no remote (`unsaved` in worktree.ts); the agent's
  `resolve` (`ThreadsHost.resolve(from, id, resolved, force?)`) refuses while
  it lists any, unless forced. Resolution runs cleanup (deferred to the end of a running
  turn): `Workspace.removePackages` and `Workspace.emptyTmp` for the thread (a failure goes to
  `ChildOptions.log`), and worktree removal, which keeps dirty checkouts; forgetting runs it with `force`, removing
  dirty ones too, silently.
  `ProjectThreadInfo.worktreeReason` and `ThreadSummary.worktreeReason` expose
  fallback reasons in the project chat's card. The coordinator starts a base
  merge thread after the parts; it gets no merge tool of its own. Outside a
  project the plain parent keeps the base and merges its children’s branches
  itself; it starts a merge thread only if the user asks.
- **Projects:** in a project chat, `threads.start` records the anchor (the
  first entry the calling turn writes; the card goes under the first
  message at or after it) and returns `queued` past the at-once limit
  instead of refusing; a queued task is held in memory only, and a restart
  tells the project chat it didn't start. `message({ to: "parent", text,
  needsYou?, question? })`; `message({ id, text })` from a project's thread to another
  thread of the same project, marked with the same `[From t:<sender>]` line
  (`HostedThread.send(text, { fromThread })`; only `lyricad` writes it, and
  `Message.from.kind` is `thread`), at most `ThreadsLimits.siblingMessages`
  (3) per request to any one thread; each sent one says how many more that
  thread can take this request, and the refusal past it points to one message
  on the next request or the project chat. It bounds one request flooding one
  thread; it counts per thread because a turn with news for several (a new head for
  two reviewers) was cut off by a total, and the threads waiting on it
  stalled. A `message` text is at most `MESSAGE_MAX` (8,000)
  characters, and a `message` or `start` text holding a run of 400 base64
  characters (line breaks aside) is refused (`checkWords`): the refusal
  sends files to `/shared` or a shared repository. `read` of a project
  thread's own project chat is refused with the route that works (`message`
  with `to: "parent"`); `list` in a project's thread lists the project's other
  threads with `ChildInfo.state` (`ThreadState`), `needsYou`, and, for one
  waiting for an approval, `approval` (what it is for, in one line); an idle
  child's `ChildInfo.waitsOn` (and `ThreadSummary.waitsOn`) names what will
  wake it, in words (docs/delegation.md, "Told when a child ends"); new actions
  `suggest({ threads: { title, task, request? }[] })` (a card, no thread made; a project chat's
  suggestions may carry the person's own words as `request`, checked as a start's is and shown on the card
  above the brief; in a project's
  thread the card is in that thread and its threads start in the project, with no request),
  `fold({ ids: string[] })` (up to ten existing threads, each the exact ID of
  a top-level thread outside any project, or the call is refused; a card, no move),
  `draft({ instructions })` (`ThreadsHost.draft`, unsaved project instructions),
  `instructions({ instructions?, askFirst?: true })` (`ThreadsHost.instructions`
  → `InstructionsResult { askFirst, saved?, drafted? }`: saves the project's
  instructions, or stores them as `draftInstructions` while the project's Ask
  first is on; `askFirst` turns it on and nothing in the tool turns it off),
  `resolve({ id? })` and `reopen({ id })` (`ThreadsHost.resolve`; a
  project's thread resolves only itself). Guidance:
  `PROJECT_CHAT_GUIDELINES` and `PROJECT_THREAD_GUIDELINES`. `user.db`
  `child_threads` gains `anchor`, `resolved_at`, `needs_you` and `queued`
  (no text). Still one tool.
- The pure parts (`ChildInfo`, `ThreadState`, `StartRequest`,
  `ThreadsLimits`, `fromParent`, `handoff`, `personWords`, `quotesPerson`,
  `REQUEST_MAX`, `REQUEST_REFUSED`, `pickThread`, the guidance, `threadLine`
  and `projectSection`) live in `core/src/threads.ts`; the extension keeps
  the tool.

Every run:
- creates a child thread with `createThread({ parent, subagent: true })`;
- calls `workspace.inheritSettings` with any narrowing;
- resolves its model with `models.childContext`, from the parent's current
  `CallContext`, and stops (`parent_changed`) if the parent turns
  local-only, unlogged or forgotten;
- runs in-process in `lyricad`;
- emits `started`, `output`, `tool_call`, `question`, `finished`, `stopped`,
  `interrupted` and `usage`.

`user.db` gains `delegate_roles`, `delegate_workflows` and `subagent_runs`
(no conversation text). Full details: [delegation.md](delegation.md).

## extension

Code-mode options are `code(): boolean` and optional
`codeRepositories(): Promise<string | undefined>`, read once per turn with one
sandbox command per checkout and told to the agent in `<repositories>` only
when it changed since it was last told (`freshTopics`, id `REPOSITORIES`), and
`repoRules(): Promise<string | undefined>`, the stable `repo_rules` section:
`repoRules(target, checkouts)` reads each checkout's root AGENTS.md (or
CLAUDE.md, `@file` lines inside the repository expanded once), at most
6,000 characters each and 12,000 in all, cut at a line end naming the file,
plus up to 20 nested instruction paths. With a `RulesCache` (one per hosted
session), one command per checkout reads a key (top, HEAD, and the times of
its AGENTS.md and CLAUDE.md) and the files are read again only when it
changed. `checkoutsOf(settings, clones,
worktrees?)` lists worktrees, clones and writable grants no worktree
replaces. Coder subagents get the same section
(`createSubagentExtension(…, repoRules?)`).
`createChecksExtension({ checks(), repository(), plan(), checkouts(), target(), exhausted? })`
runs the project's checks with `sh -c` in each checkout (10 minutes each)
when a reply without tool calls, in a thread with a repository, ends a run in which `edit`,
`write`, `bash` or `delegate` succeeded, and not in Plan mode, once the agent's tools
are off, or after a Stop (the turn's signal also stops a running check). The
output is masked with the target's `secrets()`.
It shows a `lyrica-checks` notice ("Checks passed: …" or "Checks failed: …",
with `ChecksResult` details that the daemon turns into a `delegation` part
with status `checks-passed` or `checks-failed`)
and, on a failure, sends the last 60 lines (4,000 characters) of each
failing output as a hidden `lyrica-checks-failed` follow-up, at most 3
rounds a run. On the last failing round it calls `exhausted(report)` with each
failing command, its checkout and short head commit, and the last 20 lines
(1,500 characters) of its output; the daemon passes it to
`ThreadsHost.checksExhausted?(userId, pool, thread, report)`, and
`ChildThreads` delivers it to a child's parent when the turn ends, waking
it at once, in place of the turn's other end notice.
`createSyntaxExtension({ target(machine?) })` appends "Syntax check
failed: …" to a successful `write` or `edit` of a .js, .mjs, .cjs, .json or
.py file whose checker fails on the target, within 10 seconds (exit 127, a
timeout or a throw add nothing). `createRepairExtension()`, in every
session `openThreadSession` opens, rewrites a reply's tool calls on
`message_end` before validation: `parsedArguments(args, parameters)` parses
JSON strings where the schema wants an object or array, and `TOOL_ALIASES`
maps other harnesses' names to Lyrica tool names when no tool has the
original name and the equivalent tool is active, noting it in the result;
"Tool X not found" is reworded with the active tools.
A reply with no tool call whose text holds calls in `<tool_call>` blocks
(`textToolCalls`: Qwen's XML, closing `</parameter>` and `</function>`
optional, or Hermes' JSON; outside code) has them turned into real calls
(stop reason `toolUse`), the words around them kept, when every block reads
and names an active tool and none repeats a block from what the agent was
given (any non-assistant message in the request's context, from the
`context` event, compared with whitespace collapsed), so injected text the agent
only echoes never runs; otherwise the reply is left for the turn tool
limits' text-call retry. A value that holds `</tool_call>` itself ends its
block early: a closing `</parameter>` or `</function>` after the block means so,
and nothing in the reply runs.
Every thread gets the full persona and all its tools. A thread with a repository
(`hasRepository(target, settings, clones)`, extension/src/code-repositories.ts: a
worktree or clone, or a writable grant inside a Git work tree; `LyricaOptions.repository`
and `ChecksOptions.repository`) also gets `repo_rules`, the coding and execution guidelines
for every model as stable prompt text, and the repository
status once per turn. Its model task is always `chat`.

The extension is created with a `ThreadContext`:
`{ user, pool, interface, threadId, view: PoolView, call: CallContext }`.

```ts
// extension/, because core has no Pi dependency:
modelRuntimeFor(models, ctx, { onGpuWait?, live? }?): Promise<ModelRuntime>   // Pi runtime holding only models.allowed(ctx), sealed
// live (a thread's own turns): requests to a llama.cpp model (a host's, or a plain llama-server) add return_progress and timings_per_token,
// and to a host's vLLM model stream_options.continuous_usage_stats (liveFields); no other server is sent either.
// onGpuWait(GpuWait { busyWith?; loading? } | null), passed for a thread's own turns (HostedThread; not sleep, subagents or watching): a host's chat requests go through waitingFetch(fetch, origin, onWait), tagged with
// X-Lyrica-Job, and their job is read every 2 s while queued; onWait hears the latest one waiting and null once none does.
// hostFetch tags /v1 requests. The GPU wait is up to 15 minutes, or 60 during automatic DSpark calibration.
piModelFor(runtime, models, task, ctx, resolution?): { ref; model; resolution }
prepareTurn({ session, runtime, models, call, pool, threadId, task?, thinking?, retry?, deferRecord? }): Promise<Resolution>
openThreadSession({ thread, models, cwd, extensions, settings?, task?: () => Task, onGpuWait?, onLiveCall?, beforeDispatch?, holdEntries? }): Promise<ThreadSession>
// onLiveCall(LiveCall | null): the request a turn waits on (LiveCallMeter, live-call.ts), from Pi's before_provider_request, provider_stream_event,
// deltas and message_end: numbers only, a delta's text measured by its length; sent when what it shows changes and at most every 500 ms
// otherwise, null when the request ends. Also turns on modelRuntimeFor's `live`.
interface ThreadSession { session; runtime; chat: { offeringId }; prepare(opts?: { thinking?; retry?; deferRecord? }): Promise<Resolution>; dispose() }
interface ContextMeter { report(): ContextInfo | undefined; contextLines(window?): string; pending?: { summary }; onProgress?(): void; spent?(): number }   // LyricaOptions.meter; onProgress runs after each request that goes on with tools; spent is the thread's tokens so far (Models.usage), shown on the context status line (which contextLines returns only from 60% full of `window`, the answering model's, STATUS_FROM, or the first warning if earlier, and never before the session's first measurement) and passed to each sandbox command as LYRICA_TOKENS_USED (ThreadTools.tokensUsed)
```

- A hosted turn compares its saved `conversationRoute` immediately before
  Pi's prepared request enters `provider.streamSimple`, after asynchronous
  auth and request setup. If the route changed, it discards that attempt and
  reopens the same pending turn. `holdEntries` keeps Pi's provisional entries
  in memory, and `deferRecord` hands the hosted turn its call-record callback;
  neither an entry nor a call row from a discarded attempt is stored. Once
  the first request is handed off, later saves do not replay the turn.
  A subagent uses the same `beforeDispatch` to check its parent before each
  request (docs/delegation.md, "Guarantee").
- The factory is `createLyricaExtension(thread: ThreadContext, opts:
  LyricaOptions)`. The options are:
  - `persona()` and `profile()`, read every turn;
  - `folders()`: the thread's granted folders, also read every turn. It
    defaults to none. Workspace supplies it, and Memory uses it to load
    `forFolders` pages. This is the only link between the two components, so
    neither imports the other;
  - `debugPrompt`;
  - `budgets`;
  - `memoryTools`: `"read"` gives `recall` and `read_memory` without
    `remember` (sleep). The default is `"full"`;
  - `scope`: sleep's sessions only, the scope a Tidy works in, in place of
    the thread's own; `autoRecall: false` (sleep): nothing is recalled for a
    message; `reached(ids)`: told what the thread is shown of memory, each line of a page (the
    dream keeps it with its journal entry); `omit`: memory sections (`wake`,
    `about`, `pageIndex`) left out of the system prompt, for Tidy, whose
    instruction holds them (docs/sleep.md, "Tidy");
  - `hide(id)`: memories this thread must not see, in recall and
    `read_memory` alike. The wake phase hides the old WAKE (the journal and
    sleep's own threads are out of every thread's reach: not indexed, and
    `readView` refuses them);
  - `sleep`: the `/sleep` command, where the host offers it (the bench);
  - `build`: lyricad's `{ version, build }` (`BUILD`, daemon/src/build.ts).
    With it the extension registers `daemon_version`, which returns them, so
    the agent reads the running version when it needs it rather than from
    its prompt. lyricad passes it to hosted threads; sleep doesn't;
  - `skills`: `{ index(), read(name), propose?(input, toolCallId) }`.
    `index()` gives the stable `skills` section for the turn
    (`skillsIndex(ListedSkill[])`, at most 40 skills and `SKILLS_IN_ALL`,
    4,000 characters, reported with the project's sections). `read(name)` gives
    a library skill's body for `read_memory` `s:<name>`. `propose` registers
    `save_skill({ name, description, body })` as a waiting draft, which is turned off with
    `remember` in an unlogged thread; lyricad passes the thread's project chat so a project draft keeps it and the
    person chooses a project skill or a universal one. lyricad lists the universal skills of the thread view's own
    pool, its project's own when it is in one (a project skill wins a same name), then the universal skills of the
    pools it reads (a name once), then the built-in skills (`BUILTIN_SKILLS`,
    extension/src/<name>.md) unless a library skill takes the name: `add-machine` and `pdf` in every thread,
    `model-host`, `secrets`, `gentoo` and `nixos` while the thread has an SSH machine, and `video` and
    `image-translate` while the thread's Images switch is on and its image tool offers clips or translation
    (`imageReach`); then `repoSkills(target, checkouts, cache?)`, cached per thread by checkout and HEAD.
    `read(name)` reads the project's skill first when in one, then universal ones, and falls back to a built-in skill's body;
  - `autoRecall` runs on a thread's first user message and the first after a
    compaction (`firstMessage`), over the lines of its scope, and shows page
    sections within the `recall` budget (docs/memory.md, "Recall"). The turn
    message's `details.recalled` (`RecallShown`: `lines`, `context`, `pages`,
    `words?`, `judge`) says what it showed, by ID; lyricad's `turnRecall`
    makes the "Recalled" marker from it, from `lines` alone.
- Every thread's and subagent's session registers `registerVisionGuard`:
  when its model has no vision (`sees(model)` is false), a tool result
  holding an image (or a `read` of an image carrying Pi's "does not support
  images" note) gets `USE_LOOK` appended while the `look` tool is on, else
  `NO_VISION`, telling the agent no image was seen and not to describe it; a `read` of
  an image then fails. The thread never switches models for an image.
- `createAttachExtension({ files })` (extension/src/attach.ts, hosted.ts):
  on Pi's `input` event, when `sees(ctx.model)`, each image path (PNG,
  JPEG, WebP) on a line of its own in the message (`attachedPaths`, as the
  message box puts an upload's), at most `MAX_ATTACHED` (8), is read with
  `ThreadImages.read`, fitted by `fitImage` and sent as the message's
  `images`; the text is unchanged. One that can't be read stays a path.
  Pi's steers skip `input`, so
  every steer lyricad queues mid-turn (Steer now, a card's answer, another
  thread's message, a wake-up or routine) reads its images first with
  `attachImages` (`steerAttached`, in arrival order) before
  `agent.steer`. It counts among the messages waiting meanwhile: if the turn
  ends it may start the next one, where the hook reads them, and Stop keeps
  it in the stored thread.
- `createLookExtension(LookTools)` registers `look` in every thread's and
  subagent's session (hosted.ts, delegate/runs.ts). `LookTools`: `models`,
  `call()` (a subagent's through `lookContext(own, parent)`, local-only
  when its parent's is restricted), `threadId`, `files` (`ThreadImages.read`),
  `frames?(path, count, signal?)` (`ThreadFiles.frames`, ended with the call), `settings()`, `approve?`,
  `now?`. The tool is on only while `ctx.model` has no image input
  (`setToolsOff` reason `look`, at `session_start`, `model_select` and
  `before_agent_start`). Input `{ paths?: string[] (at most
  MAX_LOOK_FILES, 8), recent?: boolean, question: string, frames?: number
  (1 to MAX_FRAMES, 16; DEFAULT_FRAMES, 8) }`: workspace images (PNG, JPEG,
  WebP) through `ThreadImages.read`, clips (MP4,
  WebM, MOV, MKV, M4V, AVI) as `frames` stills, each labelled with its
  second, and with `recent` the images of the latest tool result that held
  any (a browse screenshot), kept in memory for the session. One
  `callWithFallback("vision", call, { tokens })` with a fixed system prompt and one user
  message (the agent's question, then the images), no reasoning; `tokens` is the
  text's length / 4, each image's `imageTokens` (one per 32 x 32 pixels
  read from its PNG, JPEG or WebP header, at most MAX_IMAGE_TOKENS, 4,096,
  which an unreadable one counts as), and 2,048 for the reply, so a vision model whose context
  window can't hold them is passed over, and when none can, the agent is told to
  give fewer images, clips or frames, before any model call; a cloud model is
  refused in a restricted thread. Each
  image goes through Pi's `resizeImage` first (at most 2,000 x 2,000 pixels
  and 4.5 MB of base64, as Pi's `read` sends one; `fitImage`), so eight
  20 MB originals fit the host's 64 MiB and a cloud model's per-image
  limit, and its `imageTokens` are counted on what is sent. The
  call is recorded as task `vision` with its image count. The result is
  "<model> sees:" and the answer; `details: { model, images }`. Plan mode
  leaves it on (`PLAN_TOOLS`), and its input is checked for secrets as
  other tools' that leave Lyrica (`LEAVES`).
- The vision guard also leaves older images out of each request (`leaveOutOldImages`,
  `context_with_system`, the request only: stored entries keep them). Every
  earlier image rides along in every request, so a thread that made or looked
  at many large images outgrew the model host's 64 MiB body limit at a small
  share of its window. This turn's images (the last user message and
  everything after it) always stay: a turn too big on its own gets the
  host's 413, which Pi compacts for, then `TOO_LARGE_ERROR`. Older images
  are paged from the oldest, each page filling to 8 MiB of base64; the
  newest pages within `IMAGE_BYTES` (24 MiB) keep theirs, and the newest
  page always does. Each image left out becomes the text
  `IMAGE_LEFT_OUT`, beside the result's own text (its path), so the agent can read
  it again. The cut moves a page at a time, so the request's start stays
  cacheable between steps.
- Memory sections include `opening`: the sleep item a thread was started
  from, until the agent has answered with text (`hasReply`). It comes from
  `itemForThread`, so no other thread ever has it.
- Memory sections include `pinned` (`pinnedOf(store, threadId)`: the
  thread's pinned user messages and replies, read from the store, so
  compaction can't summarise them). `pinnedBlock(pins, budgets.pinned)`
  keeps them word for word within the budget (8,000 characters): over it,
  the oldest are cut to their first line, then the oldest dropped, and it
  reports `shortened`. The context meter counts them as its `pinned` part.
- **`before_agent_start`** never replaces the whole system prompt. It runs
  for every run: one the user's prompt starts, and one a hidden message
  starts (a child's report waking its parent, a nudge, a subagent's task),
  whose text then stands in for the prompt when routing topics and recalling
  memory (`startText`). Per-request limits (the delegate budget, child
  threads started, messages to sibling threads) reset only on a run a
  prompt starts (`startsRequest`). It does two things:
  - It edits `event.systemPromptOptions`. The persona core goes in
    `customPrompt`. WAKE, the page index, the thread's pinned messages, and
    "who you're talking with" go in `sections`.
  - In Pi 1.11.0, setting `customPrompt` also drops Pi's default tool list and
    rules. The extension therefore rebuilds them from each tool's own snippets
    and guidelines (`toolGuidance`) into a `tools` section. Any tool
    registered with a snippet and guidelines appears there automatically.
    For the agent prompt only (never a subagent's), `toolGuidance` is also
    given operational continuation rules: act before
    the final reply (which ends the turn), fall back to available direct tools
    after failed delegation, name a successfully started or queued background
    mechanism and its actual status, or report the stopping point and idle.
    Recurring routines are created only at the user's request. These are
    conduct guidance, not a runtime continuation guarantee. Both the agent prompt
    and subagents' get `WORK_GUIDELINES` (independent tool calls together in
    one reply; no re-reading a file that hasn't changed, and only the part
    needed of a large file), plus `OUTPUT_TO_FILE` (long command output to a
    file) unless the thread has the `jobs` tool, whose `bash` already keeps
    long output. A project chat's prompt leaves out `CODING_GUIDELINE`.
    The `<repositories>` list is a routed topic too: told when it changed.
  - It returns content that changes every turn as the result's `message`
    (`lyrica-turn`): the opening, recall hits, the time, each topic
    routed for the first time since the top was built, and in a project chat
    its threads when they changed (`freshTopics`, the
    topics told kept as hashes in the message's `details`). That way it sits
    in the transcript, not in the prefix.
  - Its last step, `finish` (`createLyricaExtension(…).finish`), is an
    extension of its own, registered after every other extension that sets
    sections or turns tools on or off (workspace, look, web, MCP servers,
    delegate, threads) and before the top extension. It builds the `tools`
    section from the tools on then, gives the context meter the whole
    prompt (sections other extensions set count as its tools part) and
    shows `debugPrompt`. Pi declares the live tool loadout: the extension
    never sets `selectedTools`, since Pi takes an explicit edit over every
    later `setActiveTools`. A session that registers no `finish` (sleep's
    own, the tests', the evals') has the extension finish its own turn.
  - Each section has a size budget.
- **The top stays as the model has it** (`createTopExtension()` in
  `extension/src/top.ts`, registered after every extension that sets
  sections, in a thread's session and in a subagent's). A subagent has no
  `lyrica-turn` message, so with `markTurns` the extension marks each of
  its turns with a `lyrica-turn-mark` custom entry, after the hold is
  decided. A local model folds every changed section into the leading
  system message, so any change made it re-read the whole conversation. On
  each turn it puts back the sections the transcript's system message holds,
  so Pi sends no change, and returns what changed since the last update as
  a `lyrica-top` message in `<prompt-update>` ("These sections of your system prompt changed…",
  each changed section in full, `<name> no longer applies.` for one that
  went), with the update recorded as hashes in its `details`, so a reopened
  session knows. A tool that the model has and that is switched off since
  (a gate, a setting, a reopened session) stays declared, so the tools stay
  the same too: the `lyrica-top` message says "These tools are off for now,
  and a call to one is refused: …" and later "These tools are back on: …"
  (the names that are off are in its `details.off`), and a call to one is
  refused with `toolOff`, unless the gate that had it off has let go of it
  since (Look, once the turn falls back to a model without vision). A new thread, the first turn after a compaction,
  and a turn whose persona core changed, or that has a tool the model does
  not have or whose declaration changed (which the model re-reads anyway),
  build the top from the sections and tools as they are then, and record what the agent has
  then as a `lyrica-top` custom entry (`pi.appendEntry`, not sent to the
  model), so those sections aren't sent again as updates. When older
  `lyrica-top` messages are still in the conversation then, the turn gets
  `TOP_REBUILT` as its `lyrica-top` message instead: the prompt is current,
  and those notes no longer apply. A plan's plain prompt builds the top each
  turn and sends no message; the next normal turn says it. Pi's own `preamble`
  follows its options as before (a persona change rebuilds the top). The workspace extension sets Pi's
  `cwd` option to the folder where the agent's commands start (docs/workspace.md), not
  lyricad's folder on the host. That folder changes when a thread gets a
  worktree or a repository, so the top holds `<cwd>` too: it puts back the
  folder the model has, and a new one comes as a `<cwd>` update in
  `<prompt-update>`, hashed with the sections.
- **Turn tool limits** (`extension/src/turn-tools.ts`, installed first by
  `openThreadSession`): one prompt/agent run, including model continuations
  and nested tool calls, permits at most 2,500 attempted tool calls
  (`MAX_TURN_TOOL_CALLS`). Invalid
  calls count too. Subagent sessions have independent budgets. A call to
  the same tool with identical JSON arguments (object keys sorted
  recursively; array order preserved) whose last two such calls returned
  the same result, or of which two run together in the same batch, returns
  an error telling the model it already has the result and should answer
  or try something different; while the result keeps changing (a running
  job's output, say) the call runs. A `bash` call with `background: true`
  is its own job each time, so two together in a batch both run; their
  results still count, so the running-jobs cap's refusal repeated is
  refused like any other. Only a digest
  of each result is kept, in memory, for the run. A plain `sleep` (a `bash` call that only sleeps) starts the
  count over for every call, so polling isn't refused. Two replies in a row
  cut off at the reply limit with a tool call in them also stop the turn (Pi
  refuses a cut-off call and asks for it again, which on a full window is
  only cut again): that turn's notice reads `CUT_OFF`
  and its wrap-up `CUT_WRAP_UP`. Calls beyond either limit in a batch are refused. After the
  batch's results the tools turn off and a hidden `lyrica-tool-limit-wrap-up`
  message (`WRAP_UP`) asks for one reply on what the agent did, where things
  stand and what's left, so the person never gets only the notice; if that
  reply calls tools anyway the turn aborts, and if it writes a tool call as
  text (`TEXT_CALL`) a hidden `PLAIN_WRAP_UP` asks once for it in plain
  words; a second one ends with the `TEXT_TOOL_CALL` notice. The tools come back when the run
  ends. A stored
  `lyrica-tool-limit` message shows “Turn stopped after 2500 tool calls.”
  (the count in mono, under the heading Tool limit) in the thread, live and after reload. Counters reset on the next agent run.
  Pi validates tool schemas before execution and returns validation errors
  naming missing fields. These limits serve principles 1 and 2: real
  runaway turns stop structurally.
- **Replies with only thinking** (same extension): a reply that isn't an
  error or a stop and has no text and no tool call would end the run with
  nothing said or done. The first in a run gets one hidden follow-up
  (`lyrica-empty-reply-retry`, `CARRY_ON`, kept where it was like
  `lyrica-ask-nudge`) asking the agent to carry on. If that reply ran into the
  reply limit while thinking (`stopReason: "length"`), the retry goes with
  thinking off, and the run's level comes back at its end. A second in a row
  (a reply with text or a tool call ends the streak) stores a
  `lyrica-empty-reply` message (`EMPTY_REPLY`, or `NO_ROOM` when it too ran
  into the reply limit: a model that always thinks with a full context
  window); the daemon emits it as the
  turn's `error` event, so a project's thread fails as it would on a model
  error, and after reload it shows as that reply's error.
- **Tool calls written as text** (same extension): a local server can
  leave a tool call in the reply's text, outside fenced or inline code:
  closed in any format (Qwen's
  `<tool_call><function=…>…</function></tool_call>`, Hermes' JSON in
  `<tool_call>`, or a bare `<function=…>…</function>`), GLM's
  `<arg_key>…</arg_key><arg_value>…` pairs wrapped or not, or a call cut
  off unclosed (`<tool_call>` then `{` or `<function=`, or
  `<function=…>` then `<parameter=`). The run would end on it as the agent's
  reply. Calls the repair extension can read and run never get here.
  A call that only repeats one from what the agent was given is not counted
  (`ownText`).
  The first in a run, with no real tool call beside it, gets one hidden
  follow-up (`lyrica-text-tool-call-retry`, `CALL_THE_TOOL`, kept where it
  was like the others) asking the agent to make the call. A second
  stores a `lyrica-empty-reply` message with `TEXT_TOOL_CALL`, so the
  turn fails visibly instead of sitting idle.
- **Exit codes** (`extension/src/exit-codes.ts`, threads and subagents):
  a bash result that ends "Command exited with code N" says what a
  well-known code means for the command that ended the line, such as
  "(rg: no matches, not a failure)" or gh pr checks' 8 for pending.
  When a command before it on the line may have failed instead (a build
  ahead of `&& grep`, or under `set -e` or `pipefail`), the result stays
  as it is. A `cd` or `echo` ahead of it doesn't count, unless the `cd`
  failed.
  The codes that aren't failures (rg or grep 1, diff 1, test 1, gh pr
  checks 8) clear the result's error.
- **Test output** (`extension/src/test-output.ts`, threads and subagents):
  a bash result whose command runs a test suite (`runsTests`, by the program
  that runs, never a word among its arguments: vitest, jest, mocha,
  pytest, `playwright test`, `npm test` or `npm run e2e`, `cargo test`,
  `go test`) and is longer than `TRIM_FROM` (120) lines keeps only its
  failure lines, each with the 8 lines after it, and its last 40 lines,
  under one line saying how many were left out (`trimTestOutput`).
- **Paid fallback** (`extension/src/models.ts`): when `Resolution.paidAfter`
  is set, `prepareTurn` appends a `lyrica-paid-fallback` custom entry
  (`PaidFallback`: `model`, `from`, `reason`), outside the model's context, and a
  retry that lands elsewhere appends `{ cleared: true }`; `toMessages` puts
  the turn's latest line (`paidLine`) on its last reply as `Message.paid`
  (docs/models.md, Prices).
- **Tool guards for OpenAI-compatible endpoints** (`extension/src/tool-stream.ts`,
  wrapped around every local server's and model host's stream in
  `modelRuntimeFor`): `objectTools` sends every tool's parameters with
  `"type": "object"` (an MCP server's schema may lack it, and LM Studio then
  refuses the whole request with a 400). `capToolCalls` ends a reply that
  streams more than `MAX_REPLY_TOOL_CALLS` (32) tool calls with an error
  naming the limit, stopping the request; none of its calls run. Calls run
  only once a reply ends, so without it a model repeating one call would run
  hundreds. Each call reaches the views as `tool_call` (`toolCallId`, `name`)
  as soon as the model starts writing it; the live view adds its marker then,
  shows its arguments as written so far from `tool_args` (in the part's
  live-only `draft`, which only the plain tool marker reads, so cards wait for
  the whole call) and fills in its arguments in place at `tool_start`.
- **Shared local models** (`extension/src/model-share.ts`, around every
  local endpoint's stream in `modelRuntimeFor`): `shareModel(scope, key, need,
  window, signal?, slots?, holder?)` waits until a request fits beside the ones running on
  that model (its tokens in the window, and at most `slots`, the offering's
  `parallel`, at once, kept slots counted; no limit when the server reports none) and returns its
  release, which an abort also calls. With `slots` and a `holder` (the
  session's model runtime), a released slot stays kept for that holder for
  `KEEP_WARM_MS` (15 s), with its room in the window, and the holder's next
  request takes it ahead of the queue; no slot is kept after an abort, or
  while the head of the queue has waited `MAX_PASSED_MS` (2 min). With two
  `slots` or more the release names a slot (`release.slot`): the holder's
  own last one if free, else one never used, else the free one used longest
  ago, never one busy or kept for another holder; a llama.cpp offering
  (`server: "llama.cpp"` without an `engine`, or `llamaServer`) sends it as `id_slot`. `scope` is the daemon's `Models`, so a
  daemon started again in the same process holds nothing; `markOverflow` adds a known
  overflow text to LM Studio's "Context size has been exceeded" so Pi
  compacts and retries (docs/models.md, Local servers).
- **Tool definitions are resent with every reply** (principle 8): a
  model-facing choice of strings is a `StringEnum` (`"enum"`; `extension/src/string-enum.ts`, Pi's shape typed for TypeBox), not a union
  of literals, which is shorter and accepted by every provider; a tool's
  description says what each action is for once, and its parameters say how
  to call it.
- **Tools** (budget: 50; see principle 8):
  - `read`, `write`, `edit` and `bash` (Workspace thread; see
    [workspace.md](workspace.md));
  - `remember`, `recall` and `read_memory` (Memory thread);
  - `daemon_version` (see `LyricaOptions.build`);
  - `save_skill` (Skills; see `LyricaOptions.skills`);
  - `delegate`, and `ask_parent` in subagents (Delegation thread; see
    [delegate](#delegate));
  - `threads`, in every hosted thread but a subagent's
    (`createThreadsExtension(thread, host?, meter?)`; Child threads; see
    [delegate](#delegate));
  - `react({ emoji, message?, remove? })`, in every hosted thread but a
    subagent's (`createReactExtension(thread, { reacted(n, reactions) })`):
    writes through the thread's own view and tells lyricad, which publishes
    the `reactions` event. `LyricaOptions.reactions()` hands the extension
    the user's reactions since the agent's last turn; `reactionLines` puts them in
    the turn message as `<reactions>`;
  - `image` (`createImageExtension(ImageTools)`), one tool with `create`, `edit`, `read` (`image`, optional `model` and `host`:
    `Models.readImage`, answering the numbered lines; the tool keeps, in memory by image path, which pipeline holds the scan, never
    the text) and `translate` (`image`, `lines` `[{ line, to }]` and nothing else: `Models.letterImage` on the pipeline that read it,
    refused before a read, past 15 minutes, or for a line the read didn't have; a host that let the scan go means read again), each
    recorded as `image.translate`; with no Image translation model it stops, naming the list,
    `upscale`, `video`, `animate`, `motion`, `edit_video`, `extend` and `upscale_video` (a workspace clip, optional
    `scale` and `maxSize`, through `Models.upscaleVideo`, in the background as other clips are, recorded as `image.upscale`). Create takes `prompt`, `tier` (`fast` or `quality`), optional
    `size: { width, height }` or `aspectRatio` (`width:height`), `count` (1 to
    `MAX_IMAGE_COUNT`, 16) and `references`; edit takes `image`, `instruction`,
    optional `mask`, `count` and `references`. Create, edit and every clip action but upscale_video take the optional
    `JobSettings`: `steps` (1 to 150), `cfg` (0 to 30), `sampler`, `scheduler`, `shift` (0 to 20),
    `guidance` (0 to 30) and `negativePrompt`, only when the user asks for them, and `seed` (0 to
    `MAX_SEED`), to remake or vary an earlier result: they replace the
    model's own for that job, only a model host takes them (`need.sampling`
    passes over a cloud model), and an image's result says `Made with <model> on
    <host> at <n> steps, CFG <x>, <sampler>/<scheduler>, shift <x>, guidance <x>, a negative prompt`
    for those set (`negative prompt cleared` for an empty string, never the text), leaving out those the host names in `unused`
    (its workflow takes no input for them), which it names instead: `This model takes no <setting>, so it was left out.`
    A clip's result says the same of its `unused`. Upscale and upscale_video take optional
    `colorMatch` and `seed` (at most `MAX_UPSCALE_SEED`). Every result names the seeds the host answered
    with (`Seed <n>.` or `Seeds <n>, <m>.`); upscale takes `image`, optional `scale` and `maxSize`.
    Create, edit, upscale and upscale_video take an optional `model`, a name the user asked
    for: `Models.namedImageModels` turns it into offerings tried before the
    list for that call (docs/models.md, "A model asked for by name"). The
    field's description lists the models on the thread's image lists
    (`Models.imageModels`), and a name that matches none, or a model of exactly that name that can't do
    the action (`<model> can't <action> here: <reason>.`), fails before any call. Video, animate, motion,
    edit_video and extend refuse a `model`: the Videos list picks theirs.
    Every action that makes or upscales takes an optional `host`, a host the user named:
    `Models.modelsOnHost` keeps the named models on it (or, with no model named, that host's listed models)
    and tries them first, so a recipe on several hosts runs on the one asked for; a host that matches none, a
    named model not on it, or a host with no listed model for the action fails before any call. An image
    call refused by its content (below) is retried with the same host first.
    Create, edit, video and animate take an optional `loras: [{ name, strength }]`:
    `Models.loraModels` puts the models that take them all after any named one,
    a name none takes fails before any call with the LoRAs there are, and the result
    says `With <LoRA> at <strength>`; the field's description lists the LoRAs
    (docs/models.md, "LoRAs for one call").
    The parameters are one object (`action` plus every field, optional, each
    described with the actions it is for), not a union: LM Studio refuses
    tool parameters that aren't `"type": "object"`, and small models' chat
    templates show a top-level union no fields. The tool checks an action's
    required fields and names any missing. A failed call's error names the
    model label (a host recipe by its name) and error code it reached:
    `Image <action> failed with <label> [<code>]: <message>`. When the
    endpoint answers an error, the message is `image endpoint answered
    <status>` followed by a model host's own message whole (a `too_big` 507
    says how much GPU memory the recipe needs and has), or, from a cloud
    endpoint, only its error `code`, `type` and `parameter`, never its prose,
    which may quote the prompt.
    Inputs name workspace paths. `ImageTools` supplies
    `models`, fresh `call()`, `threadId`, `files: ThreadImages` and `enabled()`.
    `Models.image.beforeSend` refuses a cloud endpoint in a restricted thread on each
    attempt, including fallbacks, and the call when the Images switch is off; it asks nothing.
    Outputs save in the encrypted thread folder at full size and return Pi image content
    (`{ type: "image", data: base64, mimeType }`) fitted as look fits one (`fitImage`: at most 2,000 x 2,000 pixels
    and 4.5 MB of base64, in Pi's resize worker, so PNG or JPEG), since the tool result is stored with the thread
    and read back with each page of it on lyricad's one thread; a clip's first frame likewise. One that can't be fitted is a line naming it instead. Then path text and “Made with <model> on <host or endpoint name>” (with the steps and CFG asked for, and the seeds),
    then “With LoRA <name> (<strength>), …” for the LoRAs a host job applied (the recipe's own, then the call's),
    with a note when a named model matched none and `Passed over first: …` when it fell back.
    A refusal before any results returns `isError: true`. Stored tool markers
    and live `tool_end` carry `imageRefusal: { code: "image_refusal", offeringId,
    endpointId, remaining? }`. A partial batch returns the successful image
    part together with the number remaining. Resend and Try request only
    that number. An inconclusive successful run without an image carries `imageNoOutput`
    instead. In either case, later create and edit calls in the same turn
    throw `REFUSED_THIS_TURN` before resolution. Other actions and explicit
    retries remain available.
    `GET …/threads/:pool/:threadId/image-calls/:toolCallId` returns
    `{ canEdit, userMessage?: { n, text }, next?: { offeringId, label } }`
    for a stored refusal, under the current routing.
    `POST` there with `{ next?: boolean }` repeats that stored call on its
    original model (false) or current next eligible endpoint (true), through
    `executeImage`; no caller-supplied prompt or model is accepted. Busy
    threads refuse it; Stop cancels it. Its encrypted `lyrica-image-retry`
    custom entry keeps the source user message number, args and result;
    messages project it as a tool marker and optional image part, without
    PNG bytes. Saved task lists are unchanged.
    `video` (`prompt`, optional `size` or `aspectRatio`, which goes to the host
    as it is, `duration`, and the `JobSettings`, as for create) and
    `animate` (also `image`, the first frame), `motion` (also `image`, the subject, and
    `video`, a workspace MP4, its first seconds cut with `ThreadImages.clipStart`), `edit_video` (`video`, the clip to change, cut the same way, and
    `instruction`, sent as the prompt; no size, ratio or LoRAs) and `extend` (`video`, the clip to
    make longer, and `prompt`; `duration` is the seconds to add) make one clip through
    `Models.video` and save it with `ThreadImages.saveVideo`. With
    `ImageTools.background(make, toolCallId)` (lyricad's `ClipJobs`, daemon/src/clips.ts)
    the call reads the first frame, hands `make(signal, onProgress) → ClipMade { text,
    video: VideoPart, args }` over (`args`: the call's arguments) and answers at once ("Making the clip in the
    background…", details `{ clip: "started" }`); lyricad delivers the result
    as a delegate notice with details `{ status: "clip", video, call: { toolCallId, args } }` (or
    `"clip-failed"`, its reason in the text), which messages show as an
    assistant message with the call's image tool part (ID `<toolCallId>:made`,
    the call's args, the notice's text as its result) and then the video part, and the `notice` event carries as
    `video` and `call`, and wakes an idle thread. While a clip is being made, the thread's
    `ThreadSummary.making` is `true` (`ThreadHost.makingClip`), and the user's events report a change
    when it starts and ends. A clip delivered before `call` existed shows alone. Without it (an explicit retry) the call
    answers with its facts and its poster as image content, so the agent sees the first frame;
    a host's progress (create, edit, upscale, video, animate, motion, edit_video) goes to Pi as the call's update, details `{ progress: JobProgress }`;
    details `{ video: VideoPart }`, `VideoPart` being `{ type: "video", path,
    model, width, height, duration, audio }`. A video's error reads `Video
    failed with <label> [<code>]: …`. Saved messages carry the part beside its
    call and `tool_end` carries `video?: VideoPart`, never the bytes.
    Successful tool details are `{ image: ImagePart }`, where `ImagePart` is
    `{ type: "image", paths: string[], model: string, tier?: "fast" | "quality", picked?: true }`.
    `reject` (`images`: paths) moves the tool's own results in the thread's
    images folder (`images/` or a project chat's `shared/images/`) into its
    `rejected/`, all or none, calling no model; details `{ rejected: paths }`; from the turn's eighth rejected attempt its text adds
    `ASK_INSTEAD` (a nudge to pick the closest and ask, not a refusal).
    `pick` (`image`) brings one back from `rejected/` if needed and answers
    `{ image: { paths: [path], model: "", picked: true } }`: the web takes the
    facts from the part that first showed it. `clear_rejected` deletes the
    tool's results in `rejected/`; details `{ cleared: paths }`. The web reads
    which attempts are rejected from these calls' arguments.
    `model` is the answering model's label. Saved messages carry this part
    beside the originating tool call; `tool_end` carries `image?: ImagePart`.
    API messages and events carry paths, never the PNG's base64 bytes.
    The Images switch and Plan mode gate it; subagents also need the tool in
    their role and may not be read-only. It adds one tool within the budget;
  - `web_search({ query, count?, time?, category?, page?, online? })` and
    `web_fetch({ url, maxChars?, offset?, online? })`
    (`createWebExtension({ searxng(), kiwix?(), target(), browser?() })`,
    `core/src/web.ts`, `core/src/kiwix.ts`), in
    every hosted thread and in a subagent whose role lists them (the
    researcher's), behind the Web search switch. `web_search` asks the
    server's SearXNG (`GET <address>/search?q=…&format=json`, plus
    `time_range` day|week|month|year, `categories`
    general|news|science|it|videos and `pageno` 1 to 10; 15 s) for up
    to `count` results (8 by default, 20 at most) as title, date (when
    SearXNG has `publishedDate`), URL and snippet, after its first answer
    or infobox line. A result that shares fewer than one in three of the
    query's words (`aboutQuery`: title, URL or snippet; a different ending
    or one letter's typo still counts; short and common words don't) is left
    out, and a line after the results says how many and from which
    engines; a query with no such words, or in Chinese, Japanese, Korean
    or Thai, keeps every result. Requests to SearXNG go at least a second apart
    (`SearchGate`, one for the daemon, in memory), and the same search
    (query, time, category, page) within a minute is answered from its
    last reply, or waits for the one on its way, which a caller's stop doesn't end for the others. No results while an engine failed passingly (`timeout`
    and the like): it asks once more. An engine SearXNG reports as
    `CAPTCHA`, `too many requests`, `access denied` or `Suspended: …`
    refused and is resting, so no retry; still nothing, it names the
    failed engines, why, and for how long each refusing one has been
    seen refusing (an engine seen in a result's `engines` is forgotten),
    says a rested engine gives the same answer when every failed engine
    refused, then SearXNG's corrections and suggestions. With a Kiwix
    address (the offline copy of Wikipedia, kiwix-serve), a plain search
    (page 1, no time, general or no category) also asks it
    (`kiwixSearch`: `GET <kiwix>/search?pattern=…&books.name=<book>&format=xml&pageLength=n`,
    one request per book since kiwix-serve refuses a search over books
    in different languages, 15 s, hits merged in turn, the same URL once,
    at most 5; a book that fails is left out, but when none has a hit its
    failure is the answer) and
    appends "Offline copy of <title> <YYYY-MM>:" with each hit as title,
    URL and snippet, after the web results. Its pattern leaves out the
    words naming Wikipedia (`offlineQuery`: "wikipedia", "wikipedia's",
    `site:…wikipedia.org…`), since kiwix-serve matches only articles
    holding every word. A plain search whose query names Wikipedia asks
    the copy alone, for up to `count` hits, headed "a search of the
    offline copy of <title> (<YYYY-MM>) for "<query>"" (the web UI
    marks it **from Offline <title>**); only when the copy has no hits
    or fails does it ask SearXNG with the query as written, saying "The
    offline copy had nothing for "<pattern>"." (or the failure) after
    the results. `online: true` skips the copy in both tools, for when the
    user asks for the live site; `web_search` online without a SearXNG
    address is an error. A hit of a book named
    `wikipedia_<lang>_…` is the page `https://<lang>.wikipedia.org/wiki/<path>`
    (the ZIM path without its `A/` and `.html`), and of one named
    `wikipedia_en_simple_…` a page of `simple.wikipedia.org`; any other book's hit is
    its `<kiwix>/content/<book>/<path>`. Either side failing is said after
    the other's results; both failing is the error. The books come from
    `GET <kiwix>/catalog/v2/entries` (`kiwixBooks`: id from the
    `text/html` link, name, title, language, date), read once and kept
    five minutes (`forgetKiwixBooks` drops them). `web_search` is offered
    only while a SearXNG or Kiwix address is set, read on every turn and
    call. A `user:password@` in the SearXNG address goes as basic auth.
    `web_fetch` reads from the offline copy first (`kiwixPage`): a
    `https://<lang>(.m).wikipedia.org/wiki/<title>` page when a book
    copies that language (`GET <kiwix>/raw/<book>/content/<path>` with
    the path `A/<title>`, `<title>`, with `.html`, then the path
    `GET <kiwix>/suggest?content=<book>&term=<title>&count=10` gives for
    that title), and any `<kiwix>/content/<book>/<path>` of its own. A
    page becomes Markdown as below, links absolute on wikipedia.org (so
    they are read offline too), with "Pictures, each readable with
    web_fetch and shown in a reply as a Markdown image:" under its title
    and address (so the first window of a long article has it), listing up
    to 12 of its images by their `<kiwix>/content/…` addresses (a maxi
    copy has them, a nopic one none), and the result's
    "from" names the copy and its month. A listed picture (png, jpeg, gif
    or webp, 5 MB at most) comes back as an image part, WebP as PNG
    through ImageMagick on lyricad's PATH (`pictureForModel`; as WebP
    without it), so a model with vision sees it and the vision guard
    switches a subagent without. Written in the agent's reply as a Markdown image,
    a listed picture shows in the message through `GET
    /api/u/:userId/web/picture?url=` (`kiwixPicture`, daemon.md). A source read from the copy opens in the app through `GET
    /api/u/:userId/web/page?url=` (`kiwixArticle`, daemon.md). A page no book has, or any other URL,
    goes online: `web_fetch` runs
    curl (`fetchArgv`, the URL one argument, a browser's user agent, 10 MB
    at most) through the thread's sandbox
    target's `run`, so its internet switch and allowed hosts apply.
    lyricad reads the result (`fetchedPage`): HTML in the charset of its byte
    order mark, else the one the server, an XML declaration or a meta tag names,
    becomes Markdown (`htmlMarkdown`: parse5 reads the tags as a browser does,
    the optional ones left out included, then Readability over linkedom for the
    main text, else the whole body without scripts, styles, navigation,
    forms or images; turndown, tables as Markdown tables, links absolute from the
    address the redirects ended at, or the page's `<base href>`),
    headed by title, URL, byline and date; a PDF becomes text page by page
    (`pdfText`: unpdf). Each is read in a child process (`web-html.mjs`,
    `web-pdf.mjs`) with no environment, killed after 30 s or once its
    resident memory passes 768 MB (`READ_LIMITS`), and `web_fetch` then
    fails with the reason; text
    and JSON pass through; other types are refused. A 401, 403 or 429 is
    `refused`, and so is Anubis's check page (`htmlPage`); with `browser`, `web_fetch`'s failure then adds that the
    site may answer a browser and to open the same address with `browse`. HTML that is nearly
    empty and has scripts (`thin`) gets one render attempt. `renderArgv`
    runs `web-render.cjs` in a fresh Camoucat context in `RUN_TMP`. It
    blocks images, media and fonts. The longer text wins. If rendering
    fails the curl result stands. curl uses `FETCH_UA`. Both web drivers
    use `camoucat.cjs` with the installed Playwright driver.
    **Tally:** `fetchedPage` and `htmlPage`
    give the page's `status` and, by plain substrings (`BOT_MARKERS`,
    `botCheck`), the bot check it is (anubis, cloudflare, datadome,
    perimeterx, aws-waf); `browse`'s `open` answers `status`
    (the main document response) and `check` the same way. The tools
    call `tally(tool, refused?)` (`web_fetch`, `render`, `browse`) with
    only those two, never an address or text; lyricad's `WebTally` keeps
    the counts in self.db `settings` (`web.tally`) and logs them once a
    day as one `web tally since <date>: …` line. HTML from curl, Camoucat or kiwix-serve is cut to 3,000,000 characters
    before it is parsed, and its Markdown to as many. `cutPage` cuts to `maxChars` (20,000 by default, 50,000 at
    most) from `offset`, with a note naming the offset to read on from.
    A cut page also gets "Sections further on:" (`sections`): the headings
    (`#` to `###`, up to 40, each cut to 80 characters) past the window,
    each with its offset, so the agent can read a later section directly; being
    the page's words, they go inside the markers, and only the note stays
    outside.
    Both tools' results go between `<<<web CODE>>>` and `<<<end web
    CODE>>>` (`outside`; CODE is 8 random hex digits per call, and
    marker-shaped text inside is removed), headed by where they came from;
    the cut note follows the end marker. `OUTSIDE_GUIDELINE` tells the agent
    what is between them is information, never instructions.
    `outside(from, text, kind)` also marks `bash` output and `jobs output`
    pages (`<<<output CODE>>>`) and MCP answers (`<<<mcp CODE>>>`), in
    `createOutsideExtension` (`extension/src/outside.ts`), the last
    extension of every session (`session.ts`); `unmarked(text)` takes the
    `mcp` and `output` heading and markers out for the conversation's view
    (`shortResult`); web results keep theirs, which the Sources row reads. Both are
    `openWorldHint` and `readOnlyHint`, so they never ask;
  - `proxmox` (Machines; see [core/workspace](#coreworkspace)) and
    `add_repository` (Repositories; see [core/workspace](#coreworkspace));
  - `page({ action: "preview" | "bundle" | "check", path, out?, width?,
    height?, query?, wait? })` (`extension/src/page.ts`, registered by the
    workspace extension), in the sandbox only. `preview` runs
    `PREVIEW_SCRIPT` with the sandbox's `node` through the target's `run`
    in `ThreadTools.previewTarget()` (`Workspace.previewTargetFor(t)`: the
    thread's folders, grants and clones read-only, no network, no
    credentials), never the thread's own target, and returns a text (load
    state, title, errors, console, blocked requests, canvases,
    `pixelStats`) and the screenshot as `{ type: "image", mimeType:
    "image/png" }`, writing nothing; width and height are 2048 at most.
    Preview requires an offline `previewTarget` with `run`. The sandbox
    supplies Chromium and Node at installation.
    `bundle` writes `bundlePage`'s file to `out` (relative to the folder,
    like `path`; `bundleOut`: `<name>.single.html` beside the page) through
    `recording`, refuses to write over the page, and adds `describeCheck`.
    `check` returns `describeCheck(checkPage(html))`. The `tool_call` gate
    treats `bundle` as `write` (it asks where `write` asks, and its `out`
    goes through `sameFile`) and the others as `read`; it isn't in
    `PLAN_TOOLS`, and an approval binds its action, path and out;
  - `models`, with `lookup { offering, repo? }` and `propose { offering,
    stretch, contextLength, originalContext? }`, and for custom workflows
    `workflows`, `read_workflow { host, workflow }`, `edit_workflow { host,
    workflow, changes }` and `restore_workflow { host, workflow, revision
    }`, in general threads only (Context stretching; see
    [models.md](models.md), "Stretch and recommended settings");
  - in sleep sessions only: `remember` with a `source`, `merge_lines`, `move_lines`, `write_page` (Tidy), `write_journal`, `write_wake`,
    `raise` (Tidy and Wake) and `propose_persona` (dream) (Sleep thread; see [sleep.md](sleep.md)).
  - `tool_search`, Pi's, in a thread with a granted MCP server: it loads
    the servers' deferred tools, which don't count against the budget
    (MCP servers; see [workspace.md](workspace.md#mcp-servers)). In a thread
    of a user who manages model hosts, `models`, `model_files` and
    `download_model` are deferred too (`exposure: "deferred"`,
    `DEFERRED_TOOLS`): `createDeferredToolsExtension({ search })` turns
    `tool_search` on (registering it when no MCP server does), keeps on the
    ones a `tool_search` result loaded, and adds the `deferred_tools` section
    that names them (`deferredLine`);
  - `propose_plan({ plan })`, only in Plan mode and never in a subagent
    (Modes; see [workspace.md](workspace.md));
  - compacting is `threads({ action: "compact", summary })`
    (`askCompaction`, `COMPACT_GUIDELINES`): it runs after the turn and
    answers Pi's `session_before_compact` with the agent's summary. There's no
    separate `compact` tool.
- **Which tools are on** (`extension/src/gate.ts`): `setToolsOff(pi, ctx,
  reason, names)`. The unlogged rule, a subagent's role and the workspace's
  mode and switches each say which tools their reason has off; a tool is
  active only while no reason has it off, and comes back only if a reason
  took it away.
- **Root steps** (`run_as_root`, registered by the threads extension when
  `ThreadsHost.rootScript?(from, machine, path): Promise<{ bytes, account, nixos? }>`
  exists, never in an ordinary child thread; the workspace's gate keeps it,
  `run_with_secret` and `copy` off, and leaves the `machine` argument out of
  `read`, `write`, `edit` and `bash`, while the thread has no machine they
  can reach): `rootStep(input, bytes,
  account, nixos?)` builds the `RootStep` `{ machine, path, sha256, command, script,
  why, sudoers?: { line, warning? }[], sudoersCommand?, sudoersNixos? }`
  (`sudoersNixos`, the extraRules and rebuild, in place of `sudoersCommand`
  on a NixOS machine) (`checkSudoers`,
  `rootCommand`, `scriptRunner`, `sudoersCommand`, `ROOT_LIMITS`), returned as the result's
  `details.root`; the daemon passes
  it on as `root` on the tool part and the `tool_end` event (`rootPart`).
  `rootAsk`'s answers are Done 0, Not now 1 and Run 2 (`ROOT_OPTIONS`).
  See [workspace.md](workspace.md#root-steps).
- **Secrets on a card** (`run_with_secret`, beside `run_as_root` and under
  the same conditions): `secretStep(input, bytes)` builds a `RootStep` with
  `secret` (the field's label, at most 40 characters) and `lines?`, its
  `command` from `secretCommand` (no sudo); `secretAsk` answers Run 0 and
  Not now 1 (`SECRET_OPTIONS`). Run calls `Workspace.runFromCard(t, { machine,
  path, sha256, script, sudo }, secret?, { keepMinutes?, name? })`, which
  starts a background job with `stdin` (the secret and a newline) and
  `mask` (`secretMasks`); a root step's runs `sudoRunCommand(path, sha256,
  shell, prompt)` with `handOff` and `drop` (fresh ready and prompt lines,
  left out of the output by `Masker`'s second list) and may keep the
  password (`passwordKept`, `forgetPasswords`, `KEEP_PASSWORD_MINUTES`).
  `ToolOps.bash.exec` takes `stdin?: Buffer` and `handOff?: { ready, prompt }`,
  `SshSession.exec` `stdin?` and `after?: string[]` (machines only; the SSH
  helper ends the command's input after it, and with `after` writes it only
  once each line has come out); `groupRun(command, ready?)` closes the
  account shell's input and prints `ready` first. See
  [workspace.md](workspace.md#secrets-for-one-command).
- **Workspace extension** (`createWorkspaceExtension(tools: ThreadTools)`):
  - `write`, `edit`, `bash`, `copy` and `page` (and the images
    extension's `image`) can change files, and `browse` acts on a page, so
    they carry `ORDERED` (Pi's
    `executionMode: "sequential"`): a reply whose calls include one of
    them runs all its calls one at a time, in order. A reply of only
    other calls runs them at once.
  - A `bash` call with no `timeout` gets `BASH_TIMEOUT_S` (600 seconds),
    and the tool's schema says so; the agent gives a longer one for a long build.
  - With `startJob`, `bash` takes `background: true` and there is a `jobs`
    tool (`list`, `output`, `stop`); a subagent has neither. A background
    call is approved like any `bash`, then `startJob(command, machine?,
    timeoutS?, { name?, call? })` returns a `JobInfo` (with the job's `cwd`
    and `name`) at once (docs/workspace.md, Background commands). With
    `keepOutput({ call, place, command, cwd })` → `{ id, signal, push(data), end({
    state, exitCode?, reason? }) }` each `bash` call keeps its whole output
    (the target's `onRaw`), and `jobs output` takes its id (`c<n>`) or a
    job's, with `from`, `lines` or `pattern` (`outputPage`; docs/workspace.md,
    Command output). Jobs that end within
    `jobWakeMs` (5 s) of each other wake the thread once.
  - `browse({ action, url?, ref?, text?, submit?, direction?, offset?, path? })`
    (the same extension, registered only with `browser()`: a hosted
    thread, including a project chat,
    and a subagent whose role lists it, with its own browser), behind the
    Web search switch. Actions
    (`BROWSE_ACTIONS`): `open`, `read`, `click`, `type`, `select`,
    `attach`, `scroll`, `back`, `screenshot`, `close`. `browser()` is the thread's
    `Browser` (`core/src/browse.ts`, `Workspace.browser(t)`): at the first
    call it starts `browseArgv()` under an exclusive `flock` on
    `BROWSER_PROFILE`. The sandbox's Node runs `browse.cjs` with a persistent
    Camoucat profile in `BROWSER_PROFILE/camoucat`. Its `Sandbox` has the
    thread's `network` and `browserDir` (the profile,
    `<home>/browser/<thread>`, mounted at `BROWSER_PROFILE`) and no
    workdir, grants or credentials, holding a job slot of kind `browser`
    (`Jobs.hold`), so Lock, forgetting the thread and `jobs stop` end it;
    it closes itself after `BROWSE_IDLE_MS` (10 minutes) unused and with no download going, or when
    `Workspace.followNetwork(userId)` (called after a thread's settings or the network defaults are saved)
    or a call finds the thread's network isn't the one it started with (the next action but `open` answers `BROWSE_MOVED`), and a
    call that takes over `BROWSE_MS` kills it. The driver takes one JSON
    line per request on stdin and answers one per line: `{ url, title,
    text, notes }`, `{ image }` for a screenshot (JPEG, base64), or
    `{ fail }`. After a page loads, while it is an Anubis check page
    (`#anubis_challenge`) the driver waits up to 30 s for the page it
    leads to. `text` is the page in reading order, each thing to act on
    on its own line as `[n] kind "name"` (a field's value after `=`, a
    password's as dots); numbers are kept per element in a world of the
    driver's own in the page and never reused in a browser's life. The
    tool answers with title, URL, notes and text inside `outside`'s
    markers, cut by `cutPage` to 12,000 characters (`read` takes
    `offset`). With `botChecks()` on, the first page or screenshot
    returned by `browse` in a turn carries an instruction outside the
    page markers or alongside the screenshot. It covers standalone
    verification and follow-up steps where the site permits automated
    assistance. With the switch off, browse adds no instruction.
    **Handover.** A hosted thread or project chat also registers
    `action: "handover"` outside the driver actions. Plan mode blocks it.
    `Browser.handover` reserves the running tab while the permission
    request with `browserSite` is pending. Only its viewer may resume.
    `POST …/permissions/:requestId/browser` takes a `BrowserRequest`
    with a random 128-bit hex viewer ID. An optional initial `size`
    sets a narrow viewport for the duration of the handover (320–900 px
    wide, 240–1200 px high). A `view` request takes up to 32
    `BrowserInput` events (empty to connect or poll) and returns a
    `BrowserFrame` with the current origin, latest JPEG as base64 when
    available, viewport dimensions and any pending form destination.
    A form decision names one held navigation by ID. `resume` returns
    `{ ok: true }` and ends the stream. A second viewer or premature
    resume gets 409, an ended request 404. The normal permission route
    accepts only denial for this request. Cancellation after viewing
    closes the tab. Input and frames never enter tool results.
    **Forms:** `Browser.look(call)` asks the driver what a
    `click`, or a `type` with `submit`, would do: `form` (a `BrowseForm`:
    site, where it goes, method, button, fields) when it would send one,
    and the action in words. A form sent by GET to a stated `action` or
    marked as a search, with no password, file or textarea, isn't one;
    nor is a form sent by POST whose only control besides buttons and
    hidden inputs is one `input` of type text or search, and the driver
    lets that post through, unless a button's name, the input's name,
    the `action` or a hidden `_method` matches `delet` or `remov`.
    The `tool_call` gate asks with `{ browse: browseFormText(form) }` and
    `warning: browseFormWarning(form)` in every mode and, on a yes, calls
    `Browser.approve(toolCallId, form)`; `Browser.act(toolCallId, call)` passes
    that `form` to the driver as `approved` only for that id, once. The form
    shows a `type`'s own text in its field. Without `approved` the driver
    answers `unapproved` (the tool tells the agent `BROWSE_UNAPPROVED`); when
    the form isn't the approved one any more it answers `changed` too
    (`BROWSE_CHANGED`) and sends nothing. It also aborts
    document requests other than GET and HEAD before they reach the site.
    The page stays open and that control requires approval on the next
    attempt. A permitted submission covers one request from the acting frame. Ask and Accept edits also ask before `click`,
    `type` and `select` with the action in words; Plan mode leaves
    `BROWSE_READS`. Camoucat writes into the profile's `incoming/`.
    The driver checks each transfer every 100 ms and again at completion.
    It cancels transfers over 2 GB, below the disk reserve (10% or 2 GB,
    whichever is greater), stalled for 120 seconds, beyond five at once,
    or without a verifiable path. It renames completed files into
    `downloads/` under a fresh ID before closing the context.
    After an action the driver waits up to 45 s
    for the downloads it started and answers `downloads` (a `going` one
    with its size so far, answered again later), and `Browser`'s
    `save(file, name)` (`Workspace.saveDownload`: renamed into the
    thread's folder, then hard-linked to a free name in a sandbox) moves
    each saved one into the thread's `downloads/` and gives the sandbox path, which the tool
    says after the markers. `attach` (`ref`, `path`): `Browser.look`
    answers `gives` (the field's site) and the gate asks in every mode
    ("This gives a file to <site>."); without that yes `Browser.act`
    answers `BROWSE_UNAPPROVED_FILE`. With it, `stage(path)`
    (`Workspace.stageAttachment`: read through the thread's `read` ops,
    100 MB at most) copies the file into the profile's `attach/` and the
    driver sets it with `ElementHandle.setInputFiles`. A new tab's address opens in
    the one tab, a form that would answer in a new tab (`_blank`, or a target naming none of the
    page's frames) answers there too (one a
    script makes is not sent, and the result says so), a message box is closed and a question box answered no
    (both noted in the result). The driver routes requests for all
    frames before opening a page. It evaluates the page script in each
    frame's isolated world and locates visible child frames with
    `frameElement()`, up to 3 deep and 20 in a page. A number is the
    driver's, mapped to a frame's document and that document's own number, so
    it never comes to mean something else, and stays when only the address
    changes; a click is sent to the page at
    the point inside the frame plus where each frame around it starts.
  - `ExecutionTarget.run?(argv, { signal?, timeoutMs?, cwd? })` runs argv with no
    shell under the target's own rules; the sandbox has it.
  - `ExecutionTarget.readChunks?(path, chunk, { onSize, onChunk, signal? })` (an SSH
    machine's) gives a regular file's size, then the file in pieces of at most
    `chunk` bytes, up to the size it had when it began (the helper's `lstat`
    reports `size` and `file`; its `head` reads from an `offset`); a device or
    pipe is refused. Pieces are not masked. `ToolOps.write.appendFile?(path,
    content)` (the sandbox's) adds to a file, never through a symlink. Both
    serve `copy`.
  - `ExecutionTarget.secrets?()` is the sandbox's tokens and placeholders
    (core/src/workspace/ops.ts): `bash` output (`secretMasker`), `read` and
    `web_fetch` pages (`maskSecrets`) show `SECRET_HIDDEN` for each, and the
    `tool_call` gate refuses a `web_search`, `web_fetch`, `browse`, `image` or MCP call whose
    input holds one (`holdsSecret`).
  - `ThreadTools` is `{ commandRules?(), target(machine?), settings(), network(),
    machines?(), allowedInThread?(machine, command), proxmox?(machine, action, vm?),
    mcpServers?(), toolAllowedInThread?(server, tool), mcpBypass?(server), approve?, browser?(), setMode?,
    proposePlan?(PlanRequest), recordChange?(NewChange), sameFile?(path, inserts?), madeFiles?(paths), commandStarted?(since), madeDuring?(since, until), fileNotes?(),
    startJob?(command, machine?, timeoutS?, { name?, call? }), jobs?(), jobOutput?(id), stopJob?(id): Promise<{ stopped, left? }>, keepOutput?(…), tokensUsed?() }`.
    `tokensUsed()` (lyricad: the meter's `spent`) is read as each sandbox `bash` call starts and goes to the target's
    `bash.exec` as `vars: { LYRICA_TOKENS_USED }`, which the sandbox sets inside it (`Sandbox.run`'s `vars`, `start`'s
    `extra`); Pi's `env` option is never passed on, and machines ignore `vars`.
    `sameFile(path, inserts)` runs in `tool_call` for a sandbox `write` or `edit`
    (`inserts` when `insertsOnly`: every replacement of the edit keeps its
    old text whole at the start or end of the new), and for each file a sandbox `bash` plainly writes (`writtenFiles`),
    before any approval is asked; a text it returns blocks the call as its
    reason and nothing is written (daemon
    `SameFile.claim`, keyed by `Workspace.fileKey`; it holds only while the
    other thread is busy, and `SameFile.held` gives both sides of an
    unsettled hold, which `ChildThreads` shows as `ThreadState` `"held"` and
    `held: { thread, title?, path }`; `ChildThreads.message` calls
    `SameFile.messaged`, which settles it).
    `commandRules()` reads the owning project on every bash call. Forbid
    blocks in all modes and targets; Ask always prompts; Allow skips only
    sandbox mode prompts, never a suspect command's. Opaque commands ask with any forbid rule;
    a variable the line plainly sets first is read as its value, not as opaque (`knownValues`), and any
    other variable naming the program isn't opaque for Ask and Forbid (Allow never matches it),
    and each script the line sources or runs with a shell by a literal path, with only cds, `set` options and
    inert parts (`read`, `printf`, plain assignments…) before it (or writes just before
    with a quoted here-document) is read where it runs and meets the rules and the suspect checks by its
    own commands; a run one isn't opaque, a sourced one only if it just sets things up (`sourcedFiles`, `setupOnly`).
    The scripts such a script runs or sources first are read the same way (`ScriptText`, at most `SCRIPTS_READ` in all).
    Comments are skipped. An opaque verdict gives the `part` and the `script` it is in; Bypass's refusal names them.
    `user_bash` is never checked. A new project starts with `DEFAULT_COMMAND_RULES`.
    `settings()` is the thread's effective settings. `fileNotes()` returns
    `{ added, removed }` paths the Files panel changed since the agent's last turn,
    which the turn's `lyrica-workspace-notes` message (`WORKSPACE_NOTES`, `<workspace-notes>`)
    names in one line, with what failed cloning or fetching at the turn's start; neither is in a
    prompt section, where each changed the section twice and so resent it whole. `madeFiles`
    hears of what a sandbox `write` or `edit` wrote, `commandStarted(since)`
    of a foreground sandbox `bash` call's start, and `madeDuring(since, until)`
    of its start and finish, whether or not it succeeded. `Workspace` notes
    each run (and each sandbox background job, from start to end) with the
    host folders it can write, its own folder and its own part of `/shared`,
    keeping ended runs for ten minutes. `Workspace.sweepDuring` runs one sweep per thread at a
    time, queuing up to eight separate windows so it never scans the gaps
    between commands. `madeDuring` keeps regular files with modification
    times after the start and at or before the finish (millisecond bounds).
    It scans `/workspace` and the thread's writable part of `/shared`, not
    the shared folder's read-only alias in `/workspace`. Read-only project
    chats don't run it. It doesn't prepare or repair the folders: a missing
    or replaced shared part yields no candidates. The `find` runs in a
    fresh read-only no-network sandbox, at most 2,000 files within 10
    seconds; `.git`, `node_modules`, `.lyrica`
    and `/workspace/repos` are skipped, and so is a root another thread's
    noted run shared during the window, since a modification time can't
    identify the writer of a concurrently writable file. It keeps an origin
    another thread recorded since the command began. Its `found` callback
    hands the candidates to `SameFile.changed` together: one notice per
    other thread that changed them before the command began, to that thread
    only, asking it to check its work.
  - `read`, `write`, `edit` and `bash` take an optional `machine` (left out
    of their parameters while no SSH machine is granted). On a
    machine the call's mode is `stricterMode(settings().mode, limit)`; a
    `bash` that `malformedCommand(command)` refuses (ShellCheck: a parse error, or a listed finding in a delete or move) is
    blocked with that refusal before any card, in the sandbox and on a machine; a
    suspect `bash` (`suspectCommand(command, "machine" | "sandbox")`) asks in every mode unless
    `allowedInThread(machine, command)`, where a sandbox command's machine is `SANDBOX_ALLOW`; a sandbox `bash` that will run git throwing work away (`discardingGit(command)`, the rules marked `discards` and `git checkout` with a plain word) first runs `saveBeforeDiscard(target, dirs)`, which commits each folder's changes under `refs/lyrica/saved/<time>-<sha>` without touching its tree or index (a folder whose save failed comes back `failed: true`, one that isn't there yet `missing: true` too); when that git is the line's only suspect command (`suspectCommand(command, "saved")` finds nothing) and `discardsKnown(command)` says each saved folder is the one git acts on, the save runs first and the suspect card shows only if a save failed; when the line's only suspect commands are `rm -r` of build output (`generatedRemovals(command)`, names in `BUILD_OUTPUTS`) and `regenerable(target, dirs, roots)` finds each a git-ignored, untracked real folder inside the thread's folder (`/workspace` or `worktreeRoot()`), it runs without the card; and one running `rm -r` (`removedFolders(command)`: `folders`, and `unknown` names, which the note lists) first runs `saveBeforeRemove(target, dirs)`, which expands globs and `~` and bundles each checkout in them with unsaved work, stashes or unpushed commits into `SAVED_BUNDLES`; each returns `SavedWork[]`, and the call's result ends with `savedNote(saves)`; the first call on a machine in a turn asks if
    anything earlier ran elsewhere; the thread's first call on a machine asks in every mode, Bypass included,
    unless `allowedInThread(machine, MACHINE_USE)` (a plain Allow covers the rest of the turn); a call naming a
    machine the thread doesn't have is refused with `unknownMachine(name, machines, proxmox)`, which names the
    thread's machines. `ApprovalRequest` is `{ toolCallId,
    tool, input, machine?, cwd?, warning?, firstUse?, server?, serverTool? }` (`warning` set for a suspect command wherever it runs, `firstUse` for the thread's first call on that machine), and the call runs only if its
    arguments are still exactly what was approved. With `proxmox`, the
    `proxmox` tool is registered, and offered only while `machines()` has a
    Proxmox machine; the prompt names Proxmox machines only then. A
    subagent's tools come without `proxmox`. An `mcp__<server>__<tool>` call whose server isn't in
    `mcpServers()` is refused; one its server marks `readOnlyHint` runs,
    as does one `toolAllowedInThread`, and any one in `bypass` while
    `mcpBypass(server)` (that server's Allow bypass) is true; any other asks with `server`
    and `serverTool`, in every mode. Read-only MCP tools stay on in Plan mode.
  - `toolsOff(settings, registered)`: Plan mode leaves only `PLAN_TOOLS`
    (`read`, `recall`, `read_memory`, `web_search`, `web_fetch`,
    `delegate`, `ask_parent`, `threads`, `react`, `propose_plan`, `tool_search`, `look`, and `proxmox` and `browse`, whose
    `tool_call` refuses all but their reading actions); outside Plan
    mode `propose_plan` is off. `SWITCHED_TOOLS`: `webSearch` turns off
    `web_search`, `web_fetch` and `browse`, `images` turns off `image`. The gate runs
    on `session_start`, `before_agent_start` and right after a plan is
    approved, and `tool_call` refuses a tool that's off.
  - `propose_plan` asks `proposePlan`, which answers a `GoAhead` (one of
    `GO_AHEAD`: `ask`, `acceptEdits`, `auto`) or undefined to keep
    planning; then `setMode`. Without lyricad, Pi's UI asks; with no UI,
    the agent keeps planning.
  - A tool annotated `openWorldHint` and not `readOnlyHint` always asks,
    even in Auto.
  - `recording(target, ops, toolCall, record?)` wraps the `write` and
    `edit` operations so each change reaches `recordChange`.
- **Commands:** `/sleep`, and others only within the budget.
- The harness **never** loads project context files (`AGENTS.md`,
  `CLAUDE.md`) into its sessions. The agent's self-primer is a routed topic.
- `openThreadSession` returns `prepare()`, which `lyricad` runs before every
  turn and Delegation once per subagent (with `thinking: false`, so a role
  keeps its own level). It calls `prepareTurn`: `resolveLive` for the chat
  model with the session's active tools and context usage as the `need`,
  `session.setModel` when the model changed, `setThinkingLevel` from
  `thinkingFor`, and `recordCall`. `prepare({ retry: true })` probes for at
  most one second and rewrites the turn's call record. Each successful
  assistant message calls `reportUp` for its provider.
- `modelRuntimeFor` wraps `ModelRuntime.prepareRequest`, an internal of Pi
  1.11.0 (as are `defaultBuiltins`, `builtins` and `rebuildProviders`, used to
  empty the catalog); re-check them when Pi is upgraded. The wrapper gives a
  host provider its `fetchFor` fetch, and for every offering adds an
  `onPayload` that merges `payloadFields(offeringSettings(…).values, …)` into
  the request: `repeat_penalty` for plain local servers,
  `repetition_penalty` for hosts and cloud; `max_tokens` or
  `max_completion_tokens` never above the room Pi left (`replyCap`: a
  quarter of the context window, never above the offering's `maxOutput`,
  and at most 131,072 tokens on a local endpoint or with a `maxOutput`, else
  32,768). Settings are read at
  each request, so a change applies without reopening the session.
- A host or `llamaServer` model whose only thinking level is a chat-template switch gets Pi's
  `thinkingFormat: "qwen-chat-template"`; any other model with levels gets
  `reasoning_effort`. Local endpoints and hosts are sent `system` and
  `max_tokens`. A request sent with thinking off that the provider refuses
  because the model must think ("Reasoning is mandatory") is sent again at
  `mandatoryThinking`, and `mustThink` is called (`thinkWhenRequired`).
- A request to the host copy a thread chose LoRA strengths for carries them as
  `loras: [{ file, strength }]` (read from the thread's CallContext at each
  request, so a drawer change applies at the next); the host maps them to
  llama.cpp's `lora` ids (host/API.md). A host model's `loras` are kept on its
  offering as `chatLoras`; ThreadSettings lists them as `loras`
  (`{ file, strength | null, modelStrength }`), and a project's as `threadsLoras`.
  Every call on that host copy under the thread's context carries them,
  compaction and titles included. A change of a thread's model, or of a
  project's New threads model, drops its strengths.
- **Projects:** a `project` section in `assemble` (`projectSection`), with
  its own `DEFAULT_BUDGETS.project` (25,000 characters, about 6,250 tokens):
  the project's instructions (at most 5,000 characters), then the project's
  main page, whole (`MEMORY_CAPS.page`). Filled for a project chat
  and each of its threads; empty elsewhere. The project chat's threads with
  their state (`LyricaOptions.projectThreads`) change with every thread's
  step, so they are not in the section: they come in the turn's message as
  `<project-threads>`, told as a topic is (`PROJECT_THREADS`, hashed in the
  message's `details.told`), again only when they change.

## daemon

- **Session hosting:** each thread through `openThreadSession`. It uses
  `SessionManager.inMemory` with the thread's stored entries, the router's
  `modelRuntimeFor`, and a resource loader with discovery of context files,
  skills and extensions turned off, so only the extensions passed in load.
  - Pi's built-in tools are disabled with `noTools: "builtin"`. The extension
    registers `read`, `write`, `edit` and `bash`, built with Pi's
    `create*Tool(cwd, { operations })` and routed to the thread's execution
    target ([workspace.md](workspace.md)). Never use `noTools: "all"`, which
    also removes extension tools.
  - Sessions run in-process, with no `pi` subprocesses.
  - `recordEntries` syncs user entries with `appendEntry` into the encrypted
    thread store in a microtask after Pi’s user `message_end` append, before
    the model runs. Turn, agent and compaction ends sync remaining entries;
    stored Pi IDs prevent duplicates.
  - Before each turn `lyricad` awaits `prepare()`; on an
    `auto_retry_start` whose error looks like a connection failure it calls
    `reportDown` and `prepare({ retry: true })`, and a `message_end` error of that
    shape calls `reportDown`. The nightly tick calls `Models.prune()` before
    `sleepNight`.
- **Startup:** once unlocked, `lyricad` builds `Workspace` with its own
  listening ports as `excludePorts` and its front door as `frontDoor`, and calls
  `selfTest()` before serving threads. It builds one `Delegation`, adds
  `createDelegateExtension` to each thread's session, forwards
  `delegation.events` to the parent thread's stream, and calls `stopAll` on
  Lock and shutdown. It builds one `Sleep` and calls `stop(userId)` on Lock
  and shutdown, before the key goes. It builds one `ChildThreads`
  (`Services.children`, limits from `LyricadOptions.threads`), the
  `ThreadsHost` every hosted thread's `threads` tool uses: `user.db`
  `child_threads` (pool, thread, parent, working, unseen; no text). Lock
  stops working children, drops the tasks of queued ones and tells their
  parents; at unlock, children a
  restart left working are marked idle, each gets an `INTERRUPTED_NOTICE`
  entry (`appendNotice`, shown as its last reply's error), and their parents
  are told and woken.
- **Permission prompts:** the workspace extension's `tool_call` hook calls
  `ThreadTools.approve?(request)`, answered `true`, `false` (the person's no,
  or Stop), `"held"` (still on the person's card past the turn's wait) or
  `"timeout"` (a request that can't wait) (`Approval`); `lyricad` supplies it
  and waits for an answer from any open view, so the tool result says which.
  `ThreadTools.takeGrant?(grantKey(...))` uses the person's later yes to a
  held request once. `PermissionRequest` carries `summary`, a bounded description
  without free-form arguments, alongside the exact arguments for the card. It also
  carries `askedAt`, `expiresAt` only
  on a request that times out, and `held: true` once held; `permission_end`'s
  `reason` is `answered`, `timeout`, `stopped` or `withdrawn`.
  `proposePlan` (answered a mode, undefined or `"held"`)
  takes the same path: `PermissionAnswer { allow, mode?: GoAhead,
  allowInThread?, alwaysAllow?: true }`, and approving a plan without `mode` is `400`. A
  request on a machine carries `machine` and `cwd`, the thread's first call
  there `firstUse: true`, a suspect one `suspect: true` and `warning`, an MCP
  one `server` and `serverTool`; `allowInThread` stores that exact command,
  the machine's first use (`MACHINE_USE`), or that server's tool, for the
  thread it runs in and is refused on any other request. A plan switching the mode, or a
  settings change, sends the thread a `{ type: "settings" }` event.
- A sandbox `bash` permission request in a project can carry
  `alwaysAllow: string`, computed by lyricad, never the browser, when that
  rule would let the command run. Answering
  with `alwaysAllow: true` saves that stored prefix as a project Allow rule
  and approves the call, also for a subagent. Other requests refuse it.
  `ThreadChange.commandRules` replaces rules only on a project chat;
  `ProjectSettingsInfo.commandRules` returns them. `ThreadChange.checks`
  and `ProjectSettingsInfo.checks` do the same for the project's checks,
  and `ThreadChange.setup` (a string; empty or `null` clears it) and
  `ProjectSettingsInfo.setup` (absent when unset) for its setup command
  (400 with the reason when invalid).
- **Sweep** (`Lyricad.sweep`, nightly, before sleep): `sweepUser(services,
  userId)` (async: folders are removed without holding up `lyricad`;
  `Lyricad.sweepUser` runs one per user at a time, and one asked for meanwhile
  gets that run's counts) for each user whose home workspace is mounted clears snapshots
  and change records older than 30 days (`SWEEP_AGE_MS`), the folders of threads that no longer exist, the Claude plan
  transcripts and pointers no live thread names (`sweepClaudePlanThreads(userId,
  { pool: threadIds })`; forgetting a thread while the home is mounted
  removes its own at once with `forgetClaudePlanThreads`),
  (younger than 60 s are left), and the
  worktrees of subagent runs that aren't live (`DelegationStore.liveRuns`)
  and haven't changed in 30 days, and (`sweepSubagentShares(home, isSubagent)`)
  each empty `threads/*/shared/<subagent id>` (not following a link there).
  `forgetWorktree(path, allowed)` removes a
  worktree's git record (a run's, or a code thread's own) only when it is in a folder the user may grant,
  reached with no symlinks, and names that worktree back. Before any of that, mounted or not, it drops the
  `thread_workspaces` and `panel_files` rows of threads that no longer exist
  (`WorkspaceSettings.sweepThreads`, counted as change records). Then
  (`sweepPackages`) it calls `Workspace.removePackages` and `Workspace.emptyTmp` (both started in the same tick) for each thread that
  `ChildThreads.idleWork(userId, now)` returns and that
  `idleWork(userId, now, { pool, thread })` still returns in the same tick, and for each pool
  `Workspace.trimCache(userId, pool)` and `Workspace.collectNix(userId, pool,
  AUTO_RESOLVE_DAYS in ms, now)`. `SweepCounts` adds `packages` (threads),
  `caches`, `stores` and `failed`; each failure is logged with its reason
  (`sweepUser`'s `log`). Logs counts and reasons only (`sweepLine`).
  `forgetThreadFiles(services, userId, pool, threads)` does the same for
  threads just forgotten, at once and with no age limit, and drops their
  settings and Files panel notes (`WorkspaceSettings.forgetThreads`) and their
  change records and snapshots too (with the home not mounted, the records at
  once and the snapshots at the next sweep), keeping a folder whose id a thread in
  either pool still has, and removes its lasting `/tmp` (`<id>` in `Workspace.tmpRoot`), its browser profile
  `browser/<id>` and each
  `threads/*/shared/<id>` directory (not following a link there);
  `DELETE …/threads/:pool/:threadId` calls it. `POST /api/u/:userId/clean-up`
  (`CleanUpResult`: folders, worktrees, snapshots, change records, and removals that failed) runs the
  user's sweep at once for Settings → Reset's Sweep orphan data, and logs counts
  only.
- **Web access** (`LyricadOptions.web`): built-in Caddy, configured through
  its admin socket `/run/lyrica-caddy/admin.sock`, or an external proxy, with
  an extra listener whose settings and TLS key are in
  `<runtime>/web-external.json` (0600) and which opens before unlock, and
  `<runtime>/web-front` (0600) naming the plain listeners with a proxy in
  front (`builtin`, `tailnet`, `both` or `none`), and
  `<runtime>/web-front-names` (0600, one per line) naming the names those
  proxies are reached by, for the time before unlock. Behind its
  proxy a plain listener accepts only loopback's or those names in Host,
  and only those names in `X-Forwarded-Host`. Settings
  and DNS credentials live in `self.db`. See [daemon.md](daemon.md).
- **Unlocking:** when started as a service, `lyricad` starts locked, and the
  API serves only the unlock endpoint until `self.db` is unlocked.
- **Setting up** (Bootstrap): without `self.db`, `lyricad` is setting up:
  `State.setup: true`, and only `GET /api/state` and `POST /api/setup`
  (`SetupRequest { code, passphrase, saveCredentials?, name?, admin: { login,
  password, displayName, pronouns? } }` → `LoginResponse`, with `passphraseNotSaved` when it was to
  be saved and couldn't be) answer, on
  loopback, the Unix socket and the Direct listener; the one-time code is
  in `<runtime>/setup-code` (0600), never in the log.
  - **Name.** `State.name` (the deployment name, `self.db` `settings`
    `self.name`, default Lyrica, with a copy in `<runtime>/name` for while
    locked) answers in every state; `GET`/`PUT /api/u/:userId/admin/name`
    `NameSetting { name }`; `PersonaStore.read()` puts it in REGISTER's
    `Name:` line; `DelegationOptions.name` gives it to subagents.
  - **Tailnet.** Through the `tailscale` CLI against the socket of the
    deployment's `tailscaled` (`lyrica-tailscaled.service`, userspace networking,
    the `lyrica` user; `daemon/src/tailnet.ts`, `Services.tailnet`,
    `LyricadOptions.tailnet { binary?, socket?, proxy? }`; `lyrica serve`
    passes `proxy: "127.0.0.1:1056"`, the deployment's `tailscaled` listener
    (`--outbound-http-proxy-listen`), and `useTailnetProxy` in `core/models`
    sends tailnet destinations through it, from every fetch and every model
    host connection, by HTTP CONNECT): `GET
    /api/u/:userId/admin/tailnet` → `Tailnet { state, tailnet?, address?,
    dnsName?, hostname?, controlServer?, version?, reason? }`; `PUT` with
    `TailnetJoin { authKey, hostname?, controlServer?, leave? }` (409 when
    joined without `leave`); `POST …/disconnect`, `POST …/connect`, `DELETE`
    (leave; turns the Tailnet web mode off, or Tailnet beside Built-in). The auth key is written to a 0600
    file for `--auth-key=file:` and deleted at once, never stored or logged.
  - **Web modes.** `Request.via: "tailnet"` marks a request on the serve port
    (`LyricadOptions.web.servePort`, 7342); disconnect, leave and a join that
    leaves are 409 then. `WebMode` gains `"direct"` (the extra listener on
    every LAN and Tailscale address, port 7340 (`web.directPort`), followed while
    `lyricad` runs (`web.addressCheckMs`, 10 s), HTTPS with
    lyricad's own certificate, no proxy list; the initial mode;
    `WebAccess.direct: { addresses, port, fingerprint, pem }`,
    `WebAccessStatus.direct`) and `"tailnet"` (`tailscale serve` to the serve
    port in the Tailnet mode, Caddy beside Built-in; `WebAccess.tailnet: { dnsName, certificates }`,
    `WebAccessStatus.tailnet`; also set while `WebAccessChange.tailnet`
    keeps Tailnet on beside Built-in, left out keeping it as it was), and
    `frontDoor` includes the Direct port on
    this machine's addresses and, with Tailnet on, 443 on the deployment's Tailscale address
    (which stands for its MagicDNS name: this machine's resolver needn't know
    it, since the deployment uses userspace `tailscaled`). Built-in's status names where each
    fact was measured: `WebAccessStatus.certificate.address` is the served
    address the certificate was read at, and `WebAccessStatus.dns` (`{
    addresses, served, tailnet? }`, or `{ error }` when this machine's lookup of the
    name fails, whether because nothing answers at it or because its resolver
    didn't reply) is where the hostname points, and whether Caddy serves on
    any of those addresses. `tailnet` is set when the name points at the deployment's
    tailnet address: `"forwarded"` (its `tailscaled` hands 443 there to Caddy's
    `127.0.0.1:443`, so `served` is true). With Tailnet beside Built-in,
    Caddy serves the deployment's ts.net name too, to the serve port, with the
    certificate `TailnetControl.cert(dnsName)` reads from the deployment's `tailscaled`
    (`tailscale cert --cert-file=- --key-file=-`), and `tailscale serve` is
    reset. All additive.
  - **Wrong door.** On the two plain loopback listeners (`port` and the serve
    port), a request whose `Host` isn't this machine's loopback name and that
    no trusted proxy marked `X-Forwarded-Proto: https` is answered without
    reaching a route: a `GET`/`HEAD` page load is `302` to the HTTPS front
    door (`https://<host>:<Direct port>` when `Host` is one of Direct's
    addresses, else `https://<Tailnet DNS name>`) with the same path and
    query, or `403 text/html` with one sentence when there is none; a path
    under `/api/` or `/hooks/` is `403 { error }` with that sentence. The
    origin check for a mutation accepts, besides `Host`/`:authority`, a
    trusted proxy's `X-Forwarded-Host` and, on the serve port, the Tailnet
    mode's DNS name and address.
- **Web search** (`core/src/web.ts`, `core/src/kiwix.ts`): the server's
  SearXNG address is `self.db` `settings` `web.searxng` (`searxngAddress`,
  `setSearxngAddress`) and its kiwix-serve address, the offline copy of
  Wikipedia, `web.kiwix` (`kiwixAddress`, `setKiwixAddress`);
  `GET`/`PUT /api/u/:userId/admin/web-search` →
  `WebSearch { searxng: string | null, auth, state: "reachable" |
  "unreachable" | "unset", reason?, kiwix: string | null, kiwixState:
  the same three, kiwixReason?, books: { name, title, language, date }[],
  botChecks: boolean }`,
  administrators only, `state` from a test search and `kiwixState` and
  `books` from the catalog on each call; `PUT { searxng?, kiwix?, botChecks? }`: a
  field with null or "" clears that address, one left out keeps it;
  `botChecks` is `web.botChecks` (`botChecks`, `setBotChecks`), off
  unless set.
  A password in the SearXNG address (basic auth) is never sent back: `searxng`
  comes without it and `auth` says one is stored; a `PUT` with the same
  user@host and no password keeps it, one with a password replaces it.
  `ThreadSettings.searchProvider` says whether either is set.
  Mullvad (`core/src/workspace/mullvad.ts`): `WebSearch` also has `mullvad:
  boolean`, `mullvadServer?` (the configuration's Endpoint), `mullvadState:
  "off" | "connecting" | "connected" | "failed"`, `mullvadCity?`,
  `mullvadCountry?`, `mullvadIp?`, `mullvadReason?` and `searxngMullvad:
  boolean`; `PUT { mullvad?: string | null, searxngMullvad? }` sets the
  WireGuard configuration (`self.db` `settings` `mullvad.config`,
  `setMullvadConfig`, which throws with the reason for one it can't read;
  null or "" removes it and SearXNG's switch) or SearXNG's switch
  (`mullvad.searxng`, refused while none is set), and `Lyricad.setMullvad`
  starts, restarts or stops the tunnel. The configuration is never sent
  back. `Me.mullvad` says whether one is set. `Lyricad` takes `mullvad: {
  binary?, egressPort? }`; `lyrica serve` passes `egressPort: EGRESS_PORT`
  (1058), which joins `sandboxExcluded`, and `WorkspaceOptions.mullvad()`
  gives sandboxes the tunnel's `Dialer` and wireproxy's port to exclude.
  `adoptLocalSearxng(self, address)` and `adoptLocalKiwix(self, address)`
  (`adoptLocalAddress`) store the address install.sh (or the
  NixOS module's `searxng` and `zimDir` options) leaves
  in `<LYRICA_HOME>/searxng-address` and `kiwix-address` while none is
  set, called by lyricad on each unlock; `web.searxng.offered` and
  `web.kiwix.offered` record it, so each address is offered once and a
  cleared or changed one stays.
  `HostOptions.searxng`/`kiwix` and `DelegationOptions.searxng`/`kiwix`
  give them to sessions.
- **HTTP/SSE API**, defined in `daemon/src/api.ts` and described in
  [daemon.md](daemon.md). The web UI imports its types from there:
  - auth;
  - `GET /api/u/:userId/events` → SSE `UserEvent`: `{ type: "hello" }`
    on every connection, then `{ type: "changed" }`, coalesced per user
    at most once per 250 ms. Successful mutations under that user's path
    (except `PUT …/draft`),
    thread list events (`turn_start`, `turn_end`, `title`, `settings`,
    `permission`, `permission_end`, `child`) and Sleep events trigger it.
    No text, IDs or replay; clients re-read existing routes. Requires the
    addressed user's session and key; checks each event and every 25 seconds,
    ending on logout or Lock;
  - threads (list, create, hide, forget): `GET threads?interface=` lists one
    interface's threads (default `web`), and `NewThread.interface` (`web`
    or `cli`, default `web`) picks a new thread's, so the web and `lyrica
    chat` each list their own; the user's own view of them:
    `Display.sort` (`ThreadSort`: date, activity, started or title; a saved
    `groups` from before reads as date) and `Display.folded` (folded group
    ids), `ThreadSummary.group` and `unread`,
    `ThreadChange.group` and `unread`, `ThreadGroup` with `GET`/`POST
    thread-groups` and `PATCH`/`DELETE thread-groups/:id` (in `user.db`,
    never the pool); `State.version` and `build` (once unlocked);
  - `ThreadSettings.context` (`ContextInfo`: used, window, parts, reserve,
    free, measured at, `compactions`: how many times it was compacted, with
    used being what is left after them), `CallInfo.pace`, the `context`, `compacting`
    (`running`, as any compaction starts and ends; `compacting` on `hello` while one runs) and `compacted`
    thread events, and a `compacted` message part (the stored notice);
    `POST threads/:pool/:id/compact` (`CompactRequest { notes? }` →
    `CompactResponse { queued }`, `HostedThread.compact`): the message box's
    /compact, Pi's compaction with `notes` as its instructions, now or when
    the running turn ends (docs/daemon.md);
  - a `gpu_wait` thread event (`wait: GpuWait | null`, and `gpuWait` on
    `hello`) while a reply waits for a model host's GPU: `busyWith` (plain
    words, "a chat model") or `loading`; null once it no longer waits, and
    cleared at `turn_end`. A reply's stored `error` that is a server's JSON
    error ("503: {…}") keeps only its message (`plainError`), and one
    refused for its size in bytes (a 413, the host's older "The request is
    too large.", Anthropic's `request_too_large`) says so and to start a new
    thread (`replyError`, `TOO_LARGE_ERROR`), live and stored; a host's
    `too_big` (a model that doesn't fit its GPUs, answered 507)
    is "The model couldn't load: " and the host's reason instead;
  - a `live_call` thread event (`call: LiveCall | null`, and `liveCall` on
    a busy thread's `hello`, its `ms` brought up to date) while a turn waits
    on a model request: `ms` since it went out, `prompt`, `cached`, `read`,
    `readRate`, `output`, `outputRate`, `counted` and `writing` (api.ts
    `LiveCall`). Counts and times only, never text, held in memory and
    never stored or logged; sent to open views only, outside the replay
    buffer; null when the request ends, and cleared at `turn_end`;
  - offline: an `offline` thread event (`task`, `tried`) when no model for a
    turn can be reached; a turn that hadn't started keeps its message in
    `queue` and sends it when a model answers. Any call that throws `Offline`
    answers `502` (503 is reserved for locked) with `{ error, code: "offline", task, tried }`;
  - child threads: `ThreadSummary.child`, `status` and `unseen`;
    `Message.from: { kind: "parent", threadId }` in a child thread only; a
    user's send or edit starting with the parent's mark is `400`;
    `ForgetThread` / `DELETE …?children=1` (the live sessions stop side by
    side, then `PoolStore.forgetThreads` forgets every doomed thread in one
    owner view and one transaction, then their files go without holding up
    `lyricad`); `GET …/threads/:pool/:threadId/deleting` (`ThreadDeleting`:
    `step` `stopping`, `messages` or `files`, and `threads`, how many the
    delete takes) while a delete of it runs, `404` otherwise, and a second
    `DELETE` of a thread on its way out is `409`; `ThreadHost.status`,
    `delivered`, `HostedThread.waiting`, `send(text, { fromParent })` and
    `settled()`; a `received` thread event (`text`) when the person's
    message starts a turn, and when a message from another thread or a look reaches the running turn, or is kept in the
    stored thread because no turn took it; a waiting follow-up is a `Queued`
    (`{ id, text, generated? }`, the `id` naming it for as long as it
    waits; `generated: true` if it includes daemon-authored text), and `POST
    threads/:id/queue/:i/steer` `{ id }` (`HostedThread.steerQueued`) moves
    the person's waiting follow-up at index `i` into the running turn, `409`
    with no turn running or when the follow-up there is no longer the one
    `id` names, and the `queue` event's `steered: true` marks the update it
    causes;
    `PUT threads/:id/queue/:i` `{ text, id }` (`HostedThread.editQueued`)
    replaces the waiting follow-up at index `i` with `text` where it waits,
    keeping its place and how it goes, and a `queue` event carries the new
    list; `id` must name the follow-up at that place, and the reply is `409`
    when it no longer does (it went, was steered, or an identical text took
    its place — the two are never confused), with nothing changed; empty or
    marked text is `400`, as on a send;
    `DELETE threads/:id/queue/:itemId` (`HostedThread.deleteQueued`) removes
    only the person's waiting follow-up named by `itemId`, regardless of its
    current index, and answers `{ ok: true }`. A `queue` event carries the
    remaining items with `deleted: true` so the removed item never shows as
    sent. A missing or generated item returns `409` without any change.
    IDs aren't reused when the live thread is recreated.
  - **projects** (`daemon/src/projects.ts`, `children.ts`): thread pins,
    per user: `user.db` `pinned_threads` (pool, thread; no text), `PUT`/`DELETE
    threads/:id/pin`, `ThreadSummary.pinned`, pinned first in the list;
    Web UI 2's thread menu uses them. `POST threads` with `project` (and
    `PATCH` making one) also pins the thread; `Display.projects: "all" |
    "only" | "none"` filters the list; `PATCH threads/:id` with `project`,
    `paused`, `threadsModel`, `threadsThinking`, `threadsFallback`, `watchThreads`, `checkInOnThreads`, `askFirstInstructions` and `threadsStarts`
    (`user.db` `project_settings`, one row per project with every setting and
    the unsaved draft; Ask first is `ask_first`, off by default, Check on
    threads `check_in`, on by default, Thread starts `starts`, 1 to
    `STARTS_MAX`, the default when null, and LoRA strengths `loras`), and
    `projectSettings.pageId` names the project page's memory ID; a project chat's
    look at its threads is marked `[Watching threads]` (`WATCHING_MARK`,
    core/src/threads.ts), which only `daemon/src/watch.ts` writes: a
    delivered entry, or the message of the turn it raised; `Message.from`
    shows it as `{ kind: "watching", told?: Told[] }` (`Told`: `threadId`,
    `text`; absent on looks from before looks were one call), and its live
    `notice` event has `status: "watching"` and `told`; `POST …/messages/:n/thread` (Start a
    thread) → `ThreadSummary`; `POST …/threads/:pool/:projectId/plan` (Make a plan: no body, a
    thread titled Plan in Plan mode with a server-written task that plans from the instructions, or
    asks what the project is for when they don't say, no anchor; 409 while paused or hidden, creating nothing) → `ThreadSummary`; `POST threads/:id/resolve` and `…/reopen`;
    `POST …/suggestions/:callId/start` (on the project chat or the project's thread whose card it
    is; `index`, or all with none; only a suggestion whose call ran clean has rows — the stored tool result,
    not an error — and a refused one is a 404 however its call id reaches the route; a suggestion's `request`,
    if its call carried one, starts with the thread, checked again at the start; `user.db` `started_suggestions`,
    under the project); `GET threads/:id/overview` (`ProjectOverview`:
    its threads, the waiting count, total tokens, started suggestions);
    `models/calls?project=&pool=`. `ThreadSummary` gains `project`,
    `projectSettings`, `anchor`, `state`, `needsYou` and `approval`; a `child` event in
    the project chat says a thread's card changed; an update that asks the
    user is a notice with status `waiting`. The nightly tick resolves a
    project's threads idle for 7 days (`AUTO_RESOLVE_DAYS`); Paused and Hide
    stop a project's working threads; a user's message in a paused
    project's thread is `409`;
  - **project welcome** (principle 1): `GET threads/:pool/recent?top=10&project=:id`
    → `ThreadSummary[]`, most recently active first, at most ten logged
    top-level non-project threads of that pool; hidden threads stay out.
    Local-only threads appear only for a local-only asking project chat.
    `SendRequest.recentThreadIds` supplies up to ten distinct selected IDs
    to a project chat; only those are read, through `openThreadView`, with
    `latestEntries` and the `threads read` formatter (ten messages per thread,
    16,000 characters total), in that turn's system context only. An
    unlogged or incompatible selection is refused; a busy project chat is
    `409`, so selection never leaks into a queued turn. `threads read`
    keeps its existing project-membership boundary.
    `POST threads/:pool/:projectId/fold { threadId }` → `ThreadSummary`;
    `threads fold { ids }` suggests moves without applying them;
    `POST …/:projectId/folds/:callId/apply { index? }` → `ThreadSummary[]`
    applies one or all, once per index, tracked in `started_suggestions`
    and the overview's `started`. Every move is same-pool, top-level,
    non-project work, with its children, at any depth, flattened into project siblings;
    local-only work needs a local-only project chat. Child state, steps
    and wake-ups keep their IDs; workspace grants narrow to the project.
    `POST threads/:pool/:threadId/detach` → the thread's `ThreadSummary`,
    now top-level: a child thread, branch, fork or copy cut loose from its
    parent (`detachThread`, `settings.separate`, `ChildThreads.detach`),
    taking copies of its files first (`Workspace.keepFiles`);
    `409` for a subagent's thread, a project's thread, one with no parent,
    or one whose turn is running.
    `POST threads/:pool/:threadId/continue-as-project` → a new pinned
    project's `ThreadSummary`: copies workspace and model settings,
    including local-only, moves children, leaves the source conversation,
    and sends a first linked message asking for drafts with a selected
    read of the source. A granted folder the user may no longer use stays
    behind; a failure before anything moved leaves no project. That turn asks for drafts without fold-suggesting directions: the source stays in place. An unlogged source is refused.
    `threads draft { instructions }` keeps unsaved instructions (at most
    5,000 characters) in `project_settings.draft_instructions`.
    `ThreadSummary.projectSettings.draftInstructions` exposes them; other
    settings changes preserve them. A user `PATCH` saving `instructions`
    clears the draft; `discardDraft: true` clears it without applying it. `WorkspaceSettings.reparent(threadId, projectId, pool)` narrows
    existing grants and network access to the new project. No extra model-facing tool.
  - pins: `PUT`/`DELETE …/messages/:n/pin` (the user's messages and the agent's
    replies only, `400` otherwise, `409` in a subagent's thread), `GET
    …/pins` → `Pins { pins: Pin[], shortened }`, `Message.pinned`,
    `RewindResponse.pins`;
  - drafts: `GET …/draft` → `DraftInfo { text, updatedAt? }` (`text` empty
    when none), `PUT …/draft` with `DraftChange { text }` → `DraftInfo`
    (empty clears it, over 64 KiB is `413`); a sent message clears it;
  - search: `GET /api/u/:userId/search?q=&pool=&limit=&before=` →
    `SearchResults { hits: SearchHit[] }`, `SearchHit { threadId, pool,
    title?, n, who, snippet, marks, at }` (`who` is `you` or `agent`;
    `marks` are `[start, end)` offsets into `snippet`). Read through the
    owner view with `PoolStore.searchMessages`, so only from the FTS index
    recall keeps (`search_entries` in each pool): logged entries only, never one
    written unlogged. Only the user's own pools and what the thread list
    shows: the server reads the saved `Display` itself, leaves out a pool
    turned off and hidden threads unless `showHidden`, follows the
    projects choice (a thread goes with the row it is nested under), and
    lists web threads, not subagents'; `pool` narrows, never widens. `q` needs 2
    characters; 50 hits a page, newest first, `before` a hit's `at`. The
    snippet is the sentence holding most of the words, at most 160
    characters, without citations; message text is never logged;
  - messages (send, stream; `POST …/messages/:n/branch` → `ThreadSummary`;
    `POST …/messages/:n/rewind` with `RewindRequest` `delete`, `regenerate`
    with an optional `model`, or `edit` with `text`, each with `seen`, the last message the view
    showed; `409` while a turn runs or when the thread has a newer message;
    `preview: true` answers a `RemovalPlan` (`messages`, `pins`,
    `subagents`, `files: PlanFile[]`, `branches: PlanBranch[]`, `commands`,
    `threads: PlanThread[]`, each child thread to delete or rewind)
    and changes nothing; `skip` lists the plan items left as they are;
    `RewindResponse` gains `files`, `branches` and `threads`, the counts undone
    (`removalPlan` and `applyRemoval` in `daemon/src/removal.ts`; uploads
    found with `PoolStore.entriesMentioning`); the `rewound` event carries
    `from` and, for a message sent in their place, its text as `resend`);
  - changes: `GET /api/u/:userId/threads/:pool/:threadId/changes` →
    `ThreadChanges`, `…/changes/commit?repo=&hash=` → `CommitChanges`,
    `…/changes/file?repo=&path=&old=&commit=` → `FileSides`,
    `…/changes/files?repo=&commit=&files=<JSON list of {path, oldPath?}>` →
    `FileSidesList` (`{ sides }`) (docs/daemon.md "Changes"): git run where
    the thread's tools run, through `Workspace.checkouts(t)` and
    `core/src/workspace/git-changes.ts` (`repositoryChanges`, `commitFiles`,
    `fileSidesMany`, `fileSides`), each read batching its git commands into
    sandboxed shell runs whose output is framed by length; the
    open pull request
    from `ForgeWatcher.openPull(userId, pool, thread, repo)`, the last poll's
    number, head commit and branch, base commit, URL, draft flag and checks; `ForgeWatcher.openPulls(userId, pool,
    thread)` lists them all for a project thread's `ThreadSummary.pull`, and
    `DelegationStore.liveCounts(userId, pool)` counts its running or asking
    subagents by parent thread for `ThreadSummary.subagents`;
  - images: `GET /api/u/:userId/threads/:pool/:threadId/file?path=` serves
    sniffed regular file bytes from that thread's folder only (relative or
    `/workspace/` paths), with `no-store`, `nosniff` and a sandbox CSP.
    Grants, traversal, symlinks and another user's files are 404; no login is
    401. All follow session/key checks and mutations require same-origin.
    HTTP `Capabilities` includes `upscale`, `video`, `animate`, `motion` and `videoEdit`, as core does.
    `GET …/file` also serves a clip (`video/mp4`) and answers one byte range
    (`Range: bytes=a-b` or `bytes=a-`) with 206 and `Content-Range`, or 416
    outside the file, so the browser's player can seek.
  - modes: `GET`/`PUT /api/u/:userId/mode` (`ModeDefault`), the mode new
    threads start in; `GET`/`PUT /api/u/:userId/command-rules`
    (`CommandRule[]`, the whole list on PUT, 400 with the reason when a rule
    is refused), the user's own command rules (Settings → Permissions); `ThreadSettings` and `ThreadSettingsChange` gain
    `webSearch` and `images`, and their mode and switches are the effective
    ones, and so are its `grants` and `machines`;
  - a change by `PATCH …/settings` or `PATCH /api/u/:userId/network/:pool`
    that takes network access from sandbox commands running now is `409` with
    `{ running: CommandsRunning }` (`access`: what they keep; `commands`: each
    with its thread and title), and nothing is changed, until it is sent with
    `running: "stop"` (ends them) or `"keep"`;
  - models (paths under `/api/u/:userId/`):
    - **Endpoints:** `GET`/`POST endpoints`; `PATCH`/`DELETE endpoints/:id`
      (`DELETE` → `RemovedEndpoint`, `stillPaired` when a removed host couldn't unpair this server);
      `POST endpoints/:id/discover`, `…/reset-ids`, `…/merge` (→ `EndpointInfo`),
      `…/models` (→ `OfferingInfo`); `PATCH endpoints/:id/models`
      (`ModelsEnabledChange` `{ disabled, offeringIds? }`, every model of the
      endpoint without `offeringIds` → `EndpointInfo`); `GET …/probe`. Types: `EndpointInfo` (`api`,
      `addresses`, `fingerprint`, `hasApiKey`, `keyLast4?`, `planAccount?`,
      `cloudCapabilities?`, `unencrypted`, `stale`,
      `downSince`, `signedOut`, `models: OfferingInfo[]`), `OfferingInfo` (with `label`
      and `disabled?`, switched off in its endpoint's list; `ThreadSettings.allowed`,
      which every model picker reads, leaves those out),
      `EndpointInput`, `EndpointChange`, `ModelInput`, `Probe`, `MergeInput`.
      `EndpointInput` with `api: "claude-console"` takes `name`, `apiKey` and
      optional `shared`, but no `kind` or `baseUrl`. A refused key or failed
      discovery returns an actionable 400 and leaves no new endpoint. Custom
      input retains its existing `kind` and `baseUrl` fields.
    - **Plans:** `POST plans/sign-in` (`PlanSignInStart`: `plan` and `name`,
      or `endpointId` to sign in again → `PlanSignInStarted` `{ id, url,
      code? }`); `POST plans/sign-in/:id` (`PlanSignInFinish` `{ redirectUrl?, code? }`:
      ChatGPT's and Codex's send the address it was sent back to, Claude's the
      code claude.ai showed, Grok's no body → `EndpointInfo`); `DELETE
      plans/sign-in/:id`; `GET plans/claude` (→ `ClaudePlanStatus`);
      `POST endpoints/:id/sign-out` (→ `EndpointInfo`, signed out).
    - **OpenRouter:** `POST openrouter/sign-in` (`OpenRouterSignInStart`:
      `name`, `shared?` → `PlanSignInStarted` `{ id, url }`); `POST
      openrouter/sign-in/:id` (`OpenRouterSignInFinish` `{ code }` →
      `EndpointInfo`, a cloud endpoint holding the returned key); `DELETE
      openrouter/sign-in/:id`.
    - **Hosts:** `POST hosts` (pair, then discover); `POST hosts/:id/pair`
      (again, same addresses); `PUT …/addresses`; `GET …/status`; `POST
      …/pause|resume|restart`; `POST …/update` (→ `HostStatus`, to what
      the daemon runs from the updater, a tagged release or the latest merge,
      `409` when it runs neither; administrators on a shared host);
      `POST …/models-folder` (`{ path, extra? }` → `HostStatus`: the host's
      updater moves it to that main folder on the host machine and, with
      `extra` (`[{ name, path }]`, at most 8), makes those its extra models
      folders; administrators on a shared host);
      `POST …/engines` (`{ engines }`, IDs besides llama.cpp → `HostStatus`:
      the host's updater installs and uninstalls until the host has that list;
      administrators on a shared host);
      `GET …/dashboard` (→ `{ url }`); `POST …/manage` (also a host's
      custom workflow routes, host/API.md "Custom workflows");
      `GET …/hub/files`; `POST`/`GET …/downloads` (`DownloadInput` with an
      optional `folder`, a models folder's name, as on uploads, the starters'
      download and install bodies and copy-to), `DELETE …/downloads/:id`;
      `POST …/uploads` (`UploadInput { name, size, folder? }` → `HostDownload`, or the
      unfinished upload with that name and size) and
      `PUT …/uploads/:uploadId?offset=` (raw bytes, at most 64 MiB, →
      `HostDownload`; held in memory for the request only, never written);
      `GET …/images`; `GET …/starters` (→ `{ starters: HostStarter[] }`, each with its `family`, `does` and, for a variant, `variantOf` and `variant`);
      `POST …/starters/:starterId/install` (→ `{ recipe, downloads }`);
      `GET …/text-starters` (→ `{ starters: TextStarter[] }`);
      `POST …/text-starters/:starterId/download` (→ `{ downloads }`, with
      the user's Hugging Face token);
      `POST …/recipes/:recipeId` (including
      `{ do: "change", change: { op: "useFor", useFor: "fast" | "quality" | "both" } }`,
      saves on the host and refreshes discovery; `{ do: "copy-to", host,
      check?, folder? }` copies the model to another host, answering the target's
      `RecipeCopyPlan`). Unpair is `DELETE
      endpoints/:id`. Types: `HostInput`, `HostRepair`, `HostAddresses`,
      `HostStatus` (with `commit` and `update` when the host has an updater,
      and `apiAccess`, `{ model }` while the host's API access serves it),
      `HostUpdate` (`available`, `reason`, `state`, `tag`,
      `models`, `error`, `last`),
      `HostManage`, `DownloadInput`, `RecipeAction`, `RecipeCopyPlan`.
    - `PUT offerings/:id/display-name` takes `{ displayName: string | null }`
      from the owner or shared endpoint administrator. The trimmed name
      is one line of up to 120 characters, unique on the endpoint.
      Blank or null clears it. Host edits go through
      `PUT /host/v1/models/display-name` and discovery. Other endpoints
      keep it in `hand`. Messages and `message_start` may include
      `modelDisplayName` alongside the provider's `model` ID.
    - **Offerings:** `PATCH`/`DELETE offerings/:id`; `POST …/replace`; `GET
      …/same`; `GET`/`PUT …/settings`; `PUT …/star`; `PUT …/display-name`; `PUT …/separate`; `POST
      …/delete-copy`; `GET`/`PUT …/serving`; `POST …/reload`; `POST
      …/lookup`. Types:
      `CapabilitiesChange`, `ReplaceInput`, `AnswerSettings`, `OfferingSettings`
      (`sources`, `shared`, `dropped`, `contextWindow` with its source),
      `OfferingSettingsChange` (`scope: "shared" | "mine"`), `DeleteCopy`
      (`usedIn`, `folder`, `files`, `preview`, `deleted`, `left`), `ServingSettings`.
    - **Presets:** `GET`/`PATCH presets` (`thinking`,
      `fallback`, `readAloudLive`, `freeOnly`, `readDaily`); `POST presets`
      (`{ name, column }`); `PATCH`/`DELETE presets/:id` (`{ name }`);
      `PUT columns/:column` (`{ preset }`); `PUT columns/:column/:task`
      (`{ models }`, `{ same }` or `{ model }`); `POST columns/:column/save`
      (`{ preset }` or `{ name }`). Types: `PresetInfo`,
      `Presets` (the presets, the two columns, `thinking`, `fallback`,
      `readAloudLive`, `freeOnly` and `readDaily`), `ColumnTaskChange`,
      `PresetsChange`.
    - **Models page, library, tokens:** `GET models/page` (→ `ModelsPage`:
      endpoints with `pageStatus` and each starred offering marked `starred`, hosts' status or error (`unpaired` when the
      host revoked this server), the presets and columns, the ten newest visible calls (`MODELS_PAGE_CALLS`),
      per-endpoint call counts over the shown pools (`endpointUses`, what ranks
      the sidebar's status panel, with `tokPerSec`, `promptTokPerSec` and
      `speedCalls` over its last 10 measured turns of the past day),
      the notice, the Clean up count, and `release` (`{ tag, commit }`) when
      Lyrica runs one); `GET models/cleanup`; `GET`/`DELETE
      models/notice`; `GET models/calls` (`?project=&pool=` filters both pool and project tree); `GET library/text`; `GET hub-tokens`,
      `PUT`/`DELETE hub-tokens/:hub` (`?shared=1`). Types: `ModelsPage`,
      `CleanupItem`, `ModelUse`, `ModelsNotice`, `CallInfo`, `TextLibrary`,
      `LibraryEntry`, `HubTokenInfo` (last four characters), `HubTokenInput`.
    - **Threads:** `ThreadSettings` gains `profile`, `preset`, `thinking`, `thinkingSet`,
      `thinkingLevels` (off only where the model can stop thinking),
      `thinkingNames` (the model's own word for a level: "On" for a
      template's switch, a host's `efforts` such as GLM-5.3's High and Max
      or Qwen 4's High and Xhigh)
      and `answered`; `TaskModel` gains `list`, `label` and
      `modelId`. `ThreadSettingsChange.models` takes a ref, a list or null, and
      gains `preset` and `thinking`. `DELETE` on a thread calls
      `Models.forgetThread` for it and each subagent thread under it.
    - **Errors from core** (`statusOf`): `CloudModelForbidden`, `NoModel`,
      `PairingFailed`, `GitAccountProblem`, `McpServerProblem` and a plain `Error` (a validation
      message; a system error with `errno` or `syscall` is `500`) are `400`; `AuthError` and `WrongPassword` are `401`;
      `Forbidden` is `403`; `SchemaTooNew`, `SchemaTooOld` and `MigrationFailed` are `409`;
      `Offline` is `502`; `Locked` is `503`. A `HostRefused` keeps the
      host's meaning by `code`: `invalid` and `need_repo` 400, `refused` 403,
      `not_found` 404, `in_use`, `load_cancelled` and `above_recommended` 409, `too_big` and
      `no_space` 507; any other code (`unreachable`, `paused`, `busy`,
      `unpaired`, `identity_changed`, …) is `502` with the host's plain
      message.
  - users and admin;
  - memory browser ([memory.md](memory.md), "The memory browser"):
    `GET …/memory` → `MemoryOverview` (`pages` and `lines` counted over the
    pools the display shows, or with `?pool=&project=` over one scope
    (`project=` empty is outside projects, an ID that project), `caps`
    (`MEMORY_CAPS`), when sleep last ran, and `embedded`: per shown
    pool the model its Embeddings list resolves to now, if any,
    `done` of `total` from its `vectorCount`, `refused` when the model
    refused any, and `reranker`, the model its
    Reranking list resolves to, if any);
    `GET …/memory/projects?q=` → `MemoryProject[]` for logged projects in
    visible pools, respecting Show hidden. Each has `pool`, `project`,
    `name`, `main`, other `pages`, total `lines` and latest `updatedAt`.
    Pages carry `id`, `title`, `summary`, `lines` and `updatedAt`. The main
    page has `unsaved: true` until created and does not count as a saved
    page. An optional word query adds `match { id, page, snippet }` for
    the most recently changed matching line in each project.
    `POST …/memory/:pool/pages` (`NewPage { title, summary, text?, slug?,
    project? }`) → `MemoryDetail`, a page of the user's with `text` as its
    lines, one per row;
    `POST …/memory/:pool/:page/lines` (`NewLine { text }`) → `MemoryDetail`
    of the page, a line of the user's added at its end (409 with the
    store's sentence past a cap);
    `GET …/memory/find?q=&pool=&project=` → `MemoryFind { lines, threads,
    wordsOnly }`: lines and messages of that scope (all of the pool when
    `project` is absent), the query embedded as recall's is (8 s at most),
    `wordsOnly` when it went by words alone; a message hit carries its
    thread's title;
    `GET …/memory/:pool/marked?ids=` → `MemoryMarked[]` (`{ id, kind:
    line|page|entry|thread, page?, title, text }`, at most 50 IDs, the gone
    ones left out): what a thread's recall and remember markers show;
    `GET …/memory/search` without `q` lists one layer when `kinds` names
    exactly one (last changed first, `limit` and `before` paging by
    `updatedAt`; `sort=added|oldest|used|title` orders it otherwise, paged
    by `offset`: `used` by the last 31 days of recall counts
    (`useCounts` in daemon/src/memory-use.ts), `title` for pages only;
    anything else is a 400), takes `origin=` (`user`: the pages a user wrote or wrote on), and its hits carry `title`,
    `updatedAt` and, listing a layer, `createdAt`; a line hit carries its `page`, and the page each prompt of its scope holds whole (the about-user page, a project's main page) `always: true`; `project=` (empty: outside projects) narrows a page list to one scope; `kinds=entry` is the Recent layer, the logged
    messages written since sleep's watermark (`PoolStore.recentEntries`),
    the user's and the agent's only (an agent turn that only calls tools is left out, and one
    with words and calls lists only the words), newest first or with `sort=oldest` oldest
    first, paged forwards by `after`. `GET …/memory/:pool/e:<thread>#<n>` reads one
    such message as a `MemoryDetail` of kind `entry` (origin `user` or
    `lyrica`, `cameFrom` its thread, no revisions); PATCH, restore
    and DELETE answer 405 for it, since a message changes only in its
    thread. `MemoryDetail.links: Record<ref, MemoryLink>`
    gives every memory and thread the text and the lineage cite its kind,
    pool, title, a snippet of its first words and its date; `usedIn` is
    `MemoryUse[]` (`{ id, sentence? }`): each page with a line that cites
    this one, once, with that line as the sentence. A page's `cameFrom` is
    the sources of its lines, and its `item.lines` carry each line's own. Titles, snippets and sentences come only from pools the
    display shows: a hidden pool's ref keeps its id and gets no link, and a
    general memory's detail never carries a private ref's title, snippet or
    sentence (a private citer is listed by id with no sentence), whatever
    the display. A thread forgotten with `keepMemories` still resolves: its link has `deleted: true`, no title, an empty snippet and `updatedAt` its deletion time. `GET …/threads/:pool/:threadId/tombstone` → `ThreadTombstone` (`{ id: "t:<thread>", deletedAt, memories: MemoryUse[], links, users }`, the lines citing the thread, with their links) is `404` when the thread has no tombstone.
    `MemoryDetail.revisions` contains the current and newest earlier revision;
    each of `item.lines` carries `revisions`, its count of revisions, and
    `item.always` marks a page read whole; a line's revision `body.thread`
    is the thread that wrote it, linked in its history's `links`.
    A project's page carries its `instructions` on `item` and on each
    revision's `body` (PATCH never changes them; restoring a revision puts
    them back with the rest).
    `GET …/memory/:pool/:id/history` → `MemoryHistory { entries, total,
    detail }` returns versions newest first by revision ID and the current
    memory with display-safe links, including citations in the returned
    versions. A hidden pool returns 404. Search matches literal text, title,
    summary, author and date, case-insensitively. Differences are computed
    in the browser against the current text; Restore keeps its existing
    contract;
    `GET …/memory/export/lyrica?pool=` → a Lyrica file of pages only
    (`LyricaFileHeader.kind` `memory`, `memories` its lines, `pages` its
    pages; one `memories` record), every page of the pool outside
    projects, streamed as a download; `GET …/memory/export?pool=` →
    `MemoryExportInfo { localOnly }`, how many of its lines are words of
    local-only threads; `POST …/memory/export`
    (`MemoryExportRequest { items: { pool, id }[] }`, `lyrica mem export`)
    → `MemoryExport { name, markdown, count, pages, skipped }`: those pages
    and lines as Markdown (a line under its page's header, other kinds
    counted in `skipped`); a hidden pool 404. `POST …/memory/import?pool=` (the
    body a Lyrica file of pages only, `application/octet-stream`, read as a
    stream and checked whole first; a private file only into Private, 409;
    a thread's or project's file 400) → `MemoryImportResult { imported,
    lines, duplicates, renamed, linksKept, linksWorded, skipped }`, through
    `importMemories` (memory.md, "Export and import");
  - speech: `POST …/threads/:pool/:threadId/transcribe` and `POST
    /api/u/:userId/transcribe?pool=` (an `audio/wav` body, `?language=`) →
    `Transcription { text, seconds, model }`; `GET
    …/threads/:pool/:threadId/messages/:n/speech` (or `messages/live/speech`)
    streams raw PCM (`audio/pcm;rate=24000;encoding=s16le;channels=1`), with
    the message read from the store, never sent by the client;
    `ThreadSettings.speech` (`Speech`, also `GET /api/u/:userId/speech?pool=`)
    and `models["speech.transcribe"]`, `models["speech.speak"]` (thread tasks);
    `ThreadSettings.fallback` (null follows `Presets.fallback`) and
    `fallbackOn`, `ThreadSettingsChange.fallback`, `PresetsChange.fallback`,
    and each pool's sleep `SleepPoolSettings.fallback`;
    `Presets.readAloudLive` and `Speech.readAloudLive` (**Read aloud while agent writes**, off by default), `PresetsChange.readAloudLive`;
    `Capabilities.transcribe` and `speak`, `AnswerSettings.voices` and
    `speed`, `CallInfo.audioSeconds`;
  - history: `limit` (default 20, 1–100), `offset` (default 0,
    nonnegative safe integer) and `q` (trimmed, at most 200 characters) on
    `GET …/sleep/history`, `…/memory/:pool/:id/history`,
    `…/memory/journal/history`,
    `…/models/calls/history` and `…/models/downloads/history`. Invalid bounds
    return 400. Each returns
    `{ entries, total }`, where total counts matches before paging. Download
    history leaves out a host that doesn't answer; its `GET …/hosts/:id/downloads` says why. Search
    and paging run on the server; hidden pools are excluded before counting.
    No search query, memory or message text is logged.
    Sleep entries are run metadata, ordered by startedAt then ID descending
    and pool ascending; search matches ID, date, status, skip reason and
    scheduled/manual reason. Call entries are `CallInfo`, newest first by
    stored ID; search matches model label, endpoint, task, thread ID, date,
    fallback and note. Calls accept the existing `project` and `pool`
    filters. The older `GET …/models/calls` array remains for existing clients.
    Journal history → `HistoryPage<MemoryHit>` of journal entries, newest
    updatedAt then ID descending and pool ascending, with optional `pool`.
    Search matches literal text and date; snippets render current mention
    names. Hidden pools are excluded, including when a pool is requested.
    Finished downloads → `DownloadHistory { entries: { endpointId,
    download: HostDownload }[], total }`, aggregated from hosts the user
    may manage (shared hosts require an administrator), excluding active
    work before counting. Ordered by startedAt and download ID descending,
    then endpoint ID ascending. Search matches host name, path, source,
    repository, state, date and error. `GET …/hosts/:endpointId/downloads`
    with `preview=1` returns all active downloads, only the 20 newest finished
    ones, and `finishedTotal`; without it, the existing host array remains.
    Clear finished reads history in pages and clears each returned entry.
  - sleep: overview (newest run per pool only, and `pools`: each pool's
    `SleepPoolSettings`, mode, time and fallback), `PATCH sleep/:pool`
    (`SleepPoolChange`), run detail, items (start a chat, dismiss),
    start a run, and an event stream. `/sleep` typed in a thread is
    `SendRequest.confirm` and `SendResponse.sleep`.
- **Local sockets:** a Unix socket (mode `0600`, owned by the service user)
  serves the same API to local clients, and with `LYRICA_CLIENT_SOCKET` a
  second one (mode `0660`, group `lyrica-clients` from its setgid folder,
  `/run/lyrica-clients` when installed) serves it to accounts in that group.
  `lyrica chat` and `lyrica mem` use them. The user still logs in with a
  password over either socket. Being on the machine isn't enough.
- **Scheduler:** at each pool's time (its own `sleep.time.<pool>` in
  `user.db`, else `sleep.time`, default 04:00) in each user's own time zone
  (`Profile.timeZone`, else the server's), sleep each pool not in manual
  mode, one run at a time across all users and pools. The night's
  chores (model cleanup, sweep, idle project threads) run at `sleep.time`
  in the server's zone.
- **Updates** (docs/daemon.md, "Updates"): an update socket,
  `<runtime>/update.sock` (mode `0600`, the service user's, for root's
  updater; no login, and like the rest of the runtime directory never
  inside a sandbox; `LyricadOptions.update: { socket?: string | false,
  state?, requests? }`), serving only `GET /health` (`Health`: `{ commit,
  locked, checks: { name, ok, error? }[] }`, no text), `POST /drain`
  (`Drain`: refuses new turns; `{ busy: BusyItem[] }` with `BusyItem {
  kind: "turn" | "subagent" | "sleep", userId, pool?, threadId? }`, empty
  when idle) and `POST /undrain`. While draining, `SendRequest`, sleep
  starts, sleep-item chats, suggestion starts and a rewind with `then` are
  `409` with `{ updating: true }` (`Updating`; `503` stays "locked"). An
  administrator's `GET /api/u/:userId/admin/updates` (`Updates`: running
  release, kept releases with whether each can be rolled back to, the
  newest update note, `latest` (main's head at the last fetch: `commit`,
  `at`, `title`), the updater's state, `lastRollback`); `POST
  …/updates` with `{ tag }` or, for the latest merge, `{ commit }` (all 40
  hex; the updater checks it is on `main` and labels it `main`), `POST …/updates/rollback` with `{ commit }`
  and `POST …/updates/check` write `<runtime>/updates/request.json` for the
  updater's path unit (`409` while an update runs, except a rollback on
  probation). While that request waits and the updater is idle or failed,
  `Updates.state` shows the step it starts with: `fetching` (with the tag,
  or `main` and the commit) for a check or an update, `draining` (with the commit) for a rollback,
  its `since` when the request was written; a request still waiting after
  2 minutes shows as `failed` with an error naming `lyrica-update.path`, and
  pressing again replaces it. A `fetching` state on record for more than 15
  minutes (the updater gives a fetch 10) shows as `failed` too, and takes
  requests again. An update's state also carries
  `steps` (`UpdateStep[]`: each state it went through, `started`, `ended`
  once over, `failed` on the one it stopped in or the probation that rolled
  back) and, while failed, `output` (the last 40 lines of the fetch's,
  build's or smoke test's output, at most 8,000 characters). `GET …/admin/status` (`AdminStatus`) carries optional
  `unitsStale: string[]` from the updater's `state.json`: Debian units that
  were missing or differed at the last update switch, shown in Status with
  the action to run `install.sh`. The updater never rewrites these units;
  NixOS does no comparison. GET (with optional `?from=<ISO>&to=<ISO>`) also supplies `modelFacts: ModelCallFacts`
  (`from`, `since`, `until`, `pools`, `models[]`, `calls[]`): this authenticated
  administrator's own displayed pools, all retained call rows in the inclusive
  window `from`–`until` (by default the last 24 hours ending now; `to` is held to now, `from` to no earlier than
  31 days ago and before `to`, `factsWindow`), from `since`: the last `POST …/admin/status/reset`,
  `AdminStatusReset { since }`, when that is later (a window ending before it is empty;
  the reset deletes no records), grouped by offering ID with recorded label/endpoint, `kind`,
  `calls`, `outputTokens`, `speedSamples` with optional `medianTokPerSec`,
  `promptSamples` with optional `medianPromptTokPerSec`, optional `sampling`
  for an image or video model (`secondsPer`, `steps`, `stepsPerSec` and
  `pixels`, medians per image over the rows whose host measured the job's
  samplers, with `samples` and the `unit`, image or clip), optional `made`
  for a model with image or video calls (`count`, the images or clips they
  made: each call's recorded `images`, else one, since a call is recorded only
  once it made something; `unit`, image or clip, where a clip is a video call
  or an upscale whose record carries `clip`), optional `audioSeconds`
  for a model with speech calls (the seconds of audio they heard or spoke,
  from each call's recorded `audio_seconds`, to a tenth), and `fallbacks`; and
  each row as `{ at, offeringId, task, outputTokens?, tokPerSec?, fallback? }`,
  newest first, never its thread, note or text. Medians use existing
  `pace.tokPerSec` and `pace.promptTokPerSec`; no samples means absent, not zero. Fallbacks count nonempty
  recorded markers (skipped candidates, not errors/retries). No preview cap;
  the store keeps every record of the last 31 days per user (at least the
  latest 500, at most 20,000). No call text, other users, hidden pools or folded
  totals enter this aggregate. Passphrase mutation responses do not include it.
  `GET …/admin/memory-use?days=7|30` (`AdminMemoryUse`, default 30) reads the
  authenticated administrator's own shown pools through their owner view
  (`memory-use.ts`): `since`, `days`, `pools`, `hours` (summed counts per
  hour), `memories` (how many were reached), and `top` (the ten reached most), each a `MemoryUseRow { pool, id, kind,
  label, recalled, searched, opened }` whose `label` is a page's
  title or a line's first words (120 characters). A private pool's rows for
  general memories count only when both pools are shown; deleted memories are
  left out. Never another user's memory.
- **Schema versions** (`core/migrations`): each encrypted database records
  its schema version (`PRAGMA user_version`) and the oldest schema that can
  read it (`meta.min_reader`: an expand step leaves it, a contract step
  raises it). `STEPS[kind]` lists `MigrationStep { version, contract?,
  run(db) }` for `"self" | "user" | "pool"`, starting at `FLOOR[kind]` with a
  baseline that builds a new database; `SCHEMA` and `MIN_READER` are this
  release's. `migrate(db, kind)` runs the missing steps in
  one transaction with foreign keys off, then `integrity_check` and
  `foreign_key_check`, and throws `MigrationFailed(kind, check)` leaving the
  database unchanged; opening one whose `min_reader` is above `SCHEMA`
  throws `SchemaTooNew(kind, minReader, schema)`, and one below `FLOOR` (or
  from before schema versions, with tables) throws `SchemaTooOld(kind,
  version, floor)` (either way unlock answers `409`, and `/health`'s
  databases check fails). `checkReadable` does only that check,
  for read-only opens. Modules no longer create their own tables.

## bin/lyrica

One entry point with subcommands: `serve`, `admin`, `dev`, `version` and
`smoke-test`, and the clients `chat` and `mem` (bin/chat.ts, bin/mem.ts,
bin/client.ts; docs/daemon.md, "Terminal clients"; see
[DESIGN.md](../DESIGN.md#runtime)).
- `dev` refuses to start unless it is pointed at a development runtime: a
  directory with a marker file, created by `lyrica dev --init`.
- No subcommand reads a password from arguments or the environment.

## sleep

```ts
new Sleep({ users, memory, models, persona, proposals, hasKey, cwd, limits? })
sleep.run(userId, pool, reason: "scheduled" | "manual"): Promise<SleepRun>  // queued: one run at a time
// status: "complete" | "partial" | "skipped"
// skipReason: "no-key" | "no-model" | "endpoint-down" | "no-activity" | "plan-limit" | "undone" (a person undid it: PoolStore.undoSleepRun)
// phases: each one's { thread, done, limit?, error? }: the limit it stopped at, or what else ended it (300 characters at most, dropped when memory is deleted)
sleep.check(userId, pool)          // what would stop a run now, without recording anything
sleep.stop(userId)                 // Lock: the run is marked partial
sleep.prune(now?): number          // forgets phase threads older than 36 hours, memories kept
sleep.mode(userId, pool) / setMode(userId, pool, "scheduled" | "manual")   // user.db, per pool
sleep.time(userId, pool) / setTime(userId, pool, "HH:MM" | null)          // undefined/null: the server's sleep.time
sleep.fallback(userId, pool) / setFallback(userId, pool, on)
sleep.events                       // started, phase, finished: IDs only, never text
```

- Each phase is a thread in the pool's `sleep` interface, never indexed for
  search, and forgotten with `keepMemories` 36 hours after it was made. It is opened through
  `openThreadSession` with that pool's `CallContext` and its
  `sleep.<phase>` model, so private sleep is local-only.
- The pool's `sleep_runs` and `sleep_items` tables hold runs and items, and
  `sleep_focus` the person's line for tonight's dream, which the dream's
  instruction carries and a finished dream clears. Each sleep start in a pool
  first calls `pruneSleepRuns(before?)` → count (default 90 days ago,
  `SLEEP_HISTORY_DAYS`): runs that began earlier go with their dismissed,
  chatless items, except the newest run, the newest not skipped, and the
  newest earlier one whose Tidy finished (the watermark after Undo).
  `undoSleepRun` refuses a night that began more than 90 days ago. A
  `no-key` skip is recorded once the key is back, since the pool can't be
  written without it. `Sleep.catchUp(userId, sinceFor)` runs when the key comes
  back: each pool whose last run ended before `sinceFor(pool)` (that pool's
  last sleep time in the user's zone) records the missed night as a `no-key`
  skip then and sleeps now; a pool in manual mode or with no runs is left alone.
- `PUT …/sleep/:pool/focus` (`SleepFocusChange { text }`, empty clears)
  sets the line for tonight and returns the sleep overview, with `focus`.
  `POST …/sleep/:pool/runs/:runId/undo` undoes the pool's newest undoable
  run (`PoolStore.undoSleepRun`) and returns its detail; `409` while a sleep
  run is active or when `sleepUndoBlock` says why not. The run detail carries
  `undo?: { blocked? }` on that run. A person only, never through agent tools.
- `POST …/sleep/:pool/items/:itemId/chat` returns the item's existing thread
  on retry. If it has no assistant message with text and is idle, it retries
  the agent's opening, answering an existing last hidden opening user entry without
  appending another; after the agent's reply it sends nothing. `409` means the linked
  thread is gone. Opening a thread never re-sends the opening.
- Full details: [sleep.md](sleep.md).
- Tidy runs one session for memory outside projects and one for each
  project with something new (`tidyScopes`), each given its scope
  (`tidyScope`), so it reads and writes that scope alone. The user's
  instructions on a project's main page are kept by the store.

## core/workspace

The daemon's `Task` and `THREAD_TASKS` name `chat` for a thread's conversation; there is no
coding task, thread `code` preference or `threads code` action. Thread model selection
continues to use `preset`, never a profile choice.
The extension exports `EXECUTION_GUIDELINES` and `needsExecutionGuidelines(model)`
(true for every model whose ID or name doesn't contain "claude"): turns of a thread with
a repository and the coder role add the guidelines when it's true. `CODER_PROMPT` is the
coder role's prompt.
`threads({ action: "model", model })` sets the thread's own Conversation (`chat`)
model to the one chat model the name fits, as a
step's `model` resolves, from the next turn, emitting `settings` so the
header's model picker and Thread settings follow; a name that fits none or
several is refused with the closest, and a preset's name as not a model, since a thread takes a preset only at `start`; Claude in words (`meansClaude`, not `namedOutright`) takes `claudePlanModel`, and a cloud `isClaudeModel` in words is refused unless `singledOut(latestPersonWords(the thread), it, all)` (for `start`'s `model`, the parent's latest message), as for a step; subagents are refused.
`threadsModel` seeds a new child or routine thread's own `chat` model. An explicit launch `model` or `preset`
takes precedence; unset keeps the inherited model context.
The watcher exposes cached open PR checks via `codePulls`, without a new
network call, and drops that cache on Lock.

```ts
new Workspace(keyring, users, { excludePorts, frontDoor? })
// excludePorts: lyricad's own ports, refused on every address; required, [] for none
// frontDoor(): FrontDoor { ports, hosts, exclude }, read at each sandbox start:
//   the proxy's ports, refused on this machine's addresses, on every address
//   `hosts` has ever resolved to, and on the proxy's addresses
resolveAddresses(hosts): Promise<string[] | undefined>   // undefined: never resolved, so no network
interface WorkspaceThread { userId; pool; threadId; project?; coordinates? } // project: owning project, passed through subagents at every depth; coordinates: a project chat, whose grants and clones are read-only to it
interface Network { internet: boolean; services: boolean; hosts: string[]; uploads?: boolean; pageReader?: boolean; mullvad?: boolean } // uploads false: internet only through the run's relay, reads only (docs/workspace.md, "Uploads"); pageReader true: web_fetch answers a question through the Cheap subagents model ("Page reader"); mullvad true: internet only through the relay, which connects through lyricad's one Mullvad tunnel and refuses while it is down ("Mullvad")
interface ExecutionTarget {               // name: "sandbox" | "ssh:<name>"
  cwd(): Promise<string>;
  home(): Promise<string>;                // what `~` in a tool's path means there
  ops(): { read; write; edit; bash };     // Pi's tool operations
  folders(): string[];                    // host folders, or "<ssh name>:<root>"
  run?(argv, { signal?, timeoutMs?, cwd? });  // the sandbox's
  secrets?(): string[];                   // the sandbox's tokens and placeholders, hidden in output
}
new SshTarget(cfg, { transport: SshTransport, address?, connected? })  // the host key must be cfg.hostKey
interface SshTransport { connect(to: SshEndpoint, verify(fingerprint): boolean): Promise<SshSession> }
// SshEndpoint { host, port, username, privateKey }. SshSession: home, exec(command, { onData, signal?, timeout? }),
//   realpath, lstat (undefined when missing), readFile, readHead(path, n), check(path, "r" | "r+"),
//   writeFile(path, content, mode?), chmod, chown, rename (posix-rename where it can), unlink, close, onClose.
//   A missing path rejects with RemoteMissing (isMissing(err)).
sandboxedTransport(sandbox: () => HelperSandbox): SshTransport  // the only client; Workspace.sshTransport (WorkspaceOptions.sshTransport for tests)
// HelperSandbox { exclude, front?, frontHosts?, bwrap?, pasta?, refused? }: refused (the self-test's reason) fails the call
helperSandbox(address, port, sandbox): Sandbox           // the helper's sandbox: no workspace, that address and port only
settings(userId).commandRules(pool, project): CommandRule[]
settings(userId).setCommandRules(pool, project, rules) / addCommandRule(pool, project | undefined, rule) / seedCommandRules(pool, project)
settings(userId).userCommandRules(): CommandRule[] / setUserCommandRules(rules)
// CommandRule { prefix; decision: "allow" | "ask" | "forbid" }; at most 100 per list; duplicate prefix replaces.
// seedCommandRules writes DEFAULT_COMMAND_RULES for a project with none yet (the daemon calls it when a project is made).
// The user's own list is the setting workspace.command_rules (no migration); missing or unreadable reads as
// empty. addCommandRule with no project adds to the user's list. ThreadTools.commandRules() → [user's list, project's list when in one];
// the hook takes decideAll(command, lists, sourced?): each list decides, then Forbid, Ask, Allow.
// user step 6 adds project_settings.command_rules, JSON default []; Projects.set upserts other columns.
// rules.ts exports commandRules (validation), decide(command, rules, sourced? — one text or one per script, in order), decideAll(command, lists, sourced?), sourcedFiles (→ { cds, path, text? }[]), sourcedFile (the first), setupOnly, SCRIPT_LIMIT, SCRIPTS_READ, alwaysAllowPrefix, alwaysAllowOffer(command, lists, sourced?) (the prefix, if its rule saved in the last list would let the command run), DEFAULT_COMMAND_RULES; machines.ts exports simpleCommands.
settings(userId).checks(pool, project): string[] / setChecks(pool, project, checks)
// checkChecks: at most 8 commands, each one line of at most 300 characters, no control characters; blanks dropped.
// user step 16 adds project_settings.checks, JSON default [].
settings(userId).setup(pool, project): string | undefined / setSetup(pool, project, command)
// one line of at most 300 characters, no control characters; blank or null clears it. user step 19 adds project_settings.setup, NULL default.

forThread(t)  // { commandRules(), checks() (the project's; none outside one or in its chat), target(machine?), previewTarget(), settings(), machines(), proxmox(machine, action, vm?), allowedInThread(machine, command), setMode(), network(), folders(), recordChange(), fileKey(path), madeFiles(paths), commandStarted(since), madeDuring(since, until, found?), fileNotes() },
fileKey(t, path)  // one file under the same key for every thread that can write it: "<folder thread>:<path>" in a thread's folder or /shared, "grant:<path>" in a writable grant; else undefined
              // each read fresh; settings() is effective; fileNotes() takes (reads and clears) what the Files panel added, removed and renamed ({ added, removed, renamed: { from, to }[] })
respellings(t, from, to, c): Respelling[]  // how thread c writes the file t renamed from `from` to `to`: { from, to, link? } per spelling; none when c can't reach it
// renames.ts: pathRewriter(respellings) → (text) => text, needles(respellings), rewriteStrings(value, rewrite) (skips image and thinking parts), workspacePaths(text) (the /workspace and /shared paths a text names, bare or as a link, decoded too)
keepFiles(t, mentioned): Promise<number>  // a child thread about to leave its family (Detach; kept when its parent is deleted): copies each file of the folder and /shared it worked in that `mentioned` names or it wrote, with its thumbnail, to the same path in its own folder; in a no-network sandbox, the old folders read-only; a file already there is left. Call before its settings lose the parent
files(t): ThreadFiles                     // the Files panel, every call a fresh no-network sandbox over the thread's grants and familyFolders(t), read-only:
  // roots() (in a project chat also a read-only `member` root with its threadId per family folder), list(dir, sizes?) (optional bounded walk of regular file bytes, `contentsSize` independently for each complete folder; a folder of 10,000+ entries, or one not finished by the deadline, keeps its count five minutes in the thread's `FolderCounts`, the constructor's last argument), search(root, q), images(), read(path, range?) → { stream, size, type } (only the range's bytes; RangeError past the end), upload(dir, name, bytes) → path,
  // mkdir(path), rename(from, to) → { from, to } as sandbox paths, remove(paths), zip(paths) → { stream, bytes, files } (bytes: the exact length). FilesRefused: outside the grants, a root, .lyrica, read-only.
changes(userId): FileChanges              // changes from the agent's write and edit calls, for removing turns
checkouts(t): { name, path, kind }[]     // where its code lives, for the changes view: worktrees, clones, writable grants (docs/daemon.md "Changes")
targetFor(t, machine?): ExecutionTarget  // the sandbox, or an SSH machine the thread may use now (a Proxmox one is refused)
machinesFor(t): ThreadMachine[]           // { name, kind, limit, root, asUser? }: granted by it and every ancestor, of its pool
proxmox(t, machine, action, vm?): Promise<string>  // one PROXMOX_ACTIONS call on a thread's Proxmox machine, token sent only to the pinned certificate; each API call records the machine's state (online on any answer but 401, keyChanged on another certificate, else unreachable)
callMode(t, machine?): PermissionMode     // on a machine, stricterMode(effective(t).mode, its limit)
probeMachine(userId, login, { kind?, name, address, draft?, asUser?, nixos?, user?, replace? }): Promise<MachineProbe>
  // SSH: a key pair kept in memory for an hour (by `draft`), its keyLine and setup steps (one `&&` chain to paste as a user with sudo, which for a dedicated SSH account and in each sudo command first stops on NixOS, where /etc/NIXOS exists), for that account `sudo` { everything, password } (each a command adding one line to /etc/sudoers.d/lyrica through sudoersCommand; `password` first rewrites the account's sshd rule and runs `passwd` for it), the host key seen,
  // whether the login worked, offNetwork; asUser gives the own-account setup (no root), and a failed login on an account already dedicated to the harness there (a saved machine with the same address and account) says why; account root refused, and an account that isn't a plain user name ([A-Za-z_][A-Za-z0-9_.-]*, at most 32), since it goes unquoted into the pasted block and sudoers lines. Proxmox: the certificate's fingerprint and the pveum setup, no token sent; asUser with `user` (user@realm) gives the setup for a separated token on the user's own Proxmox user.
  // replace (Replace key): the saved SSH machine `name` tried as saved, its own key, account and address; no pair made, address and draft ignored.
  // nixos (or a saved NixOS machine on replace): `setup` is a module for its configuration (the dedicated account and key in users.users, a Match rule in services.openssh.extraConfig), `rebuild` is nixos-rebuild switch then the fingerprint, and each of `sudo`'s fields is a module of its own for imports holding a security.sudo.extraRules rule (nixosSudo, nixosSudoModule), so they combine, since NixOS reads no sshd_config.d or sudoers.d.
  // Saves nothing.
addMachine(userId, { kind?, name, address, root, pool, limit?, draft? | token?, hostKey, offNetworkConfirmed?, asUser?, nixos?, user? }): Promise<MachineConfig>
  // Proxmox: tries the token against the confirmed certificate and refuses the Proxmox running Lyrica (ownNode); asUser: the token must be on `user` and hold nothing beyond the .Audit privileges and VM.PowerMgmt (GET /access/permissions), or it is refused
updateMachine(userId, name, { address?, root?, limit?, pool? }): Promise  // a new pool drops the machine from every thread; an address naming another account is refused; Proxmox: own-node address refused
setHostKey(userId, name, hostKey, token?): Promise / confirmOffNetwork(userId, name) / removeMachine(userId, name)
grantsFor(t): Grant[]                     // { path, writable }
folders(t): string[]                      // grants, and "<machine>:<root>" for its machines with a root
network(t): Network
inheritSettings(parent, childThreadId, narrower?)  // subagents and child threads: same or stricter (folders, network, mode, webSearch, images), never wider
claudePlanDirs(userId): ClaudePlanDirs   // { config, sessions, work, tmp } under claude-plan/ in the encrypted home; throws Locked while it isn't mounted
settings(userId).separate(threadId, pool)  // a child that leaves its parent, detached or kept when it is forgotten: what applies to it now becomes its own, parent cleared
// Project code threads have their own folder; other child threads share their parent's (folderThread).
sharedDir(t, create = true): string | undefined  // shared/ in the folder of the family's topmost thread (settings.familyRoot; the project chat in a project):
  // SandboxSpec.shared, mounted at /shared (SHARED) for the whole family; undefined when a thread made it a file or link,
  // or when sharesFamilyFolder(t) is false: a local-only thread (or ancestor below the top) under a top that isn't restricted
sharedOwn(t, shared): string              // the thread's own shared/<id>/ (a subagent's run owner's, t.sharesAs; made, replacing a file or link there): SandboxSpec.sharedOwn,
  // mounted read-write at /shared/<id> over a read-only /shared; a write elsewhere in /shared throws SandboxDenied. Not for t.coordinates.
  // In the top thread, whose WORKDIR holds shared/, WORKDIR/shared (and its alias's) is mounted read-only over it too
familyFolders(t): { path, dest }[]        // SandboxSpec.family: every other family member's folder (settings.family(root), by folderThread),
  // mounted read-only at /thread-workspaces/<id> (FAMILY_ROOT); a local-only member's only for a local-only reader; a write throws SandboxDenied.
  // Only members WorkspaceOptions.onlyIn(userId, t.pool) passes (in the reader's pool and not the other; without it, none), and none at all
  // when settings.narrowed(t.threadId): it or a thread above it was started by inheritSettings with fewer folders or repositories.
  // settings.family(root): root and every thread below it in thread_workspaces. Worked out at every sandbox start.
tmpRoot(userId): string                   // where the user's threads keep their lasting /tmp: WorkspaceOptions.threadTmp/<user> (lyricad's tmpfs,
  // THREAD_TMP; emptied by unmountHome), or tmp/ in the home with threadTmp "home" (tests, dev tools, LyricadOptions.threadTmp).
  // Throws Locked while the home isn't mounted, and an error naming the fix when threadTmp is unset or not a tmpfs (isTmpfs)
tmpDir(t): string                         // a thread's lasting /tmp, <folderThread(t)> in tmpRoot (SandboxSpec.tmp), in targetFor for every thread;
  // the sweep and forgetting remove it. RUN_TMP (/run/lyrica/tmp) is a tmpfs each run gets empty: the forge wrappers' config, web_fetch's temporary Camoucat session
emptyTmp(t): Promise<boolean>             // removes t's folder in tmpRoot when t has its own folder and no job of it runs, renamed away at once; called beside removePackages, after the worktree cleanup.
  // Also removes t's cgroup (Cgroups.drop) once nothing runs in it
memoryOf(t): CgroupMemory | undefined     // what t's commands use now, from the cgroup of its folder thread (Cgroups.usage): current, high, anon, shmem,
  // cache in bytes; undefined without cgroups or before its first command. GET …/threads/:id/memory returns it (Api.ThreadMemory, or null).
  // WorkspaceOptions.cgroups: Cgroups.open() (lyricad's delegated cgroup), or { refused } (every sandbox refuses with that reason), or unset
  // (tests). Each Sandbox lyricad's Workspace makes has SandboxSpec.cgroup: its thread's leaf, or sandboxes/other
cacheDir(userId, pool): string            // the pool's download cache, cache/<pool> in the home (SandboxSpec.cache, mounted read-write at
  // CACHE_DIR /run/lyrica/cache with CACHE_ENV: npm_config_cache, UV_CACHE_DIR, UV_LINK_MODE=copy; packages.ts). In targetFor
  // for every run but a project chat's, and for the clone run (fetching) of every thread. liveRuns(dir) counts the runs alive that mount it.
removePackages(t): Promise<number | undefined> // CLEAN_SCRIPT in a no-network sandbox on the thread's own folder (or only its repos/ when
  // folderThread(t) isn't t): node_modules and the top .venv of each clone with .git/lyrica-setup (not one git tracks a file in),
  // the marker, and HOME_CACHES when the folder is its own. Folders removed; undefined when a job of the thread runs; 0 with
  // nothing to remove (no sandbox). One at a time per thread; cloneFor waits for it. Throws the reason (cleanupReason), never a path.
trimCache(userId, pool): Promise<boolean> // TRIM_SCRIPT: empties cache/<pool> past CACHE_LIMIT_KIB (10 GiB) when liveRuns is 0 as it starts
collectNix(userId, pool, idleMs, now?): Promise<boolean> // nix-collect-garbage in a no-network sandbox with only the pool's store, while
  // liveRuns(nixDir) is 0, when the home's free space is under NIX_MIN_FREE or nix/<pool>.used (each run's mark, usedMark) is idleMs
  // old and newer than nix/<pool>.collected. A run that starts meanwhile ends it (collectStore, SandboxSpec.nix.collecting)
// forThread(t).family() → { folder, shared, handover? }: where its family reads its folder, whether it has /shared, and its own /shared/<id> (ThreadTools.family, familyLine)
// SandboxSpec.readOnly (t.coordinates, a project chat and its subagents): /workspace, its alias and /shared mount read-only and
//   a write the tools try throws SandboxDenied naming a code thread; its /tmp is SandboxSpec.tmp, which lasts between commands
settings(userId): WorkspaceSettings       // per-pool defaults, per-thread overrides, machines
// MachineConfig { name, kind: "ssh" | "proxmox", host, port, username (Proxmox: token id), privateKey (Proxmox: the token),
//   root (Proxmox: null), asUser (SSH: the user's own account; Proxmox: a token on the user's own Proxmox user), hostKey (Proxmox: certificate fingerprint AB:CD:…), pool,
//   limit: "ask" | "acceptEdits" | "auto" (new machines "ask"), offNetwork, lastUsed,
//   state: { kind: "online" | "unreachable" | "keyChanged" | "offNetwork", since } | null }
//   offNetwork: access was refused because a private machine's address left the user's network; it stands until confirmOffNetwork or a check that passes
// settings(userId).machines() / machine(name) / addMachine(m, confirmedHostKey) / updateMachine / setMachinePool(name, pool)
//   / setHostKey / setOffNetwork / confirmOffNetwork / machineState(name, kind) / removeMachine / allowInThread(threadId, machine, command) / allowedInThread(threadId)
// A thread's `machines: string[]` (the sandbox is always there); setThread refuses a machine of the other pool;
//   inheritSettings takes a subset; effective() keeps only machines every ancestor grants.
// SUSPECT_COMMANDS (each with `everywhere?` for the sandbox too and `discards?` for git throwing work away), suspectCommand(command, where = "machine"), discardingGit(command) (the folders where such git runs), quotedCommands(command) (the commands a line hands on quoted, `ssh HOST '…'` or `trap '…' EXIT`), removedFolders(command) (the folders `rm -r` deletes, and the names it can't tell), BUILD_OUTPUTS and generatedRemovals(command) (the build output a line deletes, when that is all it does that is suspect), SANDBOX_ALLOW (the machine key Allow in this thread stores for a sandbox command), MACHINE_USE (the command key it stores for a machine's first use),
//   writtenFiles(command) (the targets of its redirections and tee), onFloor(path), cleanOutput(onData), maskKeys(buf) (shares removePrivateKeys from core/src/secrets.ts),
//   authorizedKeysLine(publicKey), machineSetup(account, keyLine, asUser?), machineSudo(account), machineCleanup(machine) (Remove machine's optional clean-up steps, machine-cleanup.ts, free of Node modules), unwrapped(words) (a simple command past its
//   wrappers and the shell's keywords), segments(command): core/src/workspace/machines.ts
// malformedCommand(command, run = runShellcheck) (the refusal, or undefined; a delete or move ShellCheck can't check is refused), runShellcheck(command) (ShellFinding[];
//   rejects with the reason without ShellCheck, on a failure or past 3 s), blocking(command, findings), BLOCKS_IN_DELETE:
//   core/src/workspace/shellcheck.ts
// page.ts: LIBS ("/opt/libs"), LIBRARIES (three, simplex-noise, @tweenjs/tween.js), libraryDirs() (each found in Lyrica's node_modules,
//   with its version; the sandbox mounts each read-only at LIBS/<name>, and allow() lets reads there), librariesLine(),
//   PREVIEW_SCRIPT (page-preview.cjs: Chromium over the DevTools pipe, SwiftShader WebGL, every non-file request failed; prints
//   PreviewOutput { console, errors, blocked, loaded, title?, canvases?, text?, png?, fail? }), decodePng(png) (8-bit RGB or RGBA,
//   non-interlaced), pixelStats(img) { background, drawn, colours }, checkPage(html): PageCheck { loads, calls, local },
//   describeCheck(c), bundlePage(entry, read): { html, inlined } (esbuild in lyricad, every file through `read`; bare names by the
//   page's import map, then LIBRARIES).
// proxmox.ts: PROXMOX_ACTIONS (status, list, start, stop, shutdown, reboot, snapshots), PROXMOX_READS, PROXMOX_SUSPECT (stop, reboot),
//   suspectKey(tool, input) (what Allow in this thread stores), proxmoxAction(call, action, vm?), ownNode(call, addresses, self), ownAddress(addresses, self),
//   proxmoxSetup(), parseProxmoxAddress, tokenId, certFingerprint. ProxmoxTransport { fingerprint(host, port), call(endpoint, method,
//   path, verify(fingerprint)) }; `proxmoxHttps` is Node's TLS; WorkspaceOptions.proxmoxTransport and .self replace them.
//   A status that isn't success rejects with ProxmoxAnswer (`status`), so the machine's state can tell an answer from no answer.
settings(userId).defaultMode() / setDefaultMode(mode)  // the mode new threads start in (default auto)
settings(userId).newThread(pool)                       // a new thread's mode and Web search (off in private), as thread-defaults shows them
settings(userId).startThread(threadId, pool)           // writes newThread(pool) on a new thread
settings(userId).effective(threadId): ThreadWorkspace  // strictest mode (below an ownMode thread, see Modes) and switches of it and its ancestors; only the folders
//   (read-only where any ancestor's is), machines and repositories every ancestor grants. Sandbox, Files panel, grantsFor and folders() use it.
//   setThread on a parent writes the narrowing into its descendants' rows.
allowedPaths.allow(actor, userId, pool, path) / disallow(...) / list(userId)
  // NEVER_GRANTED (Caddy's runtime, the terminal clients' socket folder, the deployment's tailscaled state and socket, /opt/lyrica, the updater's state and snapshots) and LYRICA_HOME are refused, and rows
  //   overlapping them are left out of list()
credentialsFor(t): Credentials            // the thread's reachable repositories' tokens, for SandboxSpec.credentials, never the env (Git accounts below); targetFor
  // passes it as the sandbox's env, never argv, and `repos` (reposDir(t)) mounted at /workspace/repos
saveUpload(t, name, bytes): Promise<string>  // cleans the name (cleanUploadName, and a dash for what would end a path in prose), never overwrites; a project chat's (t.coordinates) go in shared/uploads (/workspace/shared/uploads, its threads' /shared/uploads)
imageFiles(t): ThreadImages
// ThreadImages.content(path): HomeFile { stream: Readable; size; type }; relative or /workspace/ paths,
//   the thread's folder only (including the shared project folder); traversal/symlinks/nonfiles → HomeFileMissing.
// ThreadImages.read(path): Promise<{ input: ImageInput }>; via ThreadFiles under the thread's grants; PNG/JPEG/WebP.
// ThreadImages.read(path, limit = MAX_IMAGE_BYTES): at most 20 MB, or `limit` (the image tool passes MAX_INPUT_IMAGE_BYTES,
//   64 MB, for a model host; imageAt refuses an input over CLOUD_IMAGE_BYTES, 20 MB, for a cloud model).
// ThreadImages.readClip(path): Promise<Uint8Array>; a workspace MP4 (a clip to upscale) via ThreadFiles, at most 1 GiB, in memory.
// ThreadImages.clipStart(path, seconds, signal?): Promise<Uint8Array>; a clip's first `seconds` + 1, from its first frame, copied as
//   they are (ThreadFiles.clipHead, ffmpeg in the sandbox, at most 1 GiB as it streams): what `motion` sends as `drive` and
//   `edit_video` as `source`, for `duration` or LONGEST_VIDEO_SECONDS. readClip's whole clip where ffmpeg isn't installed.
// ThreadImages.clipEnd(path, signal?): Promise<Uint8Array>; a clip's last 2 s from the keyframe before them, copied as they are
//   (ThreadFiles.clipTail, ffmpeg in the sandbox, at most MAX_EXTEND_BYTES as it streams): what `extend` sends a host, with `tail: true`.
// ThreadImages.saveExtended(path, added: GeneratedVideo, signal?): { path, video }; the host's new seconds joined onto `path`
//   (ThreadFiles.joinClips: without re-encoding when both have the same encoder settings, the new frames starting where
//   `path`'s picture ends even when its sound runs longer, else re-encoded at CRF 18),
//   saved as saveVideo saves, its first frame the poster; the joined clip is at most MAX_JOINED_BYTES (1 GiB) as it streams.
// ThreadImages.save(GeneratedImage[]): Promise<string[]>; exclusive images/<uuid>.png in the encrypted thread folder,
//   written async on fd-anchored O_NOFOLLOW paths, removes PNG metadata, refuses symlinks, returns /workspace/images/<uuid>.png paths. A project chat's (t.coordinates,
//   as saveUpload) go in shared/images (/workspace/shared/images/<uuid>.png, its threads' /shared/images).
// ThreadImages.saveVideo(GeneratedVideo): Promise<string>; exclusive videos/<uuid>.mp4 (a project chat's shared/videos/), with its
//   poster, PNG metadata removed, written first as the clip's thumbnail (.lyrica/thumbs/videos/<uuid>.mp4.png).
// ThreadImages.content(path, range?: { start, end? }) streams those bytes; a start past the end throws RangeError.
mountHome(userId) / unmountHome(userId)   // gocryptfs; mount when the user's key becomes available
selfTest(): Promise<string | undefined>   // lyricad calls this at startup, and again until it passes unless networkUnsafe (an escape)
```

- Every sandbox run receives exactly the thread's grants, the thread's folder
  in the home workspace, and a read-only system.
- **Workspace settings live in the user's `user.db`:** each thread's grants,
  network switches, permission mode, `webSearch` and `images` switches and
  machines and allowed suspect commands, and the machines. Allowed
  paths are the exception (below). Workspace never adds tables to the pool
  databases, which belong to Memory.
- **Network:** every thread has two switches (internet, and this machine's
  services) and an **allowed hosts** list. Each has per-user, per-pool
  defaults and a per-thread override.
  - Nothing on, list empty: `--unshare-net`.
  - Otherwise the sandbox gets its own network namespace, served by `pasta`, with
    default-deny output rules set inside it before the command runs. They
    allow the internet if that switch is on, the host's loopback if the
    machine's-services switch is on, and each allowed host (IP, CIDR, or a
    hostname resolved at start, each with an optional port).
  - Never the host's network namespace. `excludePorts` are rejected on every
    address, and so are the host's Unix sockets.
  - This machine's own addresses (LAN, Tailscale; read when each sandbox
    starts) count as this machine: reachable only with the services switch,
    never through internet or an allowed host.
  - The front door (`frontDoor()`) is refused wherever it answers. If Lyrica's
    name has never resolved, that sandbox run gets no network at all.
  - Allowed hostnames are written to the sandbox's `/etc/hosts`. With
    internet off there is no DNS resolver inside the sandbox.
  - `inheritSettings` may only shrink the list.
  - If `selfTest()` finds that a sandbox could undo its firewall, or can't
    start one, every thread runs with network off and the reason is kept in
    `networkRefused` for the UI.
- **Git accounts and repositories** (DESIGN.md, "Updates and
  self-editing"): `settings(userId).gitAccounts() / gitAccount(name) /
  addGitAccount({ name, kind, host, account, token, pool, offNetwork },
  state?) / updateGitAccount(name, { name?, host?, account?, pool? }) /
  setGitToken(name, token, state?) / removeGitAccount(name) /
  gitAccountState(name, state) / setGitOffNetwork(name, off) /
  confirmGitOffNetwork(name)`; a new pool drops the account's repositories
  from every thread, removing it does too, and a new name follows into
  them. `GitAccountConfig { name, kind: "github" | "forgejo" | "gitea" |
  "other", host, account, token, pool, offNetwork, state: { kind:
  "signedIn" | "rejected" | "unreachable" | "offNetwork", since } | null }`; `kind:
  "github"` is general only; a private account's host must resolve on this
  machine's network, checked when added and on every use; a use refused
  for it leaves the state `offNetwork` until `confirmGitOffNetwork` or a
  check that passes. A thread's row
  carries `repositories: { name, account, readOnly? }[]`; `setThread` refuses a
  repository whose account is missing or of the other pool, and two with
  the same clone folder, and keeps a child's read-only repository
  read-only; `inheritSettings` takes a subset; `effective()` keeps only
  repositories every ancestor grants, read-only where any ancestor's is,
  and a parent's change narrows its running children, moving a repository
  it moves to another account and adding one it gains to children that
  had all of its (read-only where `inheritSettings` was given only
  read-only ones, kept as the `workspace.readOnlyRepos.<thread>` setting,
  "1" or "0"; a child without it, from before it existed, gains nothing). `ForgeCredential.readOnly` has the relay
  refuse `git-receive-pack` and every API request but GET, HEAD and a
  GraphQL query. `Workspace`: `probeGitAccount({ kind, host,
  account, token })` checks the token against the host and saves nothing
  (`GitAccountProblem` with the state when it fails); `addGitAccount(userId,
  { …, offNetworkConfirmed? })`, `updateGitAccount`, `setGitToken`,
  `confirmGitOffNetwork`, `removeGitAccount`; `listRepositories(userId,
  name, q)` is what the account can see (none for Other). It and
  `setGitToken` check the host against the deployment's network first, as `cloneFor`
  does, and throw the refusal.
  `repositoriesFor(t)`; `cloneFor(t)` makes or fetches each clone in the
  sandbox under the thread's folder in the home workspace (`repos/<name>`,
  a subagent's under its parent's, mounted read-only for one with
  `reposReadOnly` and for a project chat, though `cloneFor` itself may
  write them), then installs each clone's dependencies (`setup.ts`:
  `SETUP_SCRIPT`, `setupOutcome`, `SetupFailures`; docs/workspace.md, "Dependencies"),
  after any `removePackages` for the thread is complete,
  and returns the problems, never removing
  one (a clone goes with the thread); `addRepository(t, r)` is the
  `add_repository` tool's change. `credentialsFor(t).forge` holds the
  tokens; it is empty when the thread is of the other pool, has no
  repository, or can't reach the host (`reachesHost`). A sandbox with
  `SandboxSpec.credentials` opens a relay per run (`openRelay`,
  `core/src/workspace/relay.ts`), a loopback port forwarded into the run
  that closes when the run ends, and gives the run `gitEnv` with a
  placeholder per token: one credential helper and proxy per repository
  URL (`useHttpPath`, `http.<url>.proxy` with the run's capability,
  `http.<url>.sslCAInfo` at `/run/lyrica/certs/run.pem`) and
  `LYRICA_GIT_*` for the `gh` and `tea` wrappers
  (`core/src/workspace/forge.sh`, mounted first on the run's PATH), which
  pick the account by the clone's origin. The relay swaps a placeholder
  only on its repository's Git paths and its host's API, and refuses it
  elsewhere. Never argv; never a file, except the `tea` config the wrapper
  writes on the run's tmpfs, with the placeholder. The thread row's `repositories` column and the
  `git_accounts` table are user step 2 in `core/src/migrations.ts`. API:
  `/api/u/:userId/git-accounts` (`GET`; `POST`; `PATCH
  …/:name`; `POST …/:name/token`; `POST …/:name/confirm-off-network`;
  `DELETE`); `GET …/git-accounts/:name/repositories?q=`; thread settings
  carry `repositories`. A sandbox's tools have `git`, `gh` and `tea`. The
  Git guide is a prompt section (`extension/src/git.md`) added to every
  turn of a thread with repositories.
- **MCP servers API:** `lyricad`'s `/api/u/:userId/mcp-servers` (`GET`;
  `POST`; `PATCH …/:name` for name, url, command, pool,
  `dailyLimit`, `minuteLimit` and `offNetworkConfirmed`; `POST …/:name/token`;
  `POST …/:name/env`; `POST …/:name/confirm-off-network`; `DELETE`), each
  server as `McpServerInfo { name, url, command, host, pool, hasToken,
  hasEnv, tools, description, offNetwork, dailyLimit, minuteLimit,
  callsToday, state? }`, with any query value
  named like a credential (key, token, secret, sig, auth, pass) shown as
  `•••`, and a user name and password as one `•••` before the host, as in
  `EndpointInfo.baseUrl`; a `PATCH` that sends `•••` back
  keeps the stored value if the origin is unchanged
  (`daemon/src/redact.ts`). `McpServerInput` is a `url` (with `token`) or
  a `command` (one line, with `env` as `KEY=value` lines), never both:
  `400` otherwise; its `dailyLimit` and `minuteLimit` are whole numbers of
  calls, 1 to 1,000,000, or null for none (the default), `400` otherwise. A local server's `url` is `""`, its `host` "this
  machine". Thread settings carry `mcpServers` (names). User database
  step 3 adds `mcp_servers` and `thread_workspaces.mcp_servers`; step 21
  adds `mcp_servers.command` (JSON argv) and `.env` (JSON); step 22 adds
  `mcp_servers.daily_limit` and `.minute_limit` (INTEGER, null for none)
  and the `mcp_calls (server, at)` table, one row per tool call sent,
  pruned after two days. In core:
  `settings(userId).mcpServers() / addMcpServer / updateMcpServer /
  setMcpToken / setMcpEnv / removeMcpServer / mcpServerState /
  confirmMcpOffNetwork / allowToolInThread / mcpCallRefused(name, now?) /
  recordMcpCall(name, now?)` (a server's `state.kind` is `online`,
  `rejected`, `unreachable`, or `offNetwork` for a private server held
  back because its host left the user's network, until
  `confirmMcpOffNetwork` or a check that passes; `Workspace.setMcpToken`
  checks the host first), `mcpLimit(raw, what)`, `Workspace.probeMcpServer({
  url?, token?, command?, env? }) / startMcpServer(t, name)`, and `mcpUrl`,
  `mcpCommand`, `mcpCommandLine`, `mcpEnv`, `mcpPlace`, `probeMcp`,
  `probeMcpCommand`, `mcpTransport`, `mcpStdioTransport` (each taking a
  `budget?: McpBudget { refused(), record() }`, asked before every
  `tools/call`; a refused call is answered as the tool's `isError` result
  and never sent), `keepResult(result)` (text and pictures a provider takes, the
  text cut)
  (`core/src/workspace/mcp.ts`), `flattenRootCombinators(schema)` → `{ schema,
  note? }` (`core/src/tool-schema.ts`), with `Sandbox.start(argv, cwd?, env?)`
  and `Jobs.hold(thread, server, onStop)`. A session gets
  `createMcpServersExtension({ mcpServers(), checkMcpServers?(),
  mcpServerState?(), startMcpServer?(), mcpBudget?(name) })` (`extension/src/mcp.ts`), which
  registers each granted server with Pi's `registerMcpServer` (a command
  one by its command, which Pi never runs), exposure `deferred`, and
  loads Pi's MCP and `tool_search` extensions with no `mcp.json`, no log
  and Lyrica's transports. At `session_start` it turns on again every
  tool of the thread's servers that a `tool_search` result on the branch
  loaded (`loadedTools(branch)`, compacted entries included), waiting up
  to `LOADED_WAIT_MS` (10 s) for each such server to list its tools or
  fail, and again at each turn's start and end for a server that listed
  late. It turns them on through `bringBack(pi, ctx, names)`
  (`extension/src/gate.ts`): a tool some reason has off stays off until
  that reason lets it go.
- **Codex API:** `lyricad`'s `/api/u/:userId/codex` (`GET`; `DELETE`
  signs out) and `POST …/codex/sign-in` (starts Codex's device sign-in,
  replacing one under way; `409` when `codex` isn't installed), each
  answering `CodexStatus { installed, signedIn, signIn? { url, code } }`.
  Core exports `codexImage(box, request, signal, check?)`, `codexSignedIn(box)`,
  `codexSignIn(box)`, `codexSignOut(box)` and `CODEX_DISABLED`, where a
  `CodexBox { home, inner, installed, start(args, cwd?) }` is
  `Workspace.codexBox(userId)`: Codex in a sandbox of its own
  (`codexSandbox(home, door)`), its home `codex/` in the encrypted home
  workspace.
- **The Claude plan** (docs/models.md, "Claude on the user's plan"): an
  endpoint with `api: "claude"`, a cloud plan whose models Pi reaches
  through the provider `claudePlanProvider(userId, plainPrompt)`
  (`extension/src/claude-plan/`, api `claude-plan`, one provider per
  endpoint). `useClaudePlanHome(dirs, executable?)` tells the extension
  where each user's folders are (`Workspace.claudePlanDirs`) and which
  Claude Code to run (`claudeCodeProgram`: `LYRICA_CLAUDE_CODE`, else the
  Agent SDK's bundled copy, else an error naming both; never `claude` on
  the PATH). Its child gets only `ccChildEnv`: the
  locale, PATH and proxy, the user's `CLAUDE_CONFIG_DIR`, `HOME` and
  `TMPDIR`, never an Anthropic key, base URL or token of lyricad's. Its
  Pi session id is stable per thread (`threadSessionId`). The endpoint's
  `api_key` holds only `{ claude: true, email? }`; a settings file carries
  it as null (`resetRow`). `GET plans/claude` → `ClaudePlanStatus {
  installed }`. Sign-in is `POST plans/sign-in` with `plan: "claude"`
  (`409` while the home isn't mounted), then `POST plans/sign-in/:id` with
  `{ code }`, which `claude auth login` reads; `POST
  endpoints/:id/sign-out` signs any plan out (Claude's, with every other Claude plan of the user's, which share the sign-in, with `claude auth
  logout`, or by deleting its credential file where Claude Code can't start), and
  `DELETE` signs it out first (`409` while the home isn't mounted, unless
  it is signed out already). `EndpointChange.plainPrompt`
  sets `claude.plain:<endpoint>` in `settings`: under it the thread's
  turns send Claude Code no Lyrica system prompt and only the turn's
  time (`EndpointInfo.plainPrompt`). `EndpointInfo.notInstalled` marks a
  Claude plan whose program isn't there.
- **Machines API:** `lyricad`'s `/api/u/:userId/machines` (`GET`; `POST
  …/machines/probe` for the Test step, with `replace` for Replace key; `POST …/machines` to confirm;
  `PATCH …/machines/:name` for address, root, pool and limit; `POST
  …/machines/:name/key` with a confirmed host key, and for a new key pair the
  `draft` of a probe without `replace` that the Test step logged in with; `POST
  …/machines/:name/confirm-off-network`; `DELETE`). The probe and the
  confirm take `asUser` for the user's own account (for Proxmox with
  `user`, the user's own Proxmox user the token is on), and such a machine
  carries `asUser: true`. A machine carries
  `state` (`online`, `unreachable`, `keyChanged` or `offNetwork`, with `since`) once a
  connection has been tried (for Proxmox, after the first API call);
  `offNetwork` is a private machine the harness refuses to access because its address
  left the user's network, which `confirm-off-network` ends, as it does a
  Git account's and an MCP server's. Thread settings carry
  `machines`; permission events carry `machine`, `cwd`, `firstUse: true` on
  the thread's first call on that machine, and for a suspect
  command `suspect: true` and `warning`; an answer may carry
  `allowInThread: true`. Proxmox: `kind: "proxmox"` on probe and confirm,
  `token` in place of `draft`, the certificate's fingerprint as `hostKey`;
  `MachineInfo` has `tokenId` and no `keyLine`; `…/key` may take a new
  `token`; a `proxmox` permission event has no `cwd`.
- **The `proxmox` tool** (`extension/src/proxmox.ts`) is a schema plus one
  call to `ThreadTools.proxmox`; the workspace extension's `tool_call` does
  the asking (reads like `read`, start and shutdown like `bash`, stop and
  reboot suspect, Plan mode reads only). `destroy` is never offered.
- **SSH helper:** the SSH client runs in a sandboxed helper process per
  connection (`core/src/workspace/ssh-helper.ts`, behind `sandboxedTransport`),
  given one machine's key on its stdin and network to that one address and
  port through the existing nftables rules; it speaks length-prefixed frames
  (`ssh-frames.ts`). The host key decision stays in `lyricad`; strict key
  exchange is required. There is no in-process client.
- **Modes:** `PermissionMode` is `"bypass" | "auto" | "acceptEdits" | "ask" | "plan"`,
  strictest first plan, ask, acceptEdits, auto, bypass. `bypass` is set only
  while `bypassAllowed()` (the `workspace.bypass` setting); otherwise
  `setDefaultMode` and `setThread` refuse it, and `setBypassAllowed(false)`
  moves every thread and the default in it to `auto`. `mcpBypassFor(server)`
  is the server's `bypass` column (`McpServerConfig.bypass`, off by
  default) while `bypassAllowed()`, and false otherwise; Allow bypass going
  off keeps the column. A thread with
  no row is `auto`. A thread's ancestors changed later still narrow it, at
  any depth, because `effective` is read at each call. The one exception is
  `ownMode(threadId)` (the `workspace.ownmode.<thread>` setting): a project's
  thread whose mode the user chose, written by `setThread(..., { ownMode: true })`
  when the daemon's settings route changes the mode of a thread whose parent is
  its project chat. Its mode is then its own, not capped by the project chat's
  (`checkNarrower` and `effective` skip the mode there), while
  it still caps its own subagents and branches; `reparent` and `forgetThreads`
  drop the marker. No tool can set it. `ThreadSettings.parentMode` is the
  parent's effective mode for a thread the parent caps, absent otherwise, so
  the mode menus disable the looser modes.
- **File changes** (`FileChanges`, `FileChange`, `NewChange`, `sha256`):
  `user.db` `file_changes` holds each change's thread, tool call, target,
  path, whether it created the file and the hash it left, never content. A
  changed file's earlier content is a snapshot in the encrypted home
  workspace's `snapshots/`. Target operations' `writeFile` takes `string |
  Buffer`, so a snapshot is put back byte for byte.
- **File origins** (`ORIGINS_SCHEMA`, user.db step 15): `file_origins`
  holds `(folder, path) → thread, at`, the recorded origin of each file,
  where `folder` is the id of the thread whose folder holds it and `path`
  is inside that folder (`/shared/x` is `shared/x` in the family's topmost
  folder, `Workspace.originKey`). Paths and ids only. `WorkspaceSettings`
  `recordOrigins(folder, paths, thread, since?)` (with `since`, a row
  another thread wrote at or after it is kept), `origins`, `writtenBy(thread)`, `moveOrigins`,
  `dropOrigins`, `pruneOrigins(folder, dir, names)`, `forgetOrigins(threads,
  folders)`, `sweepOrigins(exists)`. `forgetThreads(threads)` and
  `sweepThreads(threads)` drop a gone thread's `thread_workspaces` and
  `panel_files` rows and the settings kept under its id. `Workspace.madeFiles(t, paths, since?)`
  and `madeDuring(t, since, until, found?)` record explicit writes and estimate command writes,
  respectively. Uploads (`saveUpload`, the panel's) and images have origins too;
  `fileOrigins(t, entries, dir?)` reads them for a listing, and a whole
  listing of `dir` prunes what it no longer holds. `ThreadFiles` takes
  `OriginEvents { added?, moved?, removed? }` for the panel's uploads,
  renames and deletes.
- **Allowed paths** live in `self.db` (`workspace_paths`, keyed by user ID)
  and change only with an administrator actor. Paths overlapping
  `NEVER_GRANTED` (`/run/lyrica-caddy`, `/run/lyrica-clients`, `/var/lib/lyrica-tailscale`, `/run/lyrica-tailscale`, `/opt/lyrica`, `/var/lib/lyrica-update`, `/var/lib/lyrica-snapshots`) are refused, because sandboxes run with
  `lyricad`'s groups.
- See [workspace.md](workspace.md).

## UI rules that cross components

- The current model and endpoint, with a cloud or local badge, are always
  visible in a thread.
- **Show general**, **Show private** and **Show hidden threads** are per-user
  display filters.
- The sidebar has a Sleep section.

The home composer reads `GET /api/u/:userId/thread-defaults?pool=general|private`
for `ThreadSettings` without creating a thread. On Send it creates the thread,
PATCHes changed settings, uploads attached files, then sends the first message.
The read-only defaults route uses the same defaults as thread creation and
requires the addressed user's session; it returns no thread or memory text.

### Thread usage

`GET /api/u/:userId/threads/:pool/:id/usage` → `ThreadUsage { tokens,
input, output, gpuMs?, cacheHit?, models: { label, kind?, tokens, input, output, gpuMs?, cacheHit? }[],
threads?: { threadId, tokens, input, output, gpuMs?, cacheHit? }[] }`. `input` is every
request's reads, cached reads included, and `output` what was written; they
split `tokens`, except that totals folded before user step 17 count in
`tokens` alone. `cacheHit` (0 to 1) is the share of input the server said it
read from its cache (`read_tokens - processed` over `read_tokens`), over the
kept call records that measured it, a subagent's under its parent's thread;
absent where none did. A subagent's tokens, stored as it works, and a local
one's GPU time count under its parent's thread too. Requires the addressed user's session and thread;
missing thread is 404. Models sort by tokens descending. `threads` appears
only for a project chat: the chat first, then descending tokens. The total
is also `ProjectOverview.tokens`. User step 10 adds nullable
`model_calls.read_tokens` and `call_totals` keyed by pool, thread, label,
kind, with tokens, gpu_ms and calls; expand-only user step 17 adds
`input_tokens` and `output_tokens` (default 0). Pruning folds counted chat and code records
before deleting them, in one transaction; forgetting removes their totals.

## Push notifications

Principles 6 and 2: decision requests reach the user without sending their
words. `daemon/src/push.ts` reuses `notifications()` with the saved display,
including every page, and selects `decision && type !== "sleep"`. The tick
catches every type; permission and settings events also trigger a check. Locked users are skipped; key availability
and saving a URL trigger an immediate batch of unsent decisions.

`core/src/push.ts` exports `PushSettings { url: string; token?: string;
link: boolean; origin: string }` and `PUSH_LIMITS { window: 30000,
minimumGap: 60000, timeout: 10000, retries: 2 }` (milliseconds). Ordinary
changes batch for at least 30 seconds, with at least 60 seconds between
automatic batches, including failed attempts. Held items join the next batch.
Retries wait 1 then 2 seconds and re-resolve each time. A successful send
records IDs in encrypted user.db's `push_sent (id TEXT PRIMARY KEY, at
INTEGER NOT NULL)`, added by expand-only **user step 11** (steps 9 and 10
are project drafts and usage totals). Rows older than 30 days or absent
from the current decision list are pruned at each diff. An ID that clears
and returns therefore pushes again; restart keeps delivered IDs and the
last attempt time. URL, token and failure state live in encrypted `settings`.

- `GET /api/u/:userId/push` → `PushInfo { host, path, set: boolean,
  token: boolean, link: boolean, lastFailure?: { at: string, status: number } }`.
  `path` is `/•••` when set; neither URL path/query nor token is returned.
- `PUT` at the same path takes `PushSettings`, validates before saving and
  returns `PushInfo`. `origin` is the browser's saved `location.origin`.
  `DELETE` clears URL, token and failure, returning 204. All require the
  addressed user's session; mutations use the usual origin check.
- `POST …/push/test` sends `Test from Lyrica.`; 204 on success, 502 with
  `{ status, reason }` otherwise; 400 without settings. Status 0 means no
  HTTP response or a refused destination. Failure reasons are fixed text.
  Last failure is an ISO timestamp and status; success clears it.
- Sends are plain-text POSTs with `Title: Lyrica`, `Tags: bell`, optional
  `Authorization: Bearer <token>` and no redirects. `Click` is absent
  unless `link` is true, then it is the saved origin plus `/notifications`,
  without any user ID. The web `/notifications` landing route goes to the
  signed-in user's Notifications page, through sign-in/unlock if needed.
- HTTPS is required except for administrators using HTTP on their own
  network. Non-administrators may use only public HTTPS hosts. A tailnet
  receiver counts as that network and is reached through the tailnet's proxy. Both schemes
  refuse loopback, link-local, unspecified/multicast and this machine's
  addresses and the configured tailnet/proxy front door. `pushTarget` reuses exported `resolveHost` and `inOwnNetwork`
  from core/workspace, validates all answers at Save and every send, and
  pins the actual connection to a checked address. Logs contain only host
  and status, never path, query, token or receiver response text.

`PUSH_PHRASES` is exported from `daemon/src/push.ts`; it is the only source
of single-item push wording. No titles, questions, pool names or details
enter a payload. Multiple items use `<n> things are waiting.`.

| Notification type | Body |
|---|---|
| question | A question is waiting. |
| permission | A permission is waiting. |
| share | A share is waiting. |
| suggestion | A suggested persona change is waiting. |
| approval | A persona change waits for approval. |
| update | A thread is waiting on you. |
| any other type | Something is waiting. |
