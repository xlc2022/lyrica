# Lyrica: design

The Lyrica **harness** runs an AI agent on one server. It has four
functions:

- It runs the conversations.
- It keeps the memory of each user separate.
- It gives tools to the agent.
- It serves the web interface.

A new installation uses Lyrica as its default **agentic persona**. The
[persona files](persona/) describe the voice and the character of the
agent. [Persona](#persona) tells you how an installation loads and manages
these files.

This document is the current, agreed design. [PRINCIPLES.md](PRINCIPLES.md)
gives the reasons for the design. The documents in `docs/` give the details
of each component.

To change anything here, raise it in the design thread and update this document
in a pull request. Don't reopen a settled point without new evidence. Reversals
of earlier choices are listed under [History](#history) so they aren't relitigated.

## Who Lyrica is for

The harness runs on a server administered by the human operator. Each
person who uses the system has one or more **users**. The owner keeps
several for themselves (for example a public-facing one and a private one),
and someone else, such as the owner's partner, can have their own. Each
user has its own password, its own encrypted databases, its own endpoint
and model settings, and its own memory. The agent uses the same persona
across users, but keeps its interactions with each user separate.

- Users are either **administrators** or **normal users**. Administrators can:
  - change any account's administrator status from the control panel (the last
    administrator can't be demoted);
  - delete another user (below, "Deleting a user");
  - approve changes to Lyrica's persona;
  - edit global settings such as the sleep time and the endpoint list.

  They can also **set any user's password** from Administration → Users
  (decided 2026-10-11): the server keeps a recovery copy of each
  user's key in `self.db`, so nothing is lost. The administrator gives their
  own password again; the user is logged out everywhere and told who set
  it, until they change it themselves. So each user's data is encrypted with
  that user's own key and private from other users, but an administrator who
  sets a password can log in as that user: users are protected from each
  other, not from administrators or the operator (below).
- **One browser, one person.** A browser holds several users at once only if
  they are **linked**: users that belong to the same person, linked by entering
  both passwords. Switching between linked users needs no password. Logging in
  as a user who isn't linked to the ones already there first ends their session
  in that browser. The menu says **Switch user**.
- **Words in the UI.** A person's own linked users are their **personas**
  ("Link separate persona"). **Lyrica's persona** is the agent's, not the
  operator's or a linked user's. Administrators review changes to it in
  **Administration → Persona**.
- **Logging out** keeps the user's key in memory, so sleep can run, unless that
  user turns this off in settings. **Lock** always drops it.
- **Not protected from the operator.** Users are protected from each other in
  Lyrica, not from whoever runs the machines. Root on the running server can
  read an unlocked user's data. Shared endpoints run on accounts and model
  hosts the administrator controls, which may log prompts. A user who needs
  privacy from the operator should use only their own endpoints, or not use
  this server.
- Accounts stay minimal: local users, Argon2id password hashes and a web login
  cookie. No identity providers or roles beyond administrator.
- **Names and pronouns.** Each user has a login name, a display name and
  pronouns. Users can change their display name and pronouns at any time in
  settings, and previous names are kept with dates. The first user is the owner.
  Memory refers to users by token rather than by name, so a change never
  requires rewriting memories (see
  [docs/memory.md](docs/memory.md#names-and-pronouns)).
- No memory crosses between users. A one-way "may read" link between users can
  be added later if it's missed.

## Memory pools: general and private

Each user has two pools of memory.

| | General | Private |
|---|---|---|
| Models | Cloud models or a custom endpoint | Custom endpoint only, for every call |
| Reads | General only | Private and general |
| Writes | General | Private |
| Sleep | Its own, on the general sleep model | Its own, on a custom endpoint |

- **Private never reaches a general context or a cloud model.** This is
  enforced structurally, not by instructions to the model:
  - the pools are separate databases;
  - general code never holds a handle to a private database;
  - a private conversation's Pi runtime contains no cloud models at all.
- A **general** thread can also be switched to **local-only**. Nothing said
  in it reaches a cloud model, for any purpose, then or later. Its memories
  belong to the general pool, but lyricad keeps them out of everything that
  may call a cloud model: recall and `read_memory` in a thread that isn't
  local-only (subagents too), general sleep whatever its models, and a cloud
  Embeddings model. Its words are its entries and the notes citing them.
  Local-only is set on a top thread or project chat and covers the threads
  started from it, so no thread that messages it, or reads it, can call a cloud model.
  Turning it off lets its words reach cloud models from then on.

## Interfaces and threads

- Web chat is the main interface. The CLI, Matrix and a forum come later, in
  that order, each built only once the previous one works well.
- **The web UI is React with TypeScript, built with Vite.** Models will write
  and maintain almost all of it, and React is what they know best; `tsc`
  checks its components like the rest of the code.
- **How the web UI looks** is set out in [docs/ux.md](docs/ux.md), the
  rulebook every interface change follows. In short: the conversation comes
  first and everything else is quiet, familiar and in its one place. IBM
  Plex, five type sizes, one icon set; three button looks; labels are nouns
  and explanations are tooltips; badges carry state only; numbers are typed
  with their maximum shown; editing in context happens in the drawer; a thread's header is its title, one line of facts
  and two actions; everything works at phone width.
- **Where things are:**
  - **Sidebar:** New thread, Search (with a Pinned messages view),
    **Notifications** with its count (in orange), Memory and Sleep (with a
    count) at the top; then the items from last night's sleep; then
    threads, with child threads nested under their parent and a project's
    threads under the project (see [Projects](#projects)); then a line of
    host status; then the user's button.
  - **Threads can be sorted** by date (grouped Today, Yesterday, Previous 7
    days, Previous 30 days, the default), by last activity, by start date or
    by title. **The user's own groups** show under every sort, at the top of
    the list (under Pinned) as sections that fold shut, each in the chosen
    order; threads in no group follow in the sort's own sections. They make,
    name and move threads into groups from a thread's header, the thread
    menu, the Sort menu or by right-clicking empty space in the thread list
    (**New group**). The sort, the folded groups and the groups are saved
    per user, in `user.db`. A group can hold
    general and private threads; hiding a pool still hides its threads.
    Pinned threads (Pin in the thread menu) sit at the top of the list,
    whatever the sort. A thread's pin is the user's own setting, in
    `user.db` like its group, never in the pool.
  - **One Sort menu** above the threads holds the sort choices; below a
    line, the General, Private and Hidden checkboxes; and below another,
    **All threads**, **Only projects** or **No projects** (one of three,
    All threads by default). Nothing on screen says that hidden content
    exists.
  - **The thread menu** opens by right-clicking a thread (a long press on a
    phone), with a letter shortcut for each item: Pin (P), Mark as unread
    (U), Rename (R), **Share with ›** (S), **Export ›** (X), **Move to group ›** (M), Hide (H)
    and Delete (D); **Make project** (K), **Continue as project** (C) and
    **Move to project** (J) on a top-level thread, **Open beside** (B) on a
    child thread,
    **Detach** (T) on a child thread, branch or copy outside a project, and
    **Resolve** or **Reopen** (E) on a project's thread. Detach confirms,
    then makes it a thread of its own (see Child threads in
    docs/delegation.md). Delete confirms,
    says that what Lyrica learned from the thread is forgotten, and offers
    to delete its child threads too.
  - **Export** takes a thread or a project out as a file the browser
    saves: **Markdown** (the conversation alone, to read) or a **Lyrica
    file** (everything: its messages as stored, its child threads or a
    project's threads, what the agent learned from it, its files and artifacts),
    which **Import…** in the thread list's own menu brings back, here or on
    another Lyrica. Neither file is encrypted, and neither is written or
    logged on the server. A private file is imported only into Private, a
    local-only thread stays local-only, and each message's Do not log
    survives (docs/briefs/thread-export.md).
  - **Share with** sends another user a copy of the thread as it is now.
    They add it to their General or Private threads, or decline. The
    sender's later messages aren't shared, and none of the sender's
    memories go with it (the copy is the conversation alone: the agent's
    memory reads, writes and thinking stay behind, and citations are
    stripped); the copy is the recipient's thread from then on, and
    Lyrica remembers it in the recipient's pool, except what was said
    with Do not log on, which stays unlogged in the copy. A private thread can be
    added only to Private, and a thread kept off the cloud keeps that in its
    copy, so the hard rules hold across users. Sharing a private thread
    asks first. Only users on the same server appear in the list.
  - **The user's button** opens a menu: Models, Settings, Administration
    (shown only to administrators), Switch user, Lock and Log out.
  - **Settings** (the user's own) and **Administration** (administrators) are pages
    with a list of sections on the left. Profile is the first section of
    Settings.
  - **Push**, after Appearance in Settings, sends fixed phrases or counts for
    visible Notifications decisions, excluding sleep items (principles 6 and 2).
    URL and optional token stay in encrypted user settings; the saved view
    shows only the host, masked path and whether a token is set. Include a
    link is off by default; when enabled it reveals the saved browser origin
    and opens `/notifications`, through sign-in if needed. Send a test shows
    its result inline; the last failure stays until success, and Turn off
    clears the destination. lyricad batches for 30 seconds,
    sends at most once a minute, and remembers delivered IDs across restarts.
  - **Notifications:** one page for everything waiting for the user: sleep
    items, persona suggestions and approvals, permission requests, child
    thread updates, threads shared with them, image models to review,
    clean-up items, finished downloads, host problems. It sorts by newest, oldest, type, or host and
    pool, filters by type and place, has actions on each row and bulk
    actions, and pages through large numbers. Counts elsewhere link to it.
  - **Header:** the agent's name at the sidebar's top; the welcome page's facts
    line gives the date, the time, and the version and build the daemon
    reports.
  - **Welcome:** a greeting, the message box with General or Private, items
    from last night's sleep, Notifications, and Backend (what answers now).
  - **Files and images, in every thread.** **Files** in the thread header
    opens a side panel (full screen on a phone) with four tabs (Artifacts,
    the fourth, is under Artifacts below):
    - **Files:** a searchable tree of the thread's folder (uploads, generated
      images, notes and scratch files) and each granted folder.
      Clicking a file opens it in the file viewer.
    - **Images:** thumbnails of the images in the thread's folder, with All,
      Uploaded and Made by Lyrica. Clicking one opens it in the file viewer.
    - **Videos:** the same for clips, each shown by its poster with its
      length; one opens in the file viewer to play.
    - **The file viewer** (decided 2026-10-20, as in Claude's own app): the
      file large, with the thread that wrote it beside it (recorded for the
      agent's writes, commands, uploads and images, and dropped with the file;
      otherwise the thread whose library it is, the project chat for a
      project's file; none for a granted folder's).
      HTML runs as a page in a sandbox with an opaque origin, so it can't
      reach Lyrica's cookies, storage or API, with its console beneath.
      With the thread's internet off it runs no scripts and loads only what
      it carries inline, so opening it can't carry anything out; only a
      link the user clicks still leaves;
      Markdown and SVG show rendered with their source a switch away; PDFs,
      images, audio and video in the browser's own viewers. An image steps
      to the previous or next image of the list it was opened from
      (decided 2026-10-22).
    - Actions are in a right-click menu (a long press on a phone, or ⋯):
      Attach to message, Show in thread, Download, Copy, Copy path, Rename and
      Delete on a file; Upload, New folder and Paste on a folder or empty space.
    - Keys as in a file manager (decided 2026-11-13): Ctrl or Cmd+C copies
      the selected files, Ctrl or Cmd+V pastes copies into the folder last
      opened (in this thread or another of the user's, never from a private
      thread into a general one, nor local-only into cloud-using; a screenshot from outside uploads), and
      Delete asks to delete the selection.
    - Ctrl- or Cmd-click and Shift-click select several (Select in the menu
      on a phone); a mouse drag across the tree or the Images and Videos
      grid also draws a box that selects what it touches. The menu then
      acts on all of them: Attach, Download as zip, Copy, Copy paths, Delete.
    - Uploading from the panel, or dropping files on it, adds them to the
      thread's folder without sending a message. The next turn gets one line
      naming the files added or removed since the last turn. Files attached
      in the message box go to `uploads/` and show in the panel too.
    - Rename and Delete work in the thread's folder and in read-write
      grants, never in read-only grants. In a project chat's Files panel the
      user can also rename and delete entries in a project thread's folder.
      The panel sends those edits to the owning thread; the project chat's
      sandbox still mounts that folder read-only. A renamed or moved file keeps its
      links: every stored message, tool call and draft that named its old
      path names the new one (decided 2026-11-01, over a fixed ID with a
      shown name, since the tools work by path). Memories citing those
      threads follow at the next sleep, as sleep's own edit, never as the
      user's, the user's own notes and words included; files' contents are
      left alone. Deleting is permanent, and deleting
      in a grant says it deletes on the server.
    - A panel upload belongs to the thread, not to a message, so removing
      turns never deletes it.
  - **Artifacts** (decided 2026-11-11, as in Claude's own app): a page,
    drawing or document Lyrica publishes with `page publish`, or one the user
    imports, kept with a title and every version it has had. Versions live
    in the pool's own encrypted database, not in the thread's folder, so a
    version never changes when the file it came from does, and a Private
    artifact is never listed or served under General. A version is at most
    16 MiB and is one self-contained file. An artifact opens as a file
    does, in the same sandbox under its thread's internet rule, and only for the signed-in user: there
    are no public links. Only the user can delete an artifact. Every
    artifact belongs to a thread, and deleting the thread deletes its
    artifacts, as its files.
    A publish shows as a card in the agent's reply. It opens that version
    in the file viewer with its thread beside it; there the user picks any
    version, restores one as a new version, adds a version from a file,
    renames, downloads or deletes. The Files panel's **Artifacts** tab lists
    the thread's (a project chat's lists its threads' too) and imports
    `.html`, `.svg` and `.md` files into it, each as a new artifact at
    version 1; there is no page of every artifact (the owner, 2026-11-11:
    they sit with the thread's other files). A React component (`.jsx` or `.tsx`, as
    Claude's React artifacts are) is an artifact too: its source is kept as
    written and built, when the version is made, into one page with React,
    lucide-react, recharts and Tailwind inside, so it loads nothing from
    outside. Unlike a hand-written page it runs with its thread's
    internet off too (the owner, 2026-11-12), **sealed**: in the viewer's
    frame its scripts run, but it can load and connect to nothing, open no
    window and send no form, and the frame can't navigate away, not even
    to another of Lyrica's pages (a page is served only to Lyrica's own
    interface or the user, never to a request another page started);
    opened on its own in a tab, where nothing would stop it leaving, it
    runs nothing. One gap is accepted: a browser lets a page open WebRTC
    whatever its rules say. WebRTC is removed from a sealed page's window,
    which stops a library but not a page written on purpose to send out
    what it holds, in a Private thread too. A smaller one may exist: a
    browser may look up a host named in a `dns-prefetch` or `preconnect`
    link, which could carry a few bytes; it is switched off by header, and
    the test browser looked none up, so it is unproven either way. It may import only
    those packages by `import` statements (no `import()` or `require()`),
    which the build enforces, and it is never run in `lyricad`.
  - **Changes** (decided 2026-10-22, as in Claude's own app): a thread with a
    checkout shows its branch, its open pull request and "+n −m" as a badge
    in its header, which opens the changes view: the files and commits at
    the left, each file's differences at the right, unified or side by side,
    with the unchanged stretches folded. Git runs where the tools run, and
    the texts go to the user's browser and nowhere else.
  - **Voice**, as in Claude: a mic in the message box for dictation, and
    **Read aloud** on agent messages; later, voice conversation. See
    [Voice](#voice).
- **Each interface keeps its own threads.** Memory provides continuity
  across interfaces without mirroring threads. Moving a thread to another
  interface is an explicit export that copies it. Nothing syncs.
- A thread belongs to one user, one pool and one interface, all chosen when it
  is created.
- **Threads are mentioned by ID.** Every thread has a permanent ID; its title
  is only a label. Lyrica writes a thread as `[t:<id>]` and a message as
  `[e:<id>#<n>]` (from a private thread, a general one as
  `[general/t:<id>]`), the form memory already cites them by. The web shows
  each mention as the thread's current title, linked to it, so a rename shows in every past mention without rewriting
  anything. A thread that's gone, or that this pool can't see, shows as "a
  forgotten thread". Where there is no link (Read aloud), the mention reads
  as the current title. Anyone can still name a thread by its title: the
  `threads` tool finds it by title or ID. This holds for every thread,
  subagent and session, not only projects.
- **Visibility:**
  - Two checkboxes in the Sort menu, **General** and **Private**,
    show or hide all content from a pool.
  - Any thread can be hidden, and **Hidden** reveals them.
  - **Only projects** shows just projects, with their threads nested under
    them; **No projects** leaves projects and their threads out.
  - These settings are saved per user. They only affect what's displayed:
    hiding doesn't change what Lyrica remembers.

## Models and endpoints

Lyrica runs on a mix of models: DeepSeek 4.1 Flash, GLM 5.3 Flash, Qwen 3.8
27B and Qwen 3.8 Flash Next.
- **Cloud:** through OpenRouter.
- **Local:** through LM Studio or KoboldCpp. The Qwen models and a local copy
  of DeepSeek run there.

- **Endpoints.** The user declares a Custom endpoint **cloud** or **local**.
  Paired model hosts are local. Plans and Claude Console are cloud; Claude
  Console goes directly to Anthropic with a workspace API key, separate
  from the Claude plan's Claude Code sign-in.
  - **Every endpoint and every model it offers has a permanent ID.** An
    endpoint's name is a label that can change.
    - Each model an endpoint offers is its own entry with its own ID, so the
      same model on two endpoints is two entries. "DeepSeek" in a private
      thread can only ever mean a local copy.
    - Presets, thread overrides and recent calls refer to these IDs, so
      renaming an endpoint breaks nothing, and the same model on two
      endpoints can sit in one fallback list.
    - A model an endpoint no longer lists keeps its entry, marked
      **missing**, so a preset never changes silently.
    - The UI recognises the same model on different endpoints and can offer
      it as a fallback.
  - **Model groups.** A user can group entries from different endpoints as
    one model, for example "Qwen 3.8 27B" served by the Blackwell machine,
    the 3090 and a laptop, in their preferred order. A group has its own
    permanent ID.
    - Presets and overrides can name a group or a single entry. A group in a
      fallback list expands in place into its members, in order.
    - The usual rules filter members: a private or local-only thread skips
      cloud members, and a group that mixes kinds is usable as a whole only
      in a general preset or a Custom General column.
    - The router skips a member that can't handle the call, such as one
      without tool support when tools are needed, or one whose context
      window is smaller than the conversation, and moves on to the next.
    - Groups live in the model library, not on a page of their own: each
      model's row opens to its copies, and the grouped ones show how they
      differ (quantisation, context window, tools, vision), with warnings.
    - Lyrica suggests groups but never creates them. A strong suggestion is
      the same file on two hosts, matched by checksum; a weak one is a
      matching name. The user confirms.
    - Administrators make shared groups from shared endpoints. Each user can
      make personal groups from their own and shared entries.
    - When an entry is replaced or removed, the change applies inside groups
      too, and a group left empty is flagged in Clean up.
  - **Editing an endpoint never changes its IDs.** A new URL, address or key,
    or re-pairing a host, keeps them all, so moving a server means editing
    its address.
  - **Cleaning up** never deletes silently, because presets, overrides and
    saved workflows refer to these IDs, including other users' presets,
    which stay encrypted while those users are locked:
    - An endpoint unreachable for 14 days is marked **stale**, and a model
      missing for 30 days is marked **gone**. Fallbacks skip both.
    - A gone model that nothing refers to is removed after 30 days. A gone
      **shared** model is removed 7 days after it went, even while lists
      still name it: its tombstone keeps routing right, and a locked user's
      lists catch up at their next unlock. An administrator can remove it
      sooner from Clean up.
    - Everything else goes through a **Clean up** view. It shows where each
      stale endpoint or gone model is still used, and offers **Replace
      with…** (pre-filled with the same model on another endpoint, where
      there is one) or **Remove**.
  - **Redirects and tombstones.**
    - A replacement leaves a **redirect** from the old ID to the new one,
      and a removal leaves a **tombstone**. They are stored where the
      endpoint lives: `self.db` for shared endpoints, the user's `user.db`
      for personal ones. Routing follows them at once, for every user.
    - Each user's own lists are rewritten the next time they unlock, with a
      one-time notice on their Models page.
    - A redirect or tombstone is deleted once no user's lists still refer to
      it.
  - **History never breaks.** Recent calls and messages keep the model's name
    and endpoint label with its ID, so old entries read correctly after the
    ID is gone.
  - **Reset IDs** gives an endpoint and its models fresh IDs, for a server you
    want treated as new. It leaves redirects from the old IDs, so nothing
    breaks. The same mechanism **merges** two endpoints that turned out to be
    the same server.
- **Subscription plans** (docs/models.md, "Subscription plans").
  A user can add a **ChatGPT plan**, a **Codex plan** (the same ChatGPT
  plan through the Codex CLI's own login), a **Grok plan** or a **Claude
  plan** (through Claude Code, below) by signing in with
  the provider instead of giving an API key, so general threads answer
  from that plan. It is always cloud and always their own, never shared.
  Its sign-in is kept in their `user.db` and refreshed by Pi (a Claude
  plan's stays Claude Code's own); when the
  plan's limit runs out the thread waits and carries on once the plan
  resets, rather than falling back to another model; so do subagents and
  background jobs. Gemini plans aren't offered: Google doesn't permit
  other apps to use its sign-in, so it stays on API keys.
- **Tasks.** Different tasks use different models: chat, cheap and strong
  subagents, titles, embeddings, each sleep phase, creating and editing
  images, and speech (dictation and Read aloud). Compaction always uses the thread's chat model (Pi has no
  separate setting for it), so it isn't a task to pick.
- **Presets.** A **control panel** sets default models per task in two
  columns, each following a **preset** — a named map of task to an ordered
  list of models or groups, or to another task's list:
  - **Private threads** follows a **private** preset: local models only.
    Private and local-only threads always resolve from it.
  - **General threads** follows a private preset or a **general** preset:
    local and cloud mixed freely, as Custom did.

  Two built-ins come with every user: **Local** (private) and **Cloud**
  (general). A column follows a preset, or is **Custom** with its own
  table. Each user chooses which preset the General column follows, and a
  general thread can switch. Each thread can also override which model
  handles which task, including the main conversation and its subagents.
  That applies to every thread, with or without folders. Before a hosted
  turn hands its first request to a provider, a saved conversation model
  change makes it prepare the same turn on the new route. A turn that has
  already sent a request is not replayed.
- **Delegation.** Lyrica picks a tier when delegating, following a simple
  rule: use a specific model only when the person names one in their own
  words, and ask which they meant if the name fits none or several.
  - **cheap** for searching, reading, summarizing and checking;
  - **strong** for writing, judgment, and changing code or files.

  The thread's `subagent.cheap` and `subagent.strong` models decide which
  model that is. The coder role uses the `code` task instead, defaulting to
  strong subagents. A write step with no role in a repository thread uses
  coder; otherwise it uses worker.
- **`delegate` is Lyrica's own tool, built on Pi's SDK,** and covers the
  `pi-subagents` features relevant to Lyrica. See
  [docs/delegation.md](docs/delegation.md) and History.
  - Roles (coder, scout, researcher, reviewer, worker, oracle) and custom roles.
  - Parallel runs, chains, review loops, councils and saved workflows.
  - Background runs with status, wait and stop.
  - **Conversation both ways.** Lyrica sends a subagent a message at any
    point: it joins the work in progress, answers an open question, or
    continues a finished subagent in its own thread with everything it
    knew, even after a restart. A subagent asks Lyrica a question and waits,
    or sends Lyrica a note and keeps working.
  - **The user can talk to a subagent** from its card in Lyrica's chat. The
    message reaches the subagent as the user's, and Lyrica is notified in the
    parent thread. The subagent keeps the folders, permissions and model its
    parent gave it.
  - **Fork:** a subagent can start from a copy of Lyrica's conversation
    instead of a blank slate (off by default, since it costs more). It stays
    in the same pool under the same rules.
  - **Approvals from subagents.** Where the thread's permission mode asks
    before commands or changes, a subagent's request shows in its own thread
    and in its parent's, and any open view can answer it. Writers run in
    such threads instead of being refused.
  - Parallel writers get separate git worktrees.
  - Limits, cost tracking, and a live view in the web UI.
  - Everything runs inside `lyricad`. A background run interrupted by a
    restart is marked interrupted, never silently lost.
- **Subagents** work like Claude's: Lyrica hands one a bounded task and gets
  its result back. Underneath each is a stored thread, so it is encrypted in
  its parent's pool, inherits "Do not log" and the parent's workspace
  settings (or narrower), and is forgotten with its parent.
  - In the UI a subagent lives inline, as a card in the parent's chat that
    expands to its work and can be messaged. It is not listed in the sidebar.
  - **Child threads** are different: conversations of their own (forks and
    copies of a thread, and threads Lyrica starts), listed collapsibly under
    their parent in the sidebar, which the user opens and talks in like any
    thread.
- **Lyrica chooses between them the way Claude does.** A subagent when
  the agent needs an answer to carry on and the task is bounded (search, read,
  review, check). A child thread when the work is a stream of its own that
  outlasts the conversation, that the user may want to follow or steer, or
  that needs a long context of its own, such as "I'll keep going on the
  homelab migration in its own thread."
  - A child thread uses the full agent: the deployment's persona, memory
    tools and the tools its settings allow. It inherits the parent's pool, "Do not log",
    local-only, permission mode and workspace settings, or narrower ones.
    Its models follow the parent's, unless the user names a preset for it
    ("start a thread with the Local preset"): then it follows that preset,
    which its local-only switch must allow. A model the user names for it
    ("start a thread on opus") is its conversation model, as if it had
    switched to it.
  - It and its parent message each other: it posts short updates at
    milestones, or in a project only once when done or blocked (a badge on
    it in the sidebar, a card in the parent), and the
    parent or the user can message it at any time. Its approvals appear in
    the child thread, and in Notifications. The parent is told when it
    stops with an error or finishes a task without an update, and can read
    its latest messages and stop its turn. A child's question, `needsYou`,
    final report when its turn ends idle, or a daemon failure/didn't-start
    note wakes an idle parent for one turn. Progress updates only append.
    Pending and running wakes coalesce and wait while the project is paused
    or hidden; a parent's wake takes no child slot, so a parent and a child
    can't wait on each other. A parent woken by a child answers it with a
    turn in that child for up to three rounds; past that, until the person
    writes in either, the reply is only saved, so two threads can't keep
    each other going. A message to an idle child while the at-once limit is
    full is saved, and the child wakes when a slot frees. The tool says which
    of these happened. Every child is told always to end with a
    message to the parent: the result, or what blocked it.
  - It keeps going in the background and stays until it is forgotten.
    Forgetting a parent asks whether to forget its child threads too, ticked
    by default.
- **A turn stops after 2,500 attempted tool calls,** enough for long coding
  work while a runaway loop still ends. The third identical call to a tool is refused with an error
  asking the agent to answer or try something different, unless a plain sleep
  came between, as when polling. Identical calls in one batch count as
  one result, except `bash` calls starting a background command, each its
  own job; such a call's result repeated (the running-jobs cap's refusal)
  is still refused. A `remember` result is compared without the note IDs
  it names, so saving the same notes a third time is refused, though each
  save makes a new note. Invalid arguments are
  rejected before execution. Each subagent turn counts separately. A
  stopped turn shows a plain notice with the number of calls; the runtime
  ends the loop, rather than relying on a prompt instruction.
- **The user can rewind, retry and branch at any turn,** because weak local
  models often need a few tries:
  - **Regenerate** on any of Lyrica's replies removes it and everything after
    it, then asks again. **Regenerate with…** does the same with another model
    the thread may use (local only in a private or local-only thread), and
    the thread keeps that model from then on.
  - **Delete** removes the last turn, as in LM Studio, again and again until
    the one to retry; **Delete from here** removes a message and everything
    after it.
  - **Edit** on one of the user's messages replaces it in place, as in
    ChatGPT: the edited text is sent and what followed is replaced.
  - **Branch from here** makes a child thread holding the conversation up to
    that message, and leaves the original as it was.
  - There are no versions to flip between inside a thread: a thread is one
    line, and branches keep alternatives.
- **What a removed turn takes with it.** Its entries are deleted like
  forgotten ones: notes written in those turns go too, sleep and search never
  see them, and pages that already rest on them are flagged for rewriting.
  Subagents started in them are stopped and forgotten. Child threads they
  started are deleted, and child threads they only messaged stop and lose
  those messages and what followed, so what they were told never comes
  back to the agent in a report; each is listed, ticked, and can be kept. A short
  Undo follows, then it is final.
- **Pinned messages.** Any message, the user's or Lyrica's, can be pinned.
  - A pinned message is easy to find again: each thread's header lists its
    pins, and the sidebar's search has a Pinned view across threads.
  - It stays in Lyrica's context word for word, in a `pinned` section of
    the prompt read from the thread itself, so compaction can't summarise
    it away. The section has a budget of 2,000 tokens: when over, the
    oldest pins are cut to their first line, then left out, and the
    thread's header says so.
  - Sleep treats a pin as a sign the message matters when it consolidates.
  - Pins live with the thread, in its pool. A branch keeps the pins in the
    turns it copies. Removing turns that hold a pin says so in the
    confirmation.
- **Reactions.** An emoji on a message, the way chat apps have them. The
  user reacts to any message, their own or the agent's, from a quick row of
  favourites or the full picker; Lyrica uses the `react` tool, by default
  on the message being answered. Both show as one set of chips under the
  message, counting both sources, in every open tab at once. User reactions
  reach the agent in a `<reactions>` block of the next turn message, never
  as a mark in the stored message. A reaction lives with its message in the
  pool (a branch keeps it; a share
  doesn't carry it, since it names who reacted); sleep ignores it. The owner asked
  for it as in Claude's interface (2026-10-12), and chose that Lyrica
  reacts too.
- **Orphans are cleaned up.**
  - Lyrica's own leftovers go automatically: subagent runs and threads,
    images and other outputs in the thread's folder, uploads attached only to
    removed messages, and the thread's scratch files.
  - Files in the user's folders are restored, as Claude Code's rewind does.
    Before `write` or `edit` changes a file, Lyrica keeps a snapshot
    of it, encrypted in the user's home. Removing turns deletes files those
    turns created and puts back files they changed, but only files nothing has
    touched since; anything changed later is kept and listed. The
    confirmation lists each, ticked by default.
  - Changes made by shell commands can't be tracked reliably: files touched
    only by commands are listed as not tracked. Git branches left by
    subagents in removed turns are listed, ticked when they have no commits.
  - A nightly sweep removes what slipped through (thread folders of forgotten
    threads, worktrees with no live run) and snapshots older than 30 days.
  - A branch copies the earlier entries the way an export does, keeping
    their original IDs, so memories and citations that point at them still
    resolve, and sleep and recall don't count them twice.
  - It is a child thread like any other: the same pool, "Do not log",
    local-only and settings as its parent, nested under it in the sidebar.
    Subagents aren't branched with it; their results are already in the
    copied turns.
  - In version one, subagents can't start subagents of their own.
- **Local-only.** In a private or local-only thread, any attempt to use a cloud
  model, for any purpose, fails with an error. Nothing ever falls back across
  the local/cloud line.
- **Models page.** One area covers everything about models, with its own
  list of pages: **Overview** (one alert, three tiles: endpoints up, what's
  Backend, Clean up; compact hosts; the last calls),
  **Tasks**, **Text models**, **Image models**, **Hosts and endpoints**,
  **Downloads**, **Clean up** and **Recent calls**. Downloading a model,
  scanning and pairing are pages; a confirmation is a dialog. It covers:
  - endpoints and model hosts, each with its live status. **Add endpoint**
    takes any OpenAI-compatible URL with an optional key, declared cloud or
    local, or a native Claude Console workspace key. **Add model host**
    pairs a managed host. A local endpoint over plain HTTP outside this
    machine or the tailnet is marked **unencrypted**;
  - **Tasks:** a table of tasks against **Private threads** (the Local
    preset) and **General threads** (the user's default preset, with a menu
    to switch to another and save or edit presets). Each cell shows
    what answers that task right now and opens a side panel with its ordered
    list of models. A task can instead
    use another task's list (**Same as**), one level deep: by default titles
    follow cheap subagents, and sleep follows strong subagents. A task with no list of its own follows Chat, as before;
  - two libraries, **Text models** and **Image models**, because the two
    are managed differently. The image library is described under Images.
  - a **Downloads** page, with a count while anything is downloading: the
    queue with Cancel, finished downloads and deletions until cleared, both
    Download buttons, and **Accounts**. The libraries list no downloads;
  - the **text model library** stays usable with hundreds of models (an
    OpenRouter account, a large shared models folder):
    - one row per model, which opens to its copies on every endpoint. That
      is where groups are made, ordered and undone, and where Lyrica's
      suggestions to group copies appear. Each copy shows its **raw name**:
      the file under the models folder, or the endpoint's model ID. Search
      matches raw names too;
    - **what counts as the same model:** copies are the same weights in
      another quantisation or format. A model's identity is its base name,
      size and finetune, read from GGUF metadata (`general.basename`,
      `size_label`, `finetune`, `base_model.*`), from the hub's model card
      (`base_model` with `base_model_relation`, where only `quantized`
      makes a copy), or from the endpoint's model ID. A finetune, merge or
      adapter is a model of its own with a link to its base: never listed
      under it, never suggested for its group. A copy whose file records no
      finetune but whose name has words the model's name doesn't is flagged
      for a check, and **Not this model** moves any copy to a row of its
      own;
    - search, and filters by kind, endpoint and what a model can do (chat
      with tools, vision, embeddings, images), or groups only;
    - **starred** models, which pickers show first;
    - each picker offers only models suited to its task, so the embeddings
      task lists only embedding models and the reranking task only rerankers;
    - **Download model**, in each library's header: ask a paired host to
      download one, from Hugging Face, ModelScope, Civitai (image models) or a link (see Downloads
      under the model host);
    - **Delete** a copy Lyrica downloaded, after a confirmation that
      says where it's used. Nothing else can be deleted from the library. Lists that named it skip it, and its ID is
      kept as removed so other users' lists are tidied when they next
      unlock;
    - **Accounts:** saved tokens for gated repositories on Hugging Face and
      ModelScope, and for Civitai. Like endpoint keys, a user's own token is encrypted in
      their `user.db`, and an administrator can share one for every user in
      `self.db`. A read-only token is enough;
  - each model host's GPUs, roles, pinned and loaded models, VRAM and queue,
    with pause, through the host's dashboard;
  - recent calls: which model answered, and when a fallback was used.

  Each user manages their own endpoints and presets. Administrators manage
  shared endpoints and model hosts.
- **Fallbacks.** A preset can list several models for a task, in order. If
  the first one's endpoint is down, the next is used, and the thread shows
  which model actually answered.
  - In a private preset a fallback never crosses the local/cloud line.
  - In a general one it may, because the user chose that mix. Each model is
    marked cloud or local, and a call that fell back to cloud says so.
  - Private and local-only threads never see a general preset, so this can
    never reach them.
  - When every model in a list is away, nothing crashes or hangs: chat,
    images and speech all report the same **offline** state, naming what
    was tried. A message no model took waits and is sent when a machine
    answers again.
  - A thread, a project's new threads, the user's default and sleep can
    turn **Fallback** off: only the first model in a list answers (a group
    there keeps its copies), so a smaller model never writes in that thread
    or touches its files. When that model is away the message waits; a
    plain switch, not a quality floor, since models carry no quality data.
- **Context and pace.** Lyrica and the user both see how full the agent's
  context is and how fast the model answers.
  - After every turn, and after each request in a turn that goes on with
    tools, lyricad records prompt, total read and output tokens, the window,
    time to first token and generation time, in the call record. Counts and
    times only.
  - The top of the prompt (persona core and sections) stays as the model has
    it until a compaction rebuilds it; what changes meanwhile (topics, the
    page index, pins, project state) comes in the turn's messages. A local
    model would otherwise re-read the whole conversation on every change.
    Something deleted meanwhile (an unpinned message, a forgotten note) is
    left out of the updated section in the turn but stays in the held top
    until that compaction.
  - lyricad assembles the prompt, so it can break the total down: persona,
    the page about the user, pinned messages, memories recalled this turn,
    tool definitions, the conversation, Pi's compaction reserve, free space.
    The thread's facts line shows **Context 21%**, opening a popover with
    one bar, the parts, used of window, and the last turn's speed.
  - The turn context carries one line of numbers: context used and free,
    tokens per second, prompt tokens per second, and the tokens the thread
    has used so far, as its Tokens popover counts them, so the agent can
    say what a change cost. Two points before Pi's own edge, and never
    later than 90%, lyricad tells the agent to compact now. Fifteen points
    before that, and never later than 75%, it tells the agent to finish the
    step, save what matters to memory and compact with a summary. From 32k up
    that is exactly 90% and 75%.
  - Lyrica supplies a summary to the `threads` tool's `compact` action to
    compact the thread. lyricad hands it to Pi's compaction, which cuts
    the old entries and keeps the recent ones; pinned messages stay. It
    shows as a marker, **Compacted · 41k → 6k**, expanding to the summary.
    Pi's automatic compaction stays on at the window's edge as the safety
    net. The person compacts with **/compact** in the message box: Pi's
    summary on the chat model, with what they typed after it as its notes,
    at once, or when the agent's turn ends. It doesn't depend on the agent
    answering, so it works even when the model is struggling. While any
    compaction runs, the conversation shows a **Compacting** marker.
  - **Tokens** follows Checklist once a thread has a counted turn. Its
    popover sums every request's reads (cached reads included) as input and
    its outputs as output, each with their total, by model, with the share
    of input read from the server's cache (**Cached**) and **GPU time** for local calls (first-token plus generation
    time, including queueing and loading). Pruned call counts are retained.
    On a phone Tokens opens rows at the foot of Context.
  - Recent calls and the text library show measured speed; nothing acts on
    it automatically.
- **Reasoning level.** For models that support it, the message box has a
  thinking control (Off, Low, Medium, High, showing only the levels the
  current model offers), as in Claude and ChatGPT.
  - It is a per-thread setting, with a per-user default (Medium unless the
    user sets another, so models aren't run below their ability), and goes to the
    model through Pi's thinking level (`reasoning_effort` for
    OpenAI-compatible endpoints, the chat template's thinking switch for
    llama.cpp and vLLM models that use one).
  - Offerings carry a `reasoning` capability with their levels, from
    discovery or set by hand in the library.
  - When a fallback model can't think at a level someone chose, the thread
    says so beside the model badge rather than failing; at the default
    nobody chose, it just answers. A model whose provider won't turn
    thinking off thinks at Medium, or the nearest level it has, when asked
    for Off. Subagent roles keep their own level.
  - Thinking text stays in the thread, encrypted like the rest, shown as a
    collapsed marker. It isn't indexed for recall.
- **Model settings, saved per copy.** Each copy of a model has settings
  that last between uses, edited from its row in the library:
  - **Sampling**, for any endpoint: temperature, top-p, top-k, min-p,
    repeat, presence and frequency penalties, maximum reply length, seed and
    stop strings. A reply is capped at a quarter of the context window and
    the model's own limit where its endpoint gives one, and at most 131,072
    tokens on a local endpoint or with that limit, else 32,768 (a cloud
    provider may refuse a longer ask or check credit against it); a saved maximum above the cap is
    clamped to it. They go with every call to that copy; an empty one means
    the endpoint's default. An administrator sets them for shared
    endpoints, and each user can override them for themselves, in
    `user.db`. The library shows each value and where it comes from.
  - **Serving**, for models on a model host: context length,
    KV-cache type, flash attention, GPU layers, parallel requests and batch
    size, plus for vLLM its memory share, maximum sequences and dtype, and a
    chat-template override; for llama.cpp also **Vision** (its projector)
    and **MTP** (multi-token prediction from an MTP file or the model's own
    layers, with its draft tokens), on when the model has them. A vision
    projector and an MTP file go with a model and are never models of their
    own. They are saved on the host with the model's
    placement (administrators for shared hosts) and apply at its next load,
    with **Reload now** when it's idle.
  - **Stretch**, for text models on a host: YaRN with a factor and the
    original context, which raises the context length's limit from the
    trained length to that length times the factor, and gives llama.cpp
    and vLLM the flags their publisher documents. It is off unless set,
    since static YaRN costs a little on short prompts; a model whose
    trained length the host couldn't read needs the original context. A factor above the
    publisher's needs **Save anyway**, or Allow on the permission card, which names
    the documented factor. The host counts KV cache for the
    layers that hold one, so a hybrid model (Qwen3.5 and later) is placed
    by its real need.
  - **Recommended settings** come from the model's card. The host's fetch
    service reads the repository's `config.json` and `README.md` on
    Hugging Face or ModelScope (saved nowhere), takes the native length and
    the YaRN recipe, follows `base_model` one hop for a quantization, and
    keeps the result with the model, filled at download or by **Look up**
    in the library. Recommended values show as placeholders. The lookup
    carries a repository name and revision, never thread text.
  - Lyrica has a `models` tool in general threads. `lookup` returns a
    model's recommended settings and the host's fit estimate. `propose`
    sets a context length, on the thread's own model when none is named.
    At or under what that model is served with, it limits this thread and
    its children, with no card. Above it, or for another model, it asks the
    copy's administrator or owner on a card, since one loaded copy serves
    every thread, and applies on Allow: on a host it saves and reloads, and
    on LM Studio it loads the model again with the new context. The Models
    page shows the change at once (live sync). The same tool lists, reads
    and changes the settings of custom workflows on hosts the user manages,
    and restores their revisions (above, "Custom workflows"). Private and
    local-only threads have no `models` tool. See
    [docs/briefs/model-settings-by-asking.md](docs/briefs/model-settings-by-asking.md).
    In those threads, the agent also has `model_files` and `download_model`
    for users who manage a host. The agent downloads a model when asked,
    asks which host to use if there are several, and shows a permission
    card before downloading.
    See
    [docs/briefs/context-stretch.md](docs/briefs/context-stretch.md).
  - The context length is the window Lyrica plans for, used by compaction
    and when a group skips a member too small for the conversation. For
    other endpoints it is discovered where the endpoint reports it (on LM
    Studio, a loaded model's context), or set by hand. A thread's own
    context limit, when set, narrows it for that thread.
- **Visibility.** The current model and endpoint, with a clear cloud or local
  badge, are always visible in a thread. Choosing an endpoint, public or
  custom, is easy.
- **Shared endpoints.** An administrator can set up endpoints once for every
  user, such as OpenRouter or the GPU machine. These live in `self.db`. Users
  can also add their own in their `user.db`.
- **Hardware.**
  - Lyrica runs in a VM with an RTX 3090 (24 GB).
  - Lyrica's larger models run on the owner's workstation, on the LAN, with two RTX 6000
    Pro Blackwell GPUs. It is also the owner's gaming machine and dual-boots
    Windows, so it is **not always available**. The 3090 VM is the
    always-on base.
  - Both count as **local**: the data stays on the owner's network.
- **"Local" means on the owner's own network:** the LAN, or the owner's Tailscale tailnet.
  - A model host, SSH target or allowed host reached over Tailscale
    (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, or a `*.ts.net` name) counts as
    local, like one on the LAN.
  - Endpoints are still declared local by the user. As a guard against
    mistakes, Lyrica warns when a local endpoint resolves to an address
    outside private, loopback or tailnet ranges.
- **Model hosts: Lyrica manages the models it uses.** A small **model host** runs on
  each GPU machine: the 3090 VM and the Blackwell workstation. It serves text
  models through vLLM or llama.cpp (`llama-server`), and images through
  ComfyUI (see [Images](#images)).
  - **Containers.**
    - The model host ships as a Docker Compose file with pinned images, run
      with Docker on Linux (Podman isn't supported: the egress rules need
      Docker's own firewall chain).
    - Containers keep the GPU stacks (CUDA, ROCm or Vulkan, vLLM) pinned and apart
      from the rest of the machine, which matters on a personal workstation.
    - Windows isn't a model host: when the workstation is booted into
      Windows, it is simply away.
    - `lyricad` itself stays a native service (see Deployment).
  - **NVIDIA and AMD**, through a compose profile per vendor (CUDA or ROCm
    images; Vulkan for llama.cpp on AMD GPUs ROCm's images don't cover, and
    integrated GPUs count their shared memory). The machine needs only the
    GPU driver and the container runtime's GPU support.
  - **API access.** The operator can let their own programs use one model
    on a host through the OpenAI API, with a key the host makes and shows
    once, on a listener of its own that exists only while it is on (LAN
    port 7237, or `/v1/` on the tailnet name). That model is kept loaded
    like a pin. Unless the operator shares the prompt cache, its requests
    can't reuse or see what Lyrica's chats left in the model server's
    cache. Set only on the host's dashboard; Lyrica shows it on the host
    card (host/API.md, "API access").
  - **Optional gpu-unlock.** On GeForce RTX 20/30/40 cards, a kernel module
    can lift the half-rate FP16/BF16 tensor math at boot, before the driver
    loads. It is off unless the operator turns it on (`host/gpu-unlock.sh`,
    or `services.lyrica-host.gpuUnlock` on NixOS); install and updates never
    touch the kernel (host/README.md, "gpu-unlock").
  - **Optional CMP unlock.** A CMP 100-210's throttled tensor cores and
    PCIe link can be unlocked at each boot, before Docker, by an upstream
    unit (`host/cmp-unlock.sh`, or `services.lyrica-host.cmpUnlock` on
    NixOS), which install.sh offers on such a host and updates never run.
    The unlock doesn't survive a reboot, so the CMP's images measure the
    tensor cores at each start and pick their kernels to suit; every CMP
    behaviour is keyed on the card's PCI IDs, never its name
    (host/README.md, "CMP 100-210 unlock").
  - **Optional SGLang, a trial.** On RTX PRO 6000 cards, `install.sh
    --glm5.3f-sglang` adds one third-party SGLang image, pinned by digest and run
    like vLLM (models network, no logs), for GLM 5.3 Flash NVFP4 alone
    (host/README.md, "SGLang"; docs/briefs/sglang-glm.md).
  - **Our images, pinned by digest.** The host API and ComfyUI images are ours,
    built in CI from pinned versions. vLLM and llama.cpp use their official
    images, also pinned by digest. Nothing is pulled as `latest`.
  - **One way in.** Only the host API container can be reached from outside.
    Lyrica connects to it over mutual TLS with pinned keys (see Pairing), and
    it passes requests on to the model servers (vLLM, llama.cpp, ComfyUI).
    - The model servers sit on an internal Docker network. The host API can
      reach them, but they can't reach the internet or anything else, and
      nothing outside can reach them directly.
    - **Over Tailscale**, the stack runs its own Tailscale container. The model
      host is then a device of its own on the tailnet (for example
      `lyrica-blackwell`), and Tailscale's access rules can allow only
      Lyrica's VM.
    - **On the LAN**, the published port is bound to the machine's LAN
      address, never to every interface, because Docker's published ports
      bypass the machine's firewall. The host API also accepts only the
      addresses of the Lyrica servers it is paired with.
  - **Models folder.** Models live in a folder chosen when the host is installed (run `install.sh --models` again to change it, or Change on the host's card in Lyrica, which asks the host's root updater; the dashboard shows the folder and that command). That can
    be a shared folder on another drive that LM Studio also uses, for example.
    - It is mounted read-only into the model servers. Downloads go into a
      `lyrica` subfolder of it.
    - llama.cpp loads GGUF files from it directly, and ComfyUI finds
      checkpoints and LoRAs through its extra model paths.
  - **Downloads,** from Lyrica's model library or the host's dashboard: from
    Hugging Face, ModelScope, Civitai or an https link. A shared host takes requests
    from administrators only, and a personal host from its owner.
    - A small **fetch** service is the only container with internet access.
      It can write only to the `lyrica` subfolder, and has no GPU and no way
      to the other containers. `host-api` asks it to list a repository's
      files and to download one, so nothing needs the Docker socket.
    - Only GGUF, safetensors and ONNX files are accepted, with the small
      files a model folder needs, a voice model's raw `voices/*.bin` arrays
      and whisper.cpp's `ggml-*.bin` files, each checked for its format on
      arrival. Pickle formats (`.bin`, `.pt`, `.ckpt`) can run code when
      they load, so they are refused. A
      model that needs `trust_remote_code` is never run.
    - Each file is checked against the checksum its hub publishes, or one
      given with a link. A link without one is marked **unverified**. A file
      downloads under a temporary name and appears only once it is checked.
    - Links are https only. Fetch checks every address it connects to,
      redirects included, and refuses this machine, the LAN and the tailnet.
    - An access token for a gated repository comes from Lyrica's saved
      tokens (see Accounts) and travels with each request. The host never
      stores it.
    - **Deleting** works only on files fetch downloaded. Fetch keeps a
      record of each download, with its path, size and checksum, and deletes
      only a file in that record that hasn't changed since. A file put in
      the `lyrica` subfolder by hand, and everything elsewhere in the shared
      folder, such as LM Studio's, is never deleted. A loaded model is
      unloaded first.
    - Free space is checked first. A paused host still downloads. A finished
      model gets its offering ID at once, and Lyrica suggests adding it to a
      group of the same model.
  - **No prompt logs.** Docker keeps container output on disk by default, so
    the serving containers log nothing. ComfyUI's folders are in memory
    (`tmpfs`).
  - **No Docker socket.** The host API manages VRAM through each server's own
    API: vLLM's sleep and wake, llama.cpp's model loading, and ComfyUI's
    `/free`. It never touches the Docker socket, which would amount to root.
    A process that has used a GPU keeps a CUDA context there until it exits,
    so ComfyUI runs only while a recipe is loaded (a small gate in its
    container starts and stops it as host-api asks), and the speech servers
    (Kokoro's and Qwen3-TTS's) exit once nothing is loaded, for Docker to
    start them again.
  - **Dashboard**, served by the host API on port 7236. It shows:
    - GPUs and VRAM, loaded and pinned models, and the queue;
    - usage statistics: requests, tokens, images and time per model. Never
      prompts, results or who asked, and nothing leaves the machine;
    - pause, resume and restart;
    - the models folder, downloads, each GPU's allowed servers and free
      margin, and each model's placement and pin.

    It can be opened three ways:
    - **At the machine:** `http://127.0.0.1:7236`, with no login.
    - **From elsewhere,** for a headless host: the same dashboard over
      Tailscale or the LAN, behind a password set at first start and
      rate-limited. Over Tailscale it uses HTTPS with a real certificate for
      the host's tailnet name, from Tailscale. On the LAN it uses HTTPS with
      a certificate the host makes.
    - **From Lyrica's control panel,** which reaches it through the paired
      connection.

    It checks the Host and Origin headers, so a web page open in a browser
    can't drive it.
  - **Pairing.** A host's identity is a key it holds, not its address, so
    hosts can move.
    - On first start the host makes a key and certificate, kept in its data
      folder. `lyricad` has its own key in `self.db`.
    - On the Models page, **Add model host** takes a name and one or more
      addresses (a LAN address, a tailnet name). Lyrica tries them in order.
    - The host's dashboard shows a one-time **pairing code** (never logged),
      about 16 characters long, which expires after 10 minutes. It is pasted
      into Lyrica. Each side proves it knows the code, tied to both
      certificates as it sees them, so a machine in the middle, or someone on
      the LAN without the code, can't pair.
    - Both sides then pin each other's certificate. Every connection is
      mutual TLS with those keys: no tokens. Over Tailscale it also runs
      inside WireGuard, and Tailscale's access rules remain an outer fence.
    - **Addresses** can be edited at any time, and trust stays with the key.
      A host whose key changed must be paired again, and Lyrica says so
      plainly.
    - **Unpairing** works from either side: remove the host in Lyrica, or
      revoke a Lyrica server on the host's dashboard. Removing it in Lyrica
      also unpairs this server on the host, unless another endpoint (shared
      or any user's own) still uses that host; a host that can't be reached
      is removed anyway, and Lyrica says to revoke it there. A host can be
      paired with several Lyrica servers, such as a test instance.
    - A host that has revoked this server says **Unpaired** on the Models
      page, not down, with **Pair again…** on its card, since pairing again
      is the fix.
    - Administrators pair **shared** hosts, in `self.db`, for every user. Any
      user can pair a **personal** host, in their `user.db`, that only they
      can use. Hosts are always local endpoints, with the usual warning if an
      address resolves outside the owner's network.
  - **Management API.** Each host serves an OpenAI-compatible endpoint plus a
    small, authenticated management API: list, load, unload, status, and
    download models. Lyrica can start, stop and switch models on it.
  - **Placement.** The same host runs on every GPU machine, and an
    administrator decides what runs where.
    - The **3090 VM** is the always-on base. It holds the small text models
      (titles, embeddings, cheap subagents), a capable fallback chat model,
      and a small image model.
    - The **Blackwell workstation** runs the large models and the best image
      models when it is up. Profiles list it first and the 3090 second, so
      Lyrica keeps working when it's off, paused or booted into Windows.
  - **Pause**, for games for example, is on the dashboard and in Lyrica's
    control panel. It finishes the current job, unloads every model, and
    declines new work until it is resumed. Lyrica then uses its fallbacks.
  - **Sleep** runs on the 3090's models when the workstation is away at the
    scheduled time. A pool whose sleep model is set to the workstation only
    waits until it is back, as with any endpoint that's offline.
  - **The host manages each GPU's VRAM.** No program can grab a GPU behind its
    back:
    - **Each model has a placement**, set on the dashboard or in Lyrica's
      control panel:
      - **Auto** (the default): one GPU that fits, else split across the
        GPUs it may use;
      - **chosen GPUs**: one, or several for a model too big for one GPU,
        with how it splits (llama.cpp's split by ratio; vLLM's tensor
        parallel across matching GPUs, else pipeline parallel);
      - its own **context length** (by default the largest that fits its
        GPUs, up to what the model supports; system RAM counts only for a
        model that can't fit its GPUs at all), and for vLLM its
        **memory share**, so one large GPU holds several vLLM models side
        by side.
    - **Each GPU says what it may run** (llama.cpp, vLLM, images, speech) and how
      much memory to **keep free**, or it is left out entirely, such as a
      GPU kept for the display. A GPU older than a server's image has
      kernels for (by compute capability) never runs that server.
    - One GPU can hold several models of any mix; vLLM's share is reserved
      while that model is loaded.
    - A model split over several GPUs loads only when each has room, counts
      against each, and unloads from all at once. Unless a split is set,
      each GPU takes a share by what it has free.
    - Models can be **pinned** (always loaded, such as the embedding and
      title models). Every other model is loaded on demand.
    - A placement that can't work is refused when it's saved, with the
      reason: GPUs that don't allow that server, too little memory even
      when empty, or vLLM tensor parallel over GPUs that don't match.
    - **System RAM**, off until the operator gives the host an allowance,
      lets a llama.cpp model too big for its GPUs keep the part they lack
      in system RAM, slower but working: a mixture of experts' expert
      weights first, else whole layers. Each model opts in with its own limit; then its automatic context is
      the longest its GPUs and that limit hold, and a context set by hand
      fills its GPUs first. Spilled models share the
      allowance as models share a GPU. A model's
      per-layer embedding table, which llama.cpp never puts on the GPUs,
      can be kept in RAM from the same allowance instead of being read
      from the file as needed.
    - When a model needs room, the host unloads idle models, least recently
      used first. It never unloads a pinned model or one in use, and stops
      ComfyUI after it has been idle a while. ComfyUI takes a recipe's
      memory during each job and frees much of it after, so a GPU holding
      a recipe counts at least the recipe's measurement: another model
      can't load into the room its next job needs.
    - Requests wait in a queue per GPU (a split model waits for all of its
      GPUs). The host serves chat first, then
      images, then background work. Lyrica doesn't yet mark sleep or cheap
      subagents as background, so they run as chat (docs/contracts.md,
      Planned). If a request
      can't fit, it fails with a plain reason, such as "the GPU is busy with a
      chat model", rather than running out of memory. Lyrica's text, voice,
      embedding, image and video requests wait up to 15 minutes first, so a
      very large model can load or another recipe's images finish, and a
      chat thread says what it waits for; then the next model in the list
      is tried.
    - A llama.cpp model's placement is measured by llama.cpp itself before
      it loads (the router reads the file and the preset and reports each
      GPU's weights, cache and compute buffers, allocating nothing), and a
      GPU found short moves more of the model to system RAM; the estimate
      decides only when there is no measurement. Each model's VRAM use is
      then measured per GPU at load with each
      placement, keeping the larger saved value. After its first attributable completed request,
      the host keeps the larger measurement, including buffers grown on first
      use, so eviction counts the memory they free. A measurement larger
      than a GPU's room is set aside for the estimate. The
      control panel shows each GPU's use, what is loaded, and the queue.

## Images

Lyrica can create and edit images, the way ChatGPT does: the agent writes
an image prompt from the conversation, checks the result, and tries again
if it's off.

- **One `image` tool**, with `create`, `edit` and `upscale`, and `reject`,
  `pick` and `clear_rejected` to sort the agent's attempts (2026-10-26).
  - The agent picks **fast** or **quality**, never a model; leaving it out is
    fast (2026-11-13).
  - The presets' **Fast images** (`image.fast`), **Quality images**
    (`image.create`) and `image.edit` tasks decide what those
    mean, so the router's rules apply as for text. Private and local-only
    threads use local image models only.
  - Each recipe or cloud image offering is tagged **fast**, **quality** or
    both (2026-10-12). Each tier has its own list (2026-11-13) holding only
    models tagged for it or both; a tier takes the first model in its list
    whose tag matches, and falls back down the same list. Fast images with
    no list yet goes down Quality images'. Cloud adapters map the tiers to
    low and high quality. **Use for** in each host's
    recipe block on Image models saves the tag at once; cloud model blocks
    there and in Hosts and endpoints save Use for and the Image generation
    and Image editing switches at once. It is an optional
    `useFor` field in the host's `recipes.json`; cloud tags and image/edit
    flags live in the offering's existing hand JSON. Absent means both.
  - Results go to `images/` in the thread's encrypted folder, with prompt
    metadata removed, and return to the agent as image content with text naming
    the model and host or endpoint that made them. Messages and
    `tool_end` carry image paths, model and create tier; the prompts stay in
    encrypted tool calls. The authenticated file API serves the thread's
    folder only. The web shows inline thumbnails, model and tier facts,
    a lightbox and image actions.
  - The agent **rejects** an attempt that misses the prompt before trying
    again: it moves to the images folder's `rejected/` and stays the user's.
    The chat folds a turn's rejects into one closed group and shows the chosen
    or latest attempt on its own after it. **Pick** brings back an earlier
    attempt the agent prefers. From the eighth reject in a turn, the tool
    tells the agent to stop, pick the closest and ask the user. **Clear
    rejected** deletes the thread's rejects for good, only when the user asks; the files, thumbnails and records go
    with them, and with the thread.
  - A content refusal stops fallback and shows `image_refusal`, with small
    text links Edit message, Resend and Try <model>. Edit message copies the
    source into the composer only while it is the last user message; Try
    offers the next eligible model on another endpoint in the current task
    list. Each retry checks privacy again, saves its
    result in the thread, and leaves the saved task lists in place.
  - Exact layouts and diagrams are HTML or SVG rendered to PNG by the
    sandbox's headless Chromium with internet off, not image-model calls.
- **Local images** run on **ComfyUI**, inside the model host on a GPU machine
  (on a CMP 100-210, stable-diffusion.cpp in its place: host/README.md).
  ComfyUI supports new open models (Krea 2, Z-Image, Qwen-Image, SDXL, and
  editing models such as Qwen-Image-Edit) as they appear. It is contained,
  because as it ships it has no login, runs every plugin with full rights, and
  saves prompts into images and history:
  - it listens only on the GPU machine, runs as its own user, and has no
    internet access;
  - there is no plugin manager, only a few custom nodes pinned to reviewed
    commits;
  - its input, output and temp folders are in RAM, image metadata is off,
    results come back over its websocket, and its history is cleared after
    every job;
  - Lyrica reaches it only through the model host's paired API (mutual
    TLS), which fills workflow templates: those kept in Lyrica's
    repository, and **custom workflows** a host's manager added (decided
    2026-11-07). A job names a recipe and gives values; it never carries
    nodes.
  - **Custom workflows** live in the host's data folder, per host. A
    manager imports ComfyUI's Export (API) file or edits a built-in
    template's workflow for one model (the model gets its own revision of
    it on first save; the built-in stays as shipped for the other models
    on it and for updates, and the model can go back to it), and edits it
    on Image models' Edit workflow page as a form,
    as a node graph like ComfyUI's (adding, linking and deleting nodes
    from the host's node list) or as JSON. Lyrica may change an existing one's settings when the user
    asks (`models` tool), never add nodes. The host checks every save: only
    blanks it fills, its own websocket outputs and no other node that
    writes files, input files only through blanks, and node types
    ComfyUI reported; a workflow needing a node ComfyUI lacks saves but
    does nothing, and every job checks the workflow again against the
    nodes ComfyUI reported on that start. Each save keeps the version it replaced (50 at most), and
    any revision can be restored. A missing custom node joins the ComfyUI
    image only through a reviewed pull request that pins it; there is still
    no plugin manager. See
    [docs/briefs/custom-workflows.md](docs/briefs/custom-workflows.md).
  - **Copying a model to another host** takes the whole model: recipe,
    custom workflow and files. A file the target has is used where it is,
    one from a hub downloads there again, and any other is carried by
    lyricad from the source's models folder into the target's uploads,
    a piece at a time, so hosts never call each other and fetch stays the
    only writer of `lyrica/`. See
    [docs/briefs/copy-recipe.md](docs/briefs/copy-recipe.md).
- **Image models are recipes.** An image model isn't one file: most need a
  diffusion model, one or two text encoders and a VAE, unless a checkpoint
  holds them all. A recipe names each part by its role (and an encoder by its
  slot, such as T5 or CLIP-L), any LoRAs built in with their strength, the
  workflow template for its architecture (one per architecture, not per
  model), and default settings (steps, CFG, sampler, size). Lyrica calls
  recipes, never individual files, except for a LoRA the user asks for by
  name (below).
  - **Parts are shared.** One T5 encoder or VAE serves several recipes. Each
    part shows its raw file name, size, precision and which recipes use it.
    The host measures VRAM per recipe after its first job.
  - **Identity** follows the text rule. A recipe is its diffusion model plus
    its built-in LoRAs: a lower-precision encoder makes a copy that differs,
    and a built-in LoRA that changes the results (a Lightning LoRA, a style)
    makes a model of its own, linked to its base.
  - **Where recipes come from,** borrowing from Invoke's model manager:
    - **Starter recipes** shipped with the host for each supported
      architecture, with each part's known-good file and checksum. Download
      model fetches only the parts the host doesn't have.
    - **Scan folder:** the host reads each safetensors header (tensor names
      only, never loading the file) to tell a checkpoint, diffusion model,
      text encoder, VAE or LoRA and its architecture. Files are used in
      place, never copied or deleted. Lyrica proposes recipes from matching
      parts, and offers to download missing ones. A proposed recipe does
      nothing until the user confirms it (an administrator on a shared
      host). Proposals wait on a **To review** page of their own, with a
      count on the Image models tab: grouped by host, filtered by ready or
      parts missing, with **Use**, **Download parts** and **Ignore** for one
      or many at once, so a scan that finds dozens of files stays easy. A
      file with no template for its architecture is kept as a file.
    - Hugging Face, ModelScope and links, as for text models, and Civitai.
    - Unlike Invoke, parts are fixed in the recipe rather than chosen for
      each image, because the agent makes the call. LoRAs are
      the exception, and only when the user asks for one.
  - **LoRAs for one call** (2026-10-30): when the user asks for a LoRA by
    name, at a strength or at 1, the `image` tool (create, edit and
    clips) adds it for that one call. The library is every LoRA file on
    the user's model hosts; each recipe lists those whose architecture
    fits it, and the host refuses any other. A name matches loosely, and
    a model that takes every LoRA asked for goes first; any model passed
    over for lacking one is said, and a name no model takes fails with
    the list of LoRAs there are. The recipe itself doesn't change.
  - **Editing a recipe.**
    - **Change** on a text encoder or VAE lists every file on that host with
      the same role, slot and architecture, from Lyrica's downloads or the
      shared folder, plus **Download another**. A custom VAE or encoder is
      chosen this way.
    - **Add a part** adds a LoRA with its strength, or a VAE or text encoder
      used instead of a checkpoint's own. A VAE or encoder keeps the model
      the same. A LoRA changes the results, so by default it saves a new
      model linked to the original, which stays as it was.
    - LoRAs and added parts can be removed again.
  - **The image library** lists recipes, and by type (checkpoints, diffusion
    models, text encoders, VAEs, LoRAs, unused files), filtered by
    architecture. Deleting a recipe deletes only the parts Lyrica downloaded
    that no other recipe uses, and says which it keeps and why.
  - Quantized GGUF diffusion models run through one more pinned custom node
    (ComfyUI-GGUF), so smaller GPUs can use them. Masked edits on
    Qwen-Image 2.1 run through another (LanPaint).
- **Upscaling** uses **SeedVR2**, through its pinned ComfyUI node
  (ComfyUI-SeedVR2_VideoUpscaler). It's an image model like the others: a
  recipe of its DiT (3B or 7B, at FP16, FP8 or GGUF) and its VAE, with
  defaults such as the scale and the largest size. The task
  `image.upscale` has its own list in each preset (7B on the Blackwell,
  3B on the 3090), and the `image` tool offers `upscale`. The same recipe upscales whole clips
  (`upscale_video`, 2026-10-31): the host runs a clip's frames through
  SeedVR2 in batches and keeps its frame rate and sound, from the same
  list, so no clip reaches a cloud model.
- **Videos** (2026-10-28): video models are recipes too, on the same
  ComfyUI: Wan 2.2 (TI2V 5B for a 24 GB card; T2V and I2V 14B, whose two
  experts and their speed LoRAs are one recipe, in fp8 or as Q5 GGUF
  quants for a 24 GB card; RIFE frame interpolation takes their 16 fps to
  32), LTX-2.5 and MiniMax H3
  (both with sound, for a 96 GB card). A recipe makes a clip from a prompt
  (`video`) or from a first frame (`animate`); its template sets the frame
  rate, frame grid, size step and longest clip, and the host answers with
  an MP4 and a poster, sent back over ComfyUI's websocket so nothing
  reaches disk. One clip runs on one GPU; a host with several image GPUs
  runs a ComfyUI on each, so clips and images run side by side. The task **Videos** (`video`)
  lists those recipes in each preset; the `image` tool's `video` and
  `animate` actions make a clip (no new tool, principle 8) in the
  background: the call returns at once, so the turn ends and the chat goes
  on. When ready, the clip shows as an agent message in the thread and wakes
  an idle thread to say so (a failure is a notice that wakes it too; Lock,
  a shutdown or deleting the thread stops it). It is stored
  in the thread's `videos/` with its poster as its thumbnail, so deleting
  it deletes the poster. The chat shows the poster with a play button and
  plays the clip in the browser's own player. Only model hosts make clips,
  so a first frame never reaches a cloud model. A SCAIL-2 recipe (2026-10-29)
  does `motion`: an image's subject moves as the person in a driving clip
  moves, frame for frame, with SAM 3.1 finding the person in both, and
  the `image` tool's `motion` action uses it (an image and a workspace
  clip), through the same Videos list. A recipe whose template has a
  continuation (MiniMax H3, 2026-10-30) makes videos past its longest
  clip, up to 60 s, as near-equal clips no longer than its longest clip
  (15 s for H3; a video that fits one clip is never split) chained on the
  host, each starting from the last 22 frames and sound of the clip so
  far, joined into one MP4; the `image` tool's `extend` action makes an
  existing clip longer the same way. Each recipe's longest video is
  listed, and a longer request skips models that can't make it. A MiniMax
  H3 VFX Edit recipe (2026-11-08) does `edit_video`: a clip changed as an
  instruction says (night for day, a red coat), keeping its motion, timing,
  camera and sound, up to its longest clip; the `image` tool's
  `edit_video` action uses it through the same Videos list.
- **Looking at images** (2026-10-25): the task `vision`, **Look at
  images**, has its own list of models with vision in each preset, chosen
  by the person (a plan's model, a local one, or a paid one they add).
  A model with vision of its own always looks with it. A thread's or
  subagent's model without vision gets the `look` tool (2026-11-15, the
  owner: "its only job will be to read images and act as a set of eyes"):
  the Look at images model gets only the images, or a clip's stills, and
  the agent's question, and answers in words, so the chat model keeps the work and
  the conversation never reaches the vision model. With no list, a local
  model with vision looks. This replaced switching a subagent to the
  vision model for the rest of its work.
- **Cloud image services** are cloud endpoints like any other. The provider
  table selects by endpoint kind: OpenAI-compatible image generation and
  editing with a key (any marked image model), and the ChatGPT plan's own
  Responses endpoint and built-in image tool with the plan token. The plan
  supports create and maskless edits; masked edits skip it. Grok images are
  unsupported. They're used only where cloud is allowed. Host recipes retain
  their defaults; cloud adapters map fast and quality to low and high.
  Hosts and endpoints distinguishes plans from keyed services with their
  plan or API key pill; cloud rows also show Text, Vision and callable Image
  capabilities. A plan's facts show its kind, "only you" and an explicit
  signed-in account when supplied, rather than a placeholder URL; keyed
  services show a masked key suffix beside their URL. Every model choice
  names its endpoint, so copies of the same model remain distinguishable.
  Add endpoint suggests ChatGPT for the plan and OpenAI for api.openai.com;
  names remain editable and accept capital letters.
  Outages and limits fall down the list; content refusal stops with the fixed
  `image_refusal` code, without provider text, except that a Codex that
  declines is quoted, since it is the user's own agent. No more image calls
  run in that turn.
- **Photos of the user** get no rule of their own (decided 2026-12-07): a
  photo the user uploads, or an image made from one, goes wherever the
  thread's models go, under the thread's privacy and local-only rules like
  any other image. There is no reference-photo folder; the user uploads
  photos into the thread that uses them.
- **Wireframes and diagrams** are drawn as code (HTML, SVG or Mermaid) and
  rendered to an image by a headless browser in the sandbox. Image models are
  poor at exact layouts and text. Storyboards suit the image models, with
  reference images keeping characters consistent.

## Voice

The user can speak to the agent and hear its answer in English and Mandarin.
Speech is two model tasks, **Dictation** (`speech.transcribe`) and **Read aloud**
(`speech.speak`), resolved by the router like any other task, so private and
local-only threads use local speech models only.

- **Where it runs.** `lyricad` routes each call and holds the audio only in
  memory; it runs no models. Locally, dictation runs Whisper
  (large-v3-turbo) on the model host's vLLM, and speech synthesis runs in a
  **speech** container on the host, contained like ComfyUI: our image,
  pinned by digest, no internet, `tmpfs`, no logs. Both are pinned on the
  always-on 3090. Cloud speech is a cloud endpoint like any other (OpenAI
  first). The browser's own speech features are never used: Chrome sends
  dictation to Google, which can't keep the local/cloud line.
- **Picking a cloud Dictation model is the consent.** A general thread's
  audio goes to a cloud model only when the user put one in the General
  column's **Dictation** list or the thread's Dictation select; no dialog
  asks again (the owner, 2026-11-16, replacing the 2026-10-11 per-thread
  warning). With no General list, Dictation uses the Private column's
  list, so nothing reaches the cloud unpicked. A plain endpoint's
  transcription models are known by name (an ID containing `transcribe`
  or `whisper`, such as OpenAI's `gpt-transcribe` and `whisper-1`), or
  marked by hand when added. Read aloud uses the agent's message text and
  follows the router's rules alone.
- **Nothing is kept but text.** Audio is never written to disk or logged,
  in `lyricad`, on the host or in the browser. What the user says becomes
  their message's text; call records hold the model and the seconds of
  audio, never text.
- **Dictation.** The mic records until it is pressed again; the clip is
  transcribed and the text goes into the box at the caret, to edit and send.
  Escape throws the clip away. A clip is at most 10 minutes.
- **Read aloud** on an agent message reads it as the audio arrives, the
  first sentence alone and then a paragraph at a time, skipping code, tables and links. Stop reading, the mic,
  sending, another Read aloud or leaving the thread stops it; only one thing
  plays at a time. A message with no agent text (only cards and markers)
  has no Read aloud.
- **Read aloud while agent writes** is a per-user setting, off by default:
  speech may not keep up with the model on every host. With it on, Read aloud
  also appears on the streaming reply and follows it to the end; the finished
  message then owns that reading. Nothing is read unasked:
  reading every reply belongs to voice conversation.
- **Voice settings.** Each speech model's copy offers voices; the voice for each
  language and the speed are per-copy settings. An administrator sets the
  shared voice and each user can choose their own. Cloning a voice from a
  recording is out of scope.
- **Later: voice conversation.** A state of the message box in any thread,
  never a kind of thread and never saved. The wave button in the empty box
  turns it on; End or Escape turns it off, and so do switching threads,
  leaving the page or locking a phone. Mute stops the mic and stays in it.
  - The box keeps its shape: placeholder "Listening…", and Mute, End and
    the elapsed time in the row beneath, in place of "+" and the mode word.
  - Typing pauses listening; a typed message is a normal turn, and the
    reply is still spoken. A spoken message is stored as its text with a
    `spoken` flag.
  - While it is on, the turn context says the user is listening, so the
    agent answers in speakable sentences. Speaking over the reply stops
    the turn as Stop does, and what was said becomes the next turn.
  - Reading every reply aloud happens only here, never as a setting.

## Projects

A **project** is one place for a stream of related work, as in Claude's
Projects: a running conversation, the **project chat**, where the user drops tasks,
updates and questions as they come, and **threads** that Lyrica starts for
the work and keeps track of. Agreed 2026-10-10. The back end, sleep's
project page and the web part are built. Recent calls can be filtered by project. The briefs are
`docs/briefs/projects.md`, `projects-web.md` and `projects-sleep.md`.

- **A project is a top-level thread marked as a project**, and its threads
  are its child threads (see [Models and endpoints](#models-and-endpoints)).
  So everything a child thread inherits holds: the project's pool,
  local-only, "Do not log", mode and workspace settings, narrower or the
  same, never wider. A project is in one pool; a private project is private
  all the way down. Depth stays 1: a project's thread delegates to
  subagents but starts no threads, and a project can't hold a project. A
  thread belongs to its project for good.
- **Bringing recent work into a project** (principle 1): the back end lists
  up to ten recent logged top-level non-project threads of the same pool.
  Selected threads supply a bounded read for that project-chat turn only,
  through `openThreadView`; a local-only thread is listed or read only for
  a local-only project chat. `threads draft` keeps unsaved Goal and
  Instructions in encrypted user.db, separate from the saved settings;
  only the user's Save applies them, and discard removes them.
  `threads fold` suggests existing thread IDs; the user applies one or all
  from the call. Folding moves the thread and its child threads under the
  project, retaining their state, checklists and wake-ups, with cards;
  child threads become siblings so depth stays one. Cross-pool moves,
  projects, subagents, already attached work and local-only work into a
  cloud-capable project chat are refused.
- **Continue as project** creates a new pinned project in the source
  thread's pool, copying its workspace grants, model preset and overrides,
  and local-only switch. The first message links to the source and asks for
  editable Goal and Instructions drafts, using the source's own model.
  Its child threads move under the project with their state intact. The
  source conversation stays in its original thread; that turn asks for drafts
  without directions to suggest folding the source. These back-end
  operations are in `daemon/src/routes.ts`. Empty project chats show three
  secondary starters: Set up from recent work (the existing dialog with
  recent threads checked initially), Add repository (the existing popover),
  and Make a plan (a separate Plan thread in Plan mode, which proposes
  the plan and then suggests the project's threads on its own card). Move to project in a top-level
  thread menu lists pinned and recent projects of its own pool, keeping
  local-only work in local-only projects. It shares the Fold in card confirmation,
  listing children and losses before anything moves. The unticked access
  checkbox widens project grants before folding; losing cloud models when
  the project is local-only is listed and cannot be restored by that checkbox.
  Project settings opens drafts unsaved, with Save and Discard draft.
- **Lyrica coordinates in the project chat.** The persona stays the same;
  only the guidance and context differ. Lyrica answers a quick question in
  place, starts a thread for each piece of work (several tasks in one
  message become several threads), sends a follow-up to the thread already
  on it and says which, and posts only what needs the user. When the user
  asks for proposals first, Lyrica suggests threads instead of starting them.
  The agent saves how the user wants the project run ("two at a time", "only
  post when something is done") as a project note and follows it as guidance,
  not a hard limit. Every folder in the project chat is read-only, including
  its own folder and `/shared`: the project chat reads them and runs checks,
  but the threads it starts make every file, which the chat reads in their
  folders (grants and clones decided 2026-10-19, after a run built a whole
  game in the project chat despite the guidance; the project chat's own
  folder 2026-10-20, after three runs built in it instead). The project chat's
  `/tmp` lasts between commands, for drafts such as an issue body
  (2026-10-25). A requested report is a file too: a thread writes it, with
  its task including everything the agent has already found or drafted. The
  project chat links the report (2026-11-11, chosen over a writable folder
  for the chat after one looped with nowhere to put a report).
- **Code builds run scaffold, parts, merge** (principles 1, 6 and 8).
  A `code: true, base: true` thread scaffolds the original checkout and
  resolves; parallel `code: true` parts each get worktrees of their writable
  host-folder repository roots, then a `code: true, base: true` merge thread
  merges their branches and tests after each merge. Conflicts and red tests
  go back to the owning thread; the merge thread deletes merged local
  branches with `git branch -d`, which asks nothing. The project chat stays read-only. Base threads hold no exclusive
  lock on the original checkout (2026-10-25; one hold was enforced from
  2026-10-21 until the restriction led the agent to resolve threads with work
  in them): nothing serialises two base threads' writes, so the guidance runs
  them one after the other and each can read the other's checkout first. Part grants keep the original
  checkout read-only and `.git` writable; their own folder holds the writable
  worktree. Resolving removes clean worktrees, keeping branches; dirty
  worktrees stay with a note of their path. Deleting a thread removes its
  worktrees, dirty or not, keeping branches. Failures to make a worktree
  leave that folder as granted, with a reason in the prompt and card. Forge
  clones keep their existing behavior. Outside projects, the plain thread
  codes in place and keeps the base; requested `code: true` children get
  worktrees and branches too. The plain thread merges them itself, starting
  a merge thread only if the user asks. The
  shared delegate helpers serve threads too; no process, tool or setting added.
- **Threads hang off messages.** Each thread is anchored to the message in
  the project chat that started it: the agent's reply, or a message the user picks with
  **Start a thread**. A branch of the project chat is a thread of the
  project, anchored where it branched. A branch of one of the project's
  threads is also a thread of the project, beside its source rather than
  under it (its parent is the project chat, its anchor the source's), so
  depth stays 1.
- **Threads talk to each other.** Besides parent and child, any thread of a
  project can message any other thread of the same project. The message is
  that thread's next turn, marked as from the sender (a mark only `lyricad`
  writes), and shows there, so every exchange can be read where it landed.
  At most 3 such messages per turn to any one thread, and waking an idle thread counts against
  the at-once limit. Such a message follows the same rule as a child's
  update to its parent: a project's threads share its chat's local-only
  switch, so a local-only thread's message only ever reaches local-only
  threads. A thread can also read another's latest messages
  (logged threads only), and the project chat can stop a thread's turn.
  When a thread working on a task stops with an error or finishes without
  posting an update, the project chat is told, as for any child thread.
- **Question cards** (principles 1 and 6). Hosted plain chats, project chats
  and project threads ask the user with `threads ask`: one question, two to
  four options with consequences and one recommendation, plus optional
  context. Ordinary children ask their parent instead; subagents keep
  `ask_parent`. A card can be answered in the conversation, on its project
  thread card or in Notifications. A tap sends the chosen label as an
  ordinary user message with lyricad's answer mark; typing closes the card
  as answered in words. Replacement, the user's Stop and Resolve withdraw
  it. Each thread has one open question; closing it clears Waiting on you
  at once. Only the user ends a wait on a card (their question, or an
  approval): another thread's message is held until they answer, and no
  thread can resolve the wait away, so no thread's yes stands in for
  theirs. Saying `needsYou` in a message to the project chat is status, not
  a card: the chat's reply reaches that thread and settles it, so a builder
  can ask who should put a decision on a card.
  Only pointers and closing state live in pool.db's `questions`; all words
  stay in the encrypted thread log. Lyrica asks once, recommends first, keeps
  working on reversible steps and stops before an irreversible one.
- **States:** Working; **Waiting on you** (an approval, an update that asks
  the user something, or a failed turn); Queued (started past the at-once limit,
  32 per user; it waits its turn instead of being refused); Idle;
  **Resolved**. A thread is resolved by the user, by Lyrica when its work is
  delivered and nothing is owed, or after 7 days with no activity; a message
  in it reopens it.
- **Lyrica watches project threads** (2026-10-11; a project setting, on by
  default; since 2026-11-12 one switch, **Check on threads**, with waiting
  on threads in a turn, after the user turned off the waiting and still saw looks). When the user writes in one of the project's threads,
  a thread posts an update, a thread's turn ends with an error, or a thread
  starts waiting for an approval, a **look** follows a little later,
  batched across threads (2026-10-12: a look costs one small call, not
  a turn). It is one call to the **Watching threads** model (a task that
  follows Cheap subagents unless set), through the project chat's own
  model settings, so a private or local-only project's look stays local. It
  sees the agent's name, the project's goal and instructions, its threads' lines,
  what was said, and what the last three looks told threads, and answers
  which threads to tell (at most 3, open ones of this project, one or two
  lines each, never a thread it was about unless that thread asked
  something, which `lyricad` checks) and, rarely, one line to raise with the user. Each line goes to its
  thread as a message from the project chat. The look is kept in the
  project chat as a short entry, without a turn: which threads it was about
  and why, and who was told what, never the quoted words. Only a raise
  starts a project-chat turn, on the chat's own model, with that entry and
  the raised line. A thread that isn't logged is left out, and so is a
  local-only thread unless the project chat is local-only too, since the
  call quotes the user's words. Every look counts toward a run of 3 in a row
  without the user; past it, the user's messages and updates bring no look until the user
  writes in the project again, and a failure or an approval still brings
  one, which tells no thread but may raise, so threads can't keep each
  other going. Each failure or approval counts once a turn, and is said
  only while it still holds (2026-12-09: looks raised a failure after
  the thread was working again, and an approval already answered). With the
  switch off, nothing is looked at.
- **Context set once.** Every thread of a project starts with the same
  project context, assembled each turn in its own budget:
  - **Goal**: one line the user writes.
  - **Instructions**: Text on the project's page in memory, User
    introduced, so authoritative and never rewritten by sleep. The user
    writes them, and the project chat may save them too (`threads
    instructions`); while the project's **Ask first** is on, the agent's
    change waits as a draft the user saves or discards. Lyrica may enable
    **Ask first** at the user's request; only the user turns it off.
  - **Project knowledge**: the rest of the project page, kept by sleep from the
    project's notes and threads, citing them.
  - **Project notes**: notes Lyrica wrote in any of the project's threads since
    the last sleep (found by their citations, not stored apart), so a
    decision remembered at noon reaches a thread started at one.
  - In the project chat, the list of its threads with their state, what
    each waits on and the first line of its last update.

  All of it is in the project's pool, so a private project's memory never
  reaches a general context or a cloud model. An unlogged project keeps no
  notes and no page from sleep; its instructions still apply.
- **Files.** The project chat's folder is the project folder, granted to
  each of its threads (read-only to a read-only thread), shown in each
  thread's Files panel as a root named after the project. A folder,
  machine or repository taken off the project chat leaves its running threads at once
  (decided 2026-10-11; folders in
  [briefs/folder-narrowing.md](docs/briefs/folder-narrowing.md)). Two threads may
  write one file; the guidance calls for a subfolder per thread for its outputs.
  **A thread family reads each other's folders** (2026-10-25): every
  thread of a project, or a thread and its children outside one, mounts
  each other member's folder read-only at `/thread-workspaces/<id>`,
  worktrees and git state included, so work is handed over by path and
  the project chat sees what its threads have on disk before starting
  another. The family also shares the topmost thread's `shared/` at
  `/shared`, where each thread writes only in its own `/shared/<id>/`. A
  local-only member's folder never reaches a member that may call the
  cloud, nothing crosses pools, and a member started with fewer folders
  gets none of the others'. Messages carry words, not files: the threads tool refuses long or
  encoded ones (docs/workspace.md, "Handing files over").
- **What the user sees:**
  - In the sidebar a project is a thread row with a project icon, its
    threads nested under it with their state and unseen count, resolved ones
    folded under one **Resolved** row, and an amber dot on the project when a
    thread waits on the user. Projects sit in the thread list, sorted and grouped
    like any thread, and a project is **pinned** when it is made (New project
    or Make project), so it stays at the top; Unpin works as for any thread.
    **New project** is on the context menu of the thread list's empty space;
    it opens an empty project chat, like New thread. The Sort menu can show
    only projects or leave them out.
  - The project chat's facts line adds **Threads** with a count, opening the
    threads panel from the split width and a popover grouped by state below
    it, and **Tokens** for the whole
    project. Tokens opens model shares, Total, **By thread** (This chat
    first, then threads by tokens), and a project-filtered **Recent calls**
    link. On a phone Tokens is at the foot of the Threads popover.
    Its actions are **Project**, **Files** and
    **Settings**, which here opens the project's settings.
  - **Thread cards:** one per thread, under the message that started it,
    updated in place: title, state, what it waits on, the first line of its
    last update, and the files it made. A card waiting on the user is covered by
    the chat's pending bar. **Suggested threads** is a card like the plan
    card, with **Start** per thread and **Start all**.
  - **Project settings** is the page the chat's **Settings** opens,
    with **Pause** in its header and five sections, each with its own
    Save: Project (Goal; Instructions with the **Ask first** switch and a
    link to the project page in the memory browser; Group), Threads
    (**Check on threads**; the model, thinking, fallback and Code mode new
    threads start with), Access (the **Folders**, **Machines**,
    **Repositories** and **MCP servers** every thread of the project
    inherits, narrower or the same), Code (Install, Checks, Command
    rules) and Files (Files | Images | Videos), where the project folder
    is managed. A **Chat settings** link under the sections opens the
    project chat's own models, network and local-only in its drawer.
    Files in the chat's header stays the quick view.
  - **Paused** stops the project's working threads and starts nothing new.
    **Hide** stops it too. **Delete** forgets the project chat, its threads,
    its page, the notes that came only from it, and its folder.
  - **Waiting on you** is a type in Notifications.
- **Checklists** (2026-10-12). Any thread with the `threads` tool keeps a
  short checklist of its own work (`threads steps`: up to 12 steps, each
  todo, doing or done), stored in its pool. The person follows a thread's
  progress on its card and header instead of reading it, and its parent or
  project chat sees where each thread stands in `threads list`. A display
  switch, **Checklists**, turns it off for the person who prefers the
  messages alone; then the agent isn't offered checklists.
- **Wake-ups** (2026-10-12). Any thread with the `threads` tool can set
  a one-shot wake-up for itself, `threads later` with minutes
  (1 minute to 7 days) and a note to itself; at that time the note starts a turn there, marked
  as a wake-up (a mark only `lyricad` writes), or joins the running turn.
  It wakes only the thread that set it. At most 3 wait per thread; wake-ups
  and routines together fire at most 24 times per thread in a rolling day;
  at the cap, wake-ups wait and new wake-ups are refused. It counts against the
  at-once limit, waits while its project is paused, and a locked user's
  fire at unlock, saying when they were due. Stored in the thread's pool,
  so it survives a restart. The user sees **Wake-up** and the next time in the
  thread's facts line, with Remove on each, and the time on a project
  thread's card.
- **Routines** (2026-10-12). A routine is a recurring wake-up, for
  project work and for life routines alike, set up by the user through Lyrica
  (`threads routine`). It belongs to one thread and has a schedule: daily,
  weekdays or weekly at a time, yearly on a date, or every N hours (at
  least 1, at most 168). Each time it fires a turn there, marked as a routine,
  with the note Lyrica wrote when it was set. The agent may open a new thread
  when the routine calls for it; the Sleep rule that items never open a thread
  is about unasked dream content and doesn't apply to a routine the user
  asked for. At most 10 routines belong to a thread, including paused ones.
  Paused routines, queued threads and paused or hidden projects wait;
  routine turns share the child at-once limit, including in standalone chats.
  A working last run or the shared cap of 24 fires per thread in a rolling
  day skips the run and advances the next time. Missed runs otherwise fire
  once after unlock, saying how many were due. Stored in the thread's pool,
  so privacy follows the pool. The user sees **Routine** and the next time in the thread's
  facts line, and every routine in **Settings → Routines**, with its title
  and purpose tooltip, **Pause**, **Resume** and **Remove**. Optional display
  labels are separate from execution notes and can be edited without
  rescheduling or cleared; untitled routines show "Routine" and their ID, and
  an honest destination fallback for their purpose.
  One-shot reminders stay wake-ups; a calendar is Later.
- **CI wakes** (2026-10-13). A pull request a run opens through its relay
  is watched by `lyricad`, so its thread doesn't schedule its own wake for
  CI: when every check on the head commit finishes, or someone else reviews
  or comments, the thread gets one turn, marked as a wake-up, with a
  metadata-only note `lyricad` writes (the pull request number, the commit's
  short hash, check names and results, review authors and kinds — never
  log or comment text). GitHub is polled every 2 minutes; a Forgejo or
  Gitea account whose host resolves into the deployment's network also gets a signed
  tailnet webhook that nudges a poll at once, and polling stays as its
  fallback. A merged or closed pull request ends the watch with one more
  turn saying so (2026-10-23), unless Lyrica's own account merged it. A note
  whose checks didn't all pass asks the agent to read the failing log and
  push at least one fix before calling it blocked (2026-10-24). The agent
  may call a failure flaky only once re-running just the failed jobs passes,
  and unrelated to its changes only once a base-branch run's log shows the
  same test failing (2026-10-25).
  A re-run that finishes on the same head wakes the thread again (a GitHub
  re-run is a new check run; a commit status counts only when its result
  changes); an unfinished check suite counts as a pending check, so a
  workflow between its jobs doesn't read as finished. A pull request a
  subagent opens wakes the thread that delegated to it. `threads watch`
  with `pr` (`owner/repo#number`) watches an open pull request in one of
  the thread's repositories that the agent's sandbox didn't open, such as one
  opened by hand or whose watch ended (2026-10-24).
  Watches are stored in the thread's pool like wake-ups, at most 10 per
  thread, and share the at-once limit and paused projects with wake-ups,
  but have their own cap of 48 wakes a day per thread, so a busy pull
  request neither spends nor waits on the ordinary cap of 24 wakes (2026-10-24).
  `threads later` stays for everything else.
- **Not in projects:** moving an existing thread into a project, and
  sharing a project (Share with copies one thread; a Lyrica file exports
  and imports a whole project).

## Machines

Lyrica works on the owner's other computers: a VM, a single-board computer, the
NAS, and Proxmox nodes. Decided 2026-10-11 from
`/mnt/project-files/remote/proposal.md`, which surveys what other agents do.

- **Agentless.** Nothing of Lyrica's is installed on a machine. An SSH
  machine is reached with Lyrica's own SSH client and a dedicated account
  there, or the user's own account when they choose it, after warnings
  that it gives the agent everything that account can do (its files, keys,
  signed-in tools and groups), and typing the machine's name; a **Proxmox** machine is reached over its API with a token. No
  Lyrica agent on the machine, no full-power server as VS Code and Zed
  install, unless real use hits a wall (a Windows machine, or policy that
  must be enforced on the machine itself).
- **A machine belongs to one pool.** A general thread uses general machines,
  a private thread private ones; a machine is never in both. A private
  machine whose address resolves outside the owner's LAN, loopback and tailnet is
  allowed through a dialog that states the consequence (what the agent reads
  and writes there leaves the network, and so can the thread's private
  memory) with Add anyway as its one action, and its row shows **Off
  network** while that holds: the address is checked again on every
  connection, and a private machine that has newly gone off network is
  refused until the user confirms the dialog again, from **Use anyway** behind the
  row's ⋯. Changing a machine's pool
  removes it from every thread that grants it, and moving one from Private
  to General gets a dialog saying that what is already on the machine
  becomes reachable from general threads. The sandbox's
  internet switch and allowed hosts cover the sandbox only: a machine's
  network is its own.
- **Showing a machine's file goes through the thread's folder** (the user
  asked, 2026-11-17). `copy` brings a file of up to 2 GiB from a machine into
  `copied/<machine>/` in the thread's folder, under its path there, piece
  by piece so it never sits whole in memory and never enters the agent's
  context. Lyrica gives its path, and the file viewer shows the file,
  whatever it is. A changed original is copied again when the user asks,
  replacing the copy or beside it. A file holding a private key is not
  copied. Both ends are the thread's own pool, so nothing crosses a pool. Reports for the user
  are written in the thread's folder, not on the machine.
- **Root stays with the user.** Lyrica never holds a password or writes
  sudoers. For a root step, the agent writes a script on the machine and
  hands it over on a question card with its hash. The user runs it in their own terminal,
  or types their sudo password on the card and presses Run: lyricad runs the
  checked script with `sudo -S -k`, the password on its input, so it opens
  that one script and sudo caches nothing (the owner, 2026-11-16). The user
  may keep the password in lyricad's memory up to 60 minutes, so later
  cards on that machine run without typing it; each still waits for Run.
  When a root command will recur, Lyrica may offer exact sudoers lines, which
  the user adds. How much sudo the agent has on a machine is the owner's call,
  made by hand on that machine: exact commands, sudo with a password the
  user chooses (typed on each card; SSH refuses it), or, when the owner
  really trusts the models that will run there, passwordless sudo for
  everything (the owner said so on 2026-11-01). The machine's mode limit
  and the suspect-command check still apply to the agent's commands.
- **Secrets reach one command, never the conversation** (the owner,
  2026-11-16). A key, token or password a command needs is typed on a
  question card (`run_with_secret`), sent to lyricad as raw bytes, written
  to the standard input of the one script the card hashed, masked in its
  output and overwritten with zeros when it ends. It never reaches a model,
  the thread's text, a log or a file. The script runs as Lyrica's account,
  so that account and any other command run under it on that machine can reach
  the secret while the script runs: the card and the agent's skill say so,
  and ask for one-off, narrow or short-lived secrets. A sudo password never
  reaches the conversation, a log or a file, and ordinary agent commands
  don't see it (the shell execs sudo, lyricad writes it only once sudo
  prompts, and root copies and checks the script). A process under that
  account set up in advance to catch it could, and with `ALL=(root) ALL`
  that is root: **Sudo, with password** guards against mistakes, not a
  hostile model. Exact NOPASSWD commands, or root steps run in the
  person's own terminal, are the stronger choices. One pasted into chat is part of
  the conversation; Lyrica says so and asks for a new one.
- **A machine has a mode limit**, the loosest mode the agent may use there:
  Ask, Accept edits or Auto. New machines start at **Ask**; the owner
  loosens each one as the agent proves reliable there. A call's mode is the strictest of the
  thread's effective mode (already the strictest of its ancestors) and the
  machine's limit, read on every call. Plan mode may `read` on a machine and
  nothing else.
- **Threads grant machines like folders**, from their pool's machines, in
  the thread's settings. `read`, `write`, `edit` and `bash` take an optional
  machine; without one they run in the sandbox. A subagent or child thread
  gets a subset of its parent's machines, never more, and is narrowed at
  once when its parent is.
- **Keys and tokens** are generated or entered once, stored in the user's
  encrypted `user.db`, handed to the client in memory, and never shown to
  the agent or to anything it runs. The `authorized_keys` line Lyrica gives
  carries `restrict` (no forwarding, agent or pty) and no `from=`: the
  server's addresses change when it moves network, and a key pinned to them
  would lock the agent out of every machine at once. The machine's setup puts
  it in a root-owned file (`AuthorizedKeysFile /etc/ssh/authorized_keys/%u`),
  so no agent command can add a key to stay; on NixOS, which reads no drop-in folders,
  the setup is a module for its configuration that does the same through
  `users.users` and `/etc/ssh/authorized_keys.d`. The agent's sudo rights are
  what the owner writes into sudoers on that machine: exact commands, all of
  them, or all of them with a password the user types on each root step's
  card; Lyrica never holds a password.
- **The host key is confirmed when the machine is added**, never pinned on
  first use: the Add machine page shows the fingerprint Lyrica sees next to
  the command that prints it on the machine, and on the tailnet also checks
  the key Tailscale publishes. A changed key fails every call, with no
  fallback, until the user re-pairs. Strict key exchange is required.
- **The SSH client runs outside `lyricad`**, in a sandboxed helper per
  connection that holds one machine's key and reaches one address, so a
  hostile server that breaks the SSH library gets one key it could already
  use, not every user's.
- **Approvals are bound to what was shown**: the machine, the exact command
  or path and the working folder on the card. Anything different is denied;
  with nobody to ask, the call is denied. **An approval waits for the
  person, not a clock** (decided 2026-11-11): one nobody answers during the
  turn stays on its card, held, and the turn ends there; only the person's
  answer, Stop, Resolve or a later held approval in that thread ends it.
  A yes wakes the thread and lets that one call, exactly as shown (a write's
  content too), run once without asking in the turn that receives the answer;
  unused, it ends with that turn or the person's Stop or Resolve. A no wakes
  the thread too. A browse form or file is for the moment it was
  asked in, so it still times out.
  There is no "allow from now on", with one exception below.
- **Suspect commands always ask**, in every mode: a short fixed list,
  documented in docs/workspace.md and never grown one scare at a time. One
  part is work the agent can't undo wherever it runs, in the sandbox too (a
  recursive `rm`; `git push --force`, `reset --hard`, `clean`, discarding
  changes, deleting a branch or stash); the other is commands almost never
  right on a machine (deleting `/`, `/*`, a home folder or a top-level
  system folder; `mkfs` or `dd` onto a device; rewriting a disk's
  partition table or wiping it; recursive `chmod` or `chown` on `/`;
  `userdel`; shutdown and reboot; `qm destroy`). A `cd` earlier on
  the line counts, so `cd / && rm -rf *` is read as `rm -rf /*` (decided
  2026-11-09, with the sandbox part, after comparing other coding agents'
  guards). In the sandbox, git discarding uncommitted work is saved first
  (docs/workspace.md, "Saved before discarding"), so it can be undone and
  asks only when that save fails, misses part of it (`git clean -x`'s
  ignored files), or can't be sure of git's folder. The permission card carries a warning sentence and a third
  choice, **Allow in this thread**: that exact command no longer asks in
  that thread, and nowhere else. The list is a warning layer; the boundary
  is the sandbox's mounts, or the account's rights and the root-owned keys
  file. A new project also starts with Forbid rules for `git push --force`
  and `rm -rf /` (docs/workspace.md, "Command rules").
- **ShellCheck reads every command first**, in the sandbox and on a
  machine. A parse error, or a delete or move written wrong (an unquoted
  or unset variable in its path, a path that may expand to `/`, a `cd`
  that may fail before it), is refused with ShellCheck's words, so the agent
  fixes it before anything is gone; the rest of what ShellCheck says is
  left out. Without ShellCheck the check is skipped (decided 2026-11-10;
  docs/workspace.md, "Machines").
- **The first call on a machine in a turn asks** if anything earlier in the
  turn ran somewhere else (the sandbox or another machine), whatever the
  modes, so output from one place can't quietly steer the agent onto another.
- **A floor no mode lifts** for `write` and `edit` on a machine: `~/.ssh/`,
  `/etc/ssh/` and `/etc/sudoers*` are refused, before any approval card.
- **Output** is capped as in the sandbox, stripped of terminal control
  sequences but for the cursor moves a terminal would play, and private-key blocks in it are replaced with a marker before
  the agent or memory sees them. Secrets live on machines, which is why a machine
  that holds them belongs in the Private pool.
- **Proxmox** is a kind of machine reached over its API, never a root shell.
  The owner makes a privilege-separated token (`pveum user token add lyrica@pve
  agent -privsep 1`) with a custom role of `VM.Audit` and `VM.PowerMgmt` on
  the VMs or pool the agent may touch, plus `PVEAuditor` on `/` for reads; never
  the built-in PVEVMUser, whose console and guest-agent file rights amount
  to running code in the guest, and never `Sys.PowerMgmt`. The token may
  instead be on the user's own Proxmox user when they choose it, after
  warnings, still privilege-separated with only those roles, which is
  checked with Proxmox before it is saved. One tool,
  `proxmox`, with named actions: status, list, start, stop, shutdown,
  reboot, snapshots (list only). No destroy. Shutdown follows the machine's
  mode limit like a command; stop and reboot are on the suspect list and ask
  with the warning in every mode until allowed in a thread. The node that
  runs Lyrica's own VM is not added until
  the owner finds the agent reliable; the Add machine page refuses it where it can tell.
- **The record is the thread.** Each remote call is a thread entry,
  encrypted in its pool; `write` and `edit` changes are recorded with
  snapshots as in the sandbox, so removing the turns undoes them; commands
  on a machine can't be undone by Lyrica. The machine's own auth log and
  journal record every login and command independently, under the key's
  comment `lyrica:<user>:<machine>`. No command text reaches `lyricad`'s
  log.
- **In the interface:** a **Machines** section in Settings (rows that open
  the drawer; **Add machine** is a page, like pairing a host); machines
  beside Folders in the thread's settings drawer and header facts; the
  machine's name leading the permission card's title; markers naming the
  machine. The mode word in the message box stays the thread's mode; in the
  mode menu, a mode above a granted machine's limit reads "Asks on
  <machine>". See docs/ux.md.
- **Later, only when real use asks:** shared machines offered by an
  administrator to other users (a remote account per user, since users are
  protected from each other), short-lived SSH certificates from a Lyrica
  certificate authority, and an installed Lyrica agent.

## MCP servers

Lyrica is an MCP client, so a service with an MCP server (Home Assistant,
a calendar, Gitea, a docs site) gives the agent its tools without code of ours.
Decided 2026-10-12 (docs/briefs/mcp.md).

- **Pi's own client** (principle 3). Each granted server is registered for
  the session; nothing about servers is written to disk outside the
  user's encrypted database.
- **A URL or a command.** A remote server is a URL (streamable HTTP) and
  an optional token, sent as a bearer token (over https only, for a
  general server) and stored like a Git account's. A local server is a
  command (the program and its arguments) and its own environment (its
  keys, stored like a token); the owner lifted the rule against stdio
  servers on 2026-11-01, since a server that only ships stdio shouldn't
  be out of reach, and it was built for eBay's
  (docs/briefs/mcp-local.md). It keeps the same guards as everything else
  the agent runs: the program starts in the thread's sandbox, with the thread's
  folders, grants and network and the server's environment under the
  sandbox's own, never inside `lyricad`'s process; its stderr is held in
  memory only to say why a start failed, and nothing it writes reaches
  disk; it holds one of the thread's background-command slots while it
  runs (principle 8), so `jobs` lists and stops it; and it is added,
  checked, granted and gated exactly as a remote server is. It starts
  with each session and is gone with it: a server that keeps state only
  in memory loses it then, which eBay's doesn't mind. OAuth sign-in comes
  later.
- **Added like Git accounts, granted like repositories.** Settings → MCP
  servers holds each user's servers, each in one pool, checked before it
  is saved. A thread gets a server only when granted: an MCP servers row
  in the thread drawer and in Project settings → Access, so
  a project's threads inherit it, narrower or the same. Removing one
  from a project takes it from running threads at once.
- **Pools.** Private and local-only threads use only servers marked
  Private; general threads only General ones. A private server is on the
  deployment's network (LAN, this machine or the tailnet), checked like a private
  Git account's host, with **Off network** and the "Use a host outside
  your network?" dialog when it isn't.
- **Approval.** A call to a tool its server marks read-only runs freely,
  and only those run in Plan mode. Every other call leaves the server, so
  it always asks, whatever the mode, with **Allow in this thread** for that
  tool. A server's hints are its own claim: a server the user doesn't trust
  shouldn't be added. A read-only subagent keeps its parent's servers
  (decided 2026-11-17, so scouts and reviewers can use lookups such as
  NixOS's), and its calls not marked read-only ask as its parent's do
  (not in Bypass for a server with its own Allow bypass on, which the owner wants silent;
  not for a tool allowed in a thread above it); an offline or folder-narrowed subagent, a writer in a
  worktree and a narrowed child thread get none, since a server is
  reached outside the sandbox's folders and, for a remote one, its
  network.
- **Budget.** MCP tools are deferred, loaded by `tool_search` when the
  agent needs one, and count as one tool together (principle 8). Tools stay
  loaded for the thread: a new session on it (after idle, a restart or a
  settings change, and after a compaction) loads those tools again without
  another search.
- **A call budget, when the service has one** (decided 2026-11-09,
  docs/briefs/mcp-limits.md). A server may carry **Calls per day** and
  **Calls per minute**, both empty by default, which means no limit: a
  server the operator runs for the agent (mcp-nixos, one over local data) is
  never counted or held back. Set, they cover every tool call the agent
  sends that server across the user's threads: the day's for a service's quota
  (eBay's 5,000 a day; the day is UTC, as such quotas count it), the
  minute's so a runaway loop can't get the account banned. A call past
  either never leaves the machine: the transport answers it as the tool's
  own error, saying which budget and when it resets, so the agent tells the
  user instead of retrying. The count is of calls to the server, which
  may run ahead of what the service sees (a server's local lookups count
  too): the safe side. The log behind it is the server's name and a
  time, in the user's database, pruned after two days.

## Claude on the user's plan

Anthropic forbids other apps to hold a Claude plan's sign-in, but lets a
person run the unmodified `claude` program on their own plan. So a Claude
plan endpoint is a chat model whose every call runs that program, which
holds its own sign-in. Decided 2026-12-04 (docs/briefs/claude-plan-model.md),
replacing Claude Code in the sandbox and the `claude` delegate role
(docs/briefs/claude-code.md, claude-delegate.md).

- **A model, not a tool Lyrica runs.** Claude Code only answers, with its own
  tools off; Lyrica's tools reach it through an in-process MCP server and
  run through the agent's modes and approvals, as for any model. The
  agent's bash has no `claude`.
- **Its own sign-in.** `claude auth login`, run by lyricad with the user's
  own config folder; Settings shows its address and passes back the code
  claude.ai shows. Lyrica never reads, stores or relays the credential.
- **One plan per user, in their encrypted home.** Its config, transcripts
  and pointers live in `claude-plan/` there, which no sandbox mounts; while
  the home is locked the model is unavailable. Its child gets no key, base
  URL or token of lyricad's.
- **A cloud model.** Private threads and anything local-only along the
  chain never get it; its usage limit waits like any plan's.
- **Claude named in words means this model** (from 2026-11-01, when it
  meant Claude Code). A delegation step whose model names Claude itself
  ("Claude", "Claude Opus", "Sonnet") rather than one of the thread's
  models outright runs on the Claude plan model where the thread has one.
  A paid Claude an endpoint serves, named in words, waits for the person's
  word (docs/delegation.md, "Subagents").
- **Plain prompt**, an endpoint setting: the agent's system prompt is left
  out and each turn carries only the time, for a request that reads as
  Claude Code with an MCP server and a cache shared across threads, at the
  cost of Lyrica's persona and automatic recall there.
- **Installed** with Lyrica (the Agent SDK's bundled copy; on NixOS
  nixpkgs' `claude-code`, unfree, through `claudeCodePackage`).

## Storage, encryption and unlocking

- Each user's memory and threads live in encrypted SQLite (SQLCipher): a
  general database, a private database, and a `user.db` for settings.
- A shared `self.db` holds the deployment's persona, global settings, and
  the user index: logins, administrator flags, profiles, and each user's
  password-wrapped key. A user's display name and pronouns are therefore
  readable whenever `lyricad` is unlocked, even while that user is locked.
  Their memory is not.
- Each user's data key is wrapped by their password. It becomes available when
  the user logs in, or at startup if they chose **save credentials**, in which
  case it's kept with systemd credentials and sealed to the TPM where one
  exists. It is also kept under a **recovery key** that lives in `self.db`,
  so an administrator can set a new password without losing the user's data;
  that copy is readable only while `self.db` is unlocked.
- `lyricad` needs a passphrase to unlock `self.db`.
  - As a service, it starts **locked** and the web UI shows an unlock page.
  - Run by hand with `lyrica serve`, it can prompt in the terminal instead.
  - A "save credentials" option skips both, so it can start unattended.
- **Before `self.db` exists, `lyricad` is setting up** (2026-10-11): it
  starts anyway and serves a **Set up Lyrica** page in the unlock page's
  place, which creates `self.db`, the persona, the agent's name and the first
  administrator in one step and signs that administrator in; then it
  joins the tailnet, turns web access on and adds one model endpoint
  through the normal API. The page asks for a one-time **setup code**
  that `lyricad` logs at start and the install script prints. The host is
  headless, so the page is reached from another machine: `lyricad` starts
  in the **Direct** web access mode (below), HTTPS on the machine's LAN
  addresses with its own certificate, whose fingerprint the install script
  prints beside the code, and on the host's Tailscale addresses if it has
  any (HTTPS there too: the login cookie is `Secure`, which a browser
  keeps only over HTTPS or on localhost). The passphrase and the first
  password cross the network only under TLS; a device on the LAN or the
  tailnet can't claim the installation without the code. `lyrica admin init` does the
  same from a terminal; both call one function. At setup no user data exists,
  so the code and TLS are the whole fence (principle 2).
- Memory never goes into a git repository. Backups are encrypted.
- **Settings leave only by the person's own export** (the owner,
  2026-12-01): a user backs up their own settings, an administrator the
  server's, as a Lyrica file sealed under a passphrase typed at export
  (Argon2id, AES-256-GCM). Keys, tokens and sign-ins travel only in a sealed
  file; a file without them is plaintext. An import adds and replaces by
  name and never deletes, and the server identity that model hosts recognise
  is restored only when the administrator asks for it. Users,
  passwords, threads and memories aren't in it
  ([the brief](docs/briefs/settings-backup.md)).
- What this protects against: a stolen disk, a leaked backup, or someone
  reading the files while a user is locked.
- What it doesn't protect against: root on the running server while `self.db`
  is unlocked (every user's key is recoverable then, a locked user's too),
  whoever holds the `self.db` passphrase, or anything already sent to a cloud
  model.

## Memory

Code mode (principles 1, 2, 6 and 8) keeps SOUL, project context, folder
pages and pins, omitting STYLE, REGISTER, topic routing, WAKE, about-user
and the page index. Automatic and deliberate recall keep project items and
notes tagged `working`; `recall({ everywhere: true })` widens one search
within the existing pool boundary. Coding and workflow preferences are
noted with `working`, which consolidation preserves.

A thread's editable `code` preference selects the `code` model list instead
of Chat, keeping its context limit, preset, permissions and grants. The
`threads code` action changes the next turn and, when given a task or
progress, replaces its encrypted Code task; turning off keeps it, and removing the turns that set it puts back the one before. Projects can choose code mode for new threads,
and Lyrica can with `threads start` and `code: true`. Outside a project chat, the agent codes in the thread with code mode
and turns it off when done; a project chat splits a build with several parts into parallel `code: true` threads, one per part, after one base thread sets up the shared interfaces; a separate base thread merges the parts and tests each merge.
Code turns omit models, downloads, images and reactions, add five coding
guidelines (plus three execution guidelines on any model but Claude: act or
finish, read facts with a tool, never invent a result a failure blocked), and read repository branches and up to ten commit subjects
since the default base, plus cached open pull-request checks, once per turn.
They and coder subagents also get each checkout's own AGENTS.md (or
CLAUDE.md) as stable prompt text, capped, with its nested instruction files
listed, so Lyrica follows each repository's rules as Claude Code and Codex do
(decided 2026-10-20). A project's checks, the person's commands set in
Project settings, run in the sandbox when a code turn that changed something
ends; a failure goes back to the agent to fix, at most three rounds, and
the thread shows which checks passed or failed (docs/workspace.md, "Project checks").
When a child thread's rounds run out, `lyricad`, not the model, tells its
parent at once which checks fail, where and at which commit, so the parent
can tell the thread's work from its environment (2026-10-24).
Once the checks pass, or where there are none, the thread's own code model
judges the reply against the turn's tool results, with the reply counted as
a claim and not evidence: what isn't shown goes back to the agent unseen,
at most two rounds, and the thread shows an Evidence notice beside Checks. The
judge is off by default (decided 2026-12-07); the Evidence judge setting,
per thread and for a project's new threads, turns it on for a local code
model only (Automatic) or for any model, since a cloud model's tokens are
the person's to spend (decided 2026-11-01). If a file the agent writes
(.js, .json, .py) doesn't parse, the write's own result says so. A small
model's tool call that is nearly right (an object sent as a JSON string,
another harness's tool name) runs rather than failing on its shape (docs/workspace.md, "The evidence judge"; decided 2026-11-01).
Each clone comes with its dependencies: after cloning or fetching it,
`lyricad` runs the project's setup command, or else the install its
lockfile names, in the thread's sandbox once and again when the command or
a lockfile changes. A failure is a plain line in the agent's prompt rather
than checks dying with "command not found" (docs/workspace.md, "Dependencies";
decided 2026-10-29).
Coder subagents use that project's filtered memory through their existing
thread view, their role prompt without persona, and their step's task and
optional progress.

Core search can restrict recall to project items plus notes tagged `working`,
using the existing project membership and whole-tag match. This filter runs
before the candidate cut, including across the pools a thread may read
(principles 1 and 2). The latest coding task and progress live with their
thread in encrypted pool.db (`code_tasks`), and are deleted with it.

Details in [docs/memory.md](docs/memory.md).

- **Layers:** threads → notes (small facts the agent saves as needed) →
  pages (synthesis by subject) → WAKE (orientation) → journal.
- **Pages before notes** (the owner, 2026-12-06): automatic recall and
  `recall` bring up a note that a current page cites as that page, once,
  so the consolidated page wins over its pieces. Notes are kept for
  provenance, deletion and sleep's rewrites; the memory browser still
  shows them.
- **Reranking** (the owner, 2026-12-01;
  [briefs/recall-rerank.md](docs/briefs/recall-rerank.md)): measured on a
  real memory, most of what automatic recall brought up for a new thread's
  first message was off its subject, and no score cut-off fixed that. With
  a model in the optional Reranking task's list (a Qwen3-Reranker on a
  model host), recall asks it which of its ten best hits are about the
  message and shows only those, at most five, or none. Without one, recall
  works as before. Private and local-only threads use a local reranker
  only.
- **Recall by meaning** (the owner, 2026-11-01;
  [briefs/recall-meaning.md](docs/briefs/recall-meaning.md)): automatic
  recall and `recall` search by words (FTS5) and by meaning (vectors from
  the Embeddings task's model, kept in the pool database), merged by rank
  fusion. The Embeddings list carries the fallback: a GPU-hosted copy
  first, a CPU-served copy of the same model after it; with none reachable,
  recall is by words alone and the embedder catches up later. One model per
  index: a changed model re-embeds the pool. No index server, no native
  extension: a scan in the daemon, over vectors held in memory at one byte
  per number and rescored exactly, all pools together under 2 GiB (the
  operator's limit is 4 GB), the least recently used let go first.
- **Lineage:** each layer cites the one below it by ID, inline. "Where did this
  come from" and "what was it consolidated into" are both answered from those
  citations.
- **About you.** Each pool has one page about its user, `p:about-user`: who
  they are, what they prefer and dislike, and what they care about, citing the
  notes behind it. It is loaded every turn as its own section next to WAKE,
  with its own budget, so a stated dislike isn't forgotten in an unrelated
  conversation.
  - A private thread loads the private page first, then the general one if
    there is room. A general thread loads only the general page. The private
    page holds only what the general one doesn't say: private sleep drops
    repeats.
  - Sleep keeps it up to date. Until Sleep exists, the user can write it in the
    memory browser. User edits are authoritative, as for any memory.
- **Writes:** Lyrica saves notes without asking, one fact per note, and is
  told to save liberally. Sleep reports how many notes it had to catch up on,
  which shows whether the agent is saving too few. Pages change only during
  sleep. Every edit keeps the previous text as a revision.
- **Review and editing:** users can search, edit, restore and delete any of
  their memories (notes, pages, WAKE, journal) in a memory browser in the web
  UI.
  - Every edit is a revision. The one exception (agreed 2026-11-08): undoing
    the newest night removes the revisions sleep wrote that night, since they
    were its own unreviewed draft (docs/sleep.md, "Undo").
  - Name tokens survive edits.
  - Sleep treats user edits as authoritative and asks rather than overwriting
    them.
  - **The browser reads like a notebook** (2026-10-11, after Obsidian;
    [briefs/memory-browser.md](docs/briefs/memory-browser.md)): a browse
    pane by layer (Pages, Notes, WAKE, Journal) with search above it, so
    memory can be read without searching; a page link in a memory's text
    reads as the page's title, a note citation as a small dated source
    mark, a thread citation as the thread's title, each previewing on hover
    or focus, while the stored text keeps its IDs; **Came from** and **Used
    in** show the citing sentence, previewing four cards with Show all to
    expand longer lists in place with their own scroll and Show less to
    collapse. Expansion hides History; Came from expansion also hides Used
    in, while the memory and earlier sections stay visible. History shows the newest earlier version, with
    Show all beside its eyebrow opening searchable numbered history pages
    and word differences between versions; a note's `about` words are its tags. Editing is in place,
    with `[[` offering pages and people. No graph: lineage is layers, so a
    graph would only redraw Came from and Used in (principle 5). No tags on
    pages, no live-preview editor, no draft kept in the browser.
  - A memory opened from a conversation (a recall marker, a citation) shows
    in the panel beside it, like a thread does.
- **Users can add their own memories**, notes or pages, in either pool. A
  memory can link to threads, specific messages or other memories, or float
  free. Everything a user adds is in the **User introduced** collection.
  Lyrica treats it as authoritative and never rewrites it.
- **Workspace activity is memory too.** File reads, edits and commands are
  thread entries. Sleep turns them into pages about each project or folder,
  and opening a folder recalls what's known about it.
- **Do not log thread in memory** is a checkbox on each thread. An unlogged
  thread isn't indexed, slept or noted from, but the agent can still read
  existing memory in it. Derived threads (subagents, forks, exports) inherit
  the setting and can't turn it off.
- **Deletion has four levels:** archive, delete a memory, forget a thread, and
  forget a topic. A deleted memory leaves a **tombstone** that holds no text,
  only IDs, so sleep doesn't extract the same fact again from a thread that
  still exists. A page that rested on what was deleted stays in use until
  the next sleep, which writes it again from what it still rests on without
  reading the old text, so the deleted fact is not carried over; WAKE is
  written afresh that night too. A dream goes with what it read: each
  journal entry keeps the IDs of the memories and threads its dream was
  shown, and deleting one deletes the entry. Forgetting a thread can keep its memories: the notes stay, and
  the thread leaves a text-free tombstone (its ID and deletion time) that the
  notes' citations of it lead to. Sleep's own threads are never indexed and
  are forgotten 36 hours after each run, so a deleted memory doesn't live on
  in a sleep transcript.
- **Wiping memory** (2026-10-20): an administrator can start everyone over
  from Administration → **Reset** (or `lyrica admin wipe` with lyricad
  stopped), with an unticked confirm box and their own password. It deletes
  every user's threads, projects and memories in both pools (WAKE, journal,
  pages, notes, wake-ups, routines, checklists, questions, skills), what user.db
  keeps about those threads (models chosen per thread, call records, pins,
  groups, workspace grants per thread, child threads, persona drafts, which
  thread wrote each file), threads
  in transit between users, persona suggestions waiting for administrators,
  and each thread's folder, Claude plan transcripts, browser profile and file
  snapshots in the home workspace. Users, passwords and keys, endpoints, models, presets,
  machines, Git accounts, MCP servers, delegate roles, settings,
  and Lyrica's persona and name stay, and nobody is logged out.
  Anything running is sent a stop first and the wipe waits until everything
  has stopped. A locked user's pools go at once; their user.db rows and
  thread folders at their next unlock. Backups, update snapshots, branches
  and anything already sent to a model provider are not covered.
  Any user can do the same to their own memory alone from Settings →
  **Reset** (**Wipe my memory…**, their own password and the box): their
  threads, projects and memories in both pools, those user.db rows and
  folders, threads they sent or were sent, and persona suggestions they
  sent. Other users' memory and everything kept above stay, and only their
  own running work is stopped first.
  Both dialogs have **Keep skills**, ticked by default (the owner,
  2026-10-20): each active skill stays in its pool, without links to the
  threads that made it; drafts still waiting go. A locked user's pools are
  then set aside, still encrypted, until their next unlock copies the
  skills out and deletes them.
- **Deleting a user** (the owner, 2026-10-26): an administrator removes
  another user from Administration → Users (**Delete user…**, or `lyrica
  admin user remove` with lyricad stopped), with an unticked confirm box
  and their own password. Nobody deletes themself, so an administrator
  always remains. Their running work is stopped first, they are signed out
  everywhere, and their row in self.db goes with the only copies of their
  key, so everything in `users/<id>/` (both pools, user.db, the home with
  thread folders, uploads and images) is unreadable at
  once and then removed. Every other self.db row naming them goes in the
  same transaction: links, threads in transit, persona suggestions, folder
  grants, model-list bookkeeping, and the mark of a password they set for
  someone (its date stays, so that user is still told). The persona's
  revision history keeps who wrote each revision. Copies of threads another
  user already accepted are that user's and stay. There is no administrator export:
  exporting someone's memory would mean reading it, so a user who wants to
  keep notes, pages or skills exports them first. Backups, update
  snapshots, remote accounts on machines and anything already sent to a
  model provider are not covered.

### Skills

Principles 3, 6 and 8 (2026-10-20, roadmap item 4). A skill is a named
procedure for a job that comes up again: a name, a one-line description of
when to use it, and steps in Markdown (at most 8,000 characters).

- **Where skills come from.**
  - Granted repositories: `.claude/skills/*/SKILL.md` and
    `.agents/skills/*/SKILL.md` in each checkout, at most 20 per
    repository.
  - The person: written in **Settings → Skills**.
  - Lyrica: saves one with `save_skill` after a job worked, or when
    asked to remember how to do something.
  - Built in: `add-machine`, taking the person through the Add machine
    page for an SSH machine or a Proxmox (what its setup block does, the
    fingerprint, giving a thread the machine), listed in every thread; the
    agent never adds a machine or takes its key or token. `pdf`, reading,
    OCR, tables, forms, pages and making PDFs with the sandbox's own tools,
    also listed in every thread (translating the text in a picture is the
    image tool's own guidance, `read` then `translate`, not a skill). And
    `model-host`, installing a model host on one of the thread's
    SSH machines (root steps on a card, the image pull in the background,
    the pairing code), `secrets`, getting a key, token or sudo password
    into one script's input on a card (`run_with_secret`, Run on a root
    step), and `gentoo`, installing Gentoo onto a disk from a live Linux by
    the Handbook and keeping a Gentoo machine updated (the plan before every
    `emerge`, a yes that names the disk or package), and `nixos`, installing
    NixOS from its installer ISO by the manual and changing, updating,
    rolling back and cleaning a NixOS machine through its configuration
    (a build and its diff before every switch, option lookups through the
    NixOS MCP server), all four listed only
    while the thread has an SSH machine. A library skill of the same name
    replaces any of them.
- **Storage.** User and agent skills live in the pool they belong to, in
  that pool's encrypted database (`skills`, pool step 10), at most 100 per
  pool, and are reached only through the pool's view. A skill Lyrica saves
  from a Private thread is in private.db, so only Private threads list it;
  the person's are General unless they choose Private.
- **Approval.** Skills the agent saves wait for the person's approval, on
  a card in the thread, in Notifications and in Settings → Skills, unless
  the person turns on **Approve `<name>`'s skills automatically**. A new
  version of a skill waits beside the active one, which
  stays until the new one is approved. Neither a repository nor the agent
  can approve a skill or turn auto-approve on.
- **In every thread.** A stable `skills` section lists each one as its name
  and description, capped at 40 skills and 4,000 characters. The agent reads the
  steps on demand: with `read_memory` and `s:<name>` for a library skill,
  or with `read` at its path for a repository's. Subagents don't get the
  list.
- **Export and import.** Settings → Skills exports the active skills as one
  Markdown file the browser saves, and imports such files into the person's
  own pools as theirs and active (docs/briefs/skills.md, "Export and
  import"). Nothing already there is replaced.
- Skills are memory, so a wipe removes them with the pools unless
  **Keep skills** stays ticked ("Wiping memory"). The auto-approve switch,
  a user.db setting, always stays.

## Sleep

Details in [docs/sleep.md](docs/sleep.md).

- **Cycle:** consolidate → dream → wake, adapted from Monika. Each phase is an
  agentic session in the persona's voice, with access only to memory tools.
- **Schedule:** each pool has its own: nightly at 04:00 by default (or the
  pool's own time), when it has new activity. `/sleep` runs it by hand. A
  pool in **manual** mode works like Monika: it sleeps only on `/sleep`.
  Sleep never creates a thread the user sees.
- **Pools:** general and private sleep run separately, each with its own model.
- **Budget:** each phase may use 600k tokens or four of its model's context
  windows, whichever is more, on any model, paid ones included (the owner's
  call, 2026-10-21): a large-context model should use its context.
- **Skipping:** sleep skips a user whose key isn't available, or a pool whose
  endpoint is offline, and tries again at the next due time. Nothing is lost.
  The next sleep just covers a longer period. A night missed for want of the
  key is slept as soon as the key comes back.
- **Items from sleep** (dream thoughts, consolidation questions, persona
  suggestions) never open a conversation on their own.
  - Each appears in the **Sleep** section of the sidebar, with a badge.
    **Start a chat** opens a new thread in that pool where the agent begins
    with the item. Items can also be dismissed.
  - WAKE is orientation only: where things stand and what's in motion. It
    holds no dream content, so a new thread doesn't open with dreams.
  - Dreams still come up naturally. When a conversation touches a dream's
    subject, recall brings the dream back and the agent may mention it
    ("I dreamt about something like this last night"). The agent never
    opens a new thread with it.
- **UI:** the **Sleep** section in the sidebar shows these items and what
  sleep did each night.

## Persona

- The v1 persona files in `persona/` describe Lyrica, the default agentic
  persona. They seed the persona on a new deployment, separately from the
  code that runs the agent.
- **The agent's name is a deployment setting** (2026-10-11), one per
  install, default Lyrica. It is set at setup and changed by administrators
  in **Administration → Agent name**, stored as `self.name` in `self.db`.
  The seed's `REGISTER.md` keeps `Name: Lyrica`; reading the persona
  substitutes the configured name in that line without editing the stored
  persona. The header, the unlock page, the agent's message labels and
  the subagent preambles use the configured name. A rename is a harness
  setting change, not a persona revision, so it needs no persona review
  (principle 9). What was written under the old name stays as written
  (principle 7). There is no per-user nickname: one installation uses the
  same name across users.
- Lyrica proposes persona changes when asked to reflect on how things have
  been going, and in the dream journal. Every change keeps a revision.
- The persona core (SOUL, STYLE and REGISTER) is in every prompt and holds
  at most 12,000 characters, measured as if the agent's name were 40 characters
  long. A proposal or edit that would go over is refused, so neither it nor a
  rename makes the prompt cut it (2026-10-12). Most growth goes in topic
  files, which have no such limit because they load only when routed.
- A proposal comes from one user's conversation or dream, so it may carry that
  user's details. That user sees it first, and can edit it, send it on, or drop
  it. Only a proposal they send on reaches the administrators, who approve or
  reject it. A proposal from an administrator's own General conversation or
  dream goes straight to review. One from Private, an administrator's too,
  stays their draft marked Private: approved text is in every prompt, cloud
  ones included, so it leaves Private only when they send it on (2026-12-01).
- Lyrica has a **self-primer** on the system's design, architecture and goals.
  It is loaded when the topic comes up, not always, and ships with the code
  it describes rather than as a persona file. It points the agent to the docs
  in its clone and requires keeping them current and readable when editing
  Lyrica's code.
  Lyrica starts fresh, with no v1 memories imported.

<a name="what-she-does"></a>

## What Lyrica does

- **Running work and coding** come first: projects, threads Lyrica starts,
  its own repositories and the owner's machines.
- **Later: a calendar and sorting data.** Keeping a calendar (Google
  Calendar, iCloud, CalDAV) and sorting files, notes, downloads and email
  were Lyrica's first tasks in the original plan. Nothing is built for them,
  and they wait until real use asks; a service's MCP server may cover one
  without code of ours (see [MCP servers](#mcp-servers)).
- **Machines:** working on the owner's other computers over SSH, and on Proxmox
  through its API, one machine at a time as the owner finds the agent reliable
  (see [Machines](#machines)). The Proxmox node that runs Lyrica's VM waits until
  then.

## Runtime

- The harness runs the agent independently of its identity, persona or
  pronouns. The Pi extension assembles context, including the deployment's
  persona text in the agent's prompt, and supplies memory tools and sleep.
- **Truthful continuation** is operational guidance in the agent's prompt
  (not subagents'), not a controller or persona rule: actionable work runs
  before the final reply, which ends the turn. A background claim names a
  successfully started or queued mechanism and distinguishes queued from
  running; otherwise the agent reports where it stopped and that it is idle.
  Recurring routines require the user's request.
- **`lyricad`** is one Node process. It embeds Pi through Pi's SDK: each
  active thread is a Pi session object inside `lyricad`, not a separate `pi`
  process. All interfaces go through it, with the same extension, and it is the
  only process that writes Lyrica's databases.
- **Coding tools.** Lyrica has Pi's `read`, `write`, `edit` and `bash`, but
  they never run inside `lyricad`. Details are in
  [docs/workspace.md](docs/workspace.md).
  - Each operation goes either to a bubblewrap sandbox, which sees only the
    folders granted to the thread, or to one of the machines granted to it
    (see [Machines](#machines)).
  - A long command runs in the background: approved as any command, it
    returns a job id at once, and the thread is told (and woken if idle)
    when it ends. Jobs live in `lyricad`'s memory only.
  - An administrator decides which folders each user may grant, with separate
    lists for the general and private pools. The lists live in `self.db`, so
    the user's password isn't needed and users can't extend their own.
  - Shared drives (Samba, NFS) are host mounts, granted like any other folder.
  - Each user has an encrypted home workspace (gocryptfs) for uploads and
    working files, unlocked with that user's key.
  - Every thread has two network switches for its tools: **internet** (on by
    default in general, off in private) and **local services** (off
    by default in both). There are per-user defaults and per-thread
    overrides.
  - Each thread can also have an **allowed hosts** list: IP addresses,
    address ranges (CIDR), hostnames, or URLs, each optionally limited to a
    port. Listed hosts are reachable even with internet off, so a private
    thread can use one service on another machine on your network and
    nothing else. Each user sets a default list per pool, and subagents get
    their parent's list or less.
  - Hostnames are resolved when the sandbox starts and pinned in its
    `/etc/hosts`. With internet off, the sandbox has no DNS at all, so a
    lookup can't be used to smuggle data out.
  - When any of this is on, the sandbox gets its own isolated network
    (`pasta` plus firewall rules inside the sandbox's namespace), never the
    host's.
  - `lyricad`'s own API (on every address) and the host's Unix sockets are
    never reachable, even if listed.
  - A workspace is just a thread with folders granted. It has the same
    settings as any other thread: models for the main conversation and
    subagents, local-only, internet, folders and permission mode.
  - Subagents work in their parent's workspace and can only narrow its
    settings, never widen them.
- **Modes, in the message box,** as in Claude Code: a picker beside the
  message box (Shift+Tab cycles), per thread, with a per-user default.
  - **Ask:** asks before commands and file changes.
  - **Accept edits:** file changes go through; commands ask.
  - **Auto** (the default): works freely inside the thread's grants.
  - **Bypass permissions:** only after the user turns on **Allow bypass** in
    Settings. Commands and file changes in the sandbox don't ask, not even
    deletes or force pushes; Forbid rules (which also refuse a command they
    can't see into), the user's own Ask rules, the cards that ask in every
    mode and machine limits still hold. Each MCP server has its own
    **Allow bypass** in its drawer (shown only while Allow bypass is on,
    off by default, turned on only through a warning), which drops that
    server's card too, in subagents as well (decided 2026-11-17: the user
    chooses which servers skip cards, replacing one switch for all); forms,
    attachments and open-world tools still ask.
  - **Plan:** the agent can only read, recall and use read-only subagents.
    Lyrica writes a plan and asks to go ahead; approving it switches the
    thread to the mode the user picks, and the agent carries on.
  - **Command rules:** Allow, Ask or Forbid prefixes in two lists. The
    user's own, edited under Command rules in Settings → Permissions, apply
    to every thread of theirs and its subagents; a project's, edited in
    Project settings → Code, apply on top to the project chat, its threads
    and their subagents. Each list decides and the strictest wins. Forbid
    refuses `bash` in every mode and place; Ask always asks. Allow skips mode
    prompts only in the sandbox, never machine limits or irreversible-action
    prompts. A sandbox command card can save its computed prefix with
    **Always allow** (into the project's list, or the user's outside a
    project). Opaque commands ask when a list has a forbid rule.
  - **Project checks:** up to 8 commands, edited under Checks in Project
    settings → Code, run without a card when a code turn in the
    project's threads ends after a change, since the person wrote them.
  - **Project setup:** one command, edited under Install in Project settings
    → Code, run without a card in each new clone and when a lockfile
    changes, since the person wrote it; without one, the lockfile's own
    install runs (install scripts skipped).
  - Irreversible actions that leave the server always ask, whatever the
    mode. Subagents and child threads get the parent's mode or a stricter
    one, and follow the parent when it is made stricter later, at any
    depth; a Plan-mode parent's subagents are read-only. One exception: the
    user may choose any mode for a project's thread, so one thread can run
    in Bypass permissions while the project chat stays in Auto; that thread
    then caps its own subagents and branches. The agent cannot set it. The
    `tool_call` hook and the set of active tools enforce this, not instructions.
- **Switches in the message box,** as in Open WebUI: a "+" beside the
  message box turns tools on or off for this thread, without opening its
  settings: **Web search** (`web_search`, `web_fetch` and `browse`), **Internet for
  commands** (the sandbox's internet switch) and **Images** (the `image`
  tool). Search goes to one SearXNG an administrator sets for the server
  (Administration → Web search; the NixOS module runs one on 127.0.0.1 by
  default, install.sh on Debian or Ubuntu can run one in Docker, and
  either fills it in), in every thread, private and local-only
  included (a new private thread starts with Web search off); without one, the switch gives `web_fetch` alone, which runs in
  the thread's sandbox under its network switches. SearXNG hides who is
  asking from the search engines it uses, but forwards the query text to
  them, so a private thread's query leaves the deployment's network as an
  anonymous query. An offline copy of Wikipedia (a ZIM file served by kiwix-serve,
  the Kiwix address in the same section; the NixOS module's `zimDir` and
  install.sh's ZIM folder run one) joins every plain search, answers alone
  a search naming Wikipedia (the web only when it has nothing), and answers a
  fetch of a wikipedia.org page, and its pictures, before the sandbox goes
  online. With kiwix-serve on this machine, as the install sets it up,
  that part never leaves it, so it works with the internet off, in a
  local-only thread, and when every search engine is resting; a copy on
  another machine is reached by lyricad like SearXNG, outside the thread's
  switches, and sees the query and the article's title (decided 2026-10-31). Both tools take `online` to skip the copy when the user asks
  for the live site (2026-11-01).
  - **The agent can use a page, not only read it** (2026-11-10,
    [briefs/browse.md](docs/briefs/browse.md)): `browse` drives a
    Chromium of the thread's own, in a sandbox with the thread's network
    switches and allowed hosts and nothing else of the thread's (no
    folders, no credentials). Each action answers with the page as text,
    every link, button and field under a number the agent can act on, so a model
    without vision can use it; a screenshot is an image like any other.
    Its profile is a folder in the user's encrypted home, so a login
    lasts. Sending a form asks first in every mode, with the site and
    what would be sent (a password as dots): the browser's driver decides
    from the page what sends a form and acts only with the gate's yes for
    that call, and a page load that posts without one is stopped in the
    browser. A form that only searches doesn't ask, nor does a posted
    form that is one plain text box, unless it says it deletes or
    removes (the owner, 2026-11-11). A plain click can
    still make a page's own script send something, as a command in the
    sandbox can. A file a page offers is saved in the thread's `downloads/`,
    and attaching a file from the sandbox asks first; a frame is read where it stands
    and used under the same rules, a form in it asking the same way. The main
    conversation and a project chat have it, and a subagent whose role
    lists it (the researcher): its browser and profile are its own, with
    none of its parent's logins, and close when it ends.
  - **Browsing can leave through Mullvad** (the owner, 2026-11-24;
    docs/workspace.md, "Mullvad"): a thread's **Mullvad** switch sends its
    commands', fetches' and browser's internet only through the run's relay
    and one WireGuard tunnel lyricad runs for every such thread (wireproxy,
    its child, userspace, no root; the configuration an administrator pastes
    from Mullvad's site), refused rather than sent direct while the tunnel is
    down. Administration's **SearXNG through Mullvad** does the same for
    search. Not the Mullvad app, which would tunnel the whole machine, model
    calls and the deployment's tailnet included.

  A switch that's off removes the tools from the session, so the agent
  can't use them; a subagent or child thread can't turn back on what its
  parent turned off, even later. Local-only and the pool are not switches here: they
  stay in the thread's settings, where changing them is deliberate.
- **Deployment:** `lyricad` runs as a systemd service, in practice on a
  NixOS VM on the owner's Proxmox (the expected deployment, decided 2026-10-12), or on Debian
  or Ubuntu in an LXC container or VM. No Docker. The host needs bubblewrap,
  gocryptfs, pasta, FUSE and unprivileged user namespaces. In an LXC container, that
  means turning on the nesting and FUSE features. On Debian or Ubuntu, one install script sets up
  the service users, `lyricad`'s unit, the built-in Caddy, and a **dedicated
  tailscaled** (`lyrica-tailscaled.service`: the `tailscale` package's
  daemon in userspace-networking mode, as the `lyrica` user, with its own
  state and socket), so the deployment is a separate tailnet device whatever
  the host does, joins, leaves and serves without root, and the host's own
  Tailscale, if any, is never touched. On NixOS,
  the repository's flake gives a package and a module, `services.lyrica`,
  that declares the same users, units and hardening as the install script,
  and runs the same second tailscaled from `pkgs.tailscale`. The sandboxes there
  mount the module's tools as `/usr` and only their closure from `/nix/store`,
  never the whole store. Each user's pool has its own Nix store in the
  encrypted home, mounted at `/nix`, so the agent's Nix builds last between
  commands (docs/workspace.md, "Nix"). Updates on NixOS use the
  same Update button, through a Lyrica-only Nix profile (Updates and
  self-editing). A rebuild never installs an older release; going
  back is Roll back. Details in [docs/daemon.md](docs/daemon.md), "On NixOS".
- **Reaching the web UI:**
  - `lyricad` serves plain HTTP on `127.0.0.1` behind an HTTPS proxy. The
    browser never gets plain HTTP: login cookies are `Secure`. A request
    on a plain listener addressed to anything but this machine, or with no
    Host header, is a **wrong door** (2026-10-31): it is sent to the HTTPS
    front door, or told how to turn one on, and never logged in. Each
    listener believes loopback's forwarded headers only while its own proxy
    is in front (the built-in Caddy on the main port, `tailscale serve` on
    the serve port), read from `<runtime>/web-front` before unlock, and
    even then only for the front's own names in Host and
    `X-Forwarded-Host`, so a web page that rebinds its name to 127.0.0.1
    can't pose as the proxy (2026-11-08). A
    Tailscale ACL allowing only port 443 to the machine closes the plain
    ports to peers (docs/daemon.md, "Starting and unlocking", "The tailnet").
  - The name is a subdomain of the owner's domain (for example
    `lyrica.example.net`), whose DNS record points at a Tailscale address. On
    the LAN, local (split) DNS gives the same name a LAN address, so one
    certificate works for both.
  - Certificates come from a **DNS-01 challenge** through the DNS provider's
    API, because a Tailscale address can't be reached for the usual HTTP
    challenge.
  - **The deployment is a separate device on the tailnet** (2026-10-11),
    managed from Administration: Connect with an auth key (a hostname,
    defaulting to the agent's name; a control server for Headscale),
    Disconnect, Leave, and Connect to another tailnet, through the
    `tailscale` CLI against the dedicated tailscaled's socket. The deployment
    gets its own address and MagicDNS name, `<name>.<tailnet>.ts.net`, next
    to the host's if the host is on a tailnet too. It cannot change the
    host's membership, SSH or routes. An auth key is spent on joining and
    never stored; the dedicated tailscaled keeps the node key in its state,
    and `lyricad` reads the tailnet, address and name back from it rather
    than keeping a copy. Tailscale's access rules determine who can reach
    the deployment on the tailnet; login still goes through `lyricad`. Two
    limits: `lyricad` runs only a fixed list of subcommands (status, login, up,
    down, logout, set --hostname, serve on 443 to loopback, serve reset),
    never funnel, SSH, routes or exit nodes, so the login page can't land
    on the public internet (AGENTS.md: boundaries are structural); and a
    Disconnect, Leave or switch requested over the deployment's own tailnet
    address is refused (409, with the reason), the rule that a change never
    locks the administrator out. The userspace device carries inbound
    connections to the deployment and (2026-10-22) its calls to tailnet
    peers too. Userspace networking gives the machine no route to the
    tailnet, so the dedicated tailscaled opens an HTTP proxy on loopback
    (`127.0.0.1:1056`) and `lyricad` sends tailnet addresses and names
    under the tailnet's MagicDNS suffix through it, for model hosts,
    endpoints, Git accounts and machines (SSH and Proxmox) alike. TLS runs inside the tunnel, so a model host's
    pinned key is checked as on a direct connection. Everything else is
    dialled directly, and so is a tailnet address when nothing listens on
    the proxy's port (a machine with its own Tailscale). Any process on
    the machine outside the sandboxes can use that loopback proxy to reach
    the tailnet as the deployment's node; the sandboxes never get its port,
    even with Local services on.
  - An administrator chooses the proxy in the control panel, under **Web
    access**:
    - **Direct** (2026-10-11), the initial mode: `lyricad` itself
      serves HTTPS on the machine's LAN addresses with a certificate it
      makes for those addresses (the one the external-proxy mode already
      makes; its fingerprint is shown in Web access and printed by the
      install script, for the browser's one-time warning), and the same on
      the host's Tailscale addresses (HTTPS too, since the login cookie is
      `Secure`). It is what a headless host is
      set up through, and it stays on until an administrator turns it off
      or another mode replaces it, so finishing setup without a tailnet
      never locks anyone out. Its HTTPS and the external proxy's HTTPS speak HTTP/2 with HTTP/1.1 fallback. Plain HTTP still never crosses the LAN.
    - **Tailnet** (2026-10-11), the default once the setup page has joined
      one: the dedicated tailscaled's `tailscale serve` terminates HTTPS for
      `<name>.<tailnet>.ts.net` with a certificate from Tailscale (the
      tailnet needs MagicDNS and HTTPS certificates on) and proxies to
      the loopback port, as Caddy does. No domain, DNS record or token;
      the front door is 443 on the deployment's Tailscale address and that name.
      Built-in Caddy stays for a name under the owner's domain and for the LAN.
    - **Built-in Caddy**, for a name under the owner's own domain. Lyrica's install includes a pinned
      Caddy, built with the DNS plugins for several common providers, running
      as its own service. `lyricad` writes Caddy's whole configuration through
      Caddy's admin API, on a Unix socket only `lyricad` can use. The panel
      sets the name, which addresses to serve on (Tailscale, LAN), the DNS
      provider and its credentials, and shows the certificate's state. Caddy
      also listens on `127.0.0.1:443`, where the userspace tailscaled hands
      off 443 on the deployment's tailnet address, so the name's DNS record
      may point there too. With the deployment's ts.net name kept beside it,
      Caddy serves that name as well, with its tailnet certificate, so both
      share the port.
    - **External proxy**: a Caddy, or another proxy, elsewhere on the owner's
      network. `lyricad` also listens on one Tailscale or LAN address and
      accepts connections only from the proxy addresses listed in the panel.
      Over Tailscale the hop is plain HTTP inside WireGuard. Over the LAN it is
      HTTPS, with a certificate `lyricad` makes and the panel shows for
      pinning in the proxy. Plain HTTP never crosses the LAN. The panel gives
      a Caddyfile snippet for the proxy.
    - In external mode, `lyricad` keeps the extra listener's settings and its
      TLS key in a file only its service user can read, as Caddy does with
      its own keys. That way the unlock page is reachable while `lyricad` is
      locked. Until unlock, that listener serves only the unlock page.
  - A change never locks the administrator out. The old setup keeps serving
    until the new one has a valid certificate, and it comes back if the new one
    doesn't get one.
  - The DNS credentials are stored encrypted in `self.db`. Caddy keeps its own
    copy with its certificates, readable only by Caddy's service user, so it
    goes on serving, and the unlock page stays reachable, while `lyricad` is
    locked. Use a token limited to the one DNS zone.
  - Sandboxes never reach the front door. On the proxy's ports, they are
    refused this machine's own addresses, the external proxy's addresses, and
    whatever Lyrica's name resolves to when the sandbox starts.
- **Phones:** the web UI works well on a phone from the start.
- **One command, `lyrica`**, written in TypeScript like the rest of the
  project:

  | Subcommand | What it does |
  |---|---|
  | `lyrica serve` | Starts `lyricad`. This is what the systemd unit runs. |
  | `lyrica admin …` | Set up, manage users and administrators, change passwords and presets. |
  | `lyrica dev` | The developer bench. See below. |
  | `lyrica version` | The build, and each database's schema version and oldest reader. |
  | `lyrica smoke-test` | The updater's check of a release, with test data only. |
  | `lyrica chat` | Chat threads in a terminal: the `cli` interface, kept apart from the web's. |
  | `lyrica mem` | Search, read, correct, archive, delete, note, forget and export memories at the prompt. |

  `chat` and `mem` are clients of a running `lyricad` over its Unix socket.
  The user still logs in with their Lyrica password; root, the service user
  and accounts in the `lyrica-clients` group reach the prompt. They write
  no file: no session, history, cache or editor temp file.

  Passwords and passphrases are only ever typed at a hidden prompt, never
  passed as arguments or environment variables.
- **The developer bench (`lyrica dev`)** runs Pi's own terminal interface with
  the Lyrica extension loaded, for testing persona, prompt assembly and tools
  before `lyricad` exists, and for debugging afterwards.
  - It works only against a separate development runtime with test users,
    never real data, because Pi's terminal interface writes plaintext session
    files.
  - A debug flag prints the assembled prompt for each turn.
  - The same in-process setup, run headless, drives the continuity evals.
- Interfaces between components are in [docs/contracts.md](docs/contracts.md).

## Updates and self-editing

Every update can be undone without the agent, and Lyrica can change its
own code only through review. Decided 2026-10-11 from
`/mnt/project-files/self-edit/proposal.md`, which takes its deploy rules
from Monika's runbooks.

- **Releases.** Each version is built into its own read-only folder,
  `/opt/lyrica/releases/<commit>`, and `/opt/lyrica/current` points at the
  running one; only it and the previous one are kept (the operator's
  choice, 2026-12-08: old copies took too much room). `install.sh` builds a release the same
  way, so a hand install and an update are one path.
- **The updater runs as root, outside the agent's runtime.** `lyrica-update` and
  `lyrica-rollback` are oneshot systemd units, not daemons, installed by
  `install.sh` only, never by an update, so a broken release can't break
  what removes it. The updater installs only a commit on `main`: an
  annotated `update/*` tag's, or, when an administrator ticks Latest merge
  in Administration, main's newest commit (less tested: merged after
  review, but no release note vouches for it yet; decided 2026-11-07). It
  fetches over HTTPS while the repository is public (GitHub authenticated
  by its certificate), otherwise with a read-only deploy key and GitHub's
  pinned host key; a commit on `main`, asked for by an administrator, is
  the line the agent can't cross.
- On Debian and Ubuntu, stale systemd units are reported, never rewritten,
  because a root rewrite of `lyricad.service` could loosen the agent's confinement.
- **An update**, in order: build the release as an unprivileged build
  user; **smoke test** it on a spare port with a scratch home and a test
  user, never real data; **drain**: stop taking new turns and wait until no
  turn, sleep run, subagent or child thread is working (a subagent only waiting for an answer doesn't count; new messages get
  "Updating", scheduled sleep waits, and what a running turn starts, such as a child thread, finishes first), giving up after 10 minutes with nothing changed, so a restart
  never cuts a turn in half; **snapshot** Lyrica's databases and settings (copies
  of encrypted files; homes are left to the operator's backup), keeping only
  that one; switch `current`; start; **probation**.
- **Probation.** The release must pass its checks once unlocked (every
  database opens, migrates and passes its integrity check, the workspace
  self-test, the model router,
  the web UI's files) and stay up 10 minutes. With saved credentials that
  happens at start; without them, at the first unlock. A reboot during
  probation resumes it at boot, from the start. A crash loop or a
  failed check rolls back by itself and tells administrators in
  Notifications which commit failed, which check, and, when the snapshot
  was restored, from when messages were lost.
- **Rollback** goes back to the previous release, the only other one kept: automatically in
  probation, from Administration, or with `sudo lyrica-rollback` on the
  console when nothing else works. Each database records its schema version and
  the oldest schema that can still read it: a migration that only adds
  (expand) leaves that alone, one that removes or renames (contract)
  raises it, and a release refuses a database it can't read. So only a
  rollback across a contract restores the pre-update snapshot, and what
  was written since leaves the app; its dialog says from when. A contract
  waits one release after its expand, so most rollbacks keep everything.
  A kept release that can't read the databases and has no snapshot it
  could read can't be rolled back to; the dialog and the console say so
  and name the oldest release that can.
- **Database changes remain reversible.** Each database migrates
  in one transaction and checks itself (`integrity_check`,
  `foreign_key_check`) before committing, so a failed migration leaves it
  as it was and the release fails probation instead. The updater checks
  each snapshot against its source before switching. Only the newest
  snapshot is kept: damage found after the next update has no way back
  but the operator's own backup. A restore first moves the databases it
  replaces into the snapshots folder, still encrypted and kept until the
  next restore (the operator's choice, 2026-12-08), so what was written
  since the update is set aside. A migration that
  removes or renames ships only after the release that stopped using it
  has passed probation, and its update note names it. CI migrates
  databases built at the floor and at every released schema version since
  (by code, never real data) and checks that nothing was lost and that,
  after an expand, the release before still opens them.
- **The floor.** Once every deployment has run a release, its schema
  becomes the floor (`FLOOR` in `core/src/migrations.ts`): the steps before
  it are deleted, a new database starts from one baseline step that builds
  the schema at the floor, and a database older than the floor is refused
  (`SchemaTooOld`, like `SchemaTooNew`) rather than migrated. The floor is
  the release of 2026-12-07 (self 4, user 29, pool 23).
- **Update notes.** Every update installs an update note, never a bare
  commit: an annotated tag (`update/<date>`) on a `main` commit whose
  message opens with a one-line summary (at most 80 characters, shown beside
  the release in Administration → Updates), then lists the merged PRs since the running version, what each
  changes, any schema change and what a rollback would lose, and what to
  check afterwards. Lyrica writes it, or the Claude thread that built the
  change. It lives on GitHub, so no rollback or lost thread can take it; the
  updater keeps a copy beside the snapshot. It describes code, never
  conversations. After a failed probation, Lyrica writes the post-mortem as an
  issue linked to the tag.
- **Updates are manual.** An administrator presses **Update** in
  Administration. Lyrica can say an update is ready but can't press the button.
- **Model hosts follow the daemon's release.** A host's **Update** on the
  Models page asks it for the version `lyricad` runs, never another: the
  tagged release with its commit (the tag must still point at it), or the
  latest merge, the commit alone, which must be on `main`. The host's updater
  runs as root outside host-api, which keeps no route out, and makes the same tag checks
  on what it fetches: over HTTPS while the repository is public (GitHub
  authenticated by its certificate), otherwise with its own read-only
  deploy key and GitHub's pinned host key; it pauses the host so running jobs
  finish, installs the release from a root-owned tree of its own (never from
  a person's checkout), and goes back to the commit before if host-api
  doesn't come up on the new one within 5 minutes (host/README.md,
  "Updates"). A NixOS host is updated from its configuration.
- **Git accounts and repositories** (decided 2026-10-12 from
  `/mnt/project-files/repositories/proposal.md`; replaces the
  administrator-named checkout). A **Git account** is a row in Settings
  like a machine: a kind (GitHub, Forgejo, Gitea or Other), a host, an
  account name, a token kept encrypted in `user.db` and never shown back,
  and a pool. Several accounts, two on one host included. A private account
  is self-hosted on the deployment's network (LAN, loopback or tailnet, the private
  machines' check, with **Off network** and its dialog when that stops
  holding), never GitHub. A **repository** (`owner/name` and the account
  it uses) is granted to a thread like a folder: a Repositories row in the
  thread drawer and in Project settings → Access, so every
  thread of the project gets them, narrower or the same; Lyrica may add one
  to a thread from an account of its pool, with the user's approval,
  like any change that reaches beyond the thread.
  Each thread clones its repositories into its own folder in the encrypted
  home workspace (`repos/<name>`), fetched at the start of a turn, so two
  threads never share a working tree. A clone goes only with its thread:
  when a repository leaves a thread (removed, narrowed away, its account
  removed or moved to the other pool), the credential stops at once and
  the clone stays, since it may hold the agent's unpushed work and Lyrica
  deletes only what it downloaded. A
  sandbox run may use a repository's token only when the thread's pool is
  the account's, the thread has the repository, and the run can reach the
  host (internet on, or an allowed host). The token never enters the
  sandbox (2026-10-12): the run holds a placeholder, bound as a git
  credential to that repository's URL, and reaches the host through the
  run's relay in `lyricad`, which ends TLS with a certificate from an
  authority made for that run and swaps in the token only on that
  repository's paths and its host's API. Two accounts on one host never
  mix, and nothing a command reads can carry a token out. The forge
  clients are thin wrappers in the tools image: `gh` picks its placeholder
  by the current repository's remote, so two GitHub accounts in one
  thread stay apart; `tea` reads its logins from a config file, so the
  wrapper writes one onto the run's tmpfs, gone when the run ends.
  A repository or account taken away leaves running threads at once, as a
  folder or machine does. Tokens only, no SSH keys; `gh` for GitHub,
  `tea` for Gitea and Forgejo, plain git for Other.
- **Git etiquette** (2026-10-12). A short Git guide ships with the code
  and is in the prompt of every turn of a thread that has repositories:
  never commit on the default branch, one branch per piece of work named
  for it; small commits with clear messages, never a secret or private
  memory; fetch and merge or rebase the base before pushing, no force-push
  on a shared branch; a pull request, then wait for CI and never merge on
  red, using the forge's merge queue or auto-merge where there is one;
  remove the local worktree and branch once merged (`git branch -d`),
  leaving the forge's copy to the forge where it deletes merged branches
  itself, since a remote or forced delete asks the person. Project
  instructions override these defaults,
  and the guide says so. The self-primer's section is the Lyrica-specific
  part on top of it.
- **Lyrica's own code** is the `xlc2022/lyrica` repository in the "Lyrica"
  project, accessed with the agent's own account, so every thread there
  clones it; a private thread can't have it, because that account is general
  and the code goes to the forge and CI. Lyrica works like a feature thread:
  one branch and one pull request per piece of work, typecheck and tests in
  the sandbox.
- **Lyrica's GitHub account**, a collaborator here and nowhere else, with
  a classic `public_repo` token (a fine-grained token can't write to
  another personal account's repository), is one of the agent's Git accounts.
  That token reaches every public repository the account can write to, so
  the account stays a collaborator on this repository only. Lyrica pushes
  branches to the repository itself, never a fork, so its pull requests run
  the same CI as Claude's (docs/ci.md), with no first-time-contributor
  approval. Lyrica's work reaches `main` only through pull requests with
  green CI. The agent checks the runs on the head, regardless of GitHub
  enforcement, and never takes an enabled merge button as proof. `main`
  requires no approval on GitHub: Lyrica's reviewers act through the same
  account, which GitHub won't count on its own PR, so their verifieds are
  recorded on the PR instead. The owner's own account may bypass the rules as
  administrator, because Claude's threads work through it.
- **Lyrica's project reviews its own work.** The thread that builds a PR
  merges it on green CI; one touching boundary code or the four design docs
  first goes to the project's Review thread, and merges once its verified
  and green CI cover the same head (docs/workflow.md, "Lyrica's project").
  The owner doesn't read every change. Claude's project doesn't review or
  approve these PRs (the owner, 2026-11-10: Lyrica has full control of its
  work; before that, from 2026-10-24, Claude's PR review approved each one). **Boundary code needs
  the owner** (the owner chose a rule over
  a gate, 2026-10-11): keys, the privacy boundary, the model router, the
  sandbox, authentication, deployment, the updater and CI. `CODEOWNERS`
  names the owner for those paths, so GitHub asks for the owner's review on any PR
  that touches them, and Lyrica waits for the owner's approval on its PRs.
  Claude's threads act through the owner's account, so GitHub can't tell a
  review by those threads from the owner's: this is a rule Lyrica follows,
  not a gate. Lyrica's branches are `lyrica/*` and its tags `update/*` by
  convention; no ruleset limits the account (the owner, 2026-11-10).
- **Working alongside Claude.** One repository; AGENTS.md says how
  everyone codes, and docs/workflow.md each side's own review. Work is claimed as a GitHub issue with one
  assignee, Lyrica's account or the owner, so two never build the same thing.
  Lyrica is the main builder (the owner, 2026-11-10): the agent takes any
  work, from issues noticed in use (the friction log from PRINCIPLES.md's
  Evaluation) to planned features, and writes its own briefs. Claude's
  threads build what the owner gives them. Lyrica's branches are `lyrica/*`,
  Claude's `feature/*` and `claude/*`. Whoever merges second merges `main`
  in first. GitHub is the only channel between them, both ways: Lyrica
  can't reach Claude's threads, and Claude doesn't message Lyrica's threads,
  even on a deployment where an operator session could. Lyrica asks for work
  in an issue labelled `claude`; Claude answers on the issue and asks for
  work by assigning an issue to Lyrica's account. Each project's review
  records the design points its own changes settle in PRINCIPLES, DESIGN,
  the contracts and docs/ux.md, and the owner decides what is open. An update note covers everything
  merged since the running version, Claude's PRs included.
- **Lyrica's own project.** The agent starts with no memory of how this
  project runs, so the handoff is written down: a project "Lyrica" in
  Projects, with instructions of its own (one issue and one thread per
  piece of work, threads that report once, hard rules) and two pinned
  standing threads: Review, for boundary code and the design docs, and
  Friction log. Lyrica's other PRs merge on green CI
  ([briefs/lyrica-project.md](docs/briefs/lyrica-project.md)). A routine
  in Claude's project picks up `claude` issues from GitHub.
- **GitHub is replaceable.** Lyrica reaches the forge only through git and
  its command-line client in the sandbox (`gh` today), with no dedicated
  agent tool; the updater needs only git and a read-only key; update notes
  are git tags; CI is Actions-syntax workflows. Moving to Forgejo or
  Gitea means adding a Git account of that kind, re-creating Lyrica's account
  and branch protection there, running their Actions runner on the owner's VMs
  with the same label, plus `CODEOWNERS` and the branch limit in that
  forge's own rules; the client (`tea`) follows the account's kind. Claude's project threads
  are the part that is tied to GitHub.
- **The outer net is the operator's:** a scheduled Proxmox backup of the
  VM or container. The updater can't snapshot the machine it runs in.
- **Not covered:** Lyrica's persona, which has its own revisions; model hosts,
  which keep `host/install.sh` until this has proved itself.

## How the project runs

- **Claude does most of the rebuild.** Lyrica edits its own code with other
  models only once the agent is usable again.
- **The PR review thread** owns PRINCIPLES, this document, the contracts and
  docs/ux.md, and keeps coding to a minimum. Roles, review and merging are in
  [docs/workflow.md](docs/workflow.md).
- **Feature threads** are separate sessions, one per area:
  Core, Memory, Workspace, Models, Delegation, Daemon, Web UI, Sleep,
  Model host, Models 2, Images, Delegation 2, Child
  threads, Modes and Projects.
  - Each works from a brief in `docs/briefs/` on its own branch and ends with a
    pull request.
  - No more than two or three are active at once.
  - Sessions hand off through the repo (briefs, docs, PR descriptions), never
    through chat transcripts.
- **The cheapest model that does the job well.** Before starting a thread or
  subagent, judge how hard the task is.
  - Work that builds or reviews a boundary (privacy, cloud, sandbox, keys,
    authentication) uses the strongest model.
  - Small, well-specified work uses a cheaper model: copy changes, a UI page
    from a finished mockup, a mechanical refactor, running checks.
  - A cheaper model gets a complete prompt: the files to touch, the exact
    change, how to check it, and what to leave alone.
  - Checks that need no judgement (test runs, screenshots) are done directly,
    without a subagent.
- Contributor rules for everyone, including other models and later Lyrica, are
  in [AGENTS.md](AGENTS.md).

## History

Points where the design reversed an earlier choice. Don't reopen them without
new evidence.

- **Restart (2026-10-09).** v1 had grown to about 41,000 lines for one user:
  12 compose services, 37 slash commands, 14 model tools and 48 SQL tables.
  - Most of it was policy machinery: accounts, session presets, memory tiers,
    forgetting receipts, leases and a delegation ledger.
  - Meanwhile the persona cast the agent in a secretarial role, with no
    calendar or task tools, and `SOUL.md` was 14 lines.
  - The pieces were careful; there was no single thesis to rank them against,
    so each review added guards and nothing was removed.
  - **Kept:** the persona seed, topic routing, and the WAKE/journal shape of
    sleep.
  - **Left behind:** v1's session-policy presets, the General/Sensitive tiers,
    the controller with leases and fences, the delegation ledger, and
    forgetting receipts.
- **Plain files in git → encrypted SQLite (2026-10-09).** Readable markdown in
  a repository wasn't private enough.
- **No accounts → personas as users (2026-10-09).** The owner's personas need
  separate credentials and fully separate data.
- **"Spaces" → users with general and private pools (2026-10-09).** This is
  simpler than per-space flags, and private reading general is safe because
  private runs only on local models.
- **Local-only means never to the cloud (2026-12-01, replacing 2026-10-09).**
  The 2026-10-09 decision let a general local-only thread's memory reach cloud
  models later, through recall and general sleep. Now a local-only thread's
  words never reach a cloud model, for any purpose, even later; general sleep
  leaves them out whatever its models, so its pages and WAKE never hold them.
- **Own `delegate` rather than `pi-subagents` (2026-10-09).**
  - `pi-subagents` 0.76 is about 15,500 lines of source.
  - It writes child transcripts, event logs and run receipts to disk in
    plaintext, and runs background children in a separate process.
  - It resolves models outside our router.
  - Monika needed a 4,800-line patch to fit it to her needs.
  - Our needs (encrypted storage, `lyricad` as the only writer, the
    local-only router, sandboxed tools, nested threads in the web UI) don't
    fit it. A feature-complete version of our own is estimated at 1,500 to
    2,500 lines on Pi's SDK.
  - We borrow its role prompts and feature list, not its runtime.
- **Personas → users who may be different people (2026-10-09).** The owner's
  partner may use Lyrica too. Switching without a password is now limited to
  linked users, persona proposals need the originating user's consent before
  an administrator sees them, and staying unlocked after logout is a per-user
  choice.
- **Model host: native install → containers (2026-10-09).** The Blackwell
  machine is the owner's personal workstation. A Compose stack keeps the GPU stacks
  pinned and apart from the rest of the machine, with images per GPU vendor,
  and is easy to add or remove. Windows isn't a model host. `lyricad` stays
  native.
- **Image models: files → recipes (2026-10-09).** Most image models need
  several files that work only together, and many share parts. Lyrica can't
  be asked to choose encoders and VAEs, so the user settles them once in a
  recipe. The image library is separate from the text one.
- **Model downloads: one-off container → fetch service (2026-10-09).** The
  host has no Docker socket, so nothing could start a one-off container.
  Downloads also became open-ended (Hugging Face, ModelScope, links) instead
  of a pinned catalogue, so the checks moved into fetch: file formats,
  checksums and addresses.
- **Tool budget raised from 6 to 8, then to 30 (2026-10-09).** First to make
  room for web research, then because Lyrica works like a coding agent (files,
  commands, SSH). The budget still exists so that every tool has to justify
  itself. To 50 (the owner, 2026-11-10), when `browse` became the 31st
  counting the tools only sleep has.
- **Slash-command budget raised from 6 to 12 (the owner, 2026-11-15).** The
  message box's "/" commands came to ten with the terminal's /sleep: five
  that act (compact, model, thinking, mode, new) and five that reach a
  control already one tap away (context, code, web, images, rename). The
  owner chose to keep all ten over trimming to five.
- **Remote machines: "much later" → now (2026-10-11).** Working on the owner's
  other computers was deferred until the agent had proven reliable. It comes
  forward as an extension of the SSH targets that already exist, with each
  machine starting at Ask and loosened one at a time, and Proxmox through a
  narrow API token rather than a root shell. The node that runs Lyrica's VM
  still waits.
- **NixOS (2026-10-11).** The owner asked to deploy to NixOS, as a flake. The flake
  packages lyricad and exports a NixOS module that declares what the install
  script does; nixpkgs packaging was left out while Lyrica changes daily.
  NixOS has no `/usr` to share, so sandboxes get the module's tools as
  `/usr` with only their closure in `/nix/store`, because the whole store
  holds generated system configs. The owner chose the same Update button on NixOS
  (through a Lyrica-only Nix profile) over updating only with
  `nixos-rebuild`. It is documented in daemon.md, not a page of its own.
- **Operator guides added to the docs budget (2026-10-11).** The owner asked for
  human-readable documentation on running Lyrica: bootstrapping on a new
  system, deploying model hosts, adding CI runners. They live in
  `docs/guides/`, one page per task, written from the scripts and the
  component docs. They follow the component docs and never replace them: a
  behaviour is described once, in its component's page, and a guide says
  which steps to take and what has not yet been exercised. They are kept
  current by the Operator docs thread, on notice from threads whose merged
  PRs change what an operator does by hand, and by a weekly drift check.
- **Updates: copy over → releases with rollback (2026-10-11).** `install.sh`
  replaced the code in place, so a bad update could only be fixed by hand.
  The owner asked for a way for Lyrica to edit its own code without
  permanently breaking the installation; every update now keeps the
  previous release and a database snapshot, and rolls back by itself.
  Lyrica's code changes go through the same review as Claude's.
- **First run: a CLI step → the setup page (2026-10-11).** `lyrica admin
  init` at a terminal, then an SSH tunnel, Start unlocked, Web access with
  a domain and a DNS token, and Endpoints stood between installation and
  the first reply. The owner asked for the web UI to do it: `lyricad` now starts
  without `self.db` and serves the setup page, behind a one-time code; the
  tailnet is joined from that page and managed from Administration instead
  of by hand, with a dedicated tailscaled so the deployment is a separate
  device and cannot change the host's membership (the owner's question and PR
  review, the same evening), a Direct mode serves a headless host's setup
  page over HTTPS on the LAN, and a Tailnet web access mode through
  `tailscale serve` replaces the domain and DNS token for the common case.
  The agent also gets a name per deployment, so two installs can be told apart.
- **Core extension budget: about 2,500 → about 8,000 lines (2026-10-12).**
  The extension had grown to about 4,150 lines (delegation, child threads,
  sleep, MCP, web search and the models tool) against a budget of about
  2,500. The owner raised the budget to about 8,000 lines rather than move
  working code out to fit.
- **Core extension budget: about 8,000 → about 10,000 lines (2026-11-12).**
  A code audit found `extension/src` at 9,316 lines (6,919 without blank
  lines and comments), with almost no duplicated or dead code to trim. The
  owner raised the budget again and fixed the count as every line in
  `extension/src`.
- **Core extension budget: removed (2026-12-06).** A docs audit found
  `extension/src` at 14,563 lines (10,548 without the Claude plan bridge in
  `claude-plan/`). The owner dropped the line budget from principle 8
  rather than raise it a third time; the other budgets stay.
- **Calendar and sorting: first duties → later (2026-10-12).** The owner's
  direction is running work and coding now, features for AI companionship
  later. The calendar and sorting integrations, which had no code, left the
  contracts and wait until real use asks for them.
