# lyricad

`lyricad` is the one long-running process. It unlocks, logs users in, hosts
their threads as in-process Pi sessions, and serves the HTTP and SSE API the
web UI is built on. Code: `daemon/src/`. Every request, response and event
type is in `daemon/src/api.ts`, with its route beside it. The routes are in
`daemon/src/routes/`, one module per area, and `daemon/src/routes.ts` puts
them together in the order they are matched.

## Images

Principles 1 and 2: image results stay in the user's encrypted
home. All routes below require an unlocked daemon, a login holding that user's
key, and the usual same-origin check for mutations. Another user's resource
is 404; a missing login is 401.

- `GET /api/u/:userId/threads/:pool/:threadId/file?path=<path>` serves a
  regular file in that thread's folder only, including `images/` results.
  Paths are relative or start with `/workspace/`. Grants, absolute host paths,
  traversal, symlinks and missing files are 404. Content-Type is sniffed from
  bytes (images, MP4, PDF, otherwise text or binary), `Cache-Control` is `no-store`,
  `nosniff` is set, and a sandbox CSP prevents executable content. It
  answers one byte range (`Range: bytes=a-b` or `bytes=a-`) with 206 and
  `Content-Range`, and 416 for a range past the end, so a clip seeks in the
  browser's player. Project
  and child threads use their workspace's shared folder, as their tools do.
- `GET /api/u/:userId/web/picture?url=<address>` serves a picture of the
  offline copy of Wikipedia for a message to show (`kiwixPicture`): only a
  PNG/JPEG/GIF/WebP of at most 5 MB under the server's kiwix-serve
  `<kiwix>/content/`, read from `<kiwix>/raw/<book>/content/<path>`, with the
  same no-store, nosniff and sandbox CSP as thread images. Anything else, or
  no kiwix-serve set, is 404, and no other host is ever asked. Any signed-in
  user may ask.
- `GET /api/u/:userId/web/page?url=<address>` returns `OfflinePage`
  (`{ copy, text }`): an article of the offline copy (`kiwixArticle`), for a
  source under the agent's reply to open in the app. `url` is a wikipedia.org page a
  book copies or a page on the server's kiwix-serve, read as web_fetch reads
  it (`kiwixPage`), its pictures as Markdown images at the end. A picture, a
  page no book has, any other URL, or no kiwix-serve set is 404; nothing is
  fetched online. Any signed-in user may ask.

`daemon/test/image-routes.test.ts` exercises the actual handlers, sessions and
encrypted databases without sockets. The image tool returns Pi image content;
messages and `tool_end.image` carry paths/model/tier rather than image bytes.
The web UI renders image parts.
`POST …/hosts/:endpointId/recipes/:recipeId` accepts
`{ do: "change", change: { op: "useFor", useFor: "fast" | "quality" | "both" } }`.
It saves on the host and refreshes discovered offerings; the tag is in the
host's `recipes.json`, with absent reading as both, not a new database column.

## Project welcome back end

Principle 1: a project can continue from existing work without retyping it.
The recent-work, fold and Continue as project routes are in `routes/threads.ts`,
with request shapes in `api.ts` and the full contract in [contracts.md](contracts.md).
Recent work is logged, same-pool and top-level; local-only text reaches only
local-only project chats. Selected reads use `openThreadView` and stay in
one turn's system context, never in stored messages. Fold suggestions need
user application; Instructions drafts stay unsaved in encrypted
user.db until the user saves or discards them. Moving threads keeps their
IDs, checklists, wake-ups and child state, narrowing workspace grants to
the project. The welcome web interface is a separate build.

## Starting and unlocking

`lyrica serve [--runtime <dir>] [--port <port>]` starts it. It listens on
`127.0.0.1` only (default port 7340) and on a Unix socket,
`<runtime>/lyricad.sock`, mode `0600`. The socket serves the same API to local
clients; they still log in. With `LYRICA_CLIENT_SOCKET` set (the unit sets
`/run/lyrica-clients/lyricad.sock`) a second socket, mode `0660`, serves it
to the `lyrica-clients` group ("Terminal clients" below); if its folder is
missing, lyricad logs that and starts without it. Only the deployment's
`tailscale serve` targets the second loopback port (7342; Web access,
Tailnet); a request on it came through the deployment's tailnet address.
Both ports keep an idle connection for 125 s
(`PROXY_KEEP_ALIVE_MS`), past Caddy's two-minute reverse-proxy keepalive: with
Node's five seconds, a request a proxy sent on a pooled connection while lyricad's
one thread was busy longer than that was reset, and Caddy answered 502. Both ports speak plain HTTP, so a request
on either addressed to a name that isn't this machine (anything but
localhost or 127.x) came through something that forwards to loopback, where
the Secure login cookie can never be set: it is a wrong door, and so is a
request with no Host header. The exception is the proxy in front of that
listener saying `X-Forwarded-Proto: https`: the built-in Caddy on the main
port in Built-in mode, `tailscale serve` on the serve port in Tailnet mode,
and each of them on its own port when Tailnet is on beside Built-in.
Each plain listener believes loopback's forwarded headers (`X-Forwarded-For`,
`X-Forwarded-Host`, `X-Forwarded-Proto`) only while that mode is on, since
the deployment's userspace tailscaled hands every tailnet peer to loopback too (The
tailnet, below). The mode is read from `self.db` once unlocked, and before
that from `<runtime>/web-front` (`builtin`, `tailnet`, `both` or `none`,
mode `0600`), which `lyricad` writes at each unlock and at each change of
mode; a fresh install, without it, believes no proxy until setup. A file
that says anything else stops `lyricad` from starting. Behind its proxy, the Host header must
still be loopback's or one of the front's own names (Built-in's name, the deployment's
MagicDNS name and address while Tailnet is on, or all three with both on),
and `X-Forwarded-Host` one
of those names, or the request is a wrong door: a web page that rebinds its
own name to 127.0.0.1 (DNS rebinding) can set the forwarded headers from
script, but not the Host its browser sends. The names are kept beside the
mode in `<runtime>/web-front-names` (one per line, mode `0600`), written
with it; without that file no name passes. A page load is redirected to the HTTPS front door
when one is known (Direct at that very address, or the Tailnet mode's name),
else answered 403 with one sentence saying how to turn one on; an API call
gets the sentence as its 403 error, so an open login page shows it. Each
name is logged once, up to 64 names.

- **Setting up.** Without `<runtime>/self.db` it starts anyway, setting up:
  `GET /api/state` says `{ locked: true, setup: true, name, users: [],
  credentials }` (`credentials` says whether saving the passphrase is
  available here, and why not; the setup page's Start unlocked follows it) and
  only `POST /api/setup` answers besides (and the web UI's files); everything
  else is `503`. At start it makes a one-time code, eight characters in two
  groups from 32 symbols (digits and capitals without 0, O, 1 and I; 40
  bits), writes it to `<runtime>/setup-code` (`0600`) and logs where to
  open the page and where the code is, never the code itself. `lyrica
  admin setup-code` prints it with the Direct addresses and the certificate's SHA-256 fingerprint; on both
  systems the `lyrica` wrapper runs it as the service account, so it works as root.
  `POST /api/setup` (`SetupRequest`) checks the code (wrong: `403`, counted
  on the unlock limiter), runs `bootstrap()` from `core/src/bootstrap.ts`
  (`self.db`, the persona seed, the deployment name, the first administrator; if
  anything fails, `self.db` and `users/` are removed so the next attempt
  starts clean), saves the passphrase when asked (refused up front if saving
  credentials isn't available), unlocks, deletes the code file and logs the
  administrator in (`LoginResponse`). A new start while still setting up
  makes a new code. `lyrica admin init` asks the same questions at a terminal
  and calls the same `bootstrap()`; once it has run, the setup page answers
  `409` and lyricad wants a restart (it is then locked, as usual).
- Otherwise it starts **locked**. Until `self.db` is unlocked, only `GET /api/state`
  (locked, the deployment `name` and the users; lyricad's `version` ("Updates", Versions) and
  `build` from `RELEASE.json`, `LYRICA_BUILD` or the git commit join it once
  unlocked, so the unlock page gives away no commit) and `POST /api/unlock`
  answer, plus the web UI's static files so the unlock page loads; everything
  else is `503`.
- Run by hand in a terminal, it asks for the passphrase at a hidden prompt.
- With a saved passphrase (below), it starts unlocked.
- **Changing the passphrase** (`POST …/admin/passphrase/change` with the current one, administrators; or `lyrica admin passphrase` while lyricad is stopped, which it refuses while `lyricad.sock` answers) rekeys self.db in place: `lyricad` keeps running, and from then on only the new passphrase opens `self.db`. A wrong current passphrase is refused (`403`) and changes nothing; a saved passphrase is re-saved with the new one; if the re-save fails, the saved copy is removed and the response carries a note to save it again. Old update snapshots of self.db keep the old passphrase, which still opens them.
- When unlocked it builds `Workspace` with its own two ports as `excludePorts`, and
  runs `selfTest()`. If network is refused, the reason is logged and shown to
  administrators (`GET …/admin/status`), and where a networked sandbox only
  didn't start, the test runs again until one does.
- On SIGTERM it stops its nightly timer (no sweep, routine or sleep starts
  after it), closes every listener and the connections still open on them
  (SearXNG's open tunnels included), stops every subagent run, sleep and
  turn, disposes sessions, unmounts home workspaces, drops keys, closes
  `self.db` and exits. It must finish within the unit's `TimeoutStopSec`
  (30 s), or systemd kills it before running turns are kept. A step that
  takes over two seconds is logged by name (`stopping: threads took 4.1 s`),
  and the last line is `lyricad stopped in N s`.

## Saving credentials

"Save credentials" uses systemd credentials. `lyricad` seals a secret with
`systemd-creds encrypt` (to the TPM where there is one, else the host key),
reading it on stdin, into `<runtime>/credentials/<name>`. At start lyricad
runs `systemd-creds decrypt --user --name=lyrica_<name> <file> -` itself,
reading plaintext only from the child's stdout pipe into memory. Plaintext
never goes to disk or `/run`. Missing, failed or empty credentials leave
self.db locked or that user's key unloaded. Logs contain only the credential
name/id and error class; stderr is discarded.

- `self`: the `self.db` passphrase. An administrator saves it with
  `PUT …/admin/passphrase` (typing the passphrase, which is checked first).
- `user-<id>`: a user's data key, saved by that user with
  `PUT …/me/credentials` (`Keyring.saveUserKey`). At start `lyricad` takes
  every saved key and mounts those users' home workspaces, so sleep can run.
- Turning either off deletes the sealed file. The loaded key remains in
  memory until locked or the service stops. Locking also lets go of the
  user's recall vectors held in memory (docs/memory.md, "Recall by meaning").
- As a non-root service user it seals with `--user`, which needs systemd 256
  or later: with an older one, Start unlocked is off and says so. No root
  step is needed. If saving fails during setup, setup goes on and its last
  step says that the passphrase wasn't saved.

## Logging in

- `POST /api/login` checks the password, unlocks the user's key and mounts
  their home workspace. The first unlock of a user's key in a run, here or
  from a saved key, also re-reads their local endpoints in the background
  (docs/models.md, `rereadLocal`). It sets `__Host-lyrica`, a random 256-bit session ID,
  `Secure; HttpOnly; SameSite=Strict`, for 30 days. Sessions live in memory
  only; a restart logs everyone out. A session ends with its cookie, 30 days
  after the login, however much it was used, so no session outlives the
  cookie that could log it out.
- **A session ID is never reused for someone new.** Every login gets a fresh
  session and cookie, and the old session ends; a session left with no users
  (after logout, Lock or an unlink) ends at once. A copied cookie can never
  come to hold a user who logs in later.
- **One browser, one person.** A session holds a set of users that are all
  linked: users of the same person, linked with both passwords
  (`…/links`; an unknown login costs the same Argon2 as a known one).
  Everything a user owns is under `/api/u/:userId/…`, and the session must
  hold that user. Logging in as a linked user brings the session's users
  along into the new session, and switching is just using the other path;
  logging in as anyone else leaves them behind (`replaced: true`, without
  naming them). Unlinking takes the other user out of every session that
  holds both.
- `POST /api/logout` ends the session, or with `userId` removes one user from
  it. The key stays in memory, so sleep can run, unless the user turned
  "stay unlocked" off (`…/me/stay-unlocked`, in their `user.db`): then it is
  dropped as with Lock, once no other live browser session holds them. The
  same happens when a session expires, or when an unlink takes the user out.
  The response lists who stays unlocked because another session holds them.
  `Me.warning` points out saved credentials with stay-unlocked off: the key
  then comes back at every start.
- **An administrator sets a password** with `PUT …/admin/users/:targetId/password`,
  giving their own password again (401 when it is wrong). The user's data
  key comes from its recovery copy in `self.db` and goes under the new
  password, so their data stays. The user is locked as by **Lock** below,
  so every session of theirs ends, and `Me.warning` tells them who set it
  and when, until they change it in Settings → Password.
- **Lock** (`POST /api/u/:userId/lock`) at once removes the user from every
  session, stops their subagent runs, sleep and threads (which record how they
  ended, and the messages still waiting), then drops their key and unmounts
  their home. Subagents, sleep and child threads get at most five seconds
  (`LOCK_WAIT_MS`) to stop, and then the threads get as long to store their
  waiting messages. Background commands and clips stop first and once more
  after the threads, so one that a turn started meanwhile stops too. No sleep
  starts during a lock or a shutdown: one that was queued counts as missed
  and runs at the next unlock. A step that fails (a full disk) is logged and
  holds back neither the key nor the unmount. Work that hasn't stopped by then ends without the key, and
  the log names a thread whose waiting messages weren't stored. A login
  meanwhile waits for the lock to end. A login whose home is still being
  mounted when Lock comes has its home unmounted again, and then checks the
  password and mounts it once more (`keyAvailable`). Logins at the same moment
  share one mount. Event
  streams check the session with every event and every few seconds, so
  logout and Lock end them.
- Login, unlock, password changes, linking, and saving or changing the
  self.db passphrase are rate-limited per login name and per address: three failures are free, then each attempt waits twice as long as
  the last, up to 15 minutes (`429` with `Retry-After`). In Built-in mode the
  address is the last `X-Forwarded-For` entry, and behind an external proxy
  the proxy's; the other modes believe no forwarded headers on loopback, so
  neither a local process nor a tailnet peer can pick its own address.
- One attempt per login name and per address runs at a time; others get
  `429` at once, so parallel guesses get no free tries. An unknown login
  still runs Argon2 (against a dummy key), so the time taken doesn't reveal
  which names exist.
- Every POST, PUT, PATCH and DELETE needs an `Origin` whose host matches the
  `Host` header (or HTTP/2 `:authority`); user routes also need the cookie. There are no CORS headers.
- Every response carries `Content-Security-Policy: default-src 'self'`
  with inline styles allowed (the emoji picker styles its shadow root;
  scripts stay `'self'`), `frame-ancestors 'none'`, `X-Frame-Options: DENY`
  and `nosniff`. The page routes (`…/files/view`, `…/artifacts/…/view`)
  are the exceptions: their pages carry `frame-ancestors 'self'` and no
  `X-Frame-Options`, and their refusals (any status but 500 and 503)
  `default-src 'none'; frame-ancestors 'self'` with `X-Frame-Options:
  SAMEORIGIN` (`framedError`), so the viewer's frame shows why rather than
  the browser's "can't open this page".

## Threads

Each active thread is one Pi session from `openThreadSession`, with
`createLyricaExtension` and the workspace tools, through the thread's own
`openThreadView` and `CallContext`.

- A session opens on the first message and is disposed after 15 idle
  minutes. Entries are stored as turns end, so reopening loses nothing. With
  no stream open, the thread's whole record (with its event buffer) goes too,
  unless a message waits in it to be sent.
- A session holds the user's endpoints and models as they were when it
  opened. When a turn or a `/compact` starts and they have changed
  (`runtimeKey`), the session is opened again first. A changed context
  window alone needs no new session.
- A thread is held (`busy`) for one stretch at a time: a turn, from opening
  its session through the turns queued behind it, a `/compact`, a rewind or
  an image retry. `HostedThread.begin` and `end` mark each, so a Stop counts
  for the stretch it came in and no other, and `settled()` waits for any of
  them. After one that wasn't a turn, `sendWaiting` runs a `/compact` asked
  meanwhile and sends what came: messages, or answers to held requests.
- One turn runs at a time. A message the person sends during a turn waits as
  a follow-up; queued messages go together as the next turn. A marked message
  (from another thread, `[From t:…]`, or a look, `[Watching threads]`) joins
  the running turn instead: Pi takes it as a steer after the current tool
  call, or after the reply being written, and stores it as a user message
  with its mark; the stream gets `received` when it lands. When it lands
  after a tool result, the model request (not the stored entry) adds a line after
  the mark saying the message arrived mid-turn and doesn't replace the
  current task unless it says so: hours into a turn it is otherwise the
  newest user-role message and reads as the entire task. One that came
  too late for the turn goes as the next one. **Steer now** on a waiting
  follow-up (`POST threads/:id/queue/:i/steer`, `steerQueued`) moves it
  into the running turn the same way, unmarked, and it counts as the
  person's own text; with no turn running, or when the follow-up at that
  place is no longer the one its id names, it answers 409 and the queue
  stays as it is. A waiting follow-up can be **edited where it waits**
  (`PUT threads/:id/queue/:i`, `editQueued`): its new text takes its place
  in the queue, and how it goes — as the next message, or into the running
  turn through Steer now — is untouched. Each waiting follow-up is `{ id,
  text, generated? }`, its id naming it for as long as it waits, and Steer
  now and Edit both carry it: when the follow-up there is no longer the one the
  id names (it went, was steered, or an identical text took its place) the
  steer or the edit answers 409 and changes nothing. **Delete**
  (`DELETE threads/:id/queue/:itemId`, `deleteQueued`) removes only the
  named waiting follow-up, leaving all others in order. The `queue` event
  has `deleted: true`; nothing is sent or rewritten. A follow-up that left
  the queue or includes daemon-generated text (such as a Sleep opening held
  offline) answers 409 and nothing changes. Removing the last held input
  ends its model wait, unless a marked message or wake is still held.
  **Stop** aborts the turn,
  denies waiting permission requests and drops the person's queue, which its
  answer lists (`dropped`) and the `queue` event marks `deleted`; a stop
  that isn't the person's (`threads stop`, Pause, Lock)
  keeps those messages in the stored thread instead. Pressed
  before the first model request (the session opening, recall running), it
  lets no request go, and the message stays in the stored thread. A marked
  or steered message the turn didn't take, because it was stopped or failed, the
  thread closed, or no model answered, is appended to the stored thread as
  that user message, never dropped. If a turn can't start for another
  reason (no model set, say), the person's message that no model took goes back to
  the queue with the error, and goes with their next message or when the
  thread's settings change.
- Before each turn the chat model is chosen again (`prepare`,
  [models.md](models.md)): a machine that is away is passed over for the next
  model in the list, the thinking level is set, and the call is recorded. A
  connection error, or a reply cut off mid-stream, marks that endpoint down,
  and Pi's retry goes to the next model in the list. The next turn waits for
  that choice to finish.
- **No model reachable.** When every model in the chat list is away, the
  stream gets `offline` (the task and what was tried) instead of an error.
  If the turn hadn't started, nothing is stored: the message waits in the
  queue, and every 30 seconds (`offlineRetryMs`) lyricad asks the machines
  again and sends it as soon as one answers, or at once when the thread's
  settings change; in a paused or hidden project it waits on until the project
  resumes. A new message goes with it; Stop drops it. The thread isn't busy
  meanwhile (it gets `turn_end`), so it holds no update back, and `hello`
  carries `offline` for a view that opens then. Lock and
  shutdown store the message, and a wake-up (`HELD_RESUME`) has the agent
  answer it after the next login or start. If the machine
  went away mid-turn, Pi's retry is called off and the turn ends. A title
  whose models are all away is tried again after a later turn.
- `lyrica serve` logs an unhandled rejection (its class and first line) and
  keeps running, so one thread's failure never takes the others down.
- **Context and pace.** Each hosted thread has a `ContextMeter`
  (`extension/src/context.ts`), fed by the Lyrica extension from Pi's events:
  - Per request: time to first token, generation time and usage. Total
    `readTokens` sums input, cache reads and cache writes across all requests.
  - At the turn's end: the measured total from `getContextUsage()` and an
    estimate of each part, using Pi's `estimateTokens` and the prompt sections
    `assemble` made. The parts are persona (with topics, conversation
    partner and time), about, memory (WAKE, the page index, folder pages),
    pinned (the thread's pinned messages), recall, tools (definitions and guidance) and
    the conversation. They're scaled to add up to the measured total, then
    Pi's reserve and the free space fill the window.
  - After each turn `lyricad` records the pace on the call (`recordPace`) and
    sends a `context` event. `GET …/settings` returns `context`, from the open
    session or, with no breakdown, from the last call record: its last prompt
    plus its output. The record keeps the output for the whole turn, so after
    a turn with tool calls this reads a little high.
- **Context status line.** Each turn's context message carries one line of
  numbers in `<context>`, such as
  `Context 64% of 32k · 6.6k free · 38 tok/s · 2.1k tok/s prompt · 3.4M tokens used in this thread`.
  The tokens are what the thread's Tokens popover counts. The line appears
  only once the context is 60% full (`STATUS_FROM`), or from the edge of the
  first warning below when that comes earlier, and never before the
  session's first measurement (a new thread, or one whose idle session
  closed); below that the turn carries no `<context>`. The line is taken as
  the turn starts; for the count at a later moment, each sandbox command
  has it in `LYRICA_TOKENS_USED` (docs/workspace.md). Free is
  what's left before Pi's own compaction. A second line tells the agent to finish
  the step, save what matters and compact with a summary, then to compact
  now. They follow Pi's edge (100% − reserve): "compact now" 2 points before
  it, the first line 15 before that, at most 90% and 75%. From about 64k up that is
  75% and 90%; on 32k, 67.4% and 82.4%; on 8k, 70.5% and 85.5%. The `threads` tool's guidelines say once what the line means.
- **Compacting the current thread.** `threads({ action: "compact", summary })`
  takes the agent's summary. Every hosted thread but a subagent's has the
  tool, including child threads.
  - A summary too long for Pi's reserve is refused with the limit. A short one
    (under 400 characters) becomes the notes for Pi's own summary.
  - The compaction runs when the turn ends, since Pi's `compact()` would stop
    the turn that asked for it. If the turn was stopped, it doesn't run: Stop
    means stop. `session_before_compact` hands Pi the agent's summary
    as the result, and Pi cuts the old entries and keeps the recent ones.
  - The compaction is stored, and the stream gets a `compacted` event with the
    tokens before and (estimated) after and the summary. For agent-requested compaction,
    the after estimate includes the prompt and tools, the kept messages
    and the summary, each estimated, or that estimate's share of the measured total when it is
    smaller; the next request measures the real figure. The message list
    shows it as a `notice` with a `compacted` part.
  - If the final reply reaches Pi’s automatic threshold with a compaction
    already requested, it waits for the host’s end-of-turn compaction, so
    the agent's summary (or notes) wins and Stop still drops the request.
  - Pi's automatic compaction at the window's edge stays on as the safety net,
    with Pi's own summary, which keeps the goal, progress and next steps. It
    shows the same marker.
- **The person's /compact.** `POST threads/:pool/:id/compact` `{ notes? }`
  (`CompactRequest`, `CompactResponse`; `HostedThread.compact`) runs Pi's own
  compaction on the thread's chat model, with `notes` (what the summary must
  keep) as Pi's instructions. Idle, it opens the session (afresh if settings
  changed since), picks the model as a turn does (`prepare` with
  `forCompaction`, with no call record) and compacts at once,
  holding the thread and ending with `turn_end`, then sends any message that came meanwhile; while a turn
  runs it answers `{ queued: true }` and compacts when the turn ends, as it does for
  the agent's request, and Stop drops it. The agent's request wins when
  both arrive in one turn. A subagent's
  thread refuses it (`409`). A short conversation has nothing older than what
  Pi keeps, and the error line says "Nothing to compact yet". Every
  compaction, whether requested by the agent, the user or Pi at the edge, sends `compacting`
  `{ running: true }` when it starts and `{ running: false }` when it ends,
  for the conversation's Compacting marker; `hello` has `compacting: true`
  while one runs.
- `GET /api/u/:userId/thread-defaults?pool=general|private` returns the
  settings a new thread starts with, including the default mode and Web search (off in Private), without
  creating a thread. It shares the creation defaults with `POST /threads`,
  authenticates the addressed user like the other user routes, and returns
  only settings, never thread or memory text. The home composer applies its
  changes after creation.
- Changing a thread's settings reopens its session after the current turn,
  and its open views get `settings`. Workspace settings (mode and switches
  included) are read on every tool call, so they apply at once.
- A new thread starts in the user's default mode (`GET`/`PUT
  /api/u/:userId/mode`, `{ mode, bypass }`; `bypass` is the Allow bypass
  switch, which a thread's settings carry as `bypassAllowed`). Which MCP
  servers also skip their card in Bypass permissions is each server's own
  `bypass` (`PATCH /api/u/:userId/mcp-servers/:name`).
- After the first exchange, an untitled thread gets a title from the `title`
  task model, through the thread's own model runtime.
- Settings are checked when saved, and refused whole with the reason: a cloud
  model in a private or local-only thread, a private thread made not
  local-only, a child thread's or branch's local-only switch changed apart
  from its parent's (set on the top thread or project chat, it covers its
  subagents, child threads and branches, which follow at once), a subagent wider than its parent, a folder outside the allowed
  paths, a host that matches everything.
- **Branch from here** (`POST …/messages/:n/branch`) makes a child thread
  with the conversation up to message `n` (`branchThread`), and gives it
  the thread's models, local-only switch and workspace settings, which it
  can then only narrow. Its local-only switch keeps following the thread's,
  whose folder it works in.
- **Pins** (`PUT` and `DELETE …/messages/:n/pin`) pin or unpin one of the
  user's messages or the agent's replies (`400` for any other entry, `409` in a
  subagent's thread). `GET …/pins` lists the thread's pins, oldest first,
  and whether they're over the pinned budget (`shortened`). Messages carry
  `pinned`.
- **Drafts** (`GET` and `PUT …/draft`) keep the composer's unsent text,
  one per thread, in the thread's pool database (`drafts`), never in the
  browser. Empty text clears it, more than 64 KiB is `413`, and a sent
  message (`POST …/messages`) clears it when it holds the text sent or the
  `draft` the sender's box last saved; other text, written on another device
  or while the message went out, stays. A refused send keeps it. The text
  is never logged.
- **Search** (`GET …/search?q=&pool=&limit=&before=`, `daemon/src/search.ts`)
  finds the user's messages and the agent's replies holding every word of `q`
  (at least 2 characters, or one of a script without spaces), each as a word or a word's start (in Chinese,
  Japanese, Korean, Thai and other scripts without spaces, anywhere), from the
  search index recall keeps (`PoolStore.searchMessages`), through the
  owner view. It covers what the thread list shows: the pools the saved
  display turns on, hidden threads only with `showHidden`, web threads but
  no subagent's, and with Only projects or No projects only the threads
  under a project chat or only the rest; `pool` only narrows. Unlogged entries aren't indexed, so
  they are never found. Each hit carries its thread, title, message
  number, `who` (`you`, or `agent` for Lyrica's messages, including messages from
  another thread and wake-up or routine notes), the time, and the sentence that
  matched (at most 160 characters, cut around the match, without
  citations or Markdown marks) with the matches' offsets in it. 50 a
  page, newest first; `before` (a hit's `at`) pages. Nothing is logged.
- **Reactions** (`PUT` and `DELETE …/messages/:n/reactions/:emoji`, the
  emoji URL-encoded) put the user's reaction on one of their messages or an
  agent reply, or take it off, and return the message's reactions (`400` for any
  other entry or a string that isn't an emoji, `409` in a subagent's
  thread). Messages carry `reactions`, each emoji with `you` and `agent`. Agent
  reactions come from the `react` tool, which writes to the pool directly; either way
  the thread's stream gets a `reactions` event with the message's new set.
  An emoji is one pictograph, flag or keycap with its joiners, variation
  selectors and skin tones (`isEmoji` in `core/src/store/pool.ts`, shared by
  the route and the tool). The user's reactions since the last turn go into
  the next turn's message as a `<reactions>` block ("Sam reacted 🎉 to your
  message [e:…]") while the thread stays open; a reaction made after the
  hosted thread is dropped for idleness isn't told. The user's stored
  message is untouched. In a branched thread `react` takes the copy's id
  or the original's, since the copy keeps `n`.
- **Rewinding** (`POST …/messages/:n/rewind`, `RewindRequest`): `delete`
  removes message `n` and everything after it; `regenerate` removes the
  agent reply's turn from its user message and sends that message again;
  `edit` removes from the user's message `n` and sends the new text.
  `Regenerate with…` first checks the chosen model against the thread, so a
  cloud model in a local-only thread is refused before anything is removed,
  and saves it as the thread's chat model only once the rewind runs: a
  `preview` checks it without saving, so cancelling leaves the thread's
  model as it was. `seen` is the last message the view showed: when the
  thread has a newer one, sent from another device while a delete waited for
  Undo, say, the answer is `409` and nothing goes. It holds the thread's turn (`409` while one runs): the session
  closes, subagents started in the removed turns are stopped and forgotten
  (`Delegation.forgetSubagents`), the entries go (`truncateThread`), the
  Files panel's notes waiting for the next turn are dropped, and
  every view gets `rewound` (the first removed number, and the message sent
  in their place, if one is). Messages sent meanwhile wait and go after it. Not
  in a subagent's thread.
- **What removed turns did** (`daemon/src/removal.ts`). With `preview` the
  rewind changes nothing and answers a `RemovalPlan`: how many messages,
  pins and subagent threads go; the files the agent's write and edit calls made or
  changed in those turns and their subagents' (delete, restore, or keep
  because something changed them since or the thread works elsewhere now);
  uploads only the removed messages mention (sandbox only; a project chat's
  are in its `shared/uploads/`, kept while one of its threads names them at
  `/shared/uploads/`); git branches
  made by their commands or their subagents' worktrees, ticked unless they
  hold commits no other branch has; their first 20 commands, listed, not
  tracked; and the child threads they started (deleted) or only messaged
  (stopped, and rewound to before the first message they sent it), found
  from the `threads` calls' results and the project anchors
  (docs/delegation.md, Projects). The rewind itself undoes every ticked
  item not in `skip`, in its held turn before the entries go, and drops the
  change records. `RewindResponse` counts the pins, files, branches and
  threads. The store's rewind (`truncateThread`) also drops the command
  output of the removed turns' calls and the versions of the thread's
  artifacts published since the first removed message. Branches are found
  by a pattern on the agent's commands (`git checkout -b`, `switch -c`, `branch`),
  best effort. A missing message is `404`; a subagent's thread
  can't be branched (`409`).
- Forgetting a thread forgets its subagents' threads with it, deepest first,
  stopping their runs and dropping their records (`Delegation.forget`). With
  `{ children: true }` (`ForgetThread`) its child threads go too; otherwise
  they are kept as threads of their own and detached from its workspace,
  each first taking copies of the files it names or wrote there
  (`keepDaughterFiles`). `POST …/detach` does the same for one child thread of
  a living parent (`detachThread` in `routes/conversation.ts`; docs/delegation.md, Detaching).
  With `{ keepMemories: true }` no line or project page is removed (a
  project's pages become pages outside projects, docs/memory.md, Deletion), each
  forgotten thread leaves a text-free tombstone, and `GET …/threads/:pool/:threadId/tombstone`
  (`ThreadTombstone`: ID, deletion time, the memories citing it; `404` when
  none) answers where the thread was. `linkFor` gives a citation of it
  `deleted: true`.
  A universal skill the agent saved from a forgotten thread goes with the thread
  unless `keepMemories` is true; then it stays active without the thread link
  (waiting and declined drafts go). A project skill goes when its thread is
  forgotten, and a project chat's deletion removes every skill scoped to it,
  even with `keepMemories`.
  Its settings (grants, machines, allowed commands) and the Files panel's notes for it go at once from user.db.
  Its files go at once while the home is mounted (`forgetThreadFiles`,
  daemon/src/sweep.ts): the change records of what its calls did and their
  snapshots (the records go even when it isn't, and the snapshots at the next sweep), its folder under `threads/`, its lasting `/tmp`, its own `/shared/<id>/`, its Claude plan transcripts and pointers and its browser profile,
  removed on a worker thread ([Removing folders](#removing-folders)). The nightly sweep, or Sweep orphan data in Settings → Reset, takes any folder
  left behind. While the delete runs, `GET …/deleting` says which step it is on (stopping its work, its messages
  and memories, its files) for the delete dialog, and a second delete of it is refused.
- **Child threads** (`ChildThreads`, [delegation.md](delegation.md#child-threads)):
  every hosted thread gets the `threads` tool. A child is hosted like any
  thread; `ThreadHost.status` says working, waiting or idle, and
  `onTurn` keeps its record. Its summary has `child`, `status` and `unseen`
  (updates not yet seen; reading its messages sees them). Lock stops working
  children before the key goes. At unlock, a child a restart cut off
  mid-turn is idle, never resumed by itself (the turn may have done half of
  something): its thread shows "Interrupted when Lyrica restarted" as the
  error of its cut-off reply (`lyrica-interrupted`), and its parent is told
  and woken to message the ones that should go on.
- **Wake-ups** (`daemon/src/wakeups.ts`). `threads later` stores a note
  for the calling thread, in its pool, so it is as encrypted as the thread
  and survives a restart; a thread has at most 3 waiting, and wake-ups
  and routines share a cap of 24 fires per thread in a rolling day. At the
  cap, pending wake-ups wait and new ones are refused; the resume after a
  plan's usage limit fires anyway. CI and review wakes
  (`source` `forge`) have their own cap, `FORGE_WAKES_PER_DAY` (48), and
  agent cancellation leaves them. At unlock `lyricad`
  loads the due times (never the notes) into
  memory, and Lock drops them. Its 20-second tick fires what is due: the
  note becomes the thread's next turn, or joins the running one, marked
  `[Wake-up, set …]` and, when more than two minutes late, with when it
  was due. A child past the at-once limit, a queued thread or a paused
  project's thread waits. When no turn can start (no model set, say), the
  marked note is kept in the stored thread, as a routine's is. A user's message can't start with that mark
  (400). `DELETE …/threads/:pool/:threadId/wakeups/:id` removes one, and
  the `wakeups` event and the parent's card follow every change.
- **Routines** (`daemon/src/routines.ts`). The same tick reads unlocked
  users' encrypted pool schedules. A due routine sends its note with
  `[Routine, <describe>]`, or creates a thread in the same project or list,
  inheriting workspace and model privacy. It waits while paused, queued,
  its project is paused or hidden, or the at-once budget is full. A working
  last run or the daily cap skips the run and advances `next_at`; missed
  runs otherwise fire once, saying how many were due. Lock stops firing;
  schedules survive restart; last-run tracking is cleared on Lock or restart.
  Only the daemon can send the routine mark; a
  user message or edit carrying it is rejected with HTTP 400. The web API
  lists only the signed-in user's routine metadata across their own pools
  (optional title/purpose description and new-thread destination included),
  and pauses, resumes or removes a routine in its own thread; routes and
  response fields are in [contracts.md](contracts.md#delegate). Listings
  never carry notes. Stored messages expose the mark as `from.kind: "routine"`
  with the schedule and the note as its text part.
- **Projects** ([delegation.md](delegation.md#child-threads), DESIGN.md
  "Projects"). `POST threads` with `project` makes a
  project, and `PATCH` with `project: true` makes one of a top-level thread
  (no way back); either pins it. `PATCH` also sets `instructions`
  (kept on the project page apart from sleep's text), `paused`,
  `threadsModel`, `threadsThinking` and `threadsFallback` (the model,
  thinking and Fallback its new threads start with, checked as a thread's
  own settings are, so a private project can't name a cloud model; each
  null keeps inherited settings; a model pick seeds `chat`
  in every launch, including new threads made by routines),
  `watchThreads` and `checkInOnThreads` (each on unless
  turned off; looks go only while both are on, and the web UI sets them
  together as **Check on threads**; see [delegation.md](delegation.md#child-threads)), and
  `threadsStarts` (the child threads the project chat may start in one request, 1 to
  `STARTS_MAX` (32), larger clamped; null follows the default, shown as
  `projectSettings.startsDefault`). A **look** at the threads
  (`watch.ts`) is one call to the `watching` task, through
  `callWithFallback` and `completeSimple` in a model runtime built from the
  project chat's `CallContext` (so local models only for a private or
  local-only project), recorded in Recent calls on the project chat. Its
  prompt: the deployment name, the project's instructions, the project
  chat's thread lines (`projectLines`), the digest (for each thread, up to
  500 characters of what the user wrote and its reply, its latest update,
  that it stopped with an error, with up to 500 characters of that error
  as the person saw it, or that it waits for the person to approve,
  naming the first open approval and how many more wait (`waitingApproval`,
  below), from `ThreadHost.approvals`), and the
  `Told` lines of the last three looks. It asks for JSON only,
  `{"tell":[{"thread","text"}],"raise"}`. Each `tell` (at most 3; open
  threads of the project, never the project chat, and never a thread the
  look was about unless it is waiting for an approval or its update asked
  for the person (`details.status: "waiting"`), checked in code) goes through
  `ChildThreads.tellFromProject`, the project chat's `threads message`
  path, marked `[From t:<project chat>]`. A look that told no thread and
  raises nothing (or whose raise no longer holds) is not kept: it changed
  nothing, and kept it would only repeat what the threads posted.
  Otherwise the look is kept in the project chat: with no `raise`, as a
  delivered entry (`storeLook`, the
  delivery path, `details.status: "watching"`), with no turn; with a
  `raise`, as the message of one project-chat turn marked `[Watching
  threads]`. Either way the text is `In [t:<id>]: <what happened>.` lines,
  a blank line, then `Told [t:<id>]: "<line>"` lines (or `Told no
  thread.`) and, after a raise, `Raised: "<line>"`. The digest is built
  from the state at the look: a failure whose thread is working or has
  started a turn since, and a wait with no approval open, are left out (no
  call when nothing is left). Before a raise goes, the failures and waits
  it was built on are checked again; if one no longer holds, the raise
  starts no turn, and a look that told a thread keeps it as `Not raised,
  since [t:<id>] is working again: "<line>"` (or `…'s approval was
  answered`). The digest's quotes
  are never stored, but a failure's line keeps its error (`it stopped with
  an error: "<error>"`), since those are the provider's or lyricad's words,
  not the user's. Every look counts toward the run of 3 without the
  user; past it, the user's messages and updates bring no look, and a
  failure or a wait brings one that sends no `tell` (its prompt says so)
  but may raise. A look with no `raise` that answers while the user's
  turn runs in the project chat is kept after that turn ends, so the
  delivery doesn't start a turn. An answer that isn't that JSON, or no model answering,
  does nothing and is logged by error name only. Turn errors and
  permission requests reach the watcher through `HostOptions.onEvent`. `projectSettings.pageId` is the
  project page's memory ID, for the memory browser. Pausing or hiding stops its working threads; a
  message to a paused project's thread is `409`. **Start a thread** (`POST
  …/messages/:n/thread`, optional `title`) starts a thread of the project
  from message n, with its text as the task. `POST …/resolve` and
  `…/reopen` act on a project's thread; `POST
  …/suggestions/:callId/start` starts one (`index`) or all of a Suggested
  threads card's threads, each once. `GET …/overview` lists its threads, how
  many wait on the user, its total tokens and which suggestions were
  started; `models/calls?project=&pool=` its calls, filtered by both pool
  and project thread IDs. `GET …/usage` returns `ThreadUsage`: input, output and total tokens,
  optional local GPU milliseconds, model shares, and for a project chat
  thread shares (chat first, then descending tokens). The overview uses
  this same sum of retained calls, folded totals and nested subagent runs. A project's thread's
  summary has `state`, `anchor` and `needsYou`; the project chat's stream
  gets a `child` event when one of them changes. Deleting a project with its
  threads forgets its pages and their lines first.
- **Pins:** `PUT` and `DELETE …/pin` pin a thread for the user (`user.db`
  `pinned_threads`), and `ThreadSummary.pinned` says so.
- Thread lists are per interface (`web` by default), filtered by the user's
  display settings (which pools, hidden threads, the sidebar's `sort`, and
  `projects`: all, only projects, or none), pinned threads first, then
  most recently active, with child threads (Lyrica's, branches, forks,
  copies) nested under their parent. Each summary carries the user's own
  `group` and `unread` (`thread_groups` and `thread_prefs` in `user.db`,
  `core/src/prefs.ts`; never in the pool): `PATCH threads/:id` sets them,
  reading a thread's messages clears `unread`, and `…/thread-groups` lists,
  adds, renames and removes groups. Subagents aren't listed: they live in
  their parent's `delegate` cards. Memory search honours the same pool filters; `?all=1` ignores
  them in both.

## Question cards

Principles 1 and 6: a decision stays beside the work and its answer becomes
an ordinary message. Hosted `threads ask` stores the call in the encrypted
thread log and a pointer in pool step 8's `questions` table (thread, entry
number, asked time, closed time and answer only). There is one open question
per thread; `ThreadSummary.question` exposes its entry number and asked time.
`MessagePage.questions` supplies card states alongside the messages.

`POST …/threads/:pool/:id/questions/:n/answer { option }` posts the chosen
label with lyricad's `[Answer to q:<n>]` mark and starts a turn, or, while
one runs (a card answered while the agent is still writing), steers it into that turn as
the person's own message, so Stop keeps it rather than handing it back. It returns
204, 404 for a missing question or another thread's, 409 when closed, and
400, with the question still open, when no turn can start (no model is set) or for an invalid option or Run, which only `POST …/questions/:n/run`
answers: Run on a root step's or a secret's card, the secret or sudo password
as the raw body (never JSON, and overwritten with zeros once the run has it),
`?keep=<minutes>` on a root step. It starts the script as a background
command, closes the card and posts Run as the answer (docs/workspace.md,
"Secrets for one command"); `DELETE` on the same path forgets a kept
password. A Notifications row that cannot answer (a root step's or a
secret's card) reads the card in place from
`GET …/threads/:pool/:id/question/card` → `QuestionCardData`
(`{ name, args, root?, state }`), 404 when no question is open. The reader
shows an answer as a user message, without
the mark. Both the messages route and hosted `MarkedText` refuse user text
starting with `[Answer to q:`. A typed message closes the question as
`words`, keeping the text unchanged. Replacement, the person's Stop and
Resolve close it as `withdrawn`; a parent's `threads stop`, lock and
project pause keep it. Closing and clearing a project's `needs_you` happen
in one transaction, and a question opening or closing, or the person
writing, answering or resolving, moves it. While a card is open (a question,
or a permission), another thread's message to it is held without a turn
(`Delivery` `held`), and another thread can't resolve it; settings events
refresh cards, the sidebar and Notifications. A thread that only said
`needsYou` in a message posts status, not a card: the project chat's reply
reaches it as a turn and clears the flag, so the chat can say who should
put the decision to the person.
An ask in a project thread wakes its project chat through the existing
coalesced parent wake, and the parent card can answer without navigation.

## Share with and Notifications

`core/src/shares.ts`, `daemon/src/notifications.ts`; DESIGN.md "Where
things are".

- **Share with.** `POST …/threads/:pool/:threadId/share` with the recipient's
  user ID (from `GET …/people`, the other users on the server with their
  names and whether they are a linked persona) copies the conversation into
  `thread_shares` in `self.db`, the one place both users can reach, since
  each user's pools open only with their own key. The copy is the
  conversation alone (`PoolStore.exportEntries`): the user's messages, the
  agent's text and non-memory tool calls and results. Per-turn context,
  memory tool calls and results, and reasoning stay behind, and citations
  are stripped from the agent's text, so none of the sender's memory or
  its IDs travels. Each entry keeps whether it was written with Do not log
  on, and what was left out is bridged: each entry's Pi parent becomes the
  nearest one that travels, so the copy's whole conversation is in context
  when the recipient goes on with it. Files don't travel either: a `/workspace` path in the
  copy names nothing in the recipient's thread folder. The copy is what is
  stored: during a turn, a reply still being written is stored only when its
  turn ends, so it isn't in a copy sent before then. A project chat or a
  subagent's thread is refused. The share records the pool it came from and
  whether the thread was local-only. The recipient's
  `POST …/shares/:shareId/accept` with a pool creates a thread there with
  the title, imports the entries (indexed in that pool, so the agent can
  recall them there, except those written unlogged, which stay out of the
  recipient's search and sleep as they did the sender's; a share stored before entries
  carried that flag is imported wholly unlogged), and deletes the share: a private thread is added only to Private
  (409 otherwise), and a local-only thread's copy in General is local-only
  too, so text kept off the cloud stays off it. `DELETE …/shares/:shareId`
  declines and deletes it. The sender's later messages never reach the copy,
  and the sender can't withdraw a share once sent; it waits until the
  recipient acts. Only the recipient can accept or decline.
- **Notifications.** `GET …/notifications?type=&scope=&sort=&offset=&limit=`
  is one list over what waits for the user, built from where each thing
  lives: shares, question cards, permission requests in hosted threads,
  child thread updates and threads waiting on them, items from sleep (not a
  persona item, which its suggestion or approval stands for), the agent's
  waiting skills (a project draft's title names its project and offers Save
  project skill, Save universal skill and Decline; one outside a project
  offers Approve and Decline), persona suggestions, and, for administrators,
  persona changes to approve and an update that failed its probation and
  rolled back (`rollback`, for seven days after it, leading to
  Administration → Updates). Each
  item has its type, pool, time, whether it is a decision, where it leads,
  and its actions as requests the UI sends as they are. A sleep item's title is
  the full item text, not a shortened copy: the row clamps it and opens it in place; `total` counts the
  filtered items, `all` those in the scope whatever their type, `waiting` the decisions over everything (the sidebar's
  count), `types` the types present. `type=decision` keeps decisions; sorts
  are newest, oldest, type and scope; `limit` goes up to 200. The list
  follows the display: a pool switched off, or a hidden thread while Show
  hidden is off, adds nothing, not even to the count, so nothing on screen
  says hidden content exists.
  Questions have type `question`, ID `question:<pool>/<thread>/<n>`, and
  count as decisions. Their title and what the card says (the ask's own
  context, else the recommended option's label with its consequence) are
  read from the encrypted log through the thread reader. Actions answer each
  option (recommended first), each with its consequence as a tooltip; the UI links Open thread from the row's facts line. Private
  questions follow the Private filter. Questions have no bulk action.
  `POST …/threads/:pool/:threadId/seen` marks a child thread's updates seen
  without opening it. The list has no downloads, clean-up items, image
  models to review or host problems.

## Export and import of threads and projects

`daemon/src/transfer.ts`, `core/src/store/bundle.ts`.

- **Markdown.** `POST …/threads/:pool/:threadId/export/markdown` returns the
  conversation alone as Markdown (`ThreadMarkdown`) for the browser to
  save: who spoke and when, the text, one line for each tool the agent used
  (never its arguments or output), no memory lookups, citations or
  thinking.
- **The Lyrica file.** `GET …/export` says what the Export dialog shows
  (`ThreadExportInfo`). It reads no messages. It counts the memories (a
  thread's lines, a project's pages), then
  measures the artifacts and files of each thread in turn, and gives the
  event loop back between threads. While it runs, `GET …/export/counting`
  gives how many threads it measured (`ThreadExportCounting`, `done` of
  `of`); 404 otherwise. The dialog polls it. `GET …/export/lyrica?memories=&files=&children=`
  streams the file as a download: gzip-compressed JSON Lines. The first
  line is the header (`LyricaFileHeader`); then a `thread` line per thread
  with its settings, an `entry` line per entry, one `memories` line (the
  Memory export's Markdown), `artifact` and `version` lines, each folder as
  `files`, `chunk`… and `files-end` (a tar stream made in the sandbox, 256
  KiB a line), and an `end` line with the count and SHA-256 of the lines
  before it. A file whose records (everything but its folders) come to more
  than an import takes, 256 MiB, is refused before it starts (413), so none
  is saved that can't be read again. `&check=1` answers `{ ok: true }` or the
  refusal and sends no file: the dialog asks it first, since a browser shows
  a refused download without its reason. A thread with a folder of its own sends the folder, without
  clones, worktrees and `node_modules`; another sends the files it named or
  wrote. It is built in memory and never written or logged here. While
  the user's home workspace isn't mounted, `GET …/export` says so
  (`files: false`) and an export that asks for files is refused (409);
  Markdown and a file without Files still work.
- **Import.** `POST /api/u/:userId/threads/import?pool=&memories=` takes the
  file as the request's body and reads it as a stream; `GET` on the same
  path says which step a running import is on (`ThreadImporting`), 404
  otherwise. Records are held in memory (256 MiB at most, 64 MiB a line, 64
  GiB of files) until the `end` line's hash matches, then stored in one
  transaction; folders unpack inside the sandbox as they arrive and are
  removed if the import fails. The upload may take as long as it needs
  (`REQUEST_TIMEOUT_MS`: lyricad's listeners put no limit on a whole
  request); one that sends nothing for two minutes ends (400). A private file goes only to Private (409).
  One import per user at a time (409). A thread keeps its ID where free in
  both pools, else gets a new one. Where entries are numbered again (a file
  without memories), a child thread's card stays under its message. A
  project's thread exported alone goes
  back into its project when that is here, with a folder of its own when
  files came with it. A file of pages only is refused here (400).
- **A pool's memory.** `GET …/memory/export?pool=` → `MemoryExportInfo`
  counts the lines of local-only threads for the dialog.
  `GET …/memory/export/lyrica?pool=` streams a Lyrica
  file of pages only (header `kind: "memory"`, one `memories` record);
  `POST …/memory/import?pool=` takes such a file as the body, checks its
  count and hash, then imports the pages through the owner view
  (docs/memory.md, "Export and import"); a thread's or project's file is
  refused there (400).
- **What a thread carries besides its entries:** its title, steps
  and project instructions; local-only, its own folder, pinned,
  resolved; its Internet, Services, hosts, uploads, page reader, Mullvad,
  web search and images settings and its permission mode
  (Bypass comes in as Auto). The root of a file that has a parent carries
  what applies to it with its parent's limits, since the parent stays
  behind. A project also carries its watch, check-in and ask-first
  switches, command rules and checks. A child thread gets its parent's
  access here, narrowed by each stricter setting in the file. Model choices, grants, machines,
  repositories, MCP servers, wake-ups, watches, routines, questions, drafts
  and undo snapshots stay behind.
- **Local-only.** Set before the first entry is stored. A thread and all
  under it share one switch, so one local-only thread in the file makes all
  its threads local-only, and a local-only thread whose project here isn't
  comes in as a thread of its own.

## Push notifications

Principles 6, 2 and 8: decision requests reach the user with no conversation
text, through the existing daemon and no new dependency. `push.ts` diffs all
pages from `notifications()` using the saved display, selecting
`decision && type !== "sleep"`. The tick catches every type; permission
and settings events also trigger a check. Locked users send nothing;
key availability and saving a destination check existing unsent asks;
Save doesn't wait for that push, whose failure shows on the next GET.

Ordinary asks batch for 30 seconds, at least 60 seconds between automatic
attempts. `push_sent` in encrypted user.db (expand-only step 11, after project
drafts and usage totals) survives restart; cleared IDs and rows over 30 days
old are pruned. Each send rechecks DNS, pins the connection to a checked
address, times out at ten seconds and retries twice. A tailnet receiver is
reached through the deployment's `tailscaled` (The tailnet, below), with TLS
inside the tunnel. HTTPS is required,
except administrators may use HTTP on their own network, the tailnet included. Loopback,
link-local, this machine and the configured front door are refused.

`GET/PUT/DELETE …/push` reads masked settings, saves a replacement, or turns
push off. `POST …/push/test` sends `Test from Lyrica.` and returns 204 or
502 with fixed reason and receiver status. Success clears the saved failure;
logs contain only host and status. Payloads use the exported `PUSH_PHRASES`
or a count, never notification titles, questions or details. The optional
Bearer token and destination stay encrypted; an opt-in Click header uses
the saved browser origin plus `/notifications`, never a user ID. See
[contracts.md](contracts.md#push-notifications) for exact shapes and limits.
`daemon/test/push.test.ts` covers batching, privacy, restart, lock, destination
checks and the routes with fakes; the transport test uses a local receiver.

## The event stream

`GET …/threads/:pool/:threadId/events` is one SSE stream per thread. It
carries text and thinking deltas, tool calls (`tool_call` with the tool's
name as soon as the model starts writing one, from Pi's `toolcall_start`;
`tool_args` with its arguments as written so far, Pi's partial parse at
`toolcall_delta`, at most every 250 ms and once whole at `toolcall_end`,
sent only to open views and never buffered for replay, so a view that opens
mid-message gets the latest with the message so far;
`tool_start` with its arguments when it runs; `tool_end` with the first lines
of the result (6 lines or 600 characters; 60 lines or 6,000 characters for
a `read`, so its card can show the file; stored messages keep the same), and for `delegate` its subagent threads, each with the role and
model from its run's record), recall and remember markers, permission
requests and their outcome, usage, errors in plain words (a model the router
refused, an endpoint that didn't answer; `reply` when it is the error of the
reply that just ended, as that reply stores it), `offline` when no model could be
reached, the queue, `received` (the person's message that starts a turn; a marked message that
reached the turn, or was kept), the title, `settings`
when the thread's settings changed (an approved plan switching its mode),
`making` (`toolCallId`, `startedAt`, `queued?`, `progress?`) from when an image call that makes something (create, edit,
upscale, video, animate, motion, edit_video) starts and each time its model host reports progress, then `made` when it ends (a clip made in
the background keeps it: its clip job sends `making` and `made` until the clip arrives), `hello` carrying the
`making` of now so a view that opens meanwhile shows the placeholders, and turn end, then the thread's `context` after each request that goes on with tools and after each turn, and a `compacted`
marker when it compacts.
`output` carries a running command's output as it comes (`OutputEvent`:
its id `c<n>` or `j<n>`, the tool call, `job` for a background job, `at`
and `to`, the bytes of output before and after this piece, and `data`),
batched per command at most every 200 ms, each batch at most its latest
64 Ki characters (`HostedThread.output`; a gap before `at` was skipped); `jobs` says a background job started or
ended. Both go to open views only, never into the replay buffer; a view that
opens mid-run reads what is kept so far:
`GET …/threads/:pool/:threadId/outputs?call=<toolCallId>` → `{ job, output }`
(`CommandOutputText`: the command, as `CommandOutputInfo`, and its kept
output; `400` without `call`, `404` when none was kept),
`GET …/outputs/:id` the same by its id, and `GET …/jobs?q=&sort=` →
`CommandOutputInfo[]`, the thread's jobs, running and kept, `q` matching a
name, command or output (read by `readSearch`: text, a wildcard anywhere, or
`/…/` an RE2 regular expression, the last two run in SQLite through
`re2_match`; `400` with the reason when it can't be read) and
`sort` one of `newest` (the default), `oldest`,
`longest`, `name` (`400` otherwise), running jobs always first. They read the thread's pool through
its thread view (docs/workspace.md, Command output).
`GET …/threads/:pool/:threadId/memory` → `ThreadMemory | null`, what the
thread's commands use now from their cgroup (docs/workspace.md, "Memory per
thread"), `null` while they have none.
`live_call` carries the model request a turn waits on as counts and times
(the extension's `onLiveCall`, docs/models.md, Live counts), at most every
500 ms while it changes and null when it ends. It goes to the open views
only, outside the replay buffer, so its ticks never push real events out;
a busy thread's `hello` carries the latest as `liveCall`. Nothing of it is
stored or logged.
A subagent run's events (started, output, tool calls, questions, notes,
usage, finished, stopped, interrupted) go out as `delegation` to the parent
thread's stream and to the subagent's own thread's stream. What a run
delivers into the thread (a background result or question, a note, a user's
message to a subagent) goes out as `notice`, with its status and threads,
and is stored: the message list shows it as a `notice` message. A
background command's end comes the same way, with status `job`, and wakes
an idle thread once (docs/workspace.md, Background commands). A clip made in
the background (`ClipJobs`, clips.ts) comes with status `clip` and its
`video` part: the message list shows it as an agent message with the clip, and
the `notice` event carries `video`; a failed one has status `clip-failed`.
Either wakes an idle thread once; a clip Lock or a shutdown stopped wakes
nothing. While a clip is being made, the thread's `ThreadSummary.making` is
true (`ThreadHost.makingClip`), and the user's events say the list changed
when it starts and ends, so the sidebar row pulses meanwhile.

Child-thread notices use the same encrypted delivery path. Questions,
`needsYou`, a report at the child's idle turn end, and failure/didn't-start
notes wake an idle parent once (`ChildThreads`, `HostedThread.wakeChild`).
Progress updates append. A turn that ends without a report while the child
still waits on a background command, a pull request's checks or a wake-up
tells nobody; the 20-second tick's `watchWaits` sends its last message once
nothing is left to wake it, or after an hour (docs/delegation.md, "Told
when a child ends"). A job starting or ending also refreshes the parent's
card, which says what an idle child waits on. Pending wakes coalesce and wait through project
pause or hidden; they take no child slot. A woken parent's reply to the child
that woke it starts that child's turn for up to `MAX_WAKE_ROUNDS` (3) rounds,
then is only saved until the person writes in either thread. A message to an
idle child while the at-once limit is full is saved in it (`appendParent`)
and `HostedThread.wakeChild(note)` wakes it when a slot frees. Pending wake
metadata is in memory only; notices and saved messages remain in the stored
thread, and `ChildThreads.recover` wakes a parent at unlock for the notices it
hasn't answered.

## The user event stream

`GET /api/u/:userId/events` sends only
`UserEvent` (`hello` on connect, then `changed`), never text or resource
details. `UserEvents` in `daemon/src/user-events.ts` coalesces changes per
user in 250 ms windows. Successful mutations under that user's API path (except a draft save, which no list shows),
thread `turn_start`, `turn_end`, `title`, `settings`, `permission`,
`permission_end` and `child` events, and Sleep events trigger it.
Clients read current state through the existing authenticated routes; there
is no replay buffer, and reconnect always sends `hello`.
The addressed user's session and loaded key are required, checked on every
event and at the 25-second keep-alive. Logout and Lock end the stream;
closing it removes its listener.

This stream, the thread stream and `GET …/sleep/events` are all written by
`eventStream` (`daemon/src/routes/shared.ts`), which checks the login and
stops the stream's listener and timer as soon as the stream ends.

## Subagents

`lyricad` builds one `Delegation` (Delegation's default limits). Every hosted
thread under the depth limit gets the `delegate` tool
(`createDelegateExtension`), which attaches the live session, so a
background run's result reaches the session at once: appended if idle, as
a follow-up if a turn is running. With no live session it goes into the stored
thread. `GET …/threads/:pool/:threadId/subagents` lists a thread's runs and
their total tokens; each run's `title` is its thread's title without the
`<role>: ` it starts with.

**Writing to a subagent.** `POST …/messages` on a subagent's thread (what
its card's message box does)
goes to `Delegation.message` as the user's message, never to a session of its
own: it joins the subagent's work, answers its question, or continues it,
and the parent thread gets a note. Only the owner of the parent thread gets
there (the subagent's thread is in their pool), and a parent that's gone, or
a subagent that can't take the message now, is `409` with the reason. Its
stored messages carry `from`: Lyrica, or the user by their current name.
Stop in a subagent's thread denies its waiting requests and stops its work. Stop in a project chat also stops the runs it started and holds its project's looks until the user writes there again (docs/delegation.md, Watching threads). `…/roles` and `…/workflows` read and change the user's
custom roles and saved workflows (`DelegationStore`, in `user.db`).

Event IDs are `<epoch>-<n>`; each stream has its own epoch, new with every start and whenever the thread's record was dropped. A reconnect
with `Last-Event-ID` replays from a buffer of the last 500 events. If that's
impossible, the stream starts with `reset` and the client reloads messages
from `…/messages`, which pages through stored entries. A stream that opens
without a replay (a view the user comes back to, or after `reset`) while a
message is being written first gets that message so far, before `hello`: its
`message_start`, then its events with each run of text and of reasoning joined
into one delta, so the view doesn't start mid-sentence. The message so far is
held in memory only, and dropped once it is stored with its tools' results,
or when the turn ends. A `received` marked `stored` was stored between turns:
the client reloads.

## Permission prompts

Where the thread's mode asks (and for irreversible tools in any mode), the
workspace tools' `tool_call` hook (`extension/src/workspace.ts`) calls the
thread's `approve`. `lyricad` sends a `permission` event to every open view
and waits for `POST …/permissions/:requestId` with `allow`. Stop denies.
A view that opens later sees waiting requests in `hello`.

**Browser handover.** A request with `browserSite` pauses the tool for up
to `permissionMs`. A normal denial cancels it. Only the viewer can resume
through `POST …/permissions/:requestId/browser`. The route checks the
signed-in user and the owning thread on each request. The viewer holds
control while polling and for 15 seconds after its last request.
`BrowserHandover` validates each input batch and lets only one request run
at a time. Closing the driver or stopping the turn withdraws the request.
Frames and input stay out of events, logs and the model transcript.
The site may itself show entered information on the resulting page.

**Held requests.** Nobody answering within `permissionMs` (5 minutes) holds
the request (`ThreadHost.hold`): it is stored, with its thread's pool, in
`user.db` `thread_workspaces.held` (user step 25, expand only) for the thread the call runs in, sent
again with `held: true`, and the call is refused with `HELD`, so the turn
ends while the card stays, through turn ends, restarts and dropped records.
It carries `askedAt` and no `expiresAt`. A later held request in the thread
replaces it (`permission_end` with `withdrawn`); the person's Stop, Resolve
or forgetting the thread ends it (`stopped`); a parent's `threads stop`,
Lock and shutdown keep it. Answering it during an update's drain is `409`
with `{ updating: true }`. A yes stores a grant for exactly that call
(`grantKey`), which the workspace gate uses once (`takeGrant`); one that a
crash left is cleared when the user's key first comes back (`clearGrants`).
A plan's yes switches the mode instead, and sends `settings`. Either answer wakes the thread with a note
(`HostedThread.resume`), after the running turn if one runs; a subagent's
wakes its parent, which continues the subagent. A grant lasts only for the
turn that receives the answer (the parent's, for a subagent's): an answer no
model can hear yet waits with its grant in memory, and whichever turn starts
next carries it. The grant is cleared when that turn ends, used or not, and by the person's Stop, Resolve, forgetting
the thread, or a wake that can't start. A subagent that is still at work when
its parent's turn ends (a background run) keeps its grant until it ends
(`ThreadHost.lend`). So does one its parent can't continue yet, because
others of its run still work or it waits for the folders; that grant goes at
the end of the parent's next turn that leaves it unused (`endUnusedLent`). A held request keeps its
thread `waiting` (so wakes wait too) but holds no session and no update's
drain. Requests that can't wait (`browse`, and the
`models` and `download_model` cards) carry `expiresAt` and are denied when
it passes, as `timeout`.

A project's command rules are read for every `bash` call: Forbid refuses
without a card; Ask prompts in every mode; Allow skips sandbox mode prompts.
`PATCH …/threads/:pool/:threadId` accepts `commandRules` on a project chat
only, and its `projectSettings.commandRules` returns the saved list. A
project made (`POST …/threads` with `project`, `PATCH` with `project: true`,
or continue) starts with `DEFAULT_COMMAND_RULES` (docs/workspace.md, "Project
command rules"). A suspect sandbox command's request carries `suspect` and
`warning` and no `alwaysAllow`; its `allowInThread` answer stores the exact
command for the sandbox.
A plain sandbox command request in a project may carry `alwaysAllow`, the
prefix lyricad computes, only when the saved rule would let that command run
(`alwaysAllowOffer`): not when the other list, or a longer rule, still asks. An answer with `alwaysAllow: true` adds that stored
prefix as an Allow rule to the owning project and approves the call, also
when it runs in a subagent. No browser-supplied prefix is read; requests
without the stored prefix refuse this answer.

A plan from Plan mode is a request with `tool: "propose_plan"` and `args: {
plan }`. Approving it takes `mode` too (`ask`, `acceptEdits` or `auto`;
without it the answer is refused); `lyricad` switches the thread to it and
sends `settings`. Denying it or Stop keeps planning; a held plan's answer
does the same and wakes the thread with the answer.

A call on a machine adds `machine` and `cwd` (a `proxmox` call has no
`cwd`); the answer covers exactly that command, path or Proxmox action
there. The thread's first call on a machine adds `firstUse: true`; its
answer may carry `allowInThread: true`, which stores `MACHINE_USE` for that
machine, so its first call stops asking in that thread. A suspect command, or a Proxmox `stop` or `reboot`, adds `suspect:
true` and `warning`, and its answer may carry `allowInThread: true`, which
stores that exact command (or action on that VM) for the thread it runs in (a subagent's own thread for a subagent's
request); a request that is both stores both. `allowInThread` on any other request is refused.

A subagent's request (`ThreadHost.approveSubagent`, given to `Delegation` as
`approve`) is one request shown in its own thread and its parent's, with
`subagent` naming the run, thread and role. Either thread's views may answer;
the first answer wins, and both get `permission_end` (a later answer is
`404`). Stop in either thread, or the subagent being stopped, denies it
while its turn waits; past `permissionMs` it is held like any other, in the
subagent's thread, and shown in both. Notifications (and so push) list it once, as
`permission:<requestId>`, opening the parent thread when it is shown, else
the subagent's.

**What an approval is for.** `approvalSummary` (`approvals.ts`) uses the
bounded tool name and a recognised call shape, not free-form arguments.
For Bash it classifies a bounded prefix after a leading `cd`, such as
`bash: gh pr merge #7`. Unknown shapes fall back to the tool or a generic
shell command. It never quotes paths, bodies, URLs, headers or the warning
text. A permission event carries `summary` for the card, which still shows
the exact call. A project's thread lines (`projectLines`, `threads list`),
its card (`approval` on `ThreadSummary`), the watcher's look and permission
notifications use the same summary. The project chat refreshes its cards
on `child` events when a permission opens or ends. Unlogged threads' summaries
stay out of prompts, and restricted threads' summaries stay out of unrestricted
prompts.

## Uploads

`POST …/threads/:pool/:threadId/uploads?name=<file>` with the file's bytes
(up to 50 MB) saves it with `Workspace.saveUpload` into the thread's
`uploads/`, and answers with the sandbox path (`/workspace/uploads/<file>`).
The name is cleaned (no path, no control characters), with a dash for each run
of spaces, round brackets, commas and apostrophes: the message names the file by its path, which one
of those would end. An image gets a
random 12-hex-digit name with its extension; any other name already
taken gets a suffix (`notes-2.txt`) rather than overwriting.

## Files

Image tool results add an `image` part to the assistant message that made the
call: `{ type: "image", paths, model, tier? }`. The live `tool_end` event carries
the same part as `image`; neither sends base64 image bytes. `model` is the model
label and `tier` is present for create. A `pick` adds `picked: true` with an
empty `model` (docs/workspace.md, "Rejected attempts"). The image tool asks nothing.

Content refusals carry fixed `imageRefusal` metadata on stored tool markers
and live `tool_end`. When part of a batch succeeded, the marker keeps
the image part and `remaining` tells retries how many are still missing.
`GET …/image-calls/:toolCallId` returns current retry
choices and the source user message; `POST { next?: boolean }` retries the
stored image call, on its original model or the next eligible endpoint
(a model the call named counts as first in that list, and a retry runs on
the chosen model alone).
Both require the thread's user session. The shared image executor rechecks
privacy and tools, and saves a `lyrica-image-retry` custom
entry in the encrypted thread. Busy threads refuse retries; Stop cancels
them. Model lists are unchanged.

The Files panel (DESIGN, "Files and images") reaches a thread's folder and its
grants only through `Workspace.files(t)`, so every listing, read and change
runs in the thread's sandbox: no host path is ever handled by `lyricad`, and
a symlink the agent created can't point the panel outside. Types and routes are
documented in `daemon/src/api.ts`, "The Files panel".

- `GET …/threads/:pool/:threadId/files?dir=<path>` lists one folder (the
  thread's `/workspace` without `dir`), folders first, with the roots: the
  thread's folder, `/shared` if it has a root of its own, grants, and in a
  project chat the project threads' read-only member roots. Listings stop
  at 2,000 entries (`more: true`); the panel's own `.lyrica` folder is hidden.
  `sizes=1` asks for each listed folder's `contentsSize`, the sum of its regular
  file sizes, without following symlinks or counting `.lyrica`. Incomplete
  or over-budget folders omit that field without discarding sizes counted
  for other folders. A count can take up to 15 seconds; a folder with
  10,000 entries or more, or one not finished in time, keeps its count for five minutes
  (docs/workspace.md, Files panel). The panel first lists without `sizes`,
  then asks again with `sizes=1` and adds the sizes when they come.
- `GET …/files/search?root=<path>&q=<text>` finds names under a root (at
  most 200), `q` read by `readSearch`: text a name contains, a wildcard
  (`*`, `?`) the whole name fits (find's `-iname`), or `/…/` a regular
  expression (RE2, case ignored) matched in lyricad against each of the first
  100,000 names; a pattern it can't read is `400` with the reason. `GET …/files/images` lists every image in the
  thread's folder, except under `.git` and `node_modules` folders, `uploaded` when it is in `uploads/`, otherwise `made`;
  `GET …/files/videos` lists every clip (`.mp4`, `.webm`) the same way, each
  with `seconds`, its length, read by `ffprobe` inside the sandbox and kept
  beside its poster as `.lyrica/thumbs/<its path>.seconds` while it has the
  clip's modified time (moved and deleted with it); at most 100 clips are probed per
  listing, so an old folder fills in over a few listings. A clip ffprobe
  can't read is kept as unknown, and without `ffprobe` none is known.
- `POST …/files/auto-name { paths, all? }` suggests a name for each image or
  clip (any number, only in the thread's own `/workspace`) from what the
  thread's `vision` model sees (`daemon/src/auto-name.ts`). Only a name a
  machine made up is renamed (`machineName`: every word of the stem is a
  number, a camera, screenshot or app word such as `IMG`, `DSC`, `PXL`,
  `Screenshot`, `image`, a hash, a UUID or a random token, with at least one
  number, hash or token unless it is only a default word such as `image`, so
  `cover.png` stays; so does any stem with a letter outside ASCII); one a person chose
  comes back as it is with `kept` and no model is asked, unless `all` (the
  drawer's **Overwrite existing names**). A file whose call takes more than
  three minutes, a local server's queue included, comes back with `error`
  (`AUTO_NAME_TIMEOUT_MS`), so a batch always finishes. The image's thumbnail (or the image itself
  without one; a clip's poster, and a clip without one can't be named) goes through `Models.callWithFallback("vision", …)` with
  the thread's CallContext. The reply becomes a lowercase, hyphenated stem with the
  image's extension, free in its folder and among the others suggested. It
  renames nothing; the panel renames with `…/files/rename`. Up to three images
  are asked at once (`AUTO_NAME_AT_ONCE`; a local server takes them as its
  slots allow), with no thinking asked for. Neither the image
  nor the names are logged; the call is recorded as a `vision` call.
- `GET …/files/content?path=<path>[&download=1]` streams the file with its
  type: images by their bytes, text by extension, and HTML, SVG and scripts
  as `text/plain`; a name it doesn't know (a C++ header, a Makefile) is
  `text/plain` too when its first 512 bytes are UTF-8 with no NUL. Every
  answer carries `Content-Security-Policy: default-src 'none'; sandbox` and
  `nosniff`, so a served file never runs as a page. `download` makes it an
  attachment. It answers one byte range as `…/file` does (206 with
  `Content-Range`, 416 past the end), so a clip opened from Files seeks too.
- **Artifacts** (`artifactRoutes`, DESIGN.md "Artifacts"), each pool's
  through its own thread view, and only for the pools the user's display
  shows (404 otherwise):
  `GET /api/u/:userId/artifacts/:pool?thread=` lists a thread's, newest
  change first, each with its thread's title (a project chat's with its
  threads' too; 400 with no thread, 404 for one that isn't there);
  `POST …/artifacts/:pool?name=<file name>&thread=[&title=]` imports the
  body's bytes as version 1 by the user (the kind by the name: `.html`,
  `.htm`, `.svg`, `.md`, or `.jsx` and `.tsx` for a React component; 415
  for another kind or bytes with a NUL, 413 past 16 MiB, 400 with no thread, 404 for
  one that isn't there); nothing is run or sent to a model. A component is
  built into one page by core's `buildReactPage` (esbuild compiles it; it
  may import only the listed packages) and the page is kept beside the
  source, which is what `view` serves; one that doesn't build answers 400
  with esbuild's first line;
  `GET …/artifacts/:pool/:id` answers the artifact and its versions;
  `GET …/:id/view[?v=<n>]` serves a version as `…/files/view` serves a file,
  with the same headers (`viewHeaders`): HTML with the console bridge under
  `sandbox allow-scripts allow-popups`, or with nothing run when its
  thread's internet is off. A React artifact with its thread's internet
  off is served **sealed** when the request is the viewer's frame
  (`Sec-Fetch-Dest: iframe`): `SEAL_PRELUDE` (WebRTC removed from the
  window) and the console bridge first, under `sandbox allow-scripts;
  default-src 'none'; script-src 'unsafe-inline'; style-src
  'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:
  blob:; form-action 'none'; frame-ancestors 'self'`, so it runs and
  reaches nothing; the app's own `default-src 'self'` keeps the frame
  from navigating away, and `X-DNS-Prefetch-Control: off` goes with it.
  Any other request for it (a tab) gets the page with nothing run. WebRTC
  is the one way out a header doesn't close (DESIGN, Artifacts). Both
  page routes, this one and `…/files/view`, answer 403 unless the
  request's `Sec-Fetch-Site` is `same-origin`, `none` or absent
  (`fromLyrica`): a page in the viewer has an opaque origin, so a
  navigation it starts is `cross-site`, and it can't send its frame to
  another thread's page with what it holds in the address. SVG runs nothing; Markdown answers 415, since the web
  renders it from `…/:id/content[?v=][&download=1]`, the version's source
  as `text/plain` under `default-src 'none'; sandbox`;
  `POST …/:id/versions?name=` adds the body as the next version (the same
  kind, 400 otherwise); `POST …/:id/restore` with `{ version }` makes that
  version the newest again as a new one; `PATCH …/:id` with `{ title }`
  renames; `DELETE …/:id` deletes it with every version.
  The `page publish` tool reaches the same store through the thread's own view
  (`hosted.ts`), as author `lyrica`; its result becomes an `artifact` part
  of the agent's message (`artifactPart`) and rides `tool_end` on the stream.
- `GET …/files/view?path=<path>` serves an HTML, SVG or PDF file as a page
  for the web's file viewer (`file-view.ts`): HTML and SVG at most 16 MiB
  (413 beyond), a PDF of any size; 415 for any other kind, or a `.pdf` whose
  first bytes aren't `%PDF-`. HTML is
  `text/html` with a small console bridge inserted first (after any
  doctype), which posts the page's console messages and uncaught errors to
  the viewer, and the CSP `sandbox allow-scripts allow-popups; default-src
  https: data: blob: 'unsafe-inline' 'unsafe-eval'; form-action 'none';
  frame-ancestors 'self'`: the page has an opaque origin even opened on its
  own, so the session cookie (SameSite=Strict) never goes with its requests
  and Lyrica's answers (CORP same-origin, no CORS) can't be read; it may load
  https resources as a file opened in the browser could. With the thread's
  internet off (`workspace.network`, the switch the tools follow) HTML gets
  no bridge and the CSP `sandbox; default-src data: blob: 'unsafe-inline';
  form-action 'none'; frame-ancestors 'self'`: nothing runs and only what
  the page carries inline loads, so it can't send anything out by itself;
  only a link the user clicks still leaves. SVG is
  `image/svg+xml` under `default-src 'none'; sandbox`, so nothing in it runs.
  A PDF has no sandbox, since browsers refuse to show one in a sandbox, and
  only `frame-ancestors 'self'` (some versions of Chrome's viewer fail under
  `default-src 'none'`); `nosniff` keeps it a PDF. A PDF streams rather
  than being read whole, with `Accept-Ranges: bytes`, and answers one byte
  range as `…/files/content` does (206 with `Content-Range`, 416 past the
  end), so the browser's viewer can load a large one a part at a time.
  None carries `X-Frame-Options`.
- `GET …/files/thumb?path=<path>` serves a copy of an image in the thread's
  folder at most 320 px on a side (PNG, or JPEG for a JPEG), made by
  ImageMagick (`magick`, or `convert` on ImageMagick 6) inside the sandbox
  and kept under `.lyrica/thumbs` mirroring the image's path, remade when
  the image's modified time isn't the copy's (a picture moved over it can be
  older); a delete deletes the copies under its path and a
  rename moves them along. A clip (`.mp4`) has no copy made: its thumbnail
  is the poster saved with it (`ThreadImages.saveVideo`), served while the
  clip is there, and 404 when it has none. Deleting or moving an image by command takes its copy too:
  asking for that copy deletes it, and listing the thread's folder or its
  images sweeps out every copy whose image is gone (`pruneThumbs`), so the
  panel's reload after each tool call keeps them clean. Only a file named `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp`, decoded
  as that format and nothing else (so a renamed MVG or SVG fails instead of
  running), under ImageMagick's memory, area and size limits and a 20 s
  timeout. For a grant's file, or on a
  host without ImageMagick (it is in the Debian install and the NixOS sandbox
  tools), 404: the panel shows the image itself.
- `POST …/files/upload?dir&name` (the bytes), `POST …/files/folder { path }`,
  `POST …/files/rename { from, to }`, `POST …/files/copy { paths, dir }` (answers the new
  paths; each lands under its own name or a free one, `plan-2.md`, folders whole and links
  as links; a folder can't go into itself), `POST …/files/delete { paths }` change
  the thread's folder and read-write grants. A read-only grant, a root itself,
  `.lyrica`, or a path outside the thread's folders is refused with 403; a
  taken `to` or a missing file is 400 with the reason. Deleting is permanent.
  A rename then rewrites the stored mentions of the old path in every thread
  of the pool that can reach the file, reopens their sessions at their next
  turn and sends their streams `renamed` (docs/workspace.md, "Renaming keeps
  links").
- `POST …/files/zip { paths }` names each file from its chosen parent folder
  down, or from the folder that holds everything chosen when two chosen ones
  share a name. It answers `application/zip`, built in Node as it
  streams from one GNU `tar` run in the sandbox (one run for every file, not
  one per file): nothing is written to disk, and no zip tool is needed in the
  sandbox. It carries its exact `Content-Length` (each file kept to the size
  the listing found, cut or padded with zeros if it changed since) and the
  file count in `x-zip-files`, for the web's progress dialog; a request
  closed part way stops the `tar`.
- Listings, searches and images carry `madeBy`, the recorded origin of each
  file (docs/workspace.md, "Which thread wrote each file"), which is an
  estimate for command writes. A subagent's work is shown as its nearest
  thread that isn't one; a listing that isn't cut short drops the records of
  files no longer in that folder.
- What the panel adds or removes is noted in `user.db` (`panel_files`), and
  the next turn's prompt gets one line naming it ("Since your last turn, in the
  Files panel, the person added … and removed …"), then the notes are cleared.
  A rewind clears them too: they describe the folder after the removed turns.

## Changes

The changes view (docs/ux.md §6) reads a thread's checkouts with git where
its tools run (`Workspace.targetFor(t).run`, fixed argv, hooks and fsmonitor off, a symlink read as its target path), so no
host path is handled by `lyricad` and nothing is stored or logged; the texts
go to the user's browser alone. `Workspace.checkouts(t)` names them: the
thread's worktrees (a project thread's, or the ancestor's it works in), its
cloned repositories, and the writable granted folders no worktree replaces;
a folder that isn't a git repository is left out when read. The core module
is `core/src/workspace/git-changes.ts`; types and routes are documented in
`daemon/src/api.ts`, "Changes". Each read batches its git commands into
sandboxed shell runs whose output is framed by length: a checkout's changes
take two starts (resolve, collect), a commit's files one, and a batch of
files' sides shares one resolution and one read for `all` (two starts; a
commit hash or the working tree takes one), rather than one sandbox start
per git command and per file. A project
thread's summary (`ThreadSummary`
in the thread list and the project's overview) also carries `pull`, its
open pull request from the watcher's last poll (`ForgeWatcher.openPulls`,
the first when it has several), and `subagents`, how many subagents work
for it or wait on a question now (`DelegationStore.liveCounts`, one query
per pool per request); neither fetches anything. When a poll sees a
thread's open pull request change (its checks, head or draft, or it closed),
the watcher's `changed` sends the thread a `pull` event, so its changes
badge reloads, and its project chat a `child` event for its card.

- `GET …/threads/:pool/:threadId/changes` → `ThreadChanges`: per checkout,
  the branch, the base (origin's default branch, else the first of
  `origin/main`, `origin/master`, `main`, `master` that exists), the commits
  since their merge base (newest first, at most 100), whether the working
  tree differs from the last commit, and every file changed since the base
  with its line counts, untracked files counted as added (at most 200), and
  a clone's open pull request as the forge watcher last saw it
  (`ForgeWatcher.openPull`: number, head commit, head branch, base commit,
  the forge page's URL, each check and its result). When the checkout has an open
  pull request and isn't on its head branch (a clone on `main` while the
  work is in a worktree, or pushed and left), the head is what is read: the
  local branch, else `origin/<branch>`, else the head commit, whichever the
  clone has first; its commits and files against its base, with nothing
  uncommitted — the pull request's changes, not the clone's empty state.
  Once the head is merged into the base (the merge base is the head
  itself), the merge base with the pull request's own base commit is used
  instead, so a merged pull request still reads as its changes. 409 while the
  thread's folders can't be reached.
- `GET …/changes/commit?repo=&hash=` → `CommitChanges`, one commit's files
  (`hash` `working` for the uncommitted ones). `GET
  …/changes/file?repo=&path=&old=&commit=` → `FileSides`, both sides as
  text: the merge base's and the working tree's (`all`), the last commit's
  and the working tree's (`working`), or the commit's parent's and its own.
  A binary side, or one over 512 KB, is said and not sent. `GET
  …/changes/files?repo=&commit=&files=<JSON list of {path, oldPath?}>` →
  `FileSidesList` (`{ sides }`), the sides of 1 to 100 files in the list's
  order, read together in one run after the shared resolution for `all`
  (`fileSidesMany`); `fileSides` is one file through it. `repo` must be one
  of the thread's checkouts (404 otherwise), and a path with `..`, over 100
  files or a bad hash is refused.

## Speech

Dictation and Read aloud (see [models.md](models.md) Speech). Types are in
`daemon/src/api.ts`; the work is in `daemon/src/speech.ts`.

- `POST …/threads/:pool/:threadId/transcribe?language=` with an `audio/wav`
  body (16 kHz mono, at most 10 minutes, 413 beyond, 415 for another type)
  answers `Transcription { text, seconds, model }`. `POST
  /api/u/:userId/transcribe?pool=` does the same on the welcome page, with
  the user's defaults for a new thread and without creating one. The clip is held in memory only.
- `GET …/threads/:pool/:threadId/messages/:n/speech` reads an agent message aloud. lyricad reads it from the store (the client sends a
  number, never text), reads each thread mentioned in the message as its current title
  (`titlesIn`), drops code blocks, tables, images, links' URLs and
  markdown, splits it into sentences (pieces of at most 400 characters), and
  asks for one piece at a time while the one before plays, each in the
  voice for its language (Han characters mean Mandarin). The first sentence
  goes alone, so the voice starts soon; after it a piece is the sentences of
  one paragraph in one language, up to 300 characters of English or 100 of
  Mandarin (`piece`), since Kokoro sounds flat on short lines and starts its
  intonation afresh with each request. It streams raw PCM
  (`audio/pcm;rate=24000;encoding=s16le;channels=1`). `messages/live/speech`
  follows the message being written (`HostedThread.following()`) to its
  end. A sentence that ends in an English mark is read once more text or a
  tool call follows it, since "1." may be a list's number and "2." the start
  of "2.5". If no message is being written (for instance, generation finished
  just as the button was pressed), it reads the last agent message. Closing the connection, Logout or Lock stops it and cancels the
  model's work. One call record per reading, with the seconds of audio.
- **Tone notes** (`extension/src/tone.ts`). While the thread's Read aloud
  model takes a tone (`speak.instruct`, `Models.speaksWithTone`), the system
  prompt asks the agent to open a paragraph whose feeling changes with
  `<tone>gently amused</tone>`. Every request in an agent thread streams
  through a hand-written scanner that lifts those tags out, whatever the
  model (the ask is set per turn, and the model may change within one) (a note of up
  to 80 characters; a longer one stays as written, one left half-written
  at the end is dropped), so no event, stored entry or later context holds
  one; the notes are kept only while the model takes a tone. A subagent's
  or sleep's thread is never asked and never scanned. The notes, each with
  the offset in the reply's text blocks where its paragraph starts, are
  stored apart in the pool's `tones` table when the reply is recorded;
  `following()` hands the live reply's notes to `messages/live/speech`.
  Read aloud gives each piece its paragraph's note, or the last one before
  it, as `instruct` ("Speak naturally, gently amused, at an even pace.");
  a reply without notes reads in the model's calm default.
- Refusals come before any audio, as JSON: `NoModel` and
  `CloudModelForbidden` are 400, `Offline` (every model set is down) is
  502; a message not from the agent is 400, a missing one 404.
- `ThreadSettings.speech` (and `GET /api/u/:userId/speech?pool=` before a
  thread exists) says whether each task can be used now, or why not, for
  the mic's and Read aloud's state. Dictation and Read aloud are thread
  tasks (`THREAD_TASKS`), chosen with `ThreadSettingsChange.models` like the
  others; a thread's own Dictation pick may be a cloud model, and without
  one Dictation uses the Private column's. A thread Lyrica starts from
  another doesn't inherit its Dictation pick.
  `Presets.readAloudLive` (changed with `PresetsChange.readAloudLive`, off
  by default) is Read aloud while agent writes; `Speech.readAloudLive`
  carries it so the web knows whether to offer `messages/live/speech`.
- **Fallback.** `ThreadSettings.fallback` is the thread's switch (null
  follows `Presets.fallback`, on by default) and `fallbackOn` what applies;
  `ThreadSettingsChange.fallback` changes it. Off, only the first model in
  each of the thread's lists answers ([models.md](models.md#choosing-a-model)):
  a message to a thread whose model is away waits, as under **No model
  reachable**. A branch or subagent starts with its parent's.
  Each pool's `SleepPoolSettings.fallback` (`PATCH …/sleep/:pool`,
  `sleep.fallback.<pool>` in `user.db`) does the same for that pool's sleep phases.
- `ThreadSettings.answered` skips speech calls, so the context meter reads
  the chat call. With no open session the meter reads that call's record:
  the last request's whole prompt, since its output counts every call of the
  turn. `ContextInfo.compactions` counts the thread's stored compaction
  entries; an open session counts them on the conversation's branch.

## Memory browser and settings

The memory browser goes through `openOwnerView`, opened and closed per
request. `GET …/memory/projects` returns project and page metadata from
shown pools. Names in page summaries are rendered for display. A query
adds matching line snippets using local word search. Browsing leaves
empty projects unwritten and does not change the agent's project index.

Individual memories are sent in stored form, with mention tokens, plus a map of
users, so the UI renders current names and edits keep the tokens. It covers
one scope at a time (a pool, or a project), search by meaning and words,
lines edited and added one at a time, each line's history and restore,
the four deletion levels, the lines and pages a thread's markers show, and
export and import (Markdown held in memory and sent to
the browser, never written to disk or logged). The settings API covers profiles (with accent and monogram),
display settings (in `user.db`), passwords, endpoints, model hosts (pair,
pair again, addresses, status, pause, resume, restart, update to the daemon's
running release (409 when it runs none), management,
downloads, the image library), the text library, hub tokens (last four
characters only), the Models page overview (`GET …/models/page`, endpoints
with live status, at most 3 seconds each, none asked again while it was seen
down in the last 30 seconds, and a cloud endpoint whose provider takes a real
probe asked at most every 90 seconds), offerings, Clean up and the models notice, the presets and columns with the default
preset and thinking level, recent calls, network
defaults, machines, Git accounts (`…/git-accounts`, with what each can see
at `…/git-accounts/:name/repositories?q=`; docs/workspace.md), and for
administrators users, allowed paths, shared
endpoints, the sleep time (`sleep.time` in `self.db`'s `settings`) and persona
proposals.

**Skills** (DESIGN.md, "Skills") live in each pool's database and are
reached through that pool's `openThreadView`, one per request, only for the
pools the display shows (another pool is 404). A skill is universal or belongs
to one project chat; `GET …/skills` → `Skills` returns the active and waiting
skills, waiting ones first by name and project, `declined` with the save_skill
calls of declined drafts (which aren't listed), `projectTitle` on a project
row, and `caution` on the first waiting draft of a local-only thread (what saving it does,
`skillCaution`; its notification says it too). `POST …/skills` (`SkillChange`, `pool` defaulting to General) adds the
person's own universal skill, active at once, → `SkillInfo`, 400 with the reason
when it doesn't fit `SKILL_LIMITS`. `POST …/skills/:pool/:name/approve`
(`SkillApprove`) with `scope` `"project"` or `"universal"` saves the agent's
waiting draft; a draft from a project thread requires a scope, otherwise the
scope is absent and it is universal. It and `…/decline` (`SkillDecline`) take
`call`, the shown draft's own, and answer 409 and change nothing when the agent
has replaced that draft since; the web and the notification's actions send it. `…/decline` and `DELETE …/skills/:pool/:name`
(every version in every scope) answer the new `Skills`. `POST …/skills/export`
(the shown pools' active skills, project ones carrying their project) and
`POST …/skills/import/check` (`SkillsImport` → `SkillsImportCheck`, the project
skills whose project chat isn't in the pool they would go to) and
`…/skills/import` (through the owner view; a project skill whose project chat
isn't in that pool is skipped) move them as Markdown held in memory, never
written to disk.

GET `…/admin/status` also returns `modelFacts`, without changing its existing
facts: all retained `model_calls` in the authenticated administrator's own
shown pools, filtered to the inclusive window asked for (`?from=&to=`, by
default the last 24 hours, never further back than 31 days: `factsWindow`) and grouped by offering
ID (`model-facts.ts`), plus `calls`: each record's time, offering ID, task,
output tokens, speed and fallback mark, newest first, for Status's charts,
with no thread, note or text. No preview limit is applied. Retention keeps
the last 31 days (at most 20,000 records per user); folded totals have no timestamps or pace and
are not used. `POST …/admin/status/reset` (`AdminStatusReset`) stores the
administrator's reset time in their settings (`stats_since`); while it falls
inside the window, the window starts there. It deletes no call records, so
thread usage, speeds and history are unchanged. All recorded tasks count once per row. Median generation and
prompt speeds use available `pace.tokPerSec` and `pace.promptTokPerSec` values
with their sample counts, absent without samples; output tokens add up paced
rows; a speech model's `audioSeconds` adds up its calls' recorded seconds of
audio, heard or spoken (never the audio or its text). Titles and project-chat looks are timed (`timedReply`) like turns. Recorded fallbacks count nonempty fallback markers, not errors or
retries. Hidden pools and other users never enter the aggregate; the Hidden
thread filter does not filter call metadata, as in Call history. No schema or
model request is added; the page re-reads Status every minute while in view.

GET `…/admin/memory-use` (`memory-use.ts`, `?days=7|30`) sums the recall
counts the administrator's own shown pools keep (docs/memory.md, "Recall
counts") per hour and per line or page, for Status's
Memory use card. It opens the owner view and gives a page's title or a line's
first words for each of the top ten; no other user's memory, and no hidden
pool, enters it.

**Persona proposals** come from one user's conversation or dream, so they
may carry that user's details. They start as drafts in that user's `user.db`
(`PersonaProposals.propose`, which takes the thread's own view, so whose a
proposal is comes from the store, never from the caller), which only they
can read: `…/proposals` lists, edits, drops and sends them on. Sending puts
one in `self.db` for the administrators (`…/admin/proposals`), marked with
who sent it and whether they edited it. A proposal from an administrator's
own General conversation or dream goes there at once; one from Private, an
administrator's too, stays a draft with `private: true` until its user sends
it on, and its notification has the Private scope (left out when the display
hides Private). Each keeps the file's revision it was
drafted against: if the file has changed since, approving it needs
`overwrite`, so newer changes aren't undone unseen.

## The embedder

Vectors for recall by meaning (docs/memory.md, "Recall by meaning") are
made in the background by `Embedder` (`daemon/src/embedder.ts`) on the
20-second tick: for each unlocked user and each pool, it resolves the
pool's Embeddings model (`models.indexModel(userId, pool)`, which a query
searching the pool is embedded with too (`queryVectors`),
a private pool's context being local-only), drains up to 8 batches of
`EMBED_BATCH` (32) indexed items without a vector from it (stopping early
when caught up or after 2 seconds for that pool), embeds each batch in one
call through `models.embed` with `only` set to that model, and stores them with
`putVectors`, which also drops any other model's rows. The batch goes to
that model alone, with no fallback: a local model's batch can hold a
local-only thread's words, which a cloud model later in the list must
never get, and one index holds one model's vectors, so an answer from a
fallback would replace the whole index during a short outage. The model
counts even while its machine is marked down or its host couldn't run it a
moment ago, and a pass that can't reach
it stores nothing and rests. To move the index to another model, change
the Embeddings list. Pausing the model's endpoint, or an endpoint that has
gone stale, moves it to the next model in the list too. An item
deleted or rewritten while the model worked gets no vector (each row carries
the index text it was read with), and the next pass embeds its new text. An item
with no spoken words (a tool result) is marked skipped without a call, and
so is one the model refuses individually. After a batch refusal the
embedder retries individual items, up to four at once. After endpoint
selection and before each cloud request or retry, it rechecks the text
and eligibility. Changed or newly restricted items stay pending. The cloud boundary holds
in the background as in a turn: when the general pool's model is on a cloud
endpoint (`indexModel(…).local` is false), the entries of the
user's local-only threads (`models.localOnlyThreads`), the lines citing
them and every line of a local-only project are left out of `unembedded` until the list resolves to a local model. A pool with nothing
to do, no model, or a model that can't be reached rests a minute. Nothing
is recorded as a call and only counts are logged.

## Sleep

`lyricad` builds one `Sleep` ([sleep.md](sleep.md)) and runs it three ways:

- **At night.** Each pool sleeps at its own time (`sleep.time.<pool>` in
  `user.db`, else `sleep.time`, default 04:00; `Lyricad.poolSleepTime`) in
  its user's own time zone (`Profile.timeZone`, else the server's)
  (`Lyricad.sleepNight`); runs queue, so only one goes at a time across
  users and pools. A pool still queued when a drain or a memory wipe begins
  waits for it to end (`undrained`). A pool in manual mode is left out; a
  user without a key, or a pool with nothing new, is skipped with the reason.
  A sleep time that passed while the machine was suspended counts when it
  wakes ([sleep.md](sleep.md), "Items, `lyricad` and logs").
  At `sleep.time` in the server's zone, by the same rule, it prunes gone models nothing names (`Models.prune`,
  [models.md](models.md)), and sweeps each mounted user's home workspace
  ([workspace.md](workspace.md), "The nightly sweep").
- **`/sleep`.** `POST …/sleep/:pool`, or the text `/sleep` sent to a thread
  (which sleeps the thread's pool and starts no turn). With the pool in manual mode it
  answers `confirm` unless confirmed. It never creates a thread. Whatever would stop the run at once
  (no key, every sleep model's machine down, nothing new) is a `409` in
  plain words, and the skip is recorded. Each phase's machine is asked
  first, so a sleep list falls back past one that is off.
- **The Sleep section.** `GET …/sleep` gives each pool's settings
  (`pools`: mode, time and fallback, from `sleep.mode.<pool>`,
  `sleep.time.<pool>` and `sleep.fallback.<pool>` in `user.db`), set with
  `PATCH …/sleep/:pool` (a time
  equal to `sleep.time` is cleared, so the pool follows the server's again),
  the server's time, open items and recent runs of both pools.
  `GET …/sleep/:pool/runs/:runId` gives one run: the lines Tidy added or changed,
  the pages it made or changed, questions, the dream,
  WAKE and items. `POST …/sleep/:pool/items/:itemId/chat` starts a web thread
  (a thread of the project, for a question from a project's Tidy)
  from an item and has the agent speak first. Retrying returns the same
  thread; if it has no assistant message with text and is idle, it retries
  the opening. A stored unanswered hidden opening is answered without
  appending another user entry. After the agent's reply it sends nothing. `409` means the linked thread is
  gone. Opening a thread never re-sends the opening. `DELETE` dismisses one.
  `PUT …/sleep/:pool/focus` sets or clears the pool's line for tonight's dream
  (in the overview as `focus`). A run's detail carries `undo` on the pool's
  newest run that can be undone, with `blocked` saying why not when it can't;
  `POST …/sleep/:pool/runs/:runId/undo` undoes it and returns the detail, and
  answers `409` in the store's words, or while sleep runs for that user.
  `GET …/sleep/events` streams `queued`, `started`, `phase`, `finished` and `thread`.
  The runs of one user go one at a time, and different users sleep side by
  side: a pool asked to sleep behind its user's other pool is in the
  overview's `waiting` until its run begins, and a
  `POST …/sleep/:pool` for a pool already waiting or sleeping answers
  `started` and adds no run.

Lock and shutdown stop a running sleep before the key goes; the run is
recorded as partial and resumes next time. A run queued behind it is
skipped as `no-key` and caught up at the next unlock.

Once an hour, `lyricad` forgets sleep's phase threads older than 36 hours in
every pool whose key is here (`Sleep.prune`), logging only how many went,
and reads again each model list not read for a day (`Models.rereadDaily`,
[models.md](models.md)).

## Settings backup

`daemon/src/backup.ts`, `core/src/backup.ts`. A settings file is a Lyrica file
(above) whose first line says `kind: "settings"` and `scope`: `user` for a
user's own settings (`/api/u/:userId/settings/…`), `server` for the
server's (`/api/u/:userId/admin/settings/…`, administrators).

- **What it holds** is named table by table and key by key in
  `USER_PARTS` and `SERVER_PARTS` (core), with each secret column marked: a
  table or key that isn't listed never leaves. The daemon adds what isn't a
  database row: the profile, active skills (universal and project ones, each
  project skill carrying its project chat; on import one is kept only when
  that project chat is in the target pool) and Codex's `auth.json` for a
  user; the deployment name, the persona files and Web access's name and DNS settings
  for the server. State that is one server's own (an endpoint's
  `down_since`, a machine's state) is cleared, the default mode Bypass
  travels as Auto, and an MCP server's Allow bypass never travels.
- **`GET …/export`** → `SettingsExportInfo`, the parts that hold anything.
  **`POST …/export`** (`SettingsExport`) answers with the whole file. With
  `secrets` (the default) it needs a passphrase of at least 12 characters:
  the first line stays in the clear (the parts, counts of endpoints and
  hosts, the Argon2id salt and parameters, never a name or an address) and
  everything else is one line sealed with AES-256-GCM, bound to the first
  line. Without `secrets`, every secret column, row and key is left out
  and the records are plain lines. The last line is the count and SHA-256
  of the lines before it, as in a thread's file.
- **`POST …/import`** (`SettingsImport`: the file as base64, the
  passphrase, the parts to take) checks the last line, the kind, the
  version, whose file it is and the seal before anything is saved, and
  answers 400 with a sentence otherwise. Rows are saved in one
  transaction per database: a row here with the same ID, or else the same
  name, is replaced and nothing is deleted. Where the file's endpoint,
  model or preset is one this server has under another ID, the file's ID
  becomes this server's throughout the file, so a Tasks list still points
  at the model, also when Endpoints and hosts isn't imported. A model
  whose endpoint is in the file, isn't imported and isn't here is left out
  of the lists, stars and settings that name it and counted in `skipped`;
  a list with no other model stays as it is here. A secret the file doesn't carry keeps its value here, and a
  Claude plan's sign-in is never in a file nor changed by one. An
  endpoint that would change to or from the Claude Console API is refused;
  rename the conflicting endpoint here before importing. An endpoint or
  preset renamed here, whose old name another one now has, is refused too:
  the sentence says which name to change. A machine or Git
  account that is new here and has no key in the file is
  left out and counted in `skipped`.
- **The server's identity** (`host_identity`) is in a sealed server file and
  is written only when the import says `identity: true`; model hosts then
  answer without pairing again. A server's first export that takes it
  makes it if no host was ever paired.
- **Web access** comes in only while its mode is off, and never changes the
  mode. Web search's Mullvad configuration is applied as the page's own
  save does.
- The file and the passphrase are held in memory only, and neither is
  logged. It is packed and unpacked on libuv's threadpool (`zlib.gzip`,
  `zlib.gunzip`), never on `lyricad`'s one thread: a file at the limits
  (24 MiB packed, 96 MiB unpacked) takes about 0.13 s to unpack. One import per user, and one of the server's, runs at a time
  (409), and none while an update drains.

## Wiping memory

`POST …/admin/wipe` with `WipeRequest { password, understood: true, keepSkills? }`
(administrators; the administrator's own password, checked on the login
limiter like **Change password…**; without `understood` it is `400`)
deletes every user's threads and memories in both pools (DESIGN.md,
"Wiping memory"). `lyricad.wipeMemory()`:

- From the start of the call until it returns, new turns are refused
  (`409 Lyrica is wiping memory`, as `refuseWhileDraining` does for an
  update), child-thread wakes, wake-ups, routines and forge checks wait, and a
  sleep that comes due runs afterwards; a second wipe meanwhile is `409`.
- While anything runs (`busy()`: a turn, a subagent run, a sleep run), it
  sends each a stop, wipes nothing and answers
  `WipeResult { wiped: false, busy }`, each item its kind, the user's display
  name and the pool, never a thread title. `GET …/admin/wipe` lists what still
  runs; the page asks again once it lists nothing.
- Otherwise it stops each unlocked user's scheduled turns, child threads,
  subagents, sleep and hosted threads, then `wipePools` (core/wipe.ts) deletes
  every user's `general.db` and `private.db` with their WAL files, every
  `thread_shares` row and every persona suggestion sent to administrators,
  and marks every user in self.db's settings (`wipe.pending` for user.db,
  `wipe.home` for the home workspace). For each unlocked user it then
  finishes at once: `finishWipe` deletes the user.db rows in
  `WIPED_USER_TABLES` with `secure_delete` on (which stays on for that
  shared `user.db` handle until Lock), and while the home is mounted
  `wipeHome` (sweep.ts) removes every thread folder (run worktrees forgotten
  by git first, branches kept), the Claude plan's transcripts, pointers
  and `tmp` (its sign-in stays), lasting `/tmp`,
  browser profile (cookies, logins, downloads), snapshot and pool Nix store
  (`emptyHome`, on a worker thread: [Removing folders](#removing-folders)). Whether
  or not every file went, the user's wake-ups, routines and forge checks load again. When some files
  couldn't go, the result has `filesLeft` and the page says so. Whatever is
  left finishes at the user's next unlock, in `keyAvailable`, before
  scheduled turns load; the home part then runs the nightly sweep, so
  threads made since keep their folders. Nobody is logged out, and it logs
  only the number of users.
- With `keepSkills`, `wipePools` renames each pool (and its WAL files) to
  `<pool>.keep.db` instead of deleting it, and `finishWipe` first calls
  `Memory.carrySkills`, which copies its active universal skills into the fresh
  pool (`SkillLibrary.restore`) and deletes the set-aside files; project skills
  go with their projects. A pool and its WAL files are set aside together. If they can't be read, a count-free line
  is logged, the files wait for the next unlock and the rest of the wipe
  still finishes. A wipe without it deletes set-aside files too.
- `lyrica admin wipe` does the first half from a terminal while lyricad is
  stopped (it refuses while it runs): the self.db passphrase, an
  administrator's login and password, and typing `wipe`. Each user finishes
  at their next unlock.
- `POST …/me/wipe` (any user, their own password, the same `WipeRequest`;
  `GET` the same path for what of theirs still runs) is
  `wipeMemory(userId)`: the same steps scoped to that user. Only their busy
  work is stopped, `wipePools(keyring, users, userId)` deletes only their
  pools, the `thread_shares` rows they sent or were sent and the persona
  suggestions they sent, and marks only them. New turns are still refused
  for everyone while the call runs.

## Removing folders

A thread's folder can hold installed packages or a Nix store: hundreds of
thousands of files. `removeTrees` (core/src/remove-tree.ts) removes folder
trees on a worker thread, so `lyricad`'s one thread keeps answering
requests. Neither `rmSync` nor `fs/promises` `rm` can do that: on Node
22.23, 100,000 small files held the event loop for 0.7 s with either one,
and for 4 ms with the worker. A symlink is
removed, never followed, and a missing path is no error. Read-only folders
(Go's module cache, a Nix store) get their owner's permissions back first.
It goes on past what it can't remove, then rejects with `NotRemoved`, whose
message has a count and the error codes and no path. Everything that removes a thread's or a user's folders uses
it: forgetting a thread (`forgetThreadFiles`), the nightly sweep, a
memory wipe (`emptyHome`), deleting a user (`removeUserFiles`), a failed
import's folder, a thread's lasting `/tmp` and a locked user's tmpfs
folder. Installed packages, download caches and Nix garbage are removed
in a sandbox, a process of their own ([workspace.md](workspace.md),
"Dependencies").

## Deleting a user

`POST …/admin/users/:targetId/delete` with `DeleteUserRequest { password,
understood: true }` (administrators; the administrator's own password,
checked on the login limiter like **Change password…**; without
`understood` it is `400`) deletes another user and everything they own
(DESIGN.md, "Deleting a user"). `lyricad.deleteUser()`:

- `Users.checkDelete` refuses (`403`) anyone but an administrator, and an
  administrator deleting themself, before the password is checked. Since the
  one deleting is another administrator, one always remains. During a wipe it
  is `409`.
- While any of the user's work runs (`busy()` for them), it sends each a stop,
  deletes nothing and answers `DeleteUserResult { deleted: false, busy }`,
  each item its kind, display name and pool, never a thread title. `GET` the
  same path lists what still runs; the page asks again once it lists nothing.
  Nothing is drained: other users carry on.
- Otherwise it locks the user (`lockUser`: every session of theirs ends,
  scheduled turns, child threads, subagents, sleep and hosted threads stop,
  the key is dropped and the home unmounted), or only ends their sessions if
  they were locked. Then `Users.deleteUser` runs one self.db transaction
  with `secure_delete` on: their `users` row (wrapped key and recovery copy),
  `user_links`, `thread_shares` they sent or were sent, `persona_proposals`
  they sent (`sent_by` `user:<id>`), `password_set_by` on rows of users whose
  password they set (cleared, `password_set_at` kept), `workspace_paths`, `redirect_pending` (and any redirect only
  they still needed), `shared_refs`, `shared_refs_indexed`, `host_pins`, and their id in
  the `wipe.pending` and `wipe.home` marks; it adds them to
  `delete.pending`. Their folder is unreadable from here, since no copy of
  the key is left. `Keyring.dropSavedKey` removes a saved key, and
  `finishDeletes` removes `users/<id>/` (pools, user.db, `home.crypt`) on a
  worker thread ([Removing folders](#removing-folders)) and clears the mark. A folder that couldn't go (a busy mount, a crash) is
  removed at the next unlock, before saved keys load. It logs one line
  without the user's name.
- Threads they shared that another user already accepted are that user's
  own copies and stay. Persona revisions they approved stay. A mention of
  them in another user's memory renders as "a former user" (they/them for
  pronoun tokens), never as their ID, so prompts and the memory browser
  name no one.
- What a lock keeps for the user's return goes: sleep waiting on a plan's
  reset or holding skips to record (`Sleep.forget`), and the scheduled
  sleep's marks for them. A sleep run asked for a user who no longer
  exists does nothing and records nothing.
- `lyrica admin user remove <login>` does the same from a terminal while
  lyricad is stopped (it refuses while it runs): the self.db passphrase, an
  administrator's login and password, and typing the login.

## Logs

One line per request: method, route pattern (never the path, which holds
IDs), status and time. Failures log the error's class and first line. Sleep
logs the pool, the status or skip reason and the time taken. Message, memory
and file text never reach the log.

<a id="her-name"></a>

## Deployment name

The persona's name is one setting per deployment, `self.name` in `self.db` `settings`
(default Lyrica), set on the setup page or by `lyrica admin init`, and by
administrators with `GET`/`PUT …/admin/name` (`{ name }`, 1 to 40
characters on one line, trimmed). `PersonaStore.read()` puts it in
REGISTER.md's `Name:` line (the stored file is unchanged); the subagent
preamble and the `ask_parent` label ("Ask <name>") take it, and so does the deployment's
model-host identity when it is first made. A copy in `<runtime>/name`
(`0600`) lets `GET /api/state` say it while locked. Nothing already written is
rewritten.

## The tailnet

The deployment joins the tailnet as a distinct device: `lyrica-tailscaled.service` runs
`tailscaled` in userspace networking as the `lyrica` user, with
`--no-logs-no-support` (no client logs uploaded to Tailscale), with its state in
`/var/lib/lyrica-tailscale` (`--state` and `--statedir`: the serve
certificate lives there too, and tailscaled derives that directory from
`--state` only when its folder is called `tailscale`) and its socket at
`/run/lyrica-tailscale/tailscaled.sock`. `daemon/src/tailnet.ts` drives it
with the `tailscale` CLI (passing that socket with `--socket` on every call), run by `lyricad`
directly, never in a sandbox and never as a model tool. Every command comes
from one table: `status --json --peers=false`, `login --auth-key=file:…
[--login-server=…]`, `up`, `down`, `logout`, `set --hostname=…`, `serve --bg
--https=443 http://127.0.0.1:<serve port>`, `serve reset`. Never funnel, SSH,
routes, exit nodes or `--reset`. Administrators only; one change at a time.

The daemon's calls to the tailnet go through that `tailscaled` too. It listens for an
HTTP proxy on `127.0.0.1:1056` (`--outbound-http-proxy-listen`), and
`core/src/models/tailnet.ts` sends a destination there by `CONNECT` when it is
in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`, or a name under the deployment's tailnet
MagicDNS suffix (read from `status` every five minutes, and every three
seconds at start and while `tailscaled` connects, keeping the last one known), or
any other name whose DNS records all point into those ranges (a public
`git.example.net` with a 100.x record; looked up once a minute per name,
and tunnelled to its first address). That
covers model host pairing and calls (TLS and the pin inside the tunnel) and
any endpoint fetch: the global `fetch` hands a tailnet destination to
undici's own fetch with the proxy's dispatcher, and leaves everything else
to Node's fetch (a newer undici's dispatcher under Node's fetch loses an
HTTP/2 answer's content encoding). Anything else is dialled directly, and
so is a tailnet destination when nothing listens on the port.

Mullvad's tunnel is a child of lyricad: wireproxy, started while
Administration holds a WireGuard configuration, with SOCKS5 on a free
loopback port. Threads with the Mullvad switch on reach the internet only
through it, and `lyrica serve` opens SearXNG's way out on `127.0.0.1:1058`
beside it; both ports are kept from every sandbox
([workspace.md](workspace.md#mullvad)).

- `GET …/admin/tailnet` → `Tailnet`, read from the deployment's `tailscaled` each time:
  `connected`, `disconnected`, `notJoined`, or `notInstalled` (no binary, or
  that `tailscaled` isn't running; `reason` says which), with its tailnet,
  address, DNS name, hostname and version.
- `PUT …/admin/tailnet` (`TailnetJoin`) joins with an auth key: it is
  written to a `0600` file in the runtime, passed as `--auth-key=file:`, and
  deleted when `login` returns, whatever the outcome; it is never in
  arguments, logs, the database or a response, and CLI errors have any
  `tskey-…` hidden. `set --hostname` follows only when a hostname is given
  and differs, so preferences already set survive a second join. Already on
  a tailnet: `409` unless `leave`, which logs out first.
- `POST …/tailnet/disconnect` (`down`), `POST …/tailnet/connect` (`up`),
  `DELETE …/tailnet` (`logout`, after turning the Tailnet web mode off: to
  Direct if its listener is still open, else off; beside Built-in, only
  Tailnet goes off).
- Disconnect, leave and a join that leaves are `409` when they come through
  the deployment's tailnet address (the serve port, or with Built-in Caddy a
  browser Caddy saw at 127.0.0.1, which is how the deployment's `tailscaled`
  hands them on), since they would cut that request
  off; over the LAN or on the machine they work.
- The deployment's outbound traffic to tailnet peers still goes through the host's
  network; the host's own Tailscale, if any, is never touched.
- Userspace networking has no interface, so this machine's addresses never
  include the daemon's tailnet address. For that address, `tailscaled`
  forwards every inbound TCP connection, on any port it doesn't serve itself, to the same port on
  this machine's loopback. So `http://<tailnet address or name>:7340` and `:7342`
  reach lyricad's two plain listeners from any peer, and `https://` on those
  ports fails, since the listeners don't speak TLS: lyricad treats them as
  the wrong door (Starting and unlocking, above) and sends the browser to
  `https://<tailnet DNS name>/` once the Tailnet web mode is on, and believes
  those connections' forwarded headers only on the listener whose proxy is
  in front (Starting and unlocking). Nothing else
  on loopback is meant to be reached that way; a service an operator adds
  on loopback is reachable from the deployment's tailnet too. A Tailscale ACL that allows
  only port 443 to this machine closes the path for everything else.
- `POST /hooks/forge/:account` answers on the serve port only (anywhere else
  it is 404), so it arrives through the deployment's tailnet address. It is a nudge, not a
  trusted read: `lyricad` checks the forge's HMAC signature
  (`X-Forgejo-Signature` or `X-Gitea-Signature`) against that Git account's
  one `webhook_secret`, reads only the repository's full name from the body,
  and at once polls that account's watched pull requests (DESIGN.md, "CI
  wakes"). A missing or wrong signature is 401; no body text is kept. Each
  Git account has its own secret, and the webhook is offered only for a
  Forgejo or Gitea account whose host resolves to a private address.

## Web access

How Lyrica is reached from other machines, set by an administrator
(`…/admin/web-access`, with `/status` and `/snippet`). Code:
`daemon/src/web/`. The mode, name and built-in settings live in `self.db`
under `web.access`, so the DNS credentials are encrypted with the rest of it;
Caddy's saved config also holds them, unencrypted, in its own `0700` state
directory (see the Built-in mode below).
Secret credentials are never sent back by the API (only whether they're set)
and never logged; a Caddy error that quotes one has it replaced with
`[hidden]`. Changes run one at a time.

Direct and the external proxy's HTTPS listener speak HTTP/2 with HTTP/1.1
fallback, so multiple tabs' streams can share one connection (principle 8).
Its receive windows are 4 MiB a stream and 16 MiB a connection, not
HTTP/2's 64 KiB, so an upload isn't held to 64 KiB a round trip.
Plain-HTTP listeners stay HTTP/1.1.

- **Only this machine** (`off`): only `127.0.0.1` and the Unix socket. While
  the deployment is joined to a tailnet, its peers still reach those ports
  at the tailnet address through userspace forwarding (The tailnet, above), where
  nobody can log in: it is a wrong door, and no forwarded header is believed.
- **Direct**, the initial mode: `lyricad` itself serves HTTPS on port
  7340 on every LAN and Tailscale address of this machine, with one
  certificate it makes naming them all (P-256, ten years), whose fingerprint
  and PEM the panel shows. Anyone may connect, and the client's own address
  is its address (no `X-Forwarded-For`). HTTPS on the Tailscale addresses too,
  since the login cookie is `Secure`; those are the host's own tailscaled's
  interfaces, never the deployment's userspace one (The tailnet, above),
  so only the Tailnet mode serves HTTPS on that tailnet. Its settings are written to
  `web-external.json` at the first start without `self.db` when that file
  doesn't exist, so a host that already had web access keeps it; with no
  `web.access` in `self.db`, that file is the setting. It follows the
  machine's addresses, checked at start and every ten seconds: a start
  before the network is up listens as soon as an address comes, and with no
  address it changes nothing. The certificate stays while it names every
  address; otherwise a new one is made and its fingerprint logged. The bridges
  of this machine's own containers and VMs (`docker0`, `virbr0` and the like)
  are left out. It stays on until an
  administrator turns it off or another mode replaces it.
- **Tailnet**: `tailscale serve --bg --https=443` on the deployment's `tailscaled`
  proxies `https://<tailnet DNS name>` to the serve port. Turning it on
  requires an active tailnet connection, MagicDNS on and the tailnet DNS
  name among the tailnet's certificate
  domains (each named when missing); it then fetches
  `https://<dns name>/api/state` from this machine. That check comes in
  through `tailscale serve` before the mode is saved, so while a change is
  applied and checked the plain listeners believe the new mode's proxy and
  names as well as the saved ones' (the `web-front` files keep only what is
  saved). If that answers, the
  previous listener closes; if this machine can't check it (it need not be on
  the deployment's tailnet), the mode is saved anyway and Direct, if on, stays on beside
  it, so nobody is locked out; turning Tailnet on again once it answers closes
  Direct. The status fetches the name again, and once it answers records
  `certificates` as issued, so the panel stops saying the certificate isn't
  there yet. When the deployment's tailnet name or address changes,
  `lyricad` runs `serve` for the new one (or reloads Caddy, with Tailnet
  beside Built-in) and saves it, within five minutes and right after a join.
  Off, or any other mode but Built-in with Tailnet beside it,
  runs `serve reset`, once the new mode is up. tailscaled keeps the serve configuration, so the unlock page
  is there after a restart. The origin check on the serve port accepts the
  browser's host from `X-Forwarded-Host` and the mode's own name and address,
  so a `tailscale serve` that rewrites `Host` to the loopback target still
  logs in.
- **Built-in Caddy.** The administrator picks the name, the Tailscale and/or
  LAN addresses to serve on (detected from the host's interfaces), the DNS
  provider and its credentials, an optional ACME email, and Let's Encrypt
  staging for testing. `lyricad` writes Caddy's whole JSON config through its
  admin socket (`POST /load`): HTTPS for the name on those addresses (no
  port 80), a DNS-01 certificate through the provider, and `reverse_proxy` to
  `127.0.0.1:<port>`. Caddy also listens on `127.0.0.1:443` (never a
  wildcard): userspace `tailscaled` hands 443 on the tailnet address to that
  port, since `tailscale serve` doesn't hold it in this mode, so a name
  whose DNS record points at the tailnet address reaches Caddy. Those requests reach
  `lyricad` with `127.0.0.1` as the client address, so every tailnet peer
  coming that way shares one per-address rate limit (the per-login one is
  unchanged). If something else holds `127.0.0.1:443`, the change is
  refused and says so. The status's DNS record says `tailnet: "forwarded"`
  for the tailnet address. Caddy speaks HTTP/1.1 and HTTP/2 only
  (`protocols: ["h1", "h2"]`), with no HTTP/3 listener on UDP and no
  `Alt-Svc`. Its QUIC sized packets on the loopback leg (up to about 1450
  bytes), which userspace `tailscaled` split into fragments for the
  tailnet's 1280-byte MTU; on a relayed (DERP) path that drops packets, the
  browser's HTTP/3 connection to that name stalled, reloads included, while
  the other name kept working. Caddy saves it (`--resume`), so it keeps serving while
  `lyricad` is locked; after unlock, `lyricad` loads it again only if Caddy's
  differs.
- **Tailnet beside Built-in.** With **Tailnet name** on (`tailnet: true` in
  the change; on by default when switching from Tailnet, and left out it
  stays as it was), Caddy serves the deployment's ts.net name too, on the
  same listeners, so both names share 443 on the tailnet address. Its route goes
  to the serve port, as `tailscale serve`'s does in the Tailnet mode, and
  its certificate is the tailnet's, read from the deployment's `tailscaled` with `tailscale
  cert --cert-file=- --key-file=-` and loaded into Caddy's config
  (`load_pem`, with the name under `skip_certificates` so Caddy never asks
  ACME for it). The key goes only to Caddy, whose saved config holds it as
  it holds the DNS token. The same checks as the Tailnet mode apply; no
  certificate from the deployment's `tailscaled` refuses the change. Once
  Caddy has both names, `serve reset` frees 443 on the tailnet address for it.
  After unlock and every 12 hours `lyricad` asks that `tailscaled` for the
  certificate again, which renews it itself, and reloads Caddy if it
  changed. If none comes (the tailnet isn't up yet), Caddy keeps the site it
  has, or serves its own name alone if it has none, and `lyricad` asks again
  after a minute, then twice as long each time, up to an hour. Rolled back to a
  release from before this, `lyricad` reloads Caddy without the ts.net
  name, and with `tailscale serve` already reset that name stops answering
  until **Tailnet name** is turned off and on again. Caddy's name is checked
  as usual; the ts.net name isn't waited for, and the status says once it
  answers. Leaving the tailnet, also for another one, turns it off and
  reloads Caddy with only its own name.
  Caddy's units run it with `GODEBUG=multipathtcp=0`: it listens with plain
  TCP, not Multipath TCP, which Go turns on by default and which the Linux
  kernel bug CVE-2026-98432 was shown to reach for remote root. A patched
  kernel is the fix; the setting only keeps the shown path closed.
- **A new name never locks the administrator out.** While the name changes,
  Caddy serves the old and the new name together. `lyricad` waits up to 90
  seconds for a certificate for the new name that verifies (with staging, any
  certificate for the name), then drops the old one. If none comes (no DNS
  record yet, a token for the wrong zone), the old config goes back, nothing
  is saved, and the reason comes back with Caddy's TLS error.
- Caddy's TLS errors never reach the journal (a DNS plugin can quote its
  token in one): they go to `/run/lyrica-caddy/tls.log`, readable only by the
  `lyrica-caddy` group. The status shows the newest one since the last change,
  with credentials hidden; whether Caddy answers, has a site at all (it has
  none if its saved config had to be set aside at start), and runs the
  expected config; and the certificate's issuer and expiry, read by
  connecting to the name on the first address it serves on, which it names
  with it; and where the name's DNS record points, as this machine's resolver
  answers, with whether that is one of those addresses. A name pointing at
  another device is why a healthy certificate line and a browser's TLS alert
  are both true; since this machine's resolver needn't answer as a browser's
  does (split DNS, a proxy in front), the record is shown as a fact, not a
  verdict.
- **Providers** are one table, `daemon/src/web/providers.ts`: Cloudflare,
  Porkbun, Namecheap, Route 53, DigitalOcean, Hetzner, deSEC and Duck DNS,
  each with its pinned plugin, credential fields and how to make a token
  limited to one zone. Adding one is a row there and running `install.sh`
  again.
- **A proxy elsewhere** (`external`). `lyricad` opens an extra listener on one of this
  machine's Tailscale or LAN addresses and a port. Only the listed proxy
  addresses may connect, and only their `X-Forwarded-For` is believed. On an
  address on Tailscale's own interface it is plain HTTP, since Tailscale
  encrypts (an address in `100.64.0.0/10` on another interface doesn't
  count); elsewhere it is HTTPS with a certificate `lyricad` makes for the
  address only (P-256, ten years), whose fingerprint and PEM the panel shows
  for the proxy to pin. It is made again only when the address changes, so a
  new name keeps the pin. `/snippet` is the proxy's Caddyfile site, with a
  reminder to get its certificate by DNS-01.
- The extra listener's settings (Direct's addresses and port, or the
  external proxy's address, port, proxies and own port) and its TLS key are
  kept in `<runtime>/web-external.json`, mode `0600`, not in `self.db`:
  `lyricad` opens the listener at start, before unlock (and before setup),
  and there it answers only state, unlock (or setup) and the web UI's files,
  like every other listener. A new listener opens before the old one closes,
  and the old one gives its open requests five seconds to finish, so the
  request that asked for the change gets its answer; if the new one can't
  open, the old one stays. An address that can't be opened yet is tried again
  every ten seconds, and each reason is logged once.
- Which plain listeners have their proxy in front (`builtin`, `tailnet`,
  `both` or `none`) is kept in `<runtime>/web-front`, and that proxy's names in
  `<runtime>/web-front-names`, both mode `0600`, for the listeners before
  unlock (Starting and unlocking).
- **Sandboxes never reach the front door.** `Workspace` reads it at every
  sandbox start (`frontDoor`): the front port (443, or the external proxy's
  own port) and Direct's port on this machine's addresses, on every address
  the name has resolved to (in Tailnet, the Tailscale address reported by the deployment's
  `tailscaled` at the switch, standing for its MagicDNS name, which this
  machine's resolver needn't know; with Tailnet beside Built-in, both 443 on
  that address and Caddy's port on its name), and on the external proxy's addresses; and the external proxy
  listener's port on every address. If the name has never resolved, the
  sandbox gets no network for that run
  ([workspace.md](workspace.md#network-access-from-tools)).

## Terminal clients

`lyrica chat` and `lyrica mem` (bin/chat.ts, bin/mem.ts, bin/client.ts) are
clients of a running lyricad over a Unix socket: `--socket`, else
`LYRICA_SOCKET`, else `/run/lyrica-clients/lyricad.sock` when this account
may use it, else `<runtime>/lyricad.sock`.

- **Who reaches the prompt:** root and `lyrica` (the `lyrica` wrapper runs
  root's call as `lyrica`), and accounts the operator adds to the
  `lyrica-clients` group, which install.sh and the NixOS module make empty.
  `/run/lyrica-clients` is `2750 lyrica:lyrica-clients` (a tmpfiles rule),
  so the socket in it takes that group. The wrapper runs anyone else's
  `chat` and `mem` as themselves, not through sudo.
- **Who you are:** the Lyrica login and password, at a hidden prompt, through
  `POST /api/login` with its rate limits. The machine account is never mapped
  to a Lyrica user. The session cookie lives in the process only; a clean exit
  logs out. A locked or setting-up lyricad gets a one-line answer.
- **Nothing on disk.** No session, history or cache file. readline's history
  stays in the process. `mem edit` is a line editor prefilled with the text,
  with mention tokens as `{Name}` and saved back as tokens (a name two
  users share stays a token), so no `$EDITOR`
  and no temp file. `mem export` prints Markdown to standard output.
- **`lyrica chat [--private] [<thread id>]`** lists the user's recent `cli`
  threads in the pool, or makes one with `interface: "cli"`. It streams the
  thread's events: text as it comes, reasoning as one line, a line per tool
  call and per failed one, recall as a count. Permission cards and question
  cards are answered at the prompt; Ctrl-C stops the turn (`POST …/stop`),
  a second one leaves, and a lost connection ends it with a message.
  A message that can't start a reply (no model answers, an unknown context
  window, a plan at its usage limit) gets one line saying why. `/sleep` sleeps
  the pool, asks first where sleep is manual, and starts no turn;
  Ctrl-D or `/exit` leaves. Terminal control characters are stripped from
  everything printed.
- **`lyrica mem`** maps to the memory browser's routes: `search`, `show`,
  `history`, `edit`, `restore`, `delete` (y/N),
  `forget <words>` (lists the line and page matches, the user picks
  all, none or numbers, confirms once, then `POST …/memory/:pool/forget`
  per pool) and `export`.

## Deployment

`daemon/deploy/install.sh`, run as root on Debian or Ubuntu from a clean git
checkout outside `/opt/lyrica`, installs or upgrades everything. Running it
again installs that checkout's commit as a release, the way an update does
("Updates" below). `daemon/deploy/uninstall.sh` takes it all off again
([Uninstall](guides/server-administration.md#uninstall)); it stops the installed
units one by one and removes nothing while `lyricad` still runs. On NixOS, the expected deployment
platform, the flake's module does the same ("On NixOS" below).

Both lyricad units set `LimitCORE=0`, so a crash leaves no core dump of
unlocked keys and decrypted memory on disk. Swap is the operator's to
encrypt.

- It installs the packages (bubblewrap, gocryptfs, FUSE, passt, nftables,
  openssl, rsync, ImageMagick, ffmpeg (with ffprobe, so the agent can check clips),
  shellcheck (for checking bash calls), gh and, where packaged, tea, and for the updater build-essential, python3, git,
  openssh-client and jq, and for the sandbox's Rust and native builds rustc, cargo,
  rustfmt, rust-clippy, cmake, clang, libclang-dev (whose libclang.so is in
  `/usr/lib/llvm-<version>/lib`, where `LIBCLANG_PATH` in `sandbox.ts` points
  bindgen) and pkg-config, python3-venv for clones' Python dependencies, and
  the sandbox's Python baseline for scraping and data work: python3-bs4,
  python3-lxml, python3-requests, python3-html5lib and python3-yaml, and
  everyday tools the sandbox would otherwise lack: ripgrep, file, bc, xxd,
  bsdextrautils for hexdump, zip, tree, fd-find (linked as `fd` in the tool
  prefix), sqlite3, yq, poppler-utils for pdftotext, wget, lsof, strace and
  pandoc, fonts-noto-cjk so rendered output shows Chinese, Japanese and
  Korean, and for the `pdf` skill qpdf, tesseract-ocr, ocrmypdf,
  python3-pil, python3-reportlab, python3-pandas and python3-numpy;
  pdfplumber, pdfminer.six and pypdfium2, which Debian doesn't package,
  and pypdf, whose Debian 12 version is too old, go into
  `/opt/lyrica/tools/lib/python` from wheels pinned by hash, and Tesseract's large language files (tessdata 4.1.0:
  English, Simplified and Traditional Chinese, orientation; pinned by
  hash) into `/opt/lyrica/tools/share/tessdata`, with Debian's configs and
  pdf.ttf linked beside them), and the `tailscale` package from Tailscale's apt
  repository when its binaries are missing (then disabling the host's own
  `tailscaled.service` the package enables, unless it was enabled before, so
  a host keeps its own as it was), checks for Node.js 24.15 or later, or 22.22.2
  or later on 22 (re2, which runs search patterns, declares those; the web UI
  build needs 22.12, Vite 8), makes the sandbox tool prefix `/opt/lyrica/tools`
  (root-owned; every sandbox mounts it read-only with its `bin` first on
  the PATH, `TOOLS_PREFIX` in `core/src/workspace/sandbox.ts`, so programs
  installed only for the sandbox never go into the host's `/usr` or `/usr/local`),
  runs `tools/install-browsers.sh` for the web and preview engines.
  `tools/camoucat/install.sh` verifies the Linux archive for amd64 or
  arm64 and installs a versioned directory with its own production npm
  dependencies. It switches `/opt/lyrica/tools/lib/camoucat` only after
  installation succeeds. The application's `npm prune --omit=dev`
  leaves this directory alone. The installer also installs IBM Plex
  and Playwright's headless Chromium there (the version
  `web/package.json` pins, with the libraries it needs, in
  `/opt/lyrica/tools/lib/chromium`, linked as
  `/opt/lyrica/tools/bin/chromium-headless-shell`, so sandboxed tools can take
  screenshots; reinstalled only when that version changes), Codex there
  with `npm install -g --prefix` (the Claude plan runs the Agent SDK's own
  Claude Code from lyricad's `node_modules`, docs/models.md) and the official
  Nix binary tarball in `/opt/lyrica/tools/lib/nix` (pinned with its
  sha256; docs/workspace.md, "Nix"), and creates
  three system users:
  `lyrica` runs `lyricad`, `lyrica-caddy` runs Caddy, `lyrica-build` builds
  releases and runs their smoke tests with no access to deployment data. The `lyrica-caddy`
  group shares Caddy's admin socket (mode `0660`) and TLS log; lyricad's unit
  joins it (`SupplementaryGroups`), and nobody else can use them. It also
  makes the empty `lyrica-clients` group and installs
  `/etc/tmpfiles.d/lyrica-clients.conf` for the terminal clients' socket
  folder ("Terminal clients" above). An allowed
  path that overlaps `/run/lyrica-caddy` or `/run/lyrica-clients` is refused, since sandboxes run with
  lyricad's groups.
- It builds the checkout's commit into `/opt/lyrica/releases/<commit>` as
  `lyrica-build` (`npm_build` in `common.sh`: `npm ci`, the native addons one
  at a time, the web build, `npm prune --omit=dev`), in
  `/opt/lyrica/build/install`, which goes when the script ends, however it
  ends. It first checks for 2.5 GB of free space. It writes
  its `RELEASE.json` (`commit`, `builtAt`, `version`, `node`, `schema`, `minReader`), makes it
  read-only and owned by root, and points `/opt/lyrica/current` at it, with
  a drain, a stop and a snapshot first when lyricad was running another
  release. `node` is the ABI number of the Node.js it was built with: its
  native addons load on that major version only, so after a move to another
  one, running the script again builds the same commit again. The switch comes after every download and build, and a script
  that stops after it stopped lyricad starts it again.
- It installs the updater (`/usr/local/sbin/lyrica-update`,
  `lyrica-snapshot`, `lyrica-restore`, `lyrica-rollback`, and
  `/usr/local/lib/lyrica-update/common.sh`), its units, GitHub's pinned
  host key (`/etc/lyrica/known_hosts`) and the bare repository
  `/opt/lyrica/repo.git`. Its remote (`repo_url` in `common.sh`, as in
  `host/install.sh`): `LYRICA_REPO` as given, otherwise the repository over
  HTTPS when `git ls-remote` answers with no credentials, otherwise SSH with
  a deploy key (`/etc/lyrica/deploy-key`, made the first time). When the
  remote is SSH and the key is new or the remote just moved there, it prints
  the `.pub` to add as a read-only deploy key, after "The repository didn't
  answer over HTTPS without credentials" unless `LYRICA_REPO` chose it. A
  rerun sets the remote again, so an install moves to HTTPS, or back to SSH
  when the repository went private.
- It puts `lyrica` in `/usr/local/bin`: the CLI, run as the `lyrica` user
  (through `runuser` from root, `sudo` from anyone else) with
  `LYRICA_HOME=/var/lib/lyrica`, so `lyrica admin …` works from any shell.
  It runs `/opt/lyrica/current`.
- It builds Caddy (`/usr/local/bin/lyrica-caddy`) with `xcaddy`, from pinned
  versions, in a clean environment (`env -i`, `GOENV=off`, `GOPROXY` and
  `GOSUMDB` set): Go from `proxy.golang.org`, checked against the sha256 in
  the script; xcaddy, Caddy and every plugin in the provider table at their
  pinned versions, checked by Go against `sum.golang.org`. It rebuilds only
  when a pin changes. With the same Go and environment it builds
  `/usr/local/bin/wireproxy` (`WIREPROXY_VERSION`, the version NixOS 26.05
  has) for Mullvad, again only when a pin changes; lyricad starts it only
  once Mullvad is set up ([workspace.md](workspace.md#mullvad)).
- It sets `net.ipv4.ip_nonlocal_bind=1` (in `/etc/sysctl.d`), so Caddy binds
  its addresses even before they're up: Tailscale at boot, a DHCP change.
- It asks first whether to run SearXNG for the web search tool (`LYRICA_SEARXNG=yes`
  or `no` answers ahead; no terminal means no; already set up means yes).
  With a yes and Docker on the PATH (it never installs Docker), it writes
  `/etc/lyrica/searxng/settings.yml` once from `daemon/deploy/searxng-settings.yml`,
  pulls the pinned `searxng/searxng` image, installs and starts
  `lyrica-searxng.service` (Docker on the host's network, listening on
  `127.0.0.1:8888` only, so it reaches lyricad's SearXNG way out on
  `127.0.0.1:1058`, the outgoing proxy its settings name; settings written
  before that get the proxy added under `outgoing:` unless they already
  name proxies of their own) and
  writes `http://127.0.0.1:8888` to `searxng-address` in the daemon's state folder.
  On unlock, lyricad stores that as the SearXNG address while none is set,
  once per address (`adoptLocalSearxng`). The updater's stale-units check
  leaves this unit out, since not every install has it
  ([guides/searxng.md](guides/searxng.md)).
- When ZIM files are in `LYRICA_ZIM_DIR` (`/var/lib/lyrica-kiwix` unless
  set), it installs Debian's `kiwix-tools`, `/usr/local/sbin/lyrica-kiwix-start`
  and `lyrica-kiwix.service` (kiwix-serve on `127.0.0.1:8889`, no search
  bar, serving a library the start script builds with `kiwix-manage` from
  every `.zim` in the folder it can open, so a file still downloading under
  its final name is skipped with a journal line rather than stopping the
  service; `/etc/lyrica/kiwix.env` holds the folder and port), writes
  `http://127.0.0.1:8889` to `kiwix-address` in the daemon's state folder, which
  lyricad adopts as the Kiwix address the same way (`adoptLocalKiwix`), and
  waits for its catalog. When the files are gone on a later run it removes
  the unit and the address file. The stale-units check leaves this unit
  out too ([guides/wikipedia.md](guides/wikipedia.md)).
- It installs `lyricad.service`, `lyrica-tailscaled.service` and
  `lyrica-caddy.service` and starts them. Without `self.db` it ends by
  printing the setup page's addresses, the certificate's fingerprint and the
  code (`lyrica admin setup-code`).
- **The deployment's `tailscaled` unit** runs `/usr/sbin/tailscaled
  --no-logs-no-support --tun=userspace-networking` with its own state, cache and runtime
  directories, `--port=0` and `--outbound-http-proxy-listen=127.0.0.1:1056`, as `lyrica`, hardened fully
  (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, no
  capabilities). lyricad's unit is ordered after it.
- **lyricad's unit** runs `/opt/lyrica/current/bin/lyrica serve` as
  `lyrica`; a crash loop (3 starts in 2 minutes) starts
  `lyrica-rollback.service` (`OnFailure`), which acts only on probation. It has `StateDirectory`
  for the runtime and the sealed credentials directory; lyricad decrypts
  saved credentials itself into memory. Hardening: `NoNewPrivileges` breaks the setuid
  `fusermount3`, so homes never mount, and so does every option that makes
  systemd set it for a non-root service, because they install seccomp filters
  (listed in the unit; `ProtectHostname` is one of them). `RestrictNamespaces`
  and `PrivateUsers` also break bubblewrap and pasta. The unit keeps only
  `PrivateTmp` and `TemporaryFileSystem`; `ProtectControlGroups` would make
  the cgroups below read-only.
- **Memory per thread.** `Delegate=memory` hands lyricad its unit's cgroup
  with the memory controller, and `DelegateSubgroup=daemon` starts lyricad
  in its `daemon` subgroup. systemd before 254 (Debian 12) ignores
  `DelegateSubgroup=`: lyricad then starts in the unit's own cgroup and
  moves its processes into `daemon` itself at start. lyricad puts every sandbox in
  `sandboxes/<thread>` beside it, each under a `memory.high`
  (docs/workspace.md, "Memory per thread"). systemd still stops the whole
  subtree with the unit. When lyricad isn't in a delegated cgroup (an older
  unit, or `lyrica serve` started by hand), it logs that at start and
  refuses threads' commands with an error that says to re-run `install.sh`
  or rebuild NixOS. After an update on Debian, Updates lists
  `lyricad.service` as stale until `install.sh` runs.
- **Threads' lasting `/tmp`.** `TemporaryFileSystem=` gives lyricad a tmpfs
  at `/var/lib/lyrica/thread-tmp` (`THREAD_TMP`, made by `StateDirectory=` so
  the mount point exists), at most a quarter of the
  memory, that only lyricad's namespace sees. Each thread's `/tmp` is a
  folder in it (docs/workspace.md, "The home workspace and uploads"), so it
  is as fast as memory and is gone when lyricad stops. lyricad empties a
  user's part when the user locks. When the folder is not a tmpfs (an older
  unit, or `lyrica serve` started by hand), lyricad logs that at start and
  refuses threads' commands with an error that says to re-run `install.sh`
  or rebuild NixOS. Nothing falls back to the disk. After an update on
  Debian, Updates lists `lyricad.service` as stale until `install.sh` runs;
  on NixOS the module comes with `nixos-rebuild`, not with Update…. Memory
  can go to swap, so [encrypt swap](guides/install-debian.md#verify-the-sandbox).
- **Deploy check:** `grep NoNewPrivs /proc/$(systemctl show -p MainPID --value lyricad)/status`
  must show `0`.
- **Caddy's unit** runs `caddy run --resume`, starting from
  `/etc/lyrica/caddy.json`, which only puts the admin API on its Unix socket.
  It is never on `localhost:2019`: a thread with "Local services (localhost)" on
  reaches loopback ports, and the admin API could replace the site with a
  fake login page. Caddy needs none of what lyricad's sandboxes need, so its
  unit is fully hardened. Before it starts, a saved config that no longer
  loads (`caddy validate`) is moved aside, so Caddy still comes up with its
  admin socket and `lyricad` can apply the setup again. Its saved config,
  which holds the DNS token, stays in its own state directory (`0700`).

### Updates

Releases, the updater and rollback ([DESIGN.md](../DESIGN.md#updates-and-self-editing)).
The updater is bash run as root, outside lyricad, and logs commits, tags,
check names and counts, never text.

- **Kept state.** `/var/lib/lyrica-update` (root's, readable): `state.json`
  (the updater's state, busy work while draining, the newest update note,
  `latest` (main's head at each fetch: commit, commit time and title, a
  merge commit's title as `#<number> <pull request title>`),
  `lastRollback`, an update's `steps` (each state it went through, with
  when it started and ended, the failed one marked) and after a failed
  fetch, build or smoke test that output's last 40 lines as `output`
  (build and check output only, never deployment data; a check or an asked-for rollback drops
  both; an automatic rollback keeps them with probation failed), and `unitsStale` when installed Debian units differ, which install.sh clears when it installs the units), `releases.json` (kept releases, `current`, `previous`,
  the snapshots, and the highest `min_reader` any release has written),
  `notes/<commit>.txt` (the tag message; its first line is the release's summary in the Updates list, so write it as one). Snapshots are in `/var/lib/lyrica-snapshots`
  (root's, `0700`). Neither is ever granted to a thread.
- **Versions.** No file in the repository holds a version number. A release
  gets its version from git (`release_version` in `updater/common.sh`,
  `releaseVersion` in `daemon/src/build.ts`):
  - A tag `update/<name>` gives the version `<name>`, for example `2026-11-08`.
  - The latest merge (the label `main`) gives `main-<first 12 characters of the commit>`.
  - A release that install.sh builds from a checkout gets `git describe --tags --match 'update/*' --always`, without `update/`, for example `2026-11-08-37-g967e065e1407`.
  - lyricad that runs from a checkout uses the same `git describe`, with `--dirty`.

  lyricad reads the version from the tag in `RELEASE.json`, then the
  version in `RELEASE.json`, then `LYRICA_VERSION` (NixOS), then `git
  describe`. If it finds none, the version is `dev`. Model hosts use the
  same rule (host/README.md, "Updates").
- **lyricad's side.** `<home>/update.sock` (`0600`): `GET /health`
  (`{ commit, locked, checks }`: databases, workspace self-test, models,
  web), `POST /drain` (refuses new turns and answers what still works) and
  `POST /undrain`. While draining, new sends, sleep starts, sleep-item
  chats and suggestion starts are `409` with `{ updating: true }`;
  scheduled sleep and watcher looks wait; work a running turn starts (a
  child thread, a subagent) finishes, since the drain waits for it.
  Administration's requests go to `<home>/updates/request.json`, which
  `lyrica-update.path` picks up a moment later; until it does, Updates
  shows an idle or failed updater as the step the request starts with
  (Fetching, or Draining for a rollback), so the page follows it. A
  request still waiting after 2 minutes shows as failed ("The updater
  hasn't started", naming `lyrica-update.path` between backticks, which the page sets in mono) and a new one replaces it;
  a fetch still on record after 15 minutes shows as failed ("The updater
  stopped while fetching") and Check and Update work again.
- **`lyrica version --json`** prints the version, build (commit), schema and
  `minReader`; **`lyrica smoke-test <empty dir>`** starts a scratch lyricad
  there (random passphrase, a test admin, no saved credentials), unlocks,
  logs in, reads the health checks over its socket and fetches the web UI,
  printing `ok` or `FAIL` per check.
- **`lyrica-update`** (`--tag update/<name>`, `--commit <sha>`, `--check`,
  or `--request` from the path unit), one at a time: fetch `main` and `update/*` tags
  (never prompting; over SSH only with the deploy key; given up under 1 KB/s
  for a minute or after 10 minutes in all, `LYRICA_FETCH_SECONDS`; a failed fetch logs
  that a repository gone private needs install.sh again, or a restart of
  `lyricad` on NixOS); the newest update note is dropped when the running
  release already has its commit and more (a latest merge past the tag),
  at the fetch and at every switch, so Updates never offers an older
  release, and at a fetch that finds no annotated tag on `main`; the tag must be annotated and on `main`, or a
  `--commit` (the latest merge, a whole commit with no tag) must be on
  `main`, labelled `main` in its state and RELEASE.json, with its title as
  its note; build in `/opt/lyrica/build/update`, with the same check for
  room and for Node.js, as
  `lyrica-build`, which also runs the build to read its version and schema
  (root never runs a release's code); smoke test; drain (10 minutes, then undrain and give up);
  stop; `lyrica-snapshot`;
  switch `current` and `previous`; start; probation. A release is kept (in
  `releases.json`, so Roll back offers it) from that switch on; the folder of
  one that failed its smoke test goes when the next update passes. A run that
  ends without saying why (an error no step catches, or a kill) before
  probation leaves the state `failed` with "stopped unexpectedly", never a
  step still running, and lyricad running. A run that fails removes its
  unfinished build first, so a full disk has its room back. After SIGKILL or a power loss
  `--resume` does that: `lyrica-probation.service` runs it at boot and when
  `lyrica-update.service` fails.
- **Browser upgrades.** Deploy sandbox tool changes with `install.sh` or
  the NixOS module before starting the new daemon. `lyrica-update`
  switches application releases only. For the move to Camoucat, users
  sign in again. The previous release can still use its Chromium profile.
- **Stale units (Debian/Ubuntu).** At the release switch, the updater byte-compares
  all seven units installed by `install.sh` against the new release's
  `daemon/deploy/` files. Missing or different units are recorded as
  `unitsStale` in `state.json`; matching units clear the key. Administration
  → Status carries this list and asks the operator to run `install.sh` from
  a current checkout. The updater never rewrites units: `lyricad.service`
  defines the daemon's confinement. Updating, probation and rollback continue as usual.
  `LYRICA_SYSTEMD_DIR` overrides `/etc/systemd/system` for tests. NixOS does
  no unit comparison; its module owns the units.
- **Probation** lasts until 10 minutes after lyricad is unlocked with every
  check ok, starting over when it locks or restarts. A failed check, or the
  socket gone for 5 minutes, runs `lyrica-rollback --auto` and records
  `lastRollback` (state `failed`); a crash loop does the same through
  `OnFailure`. Passing prunes releases to current and
  previous (NixOS: the profile's last two generations) and snapshots to the
  newest. A probation cut short (a reboot, the updater
  stopped) leaves `probation.json`; `lyrica-update --resume` starts it
  over from that file, at boot through `lyrica-probation.service` and
  before any other updater run (`--request`, `--tag`, `--check`). Cut off
  inside the switch, with the new release in place but not yet in
  `releases.json`, it finishes the switch first. With no
  file, `--resume` only closes what a kill left (a step on record, a
  half-done restore); while another run holds the lock it does nothing; when
  another release runs by then (a rebuild's package, a rollback), it ends
  that probation, removes the file and goes idle, rolling nothing back.
- **`lyrica-snapshot`** (lyricad stopped) copies `self.db`, the users'
  databases, the pools and the top-level settings files, each database
  with its `-wal` (root holds no key to checkpoint it, so the log travels
  with it), checks room first, and verifies every copy's size and sha256
  into `meta.json`. It copies into `.copying` there, renamed once whole; what
  a failed or killed one leaves goes at once or with the next. It keeps only the newest snapshot (the one taken before
  the running release, all going back to the previous release can need)
  and the newest set-aside folder.
- **`lyrica-restore <snapshot>`** checks every file against `meta.json` and
  that there is room (`--check` stops there, with lyricad running), copies the snapshot into
  `/var/lib/lyrica/.restoring`, hard-links what it replaces (with `-wal` and
  `-shm`; a copy when the snapshots are on another filesystem) into
  `<time>-set-aside/`, moves the copies in, and sets the recorded
  `min_reader` back to the snapshot's. An older set-aside folder goes then,
  unless there was no `self.db` to set aside. `--switch <commit>` (rollback
  and install.sh) makes the release switch part of the restore: once the
  snapshot is in place, one that was killed is finished by `--undo`, so no
  release ever starts on databases put back for another. A restore that fails puts the
  replaced files back; one that was killed leaves `.restoring`, from which
  `--undo` puts them back (lyricad's unit before it starts, on Debian and on
  NixOS, the updater's `--resume`, and the next `lyrica-restore` or
  `lyrica-snapshot` run it).
  Anything written in between goes to
  `/var/lib/lyrica-snapshots/<time>-from-unfinished-restore-…`, which nothing
  removes.
- **`sudo lyrica-rollback [commit] [--yes]`** goes back to the previous
  release (the only other kept one). When that release can't read the databases it
  restores the newest snapshot it can read (asking first at a terminal),
  or refuses and names the oldest release it could go back to. When it goes
  the other way, to a release that writes databases the running one couldn't
  read, it takes a snapshot first and records that release's `min_reader`. It
  refuses a release built for another major version of Node.js (Debian). The snapshot
  and the room for it are checked before lyricad stops. A rollback that
  fails leaves the state `failed` with "Couldn't roll back: …" and lyricad
  running on the release and databases it had. Outside
  probation it drains first.
- **Units:** `lyrica-update.service` (oneshot, `Nice=10`, idle I/O),
  `lyrica-update.path`, `lyrica-rollback.service` (`--auto`),
  `lyrica-probation.service` (`--resume` at boot, and as
  `lyrica-update.service`'s `OnFailure`; `Type=exec`, since probation waits for the first unlock and a
  oneshot would hold up boot and `nixos-rebuild`).
- **The operator's part:** add the deploy key to the repository when
  install.sh printed one; keep a
  scheduled Proxmox backup of the VM or container, which the updater can't
  snapshot.

### On NixOS

`flake.nix` gives `packages.<system>.lyrica` for `x86_64-linux` and
`aarch64-linux` (`nix/package.nix`: lyricad,
the CLI and the built web UI, `buildNpmPackage` on nixpkgs' `nodejs_24`,
refusing Node older than 24.15, or 22.22.2 on 22) and `nixosModules.default`
(`nix/module.nix`, `services.lyrica`). nixpkgs is the `nixos-26.05` channel,
locked in `flake.lock`. `nix flake check` builds the package and a NixOS
system with the module on, for the machine's own architecture. CI builds
x86_64-linux and only evaluates the aarch64-linux system. The model host's
`gpuUnlock` and `cmpUnlock` are x86_64-linux only.

- **The module** declares what install.sh does: the users and groups,
  `/var/lib/lyrica` (`0700`), both units written in Nix and kept in step with
  `daemon/deploy/*.service` (same hardening, sealed credential directory, the
  same deploy check), `ip_nonlocal_bind`, and `/etc/lyrica/caddy.json`.
  With `tailscale` on (the default) it also declares `lyrica-tailscaled`
  from `tailscalePackage` (`pkgs.tailscale`). lyricad's PATH has
  `pkgs.wireproxy` for Mullvad. lyricad starts without
  `self.db`, setting up. With `searxng` on (the default) it declares
  NixOS's `services.searx` in uWSGI with request logging off, on
  `127.0.0.1:8888` with install.sh's settings and its SearXNG version
  (`nix/searxng.nix` builds the commit `SEARXNG_IMAGE` is built from,
  as the package's default, since a NixOS release's own is frozen months
  back and search engines refuse an old one), a
  `lyrica-searxng-secret` oneshot that makes its secret once, and
  `searxng-address` in the daemon's state folder (a tmpfiles rule, removed when off; an address lyricad already stored
  stays until an administrator clears it). With `zimDir` set it declares
  `lyrica-kiwix.service` (the same `lyrica-kiwix-start` script with
  `pkgs.kiwix-tools` on its path: kiwix-serve on `127.0.0.1:8889`, a
  dynamic user, every `.zim` in the folder that kiwix can open, mirroring
  install.sh's unit) and `kiwix-address` the same way. With `mcpNixos`
  on (off by default) it declares `lyrica-mcp-nixos.service` through
  `nix/mcp-nixos-module.nix` (`services.lyrica-mcp-nixos`, also exported
  as `nixosModules.mcp-nixos` for a machine that runs only the server):
  `mcp-nixos` 3.2.0 from the flake's `mcp-nixos` input (nixpkgs' 2.4.3
  looks only under retired search.nixos.org indexes and reports 25.11 as
  stable) in HTTP mode on `127.0.0.1:8001`, path `/mcp`, a
  dynamic user with `nix` on its path and `CacheDirectory`
  `lyrica-mcp-nixos` as its home and cache (its flake-inputs action runs
  `nix flake archive` on a flake directory the call names), no address file: the user adds it
  under Settings → MCP servers, in the pool of the threads that may use it,
  General for most (docs/guides/nixos-mcp.md).
  It has no Debian counterpart. With `ebayMcp` on (off by default) eBay's
  own MCP server (`nix/ebay-mcp.nix`, built from its npm lock file) joins
  the sandbox tools as `ebay-mcp-server`, a command a user adds under
  Settings → MCP servers with their eBay keyset in its environment
  (docs/guides/ebay-mcp.md); on Debian the same package is installed with
  `npm install -g`.
  `lyrica` on the system path is the same wrapper as
  install.sh's, so the first-run step is `lyrica admin setup-code` as root:
  nothing prints the code or the fingerprint at `nixos-rebuild`. The wrapper
  runs the profile below. The updater, its units, the `lyrica-build` user
  and GitHub's host key come from the module too; `lyrica-nixos-start`
  sets up the remote as install.sh does when `repo.git` has none, still has
  the old default SSH remote, or the last fetch failed (with a 10 s check,
  since lyricad's start waits for it), making the deploy key only for an SSH
  remote.
- **Firewall.** `openFirewall` (default on, unlike most NixOS modules) opens
  Direct's port, 7340 whatever `port` is: a headless host is set up from another machine through it,
  as on Debian, and it answers only while setting up or in Direct.
  It refuses to build with `security.allowUserNamespaces` off.
- **PATH.** lyricad's starts with `/run/wrappers/bin`, so `fusermount3` is
  the setuid wrapper (`programs.fuse`), then gocryptfs, OpenSSL, systemd
  (`systemd-creds`), the sandbox tools and, with `tailscale` on, `tailscale`.
  The updater's scripts get their own PATH from the module (bash, coreutils,
  findutils, gawk, grep, sed, tar, diffutils, jq, curl, git, OpenSSH,
  util-linux, nix and systemd); `daemon/test/updater-path.test.ts` fails
  when a script runs a command that isn't on it.
- **Caddy** is nixpkgs' Caddy with the DNS plugins read from
  `daemon/src/web/providers.ts` (`caddy.withPlugins`). Its `hash` in
  `nix/module.nix` changes when that list or nixpkgs' Caddy does; `nix flake
  check` prints the new one. npm packages come by their `package-lock.json`
  integrity hashes (`importNpmLock`), so a lockfile change needs nothing here.
- **Rebuilds.** The package reads only the code it ships (no docs, evals,
  tests or `nix/`), and the commit reaches lyricad as `LYRICA_BUILD` and its
  version as `LYRICA_VERSION` from `/var/lib/lyrica-update/build.env`
  (`lyrica-nixos-start` takes the version from an `update/*` tag on the
  commit in `repo.git`, else `main-<commit>`), so a commit that changes none of that
  code reuses the built package. The module hands `lyrica-nixos-start` the
  flake's whole commit (`package.build`), which it records as the running
  release, so a model host can be sent it (host/README.md, "Updates": a
  host's updater takes only a whole commit on `main`); `LYRICA_BUILD` and
  the version shown stay its first 12 characters.
- **Sandboxes.** NixOS has no `/usr` to share. The module sets
  `LYRICA_SANDBOX_TOOLS` to one directory of the main outputs of
  `sandboxPackages` (its `bin` output, else `out`; `nix/sandbox-tools.nix`:
  a shell, the usual command-line tools, git, OpenSSH, OpenSSL, curl, jq,
  ripgrep, file, bc, xxd, zip, tree, fd, sqlite3, yq,
  pdftotext, rsync, wget, lsof, strace, pandoc, Python with beautifulsoup4, lxml,
  requests, html5lib and PyYAML, and for the `pdf` skill qpdf, Tesseract
  (English, Simplified and Traditional Chinese and orientation only, from the
  large tessdata files), OCRmyPDF built against it, and pypdf, pdfplumber,
  Pillow, reportlab, pandas, NumPy and pypdfium2, Noto Sans CJK (the
  variable font) for Chinese, Japanese and Korean, make and gcc (for native npm
  modules), the Rust toolchain (rustc, cargo, rustfmt, clippy), cmake, clang
  with libclang (its shared library and headers), pkg-config, ImageMagick,
  ffmpeg (headless, with ffprobe), Camoucat for the web tools, Chromium with IBM Plex and DejaVu fonts for
  sandbox screenshots, bubblewrap, passt, nftables) and
  `LYRICA_SANDBOX_CLOSURE` to the store paths of their closure, Node's and
  the CA bundle's (`closureInfo`). No store path in the closure is a symlink:
  the tools directory links only main outputs (`nix/sandbox-env.nix`), and
  Chromium's wrapper points at the browser's `sandbox` directory output
  (`nix/sandbox-tools.nix`). The tools always include
  `nix/sandbox-ld.nix` (nix-ld and its default libraries), whatever
  `sandboxPackages` holds, so unpatched programs find the usual ELF loader.
  See docs/workspace.md.
- **Options:** `enable`, `package`, `port` (7340), `tailscale` (on),
  `tailscalePackage`, `openFirewall` (on), `searxng` (on), `zimDir` (null),
  `mcpNixos` (off), `ebayMcp` (off), `caddyPackage`, `claudeCodePackage`,
  `sandboxPackages`.
- **Releases** are generations of the profile `/nix/var/nix/profiles/lyrica`,
  which lyricad runs. An Update builds `git+file:///opt/lyrica/repo.git?rev=<commit>#lyrica`
  as root (Nix's own sandboxed builders do the building, not `lyrica-build`),
  with the host's nixpkgs in place of the repository's (`--override-input`,
  so Node is the one in the sandbox closure, as with `nixos-rebuild`; the
  updater turns on flakes for that call), keeps its `RELEASE.json` in
  `/var/lib/lyrica-update/releases/<commit>/` and switches the profile;
  rollback switches it back. Before each start, `lyrica-nixos-start` (as
  root) checks the module's package: when `nixos-rebuild switch` changed
  it, it snapshots the databases and points the profile at it; a package
  that can't read them instead gets the newest readable snapshot restored,
  with no snapshot first, which would replace that one. The start may take
  30 minutes for that. Then only this release and the one before it stay,
  as after an Update. A newer package that comes during an Update's
  probation ends that probation; during its other steps the Update's
  choice starts, and the package is checked again at the next start. An
  unchanged package leaves an Update's choice in place, and so does a
  package whose commit is older in the running release's history (an
  Update leaves the system flake's lock behind; it fetches `repo.git`
  first if either commit is missing): it logs "the module's package (…)
  is older than the running release (…); keeping …" and starts the
  running release. A newer commit, one on another branch, a dirty build
  or one whose history it can't tell is followed. The unit names
  `cfg.package`, so it stays in the system closure until that first start.
- **Host check:** `nix/check-host.sh`, as root after the setup page:
  lyricad and Caddy run, the `lyrica` profile exists, `lyrica-update.path`
  is active, the deployment's `tailscaled` answers `lyrica` on its socket, `NoNewPrivs` is `0`, `fusermount3` is setuid, Caddy's
  admin socket exists, a sandbox and `pasta` start as `lyrica`, the
  self-test hasn't refused network, lyricad answers on its unit's port, with
  `searxng` on, SearXNG answers `/healthz`, and with `zimDir` set,
  kiwix-serve answers its catalog.
