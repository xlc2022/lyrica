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

To change this design, start a discussion in the design thread and update
this document in a pull request. Do not open a settled point again without
new evidence. [History](#history) lists the earlier decisions that were
reversed. Thus nobody needs to discuss them again.

## Who Lyrica is for

The harness runs on a server that the human operator administers.

- Each person who uses the system has one or more **users**. The owner has
  two or more users (for example, a public one and a private one). A
  different person, such as the partner of the owner, can have their own.
- Each user has its own password, its own encrypted databases, its own
  endpoint and model settings, and its own memory.
- The agent uses the same persona for all users. But it keeps its
  interactions with each user separate.

### Administrators

A user is an **administrator** or a **normal user**. An administrator can
do these things:

- Change the administrator status of an account from the control panel. The
  last administrator cannot lose the status.
- Delete a different user (below, "Deleting a user").
- Approve changes to the persona of Lyrica.
- Edit global settings, such as the sleep time and the endpoint list.
- **Set the password of any user** from Administration → Users (decided
  2026-10-11).

**Password set by an administrator.** The server keeps a recovery copy of
the key of each user in `self.db`, thus no data is lost. The administrator
gives their own password again. The harness logs the user out on all
devices. It tells the user who set the password, until the user changes it.

Thus the data of each user is encrypted with the key of that user and is
private from other users. But an administrator who sets a password can log
in as that user. Users are protected from other users. They are not
protected from administrators or from the operator (below).

### Users and browsers

- **One browser, one person.** A browser holds two or more users at the
  same time only if they are **linked**. Linked users belong to the same
  person, and the person links them with the two passwords. A switch
  between linked users needs no password. A login as a user who is not
  linked to the users in the browser first stops their session in that
  browser. The menu item is **Switch user**.
- **Words in the UI.** The linked users of one person are the **personas**
  of that person ("Link separate persona"). **Lyrica's persona** is the
  persona of the agent. It is not the persona of the operator or of a
  linked user. Administrators review changes to it in **Administration →
  Persona**.
- **Logout and lock.** A logout keeps the key of the user in memory, thus
  sleep can run. The user can turn this off in the settings. **Lock**
  always discards the key.
- **Accounts stay minimal.** The harness has local users, Argon2id password
  hashes and a web login cookie. It has no identity providers and no roles
  other than administrator.
- **Names and pronouns.** Each user has a login name, a display name and
  pronouns. A user can change the display name and the pronouns at all
  times in the settings. The harness keeps the previous names with dates.
  The first user is the owner. Memory refers to users by token, not by
  name. Thus a change never makes it necessary to write memories again (see
  [docs/memory.md](docs/memory.md#names-and-pronouns)).
- **No memory goes between users.** A one-way "may read" link between users
  is a possible later addition, if users miss it.

### Not protected from the operator

Lyrica protects users from other users. It does not protect them from the
person who runs the machines.

- The root account on the server can read the data of an unlocked user.
- Shared endpoints run on accounts and model hosts that the administrator
  controls. These can log prompts.
- A user who needs privacy from the operator must use only their own
  endpoints, or must not use this server.

## Memory pools: general and private

Each user has two pools of memory.

| | General | Private |
|---|---|---|
| Models | Cloud models or a custom endpoint | Custom endpoint only, for every call |
| Reads | General only | Private and general |
| Writes | General | Private |
| Sleep | Its own, on the general sleep model | Its own, on a custom endpoint |

**Private memory never goes to a general context or to a cloud model.** The
structure of the system makes sure of this. Instructions to the model do
not:

- The pools are separate databases.
- General code never has a handle to a private database.
- The Pi runtime of a private conversation contains no cloud models.

**Local-only threads.** You can also switch a **general** thread to
**local-only**.

- No text of a local-only thread goes to a cloud model, for any purpose, at
  that time or later.
- The memories of the thread belong to the general pool. But `lyricad`
  keeps them out of all work that can call a cloud model. This work is
  recall and `read_memory` in a thread that is not local-only (subagents
  included), general sleep with any models, and a cloud Embeddings model.
- The words of the thread are its entries and the notes that cite them.
- You set local-only on a top thread or a project chat. The setting applies
  to the threads that start from it. Thus no thread that sends messages to
  it, or reads it, can call a cloud model.
- If you turn local-only off, the words of the thread can go to cloud
  models from that time.

## Interfaces and threads

### Interfaces

- **Web chat is the primary interface.** The CLI, Matrix and a forum come
  later, in that sequence. Each is built only after the previous one
  operates well.
- **The web UI is React with TypeScript, built with Vite.** Models write
  and maintain almost all of it, and they know React best. `tsc` checks its
  components as it checks the other code.
- **Each interface keeps its own threads.** Memory supplies continuity
  between interfaces, and the harness does not mirror threads. To move a
  thread to a different interface, the user does an explicit export that
  copies it. Nothing synchronises.
- **A thread belongs to one user, one pool and one interface.** The user
  selects all three when the thread is created.

### How the web UI looks

[docs/ux.md](docs/ux.md) is the rule book for each interface change. This
is a summary:

- The conversation comes first. All other items are quiet, familiar and in
  their one location.
- IBM Plex, five type sizes and one icon set.
- Three button styles.
- Labels are nouns, and explanations are tooltips.
- Badges show state only.
- Numbers are typed, with their maximum shown.
- An edit in context occurs in the drawer.
- The header of a thread is its title, one line of facts and two actions.
- All functions operate at phone width.

### Where things are

#### Sidebar

The sidebar has these items, from the top:

1. New thread, Search (with a Pinned messages view), **Notifications** with
   its count (in orange), Memory and Sleep (with a count).
2. The items from the sleep of last night.
3. The threads. Child threads are below their parent, and the threads of a
   project are below the project (see [Projects](#projects)).
4. A line of host status.
5. The button of the user.

#### Thread list

**Sort.** The user can sort threads in four ways: by date (the default), by
last activity, by start date or by title. The date sort has the groups
Today, Yesterday, Previous 7 days and Previous 30 days.

**Groups of the user.**

- The groups of the user show in all sorts, at the top of the list (below
  Pinned). They are sections that the user can fold. Each section uses the
  selected sort.
- Threads in no group follow, in the sections of the sort.
- The user makes groups, gives them names and moves threads into them. The
  controls are the header of a thread, the thread menu, the Sort menu and a
  right-click on empty space in the thread list (**New group**).
- The sort, the folded groups and the groups are saved for each user, in
  `user.db`.
- A group can contain general and private threads. If the user hides a
  pool, its threads are still hidden.

**Pins.** Pinned threads (Pin in the thread menu) are at the top of the
list in all sorts. The pin of a thread is a setting of the user. It is in
`user.db`, as the group is, and never in the pool.

**The Sort menu.** One Sort menu above the threads contains these items:

1. The sort selections.
2. Below a line, the General, Private and Hidden checkboxes.
3. Below a second line, **All threads**, **Only projects** or **No
   projects**. The user selects one of the three, and All threads is the
   default.

Nothing on the screen says that hidden content exists.

#### The thread menu

The thread menu opens with a right-click on a thread, or a long press on a
phone. Each item has a letter shortcut:

| Item | Key | Where |
|---|---|---|
| Pin | P | All threads |
| Mark as unread | U | All threads |
| Rename | R | All threads |
| **Share with ›** | S | All threads |
| **Export ›** | X | All threads |
| **Move to group ›** | M | All threads |
| Hide | H | All threads |
| Delete | D | All threads |
| **Make project** | K | A top-level thread |
| **Continue as project** | C | A top-level thread |
| **Move to project** | J | A top-level thread |
| **Open beside** | B | A child thread |
| **Detach** | T | A child thread, a branch or a copy that is not in a project |
| **Resolve** or **Reopen** | E | A thread of a project |

- **Detach** asks for a confirmation, then makes the thread an independent
  thread (see Child threads in docs/delegation.md).
- **Delete** asks for a confirmation. It says that the agent forgets what
  it learned from the thread. It offers to delete the child threads too.

#### Export

**Export** gives a thread or a project as a file that the browser saves
(docs/briefs/thread-export.md).

- **Markdown** contains only the conversation, to read.
- A **Lyrica file** contains all data: the messages as stored, the child
  threads or the threads of a project, what the agent learned from them,
  the files and the artifacts.
- **Import…** in the menu of the thread list brings a Lyrica file back, on
  this server or on a different Lyrica server.
- The two file types are not encrypted. The server does not write them to
  its disk and does not log them.
- The user can import a private file only into Private. A local-only thread
  stays local-only. The Do not log setting of each message stays.

#### Share with

**Share with** sends a copy of the thread, as it is at that time, to a
different user.

- The other user adds it to their General or Private threads, or declines.
- Later messages of the sender are not shared.
- No memories of the sender go with the copy. The copy is only the
  conversation. The memory reads, the memory writes and the thinking of the
  agent stay, and the harness removes citations.
- From that time, the copy is a thread of the recipient. The agent
  remembers it in the pool of the recipient. Text that was said with Do not
  log on stays unlogged in the copy.
- The recipient can add a private thread only to Private. A thread that is
  kept off the cloud keeps that setting in its copy. Thus the hard rules
  apply between users.
- The harness asks before it shares a private thread.
- Only users on the same server are in the list.

#### The user button, Settings and Administration

- **The button of the user** opens a menu: Models, Settings, Administration
  (only for administrators), Switch user, Lock and Log out.
- **Settings** (for the user) and **Administration** (for administrators)
  are pages with a list of sections on the left. Profile is the first
  section of Settings.

#### Push

**Push** is after Appearance in Settings. It sends fixed phrases or counts
for visible Notifications decisions. It does not include sleep items
(principles 6 and 2).

- The URL and the optional token stay in the encrypted user settings. The
  saved view shows only the host, a masked path and if a token is set.
- Include a link is off by default. When it is on, the push shows the saved
  browser origin and opens `/notifications`, through the sign-in if
  necessary.
- Send a test shows its result in the same location. The last failure stays
  until a push is successful. Turn off removes the destination.
- `lyricad` collects pushes for 30 seconds and sends a maximum of one push
  each minute. It remembers the delivered IDs after a restart.

#### Notifications

Notifications is one page for all items that wait for the user:

- sleep items
- persona suggestions and approvals
- permission requests
- child thread updates
- threads that other users shared
- image models to review
- clean-up items
- completed downloads
- host problems

The page sorts by newest, oldest, type, or host and pool. It filters by
type and by location. Each row has actions, and there are bulk actions. The
page divides large numbers of items into pages. Counts in other locations
link to it.

#### Header and Welcome

- **Header.** The agent name is at the top of the sidebar. The facts line
  of the welcome page gives the date, the time, and the version and the
  build that the daemon reports.
- **Welcome.** The page has a greeting, the message box with General or
  Private, the items from the sleep of last night, Notifications and
  Backend (the model that answers at this time).

#### Files and images

**Files** in the thread header opens a side panel in each thread. On a
phone, the panel uses the full screen. The panel has four tabs. The fourth
tab, Artifacts, is described in [Artifacts](#artifacts).

- **Files.** A tree of the folder of the thread (uploads, generated images,
  notes and scratch files) and of each granted folder. The user can search
  the tree. A click on a file opens it in the file viewer.
- **Images.** Thumbnails of the images in the folder of the thread, with
  the filters All, Uploaded and Made by Lyrica. A click on an image opens
  it in the file viewer.
- **Videos.** The same for clips. Each clip shows its poster and its
  length. A clip opens in the file viewer to play.

**The file viewer** (decided 2026-10-20, as in the Claude app). The viewer
shows the file large, with the thread that wrote it adjacent to it.

- The harness records the thread for the writes of the agent, commands,
  uploads and images. It discards the record with the file.
- For other files, the viewer shows the thread whose library contains the
  file. For a file of a project, this is the project chat. A file in a
  granted folder shows no thread.
- HTML runs as a page in a sandbox with an opaque origin. Thus it cannot
  get the cookies, the storage or the API of Lyrica. Its console is below
  it.
- If the internet of the thread is off, the HTML page runs no scripts and
  loads only its inline content. Thus the page cannot send data out when it
  opens. Only a link that the user clicks still goes out.
- Markdown and SVG show rendered, and one switch shows their source.
- PDFs, images, audio and video show in the viewers of the browser.
- From an image, the user can go to the previous or the next image of the
  list from which it was opened (decided 2026-10-22).

**Actions.** The actions are in a right-click menu (a long press on a
phone, or ⋯).

- On a file: Attach to message, Show in thread, Download, Copy, Copy path,
  Rename and Delete.
- On a folder or on empty space: Upload, New folder and Paste.

**Keys** (decided 2026-11-13). The keys are the same as in a file manager.

- Ctrl or Cmd+C copies the selected files.
- Ctrl or Cmd+V pastes copies into the folder that was opened last, in this
  thread or in a different thread of the user. It never pastes from a
  private thread into a general thread, or from a local-only thread into a
  thread that uses the cloud. A screenshot from a different program is
  uploaded.
- Delete asks to delete the selection.

**Selection.**

- Ctrl-click or Cmd-click and Shift-click select two or more files. On a
  phone, use Select in the menu.
- A mouse drag across the tree, or across the Images and Videos grid, draws
  a box that selects the items that it touches.
- The menu then applies to all selected items: Attach, Download as zip,
  Copy, Copy paths and Delete.

**Uploads.**

- An upload from the panel, or a drop of files on it, adds the files to the
  folder of the thread and sends no message.
- The next turn gets one line with the names of the files that were added
  or removed since the last turn.
- Files that the user attaches in the message box go to `uploads/` and also
  show in the panel.
- A panel upload belongs to the thread, not to a message. Thus the removal
  of turns never deletes it.

**Rename and Delete.**

- Rename and Delete operate in the folder of the thread and in read-write
  grants. They never operate in read-only grants.
- In the Files panel of a project chat, the user can also rename and delete
  entries in the folder of a project thread. The panel sends those edits to
  the thread that owns the folder. The sandbox of the project chat still
  mounts that folder read-only.
- A deletion is permanent. A deletion in a grant says that it deletes on
  the server.

**Links after a rename.** A file that the user renames or moves keeps its
links (decided 2026-11-01). Each stored message, tool call and draft that
contained the old path then contains the new path. The alternative was a
fixed ID with a displayed name. It was rejected because the tools operate
by path.

- Memories that cite those threads follow at the next sleep. This is an
  edit by sleep and never an edit by the user. It includes the notes and
  the words of the user.
- The contents of files do not change.

#### Artifacts

An artifact (decided 2026-11-11, as in the Claude app) is a page, a drawing
or a document. The agent publishes it with `page publish`, or the user
imports it. The harness keeps it with a title and all its versions.

**Storage and access.**

- Versions are in the encrypted database of the pool, not in the folder of
  the thread. Thus a version never changes when its source file changes.
  General never lists or serves a Private artifact.
- A version has a maximum of 16 MiB and is one self-contained file.
- An artifact opens as a file does, in the same sandbox, with the internet
  rule of its thread. It opens only for the signed-in user. There are no
  public links.
- Only the user can delete an artifact.
- Each artifact belongs to a thread. The deletion of the thread deletes its
  artifacts, as it deletes its files.

**Publish and versions.** A publish shows as a card in the reply of the
agent. The card opens that version in the file viewer, with its thread
adjacent to it. There the user can do these things:

- select any version
- restore a version as a new version
- add a version from a file
- rename, download or delete the artifact

**The Artifacts tab.** The **Artifacts** tab of the Files panel lists the
artifacts of the thread. The tab of a project chat also lists the artifacts
of its threads. The tab imports `.html`, `.svg` and `.md` files, each as a
new artifact at version 1. There is no page of all artifacts (the owner,
2026-11-11: they stay with the other files of the thread).

**React components.** A React component (`.jsx` or `.tsx`, as the React
artifacts of Claude are) is also an artifact.

- The harness keeps its source as written. When the version is made, the
  harness builds the source into one page that contains React,
  lucide-react, recharts and Tailwind. Thus the page loads nothing from
  other servers.
- The component can import only those packages, with `import` statements.
  `import()` and `require()` are not permitted. The build makes sure of
  this.
- The component never runs in `lyricad`.

**Sealed pages.** A React artifact also runs when the internet of its
thread is off (the owner, 2026-11-12). This is different from a
hand-written page. The page is then **sealed**:

- In the frame of the viewer, its scripts run. But it can load nothing,
  connect to nothing, open no window and send no form.
- The frame cannot go to a different address, also not to a different page
  of Lyrica. The harness serves a page only to its own interface or to the
  user, never to a request that a different page started.
- If the user opens the page alone in a tab, where nothing prevents an exit,
  it runs nothing.

**Accepted gaps.**

- A browser lets a page open WebRTC, whatever the rules of the page say.
  The harness removes WebRTC from the window of a sealed page. This stops a
  library. It does not stop a page that is written with the purpose to send
  out its data, also in a Private thread. This gap is accepted.
- A smaller gap is possible. A browser can look up a host that is named in
  a `dns-prefetch` or `preconnect` link, and the lookup can contain some
  bytes. A header turns this off, and the test browser did no lookup. Thus
  this gap is not proved and not disproved.

#### Changes

**Changes** (decided 2026-10-22, as in the Claude app). A thread with a
checkout shows a badge in its header with its branch, its open pull request
and "+n −m". The badge opens the changes view.

- The files and the commits are on the left.
- The differences of each file are on the right, unified or side by side,
  with the unchanged parts folded.
- Git runs where the tools run. The texts go only to the browser of the
  user.

#### Voice

Voice is as in Claude: a microphone in the message box for dictation, and
**Read aloud** on agent messages. Voice conversation comes later. See
[Voice](#voice).

### Thread mentions

**The harness mentions threads by ID.** Each thread has a permanent ID. Its
title is only a label.

- The agent writes a thread as `[t:<id>]` and a message as `[e:<id>#<n>]`.
  From a private thread, it writes a general thread as `[general/t:<id>]`.
  Memory already cites them in this form.
- The web shows each mention as the current title of the thread, with a
  link to it. Thus a new name shows in all earlier mentions, and the
  harness writes nothing again.
- A thread that is gone, or that this pool cannot see, shows as "a
  forgotten thread".
- Where there is no link (Read aloud), the mention reads as the current
  title.
- A person can still refer to a thread by its title. The `threads` tool
  finds a thread by title or by ID.
- This applies to each thread, subagent and session, not only to projects.

### Visibility

- Two checkboxes in the Sort menu, **General** and **Private**, show or
  hide all content of a pool.
- The user can hide any thread. **Hidden** shows the hidden threads.
- **Only projects** shows only projects, with their threads below them.
  **No projects** omits projects and their threads.
- These settings are saved for each user. They change only the display. A
  hidden thread does not change what the agent remembers.

## Models and endpoints

Lyrica runs on a mixture of models: DeepSeek 4.1 Flash, GLM 5.3 Flash, Qwen
3.8 27B and Qwen 3.8 Flash Next.

- **Cloud:** through OpenRouter.
- **Local:** through LM Studio or KoboldCpp. The Qwen models and a local
  copy of DeepSeek run there.

### Endpoints

The user declares a Custom endpoint as **cloud** or **local**. Paired model
hosts are local. Plans and Claude Console are cloud. Claude Console goes
directly to Anthropic with a workspace API key. It is separate from the
Claude Code sign-in of the Claude plan.

#### Permanent IDs

**Each endpoint, and each model that it offers, has a permanent ID.** The
name of an endpoint is a label that can change.

- Each model that an endpoint offers is its own entry with its own ID. Thus
  the same model on two endpoints is two entries. "DeepSeek" in a private
  thread can only refer to a local copy.
- Presets, thread overrides and recent calls refer to these IDs. Thus a new
  name for an endpoint breaks nothing, and the same model on two endpoints
  can be in one fallback list.
- A model that an endpoint no longer lists keeps its entry, with the mark
  **missing**. Thus a preset never changes without a notice.
- The UI recognises the same model on different endpoints and can offer it
  as a fallback.
- **An edit of an endpoint never changes its IDs.** A new URL, a new
  address, a new key or a new pairing of a host keeps all IDs. Thus, to
  move a server, the user edits its address.

#### Model groups

A user can group entries from different endpoints as one model. An example
is "Qwen 3.8 27B" on the Blackwell machine, the 3090 and a laptop, in the
sequence that the user prefers. A group has its own permanent ID.

- Presets and overrides can refer to a group or to one entry. A group in a
  fallback list expands at its position into its members, in sequence.
- The usual rules filter the members. A private thread or a local-only
  thread skips cloud members. A group with the two types is usable as a
  full group only in a general preset or in a Custom General column.
- The router skips a member that cannot do the call and goes to the next
  member. Examples are a member without tool support when tools are
  necessary, and a member whose context window is smaller than the
  conversation.
- Groups are in the model library, not on their own page. The row of each
  model opens to show its copies. The grouped copies show their differences
  (quantisation, context window, tools, vision), with warnings.
- The harness suggests groups, but it never creates them. A strong
  suggestion is the same file on two hosts, found by its checksum. A weak
  suggestion is a name that agrees. The user confirms.
- Administrators make shared groups from shared endpoints. Each user can
  make personal groups from their own entries and from shared entries.
- When an entry is replaced or removed, the change also applies in groups.
  Clean up shows a group that becomes empty.

#### Clean up

**The clean-up never deletes without a notice.** Presets, overrides and
saved workflows refer to these IDs. This includes the presets of other
users, which stay encrypted while those users are locked.

- An endpoint that is unavailable for 14 days gets the mark **stale**. A
  model that is missing for 30 days gets the mark **gone**. Fallbacks skip
  the two.
- The harness removes a gone model after 30 days if nothing refers to it.
- The harness removes a gone **shared** model 7 days after it went, also
  while lists still refer to it. Its tombstone keeps the routing correct.
  The lists of a locked user are corrected at the next unlock of that user.
  An administrator can remove the model earlier from Clean up.
- All other items go through the **Clean up** view. The view shows where
  each stale endpoint or gone model is still used. It offers **Replace
  with…** or **Remove**. Replace with… already contains the same model on a
  different endpoint, if there is one.

#### Redirects and tombstones

- A replacement leaves a **redirect** from the old ID to the new ID. A
  removal leaves a **tombstone**.
- The harness stores them in the database of the endpoint: `self.db` for
  shared endpoints, and the `user.db` of the user for personal endpoints.
- Routing follows them immediately, for all users.
- The harness writes the lists of each user again at the next unlock of
  that user. The Models page of the user shows a one-time notice.
- The harness deletes a redirect or a tombstone when no list of any user
  refers to it.

**History never breaks.** Recent calls and messages keep the name of the
model and the label of the endpoint with the ID. Thus old entries read
correctly after the ID is gone.

**Reset IDs** gives new IDs to an endpoint and its models, for a server
that you want the harness to see as new. It leaves redirects from the old
IDs, thus nothing breaks. The same mechanism **merges** two endpoints that
are in fact the same server.

### Subscription plans

A user can add a subscription plan (docs/models.md, "Subscription plans").
The user signs in with the provider and gives no API key. General threads
then get answers from that plan. These plans are available:

- a **ChatGPT plan**
- a **Codex plan**, which is the same ChatGPT plan through the login of the
  Codex CLI
- a **Grok plan**
- a **Claude plan**, through Claude Code (below)

These rules apply:

- A plan is always cloud and always belongs to one user. It is never
  shared.
- The sign-in is kept in the `user.db` of the user, and Pi refreshes it.
  The sign-in of a Claude plan stays with Claude Code.
- When the limit of the plan is used up, the thread waits. It continues
  when the plan resets. It does not fall back to a different model.
  Subagents and background jobs do the same.
- Gemini plans are not offered. Google does not permit other applications
  to use its sign-in. Thus Gemini stays on API keys.

### Tasks and presets

**Tasks.** Different tasks use different models: chat, cheap and strong
subagents, titles, embeddings, each sleep phase, image creation and image
edits, and speech (dictation and Read aloud). Compaction always uses the
chat model of the thread, because Pi has no separate setting for it. Thus
compaction is not a task that the user selects.

**Presets.** A **control panel** sets the default models for each task in
two columns. Each column follows a **preset**. A preset is a named map.
For each task, it gives an ordered list of models or groups, or it refers
to the list of a different task.

- **Private threads** follows a **private** preset, which contains local
  models only. Private threads and local-only threads always get their
  models from it.
- **General threads** follows a private preset or a **general** preset. A
  general preset can contain local and cloud models together, as Custom
  did.

Each user has two built-in presets: **Local** (private) and **Cloud**
(general). A column follows a preset, or it is **Custom** with its own
table. Each user selects the preset that the General column follows, and a
general thread can change to a different preset.

**Thread overrides.** Each thread can also override the model for each
task. This includes the main conversation and its subagents. It applies to
all threads, with or without folders.

**A model change during a turn.** A hosted turn can get a saved change of
the conversation model before it gives its first request to a provider. The
turn then prepares the same turn on the new route. The harness does not
replay a turn that already sent a request.

### Delegation

**Tiers.** The agent selects a tier when it delegates:

- **cheap** for searches, reads, summaries and checks
- **strong** for writing, judgment, and changes to code or files

The agent uses a specific model only when the person names one in their own
words. If the name agrees with no model, or with two or more, the agent
asks which model the person refers to.

The `subagent.cheap` and `subagent.strong` models of the thread give the
model for each tier. The coder role uses the `code` task, whose default is
the strong subagents. A write step with no role uses coder in a repository
thread, and worker in other threads.

**The `delegate` tool.** `delegate` is a tool of the harness, built on the
Pi SDK. It includes the `pi-subagents` functions that are applicable to
Lyrica. See [docs/delegation.md](docs/delegation.md) and History.

- Roles (coder, scout, researcher, reviewer, worker, oracle) and custom
  roles.
- Parallel runs, chains, review loops, councils and saved workflows.
- Background runs with status, wait and stop.
- Parallel writers get separate git worktrees.
- Limits, cost records and a live view in the web UI.
- All work runs in `lyricad`. A restart marks an interrupted background run
  as interrupted. The run is never lost without a notice.

**Conversation in the two directions.**

- The agent can send a message to a subagent at all times. The message
  joins the work in progress, answers an open question, or continues a
  completed subagent in its own thread with all that it knew. This also
  operates after a restart.
- A subagent can ask the agent a question and wait. It can also send the
  agent a note and continue to work.
- **The user can speak to a subagent** from its card in the chat of the
  agent. The subagent gets the message as a message of the user, and the
  harness tells the agent in the parent thread. The subagent keeps the
  folders, the permissions and the model that its parent gave it.

**Fork.** A subagent can start from a copy of the conversation of the
agent, and not from an empty context. This is off by default, because it
costs more. The fork stays in the same pool with the same rules.

**Approvals from subagents.** In some permission modes, the thread asks
before commands or changes. The request of a subagent then shows in its own
thread and in the thread of its parent. Any open view can answer it.
Writers run in such threads. The harness does not refuse them.

### Subagents and child threads

**Subagents** operate as those of Claude do. The agent gives a bounded task
to a subagent and gets its result back.

- Each subagent is a stored thread. Thus it is encrypted in the pool of its
  parent. It inherits "Do not log" and the workspace settings of the
  parent, or narrower settings. The harness forgets it with its parent.
- In the UI, a subagent is in the chat of the parent, as a card. The card
  expands to show the work, and the user can send it a message. The sidebar
  does not list a subagent.
- In version one, a subagent cannot start its own subagents.

**Child threads** are different. They are independent conversations: forks
and copies of a thread, and threads that the agent starts. The sidebar
lists them below their parent, and the user can fold them. The user opens a
child thread and speaks in it as in any thread.

**The selection between the two.** The agent selects as Claude does.

- It uses a subagent when it needs an answer to continue and the task is
  bounded (search, read, review, check).
- It uses a child thread when the work is its own stream. Such work
  continues after the conversation, or the user wants to follow or steer
  it, or it needs its own long context. An example is "I'll keep going on
  the homelab migration in its own thread."

#### Rules for child threads

**Agent and settings.**

- A child thread uses the full agent: the persona of the deployment, the
  memory tools and the tools that its settings permit.
- It inherits the pool, "Do not log", local-only, the permission mode and
  the workspace settings of the parent, or narrower settings.
- Its models follow those of the parent. If the user names a preset for it
  ("start a thread with the Local preset"), it follows that preset. Its
  local-only switch must permit the preset.
- If the user names a model for it ("start a thread on opus"), that model
  is its conversation model, as after a switch to it.

**Messages between parent and child.**

- A child posts short updates at milestones. In a project, it posts only
  one time, when it is done or blocked. The update shows as a badge on the
  child in the sidebar and as a card in the parent.
- The parent or the user can send a message to the child at all times.
- The approvals of the child show in the child thread and in Notifications.
- The harness tells the parent when the child stops with an error, or
  completes a task without an update. The parent can read the latest
  messages of the child and stop its turn.
- Each child is told to always end with a message to the parent: the
  result, or the cause of the block.

**Wakes.**

- These events wake an idle parent for one turn: a question from a child,
  `needsYou`, the final report when the turn of the child ends idle, and a
  note from the daemon about a failure or a child that did not start.
- Progress updates only add text. They wake nobody.
- Pending wakes and wakes that run are combined. They wait while the
  project is paused or hidden.
- The wake of a parent uses no child slot. Thus a parent and a child cannot
  wait for each other.
- A parent that a child woke answers with a turn in that child, for a
  maximum of three rounds. After that, the harness only saves the reply,
  until the person writes in one of the two threads. Thus two threads
  cannot keep each other in operation.
- If the limit of concurrent children is full, the harness saves a message
  to an idle child. The child wakes when a slot becomes free.
- The tool tells the agent which of these cases occurred.

**Life.** A child thread continues in the background and stays until it is
forgotten. When the user forgets a parent, the harness asks if it must
forget the child threads too. The checkbox is selected by default.

### Limits of a turn

**A turn stops after 2,500 attempted tool calls.** This is sufficient for
long coding work, and a loop that does not stop still ends.

- The harness refuses the third identical call to a tool. The error asks
  the agent to answer or to try a different approach. There is one
  exception: a plain sleep between the calls, as in polling.
- Identical calls in one batch count as one result. `bash` calls that start
  a background command are an exception, because each is its own job. But
  the harness still refuses the repeated result of such a call (the refusal
  from the limit of jobs that run).
- The harness compares a `remember` result without the note IDs in it. Thus
  it refuses a third save of the same notes, although each save makes a new
  note.
- The harness rejects invalid arguments before execution.
- The turn of each subagent counts separately.
- A stopped turn shows a plain notice with the number of calls. The runtime
  stops the loop. The harness does not rely on a prompt instruction.

### Rewind, retry and branch

**The user can rewind, retry and branch at each turn.** Weak local models
frequently need two or more tries.

- **Regenerate** on a reply of the agent removes the reply and all that
  follows it, then asks again.
- **Regenerate with…** does the same with a different model that the thread
  can use (local only in a private thread or a local-only thread). The
  thread keeps that model from then.
- **Delete** removes the last turn, as in LM Studio. The user can repeat it
  until the turn that they want to try again.
- **Delete from here** removes a message and all that follows it.
- **Edit** on a message of the user replaces it at its position, as in
  ChatGPT. The harness sends the edited text and replaces what followed.
- **Branch from here** makes a child thread that contains the conversation
  to that message. The original stays as it was.
- A thread has no versions between which the user can switch. A thread is
  one line, and branches keep the alternatives.

**What a removed turn removes.** The harness deletes the entries of the
turn as it deletes forgotten entries.

- Notes that were written in those turns go too. Sleep and search never get
  them. Pages that already use them are marked for a rewrite.
- The harness stops and forgets subagents that started in those turns.
- The harness deletes child threads that those turns started.
- Child threads that those turns only sent messages to stop. They lose
  those messages and what followed. Thus the agent never gets back, in a
  report, what those threads were told.
- The confirmation lists each child thread, selected by default. The user
  can keep each one.
- A short Undo follows. After that, the removal is final.

**Branches.**

- A branch copies the earlier entries as an export does, and keeps their
  original IDs. Thus memories and citations that point to them are still
  valid, and sleep and recall do not count them two times.
- A branch is a child thread as all others are. It has the same pool, "Do
  not log", local-only and settings as its parent, and it is below the
  parent in the sidebar.
- The harness does not branch subagents with it. Their results are already
  in the copied turns.

### Pinned messages and reactions

**Pinned messages.** The user can pin any message, from the user or from
the agent.

- A pinned message is easy to find again. The header of each thread lists
  its pins, and the search of the sidebar has a Pinned view for all
  threads.
- The message stays in the context of the agent word for word, in a
  `pinned` section of the prompt that is read from the thread. Thus
  compaction cannot summarise it.
- The section has a budget of 2,000 tokens. Above the budget, the harness
  cuts the oldest pins to their first line, then omits them. The header of
  the thread says so.
- Sleep reads a pin as a sign that the message is important when it
  consolidates.
- Pins are stored with the thread, in its pool. A branch keeps the pins in
  the turns that it copies. If the user removes turns that contain a pin,
  the confirmation says so.

**Reactions.** A reaction is an emoji on a message, as in chat
applications. The owner asked for it as in the interface of Claude
(2026-10-12), and decided that the agent reacts too.

- The user reacts to any message, their own or one of the agent, from a
  quick row of favourites or from the full picker.
- The agent uses the `react` tool. By default, it reacts to the message
  that it answers.
- The two sources show as one set of chips below the message, with one
  count, in all open tabs at the same time.
- The agent gets the reactions of the user in a `<reactions>` block of the
  next turn message. They are never a mark in the stored message.
- A reaction is stored with its message in the pool. A branch keeps it. A
  share does not include it, because it names the person who reacted. Sleep
  ignores it.

### Orphans

**The harness removes orphans.**

- **Leftovers of the agent** go automatically: subagent runs and threads,
  images and other outputs in the folder of the thread, uploads that are
  attached only to removed messages, and the scratch files of the thread.
- **Files in the folders of the user** are restored, as the rewind of
  Claude Code does. Before `write` or `edit` changes a file, the harness
  keeps a snapshot of it, encrypted in the home of the user.
- When the user removes turns, the harness deletes the files that those
  turns created and restores the files that they changed. It does this only
  for files that nothing changed since. It keeps and lists a file that was
  changed later. The confirmation lists each file, selected by default.
- **Shell commands.** The harness cannot reliably record changes that shell
  commands make. It lists files that only commands changed as not tracked.
- **Git branches.** The harness lists git branches that subagents in
  removed turns left. A branch with no commits is selected.
- **Sweep.** A sweep each night removes the remaining items (folders of
  forgotten threads, worktrees with no live run) and snapshots older than
  30 days.

### Local-only

In a private thread or a local-only thread, each attempt to use a cloud
model, for any purpose, fails with an error. No fallback ever crosses the
boundary between local and cloud.

### Models page

One area contains all functions for models, with its own list of pages:

| Page | Contents |
|---|---|
| **Overview** | One alert, three tiles (endpoints up, Backend, Clean up), compact hosts and the last calls |
| **Tasks** | The table of tasks |
| **Text models** | The text model library |
| **Image models** | The image model library (see [Images](#images)) |
| **Hosts and endpoints** | Endpoints and model hosts, each with its live status |
| **Downloads** | The queue and the accounts |
| **Clean up** | Stale endpoints and gone models |
| **Recent calls** | The last model calls |

A model download, a scan and a pairing are pages. A confirmation is a
dialog.

**Hosts and endpoints.**

- **Add endpoint** accepts an OpenAI-compatible URL with an optional key,
  declared as cloud or local. It also accepts a native Claude Console
  workspace key.
- **Add model host** pairs a managed host.
- A local endpoint that uses plain HTTP, and is not on this machine or the
  tailnet, gets the mark **unencrypted**.

**Tasks.** The page is a table of tasks against two columns: **Private
threads** (the Local preset) and **General threads** (the default preset of
the user). The General column has a menu to change to a different preset
and to save or edit presets.

- Each cell shows the model that answers that task at this time. It opens a
  side panel with the ordered list of models.
- A task can use the list of a different task (**Same as**), one level
  deep. By default, titles follow cheap subagents, and sleep follows strong
  subagents.
- A task with no list follows Chat, as before.

**Two libraries.** **Text models** and **Image models** are separate
libraries, because the two are managed differently.

**Downloads.** The **Downloads** page shows a count while a download runs.
It contains the queue with Cancel, the completed downloads and deletions
until the user clears them, the two Download buttons, and **Accounts**. The
libraries list no downloads.

#### The text model library

The **text model library** stays usable with hundreds of models, for
example with an OpenRouter account or a large shared models folder.

- **Rows.** Each model has one row. The row opens to show the copies of the
  model on each endpoint. Here the user makes, orders and removes groups,
  and here the suggestions to group copies show.
- **Raw names.** Each copy shows its **raw name**: the file below the
  models folder, or the model ID of the endpoint. Search also finds raw
  names.
- **Search and filters.** The user can search, and can filter by type, by
  endpoint and by function (chat with tools, vision, embeddings, images),
  or show groups only.
- **Starred** models show first in pickers.
- **Pickers.** Each picker offers only the models that are applicable to
  its task. Thus the embeddings task lists only embedding models, and the
  reranking task lists only rerankers.
- **Download model** is in the header of each library. It asks a paired
  host to download a model from Hugging Face, ModelScope, Civitai (image
  models) or a link. See Downloads in the section on the model host.
- **Delete** removes a copy that the harness downloaded, after a
  confirmation that says where the copy is used. The user can delete
  nothing else from the library. Lists that referred to the copy skip it.
  The harness keeps its ID as removed, thus it corrects the lists of other
  users at their next unlock.
- **Accounts** contains saved tokens for gated repositories on Hugging Face
  and ModelScope, and for Civitai. As with endpoint keys, the token of a
  user is encrypted in their `user.db`. An administrator can share a token
  for all users in `self.db`. A read-only token is sufficient.

**What counts as the same model.** Copies are the same weights in a
different quantisation or format.

- The identity of a model is its base name, its size and its finetune. The
  harness reads them from one of these sources:
  - GGUF metadata (`general.basename`, `size_label`, `finetune`,
    `base_model.*`)
  - the model card of the hub (`base_model` with `base_model_relation`,
    where only `quantized` makes a copy)
  - the model ID of the endpoint
- A finetune, a merge or an adapter is its own model, with a link to its
  base. The library never lists it below the base and never suggests it for
  the group of the base.
- Some copies have a file that records no finetune, but a name with words
  that the name of the model does not have. The library marks such a copy
  for a check.
- **Not this model** moves a copy to its own row.

#### Other contents of the Models page

- The dashboard of each model host shows its GPUs, roles, pinned models,
  loaded models, VRAM and queue, with pause.
- Recent calls show which model answered, and when a fallback was used.

Each user manages their own endpoints and presets. Administrators manage
shared endpoints and model hosts.

### Fallbacks

A preset can list two or more models for a task, in sequence. If the
endpoint of the first model is down, the harness uses the next model. The
thread shows which model answered.

- In a private preset, a fallback never crosses the boundary between local
  and cloud.
- In a general preset, a fallback can cross it, because the user selected
  that mixture. Each model has the mark cloud or local, and a call that
  fell back to cloud says so.
- Private threads and local-only threads never get a general preset. Thus
  this never applies to them.
- When all models in a list are away, nothing crashes and nothing hangs.
  Chat, images and speech report the same **offline** state and name what
  was tried. A message that no model accepted waits. The harness sends it
  when a machine answers again.

**Fallback off.** A thread, the new threads of a project, the default of
the user, and sleep can set **Fallback** to off.

- Only the first model in a list then answers. A group in that position
  keeps its copies.
- Thus a smaller model never writes in that thread and never changes its
  files.
- When that model is away, the message waits.
- This is a plain switch. It is not a quality floor, because models have no
  quality data.

### Context and pace

The agent and the user see how full the context of the agent is and how
fast the model answers.

**What is recorded.** `lyricad` writes these values to the call record
after each turn, and after each request in a turn that continues with
tools:

- prompt tokens, total read tokens and output tokens
- the window
- the time to the first token and the generation time

The record contains counts and times only.

**The top of the prompt.** The top of the prompt (the persona core and the
sections) stays as the model has it until a compaction builds it again.

- The parts that change in the interval (topics, the page index, pins,
  project state) come in the messages of the turn. Without this, a local
  model reads the full conversation again at each change.
- An item that is deleted in the interval (an unpinned message, a forgotten
  note) is not in the updated section in the turn. But it stays in the held
  top until that compaction.

**The breakdown.** `lyricad` assembles the prompt. Thus it can divide the
total into parts:

- the persona
- the page about the user
- pinned messages
- memories recalled in this turn
- tool definitions
- the conversation
- the compaction reserve of Pi
- free space

The facts line of the thread shows **Context 21%**. It opens a popover with
one bar, the parts, the used part of the window, and the speed of the last
turn.

**What the agent gets.** The turn context contains one line of numbers:

- context used and context free
- tokens for each second, and prompt tokens for each second
- the tokens that the thread used until now, as its Tokens popover counts
  them

Thus the agent can say what a change cost.

**When the agent is told to compact.**

- Two points before the edge of Pi, and not later than 90%, `lyricad` tells
  the agent to compact now.
- Fifteen points before that, and not later than 75%, `lyricad` tells the
  agent to complete the step, save the important items to memory, and
  compact with a summary.
- For windows of 32k and larger, these values are exactly 90% and 75%.

**Compaction.**

- The agent gives a summary to the `compact` action of the `threads` tool
  to compact the thread. `lyricad` gives the summary to the compaction of
  Pi. Pi cuts the old entries and keeps the recent entries. Pinned messages
  stay.
- The compaction shows as a marker, **Compacted · 41k → 6k**, which expands
  to show the summary.
- The automatic compaction of Pi stays on at the edge of the window, as the
  safety net.
- The person compacts with **/compact** in the message box. This uses the
  summary of Pi on the chat model, with the text that the person typed
  after the command as its notes. It runs immediately, or when the turn of
  the agent ends. It does not need an answer from the agent. Thus it also
  operates when the model has difficulty.
- While a compaction runs, the conversation shows a **Compacting** marker.

**Tokens.** **Tokens** follows Checklist after a thread has a counted turn.

- Its popover adds the reads of all requests (cached reads included) as
  input, and their outputs as output. It shows each with its total, for
  each model.
- It shows the part of the input that was read from the cache of the server
  (**Cached**).
- It shows **GPU time** for local calls: the time to the first token plus
  the generation time, which includes the time in the queue and the load
  time.
- The harness keeps the counts of pruned calls.
- On a phone, Tokens opens rows at the bottom of Context.

Recent calls and the text library show the measured speed. Nothing uses it
automatically.

### Reasoning level

For models that support it, the message box has a thinking control: Off,
Low, Medium, High. It shows only the levels that the current model offers,
as in Claude and ChatGPT.

- The level is a setting of the thread, with a default for each user. The
  default is Medium unless the user sets a different one. Thus models do
  not run below their ability.
- The level goes to the model through the thinking level of Pi. This is
  `reasoning_effort` for OpenAI-compatible endpoints. For llama.cpp models
  and vLLM models that use one, it is the thinking switch of the chat
  template.
- Offerings have a `reasoning` capability with their levels. The levels
  come from discovery, or the user sets them manually in the library.
- Sometimes a fallback model cannot think at a level that a person
  selected. The thread then says so adjacent to the model badge, and it
  does not fail. At the default level, which nobody selected, the model
  only answers.
- Some providers do not let a model set thinking to off. When such a model
  is asked for Off, it thinks at Medium, or at the nearest level that it
  has.
- Subagent roles keep their own level.
- Thinking text stays in the thread, encrypted as all other text is. It
  shows as a collapsed marker. It is not indexed for recall.

### Model settings, saved for each copy

Each copy of a model has settings that stay between uses. The user edits
them from the row of the copy in the library.

#### Sampling

Sampling applies to all endpoints. The settings are: temperature, top-p,
top-k, min-p, the repeat, presence and frequency penalties, maximum reply
length, seed and stop strings.

- A reply has a cap of a quarter of the context window. Where the endpoint
  gives a limit for the model, that limit is also a cap.
- The reply has a maximum of 131,072 tokens on a local endpoint or with
  that limit. In other cases the maximum is 32,768 tokens. A cloud provider
  can refuse a longer request, or can check credit against it.
- The harness clamps a saved maximum above the cap to the cap.
- The settings go with each call to that copy. An empty setting uses the
  default of the endpoint.
- An administrator sets them for shared endpoints. Each user can override
  them for their own use, in `user.db`.
- The library shows each value and its source.

#### Serving

Serving applies to models on a model host.

| Server | Settings |
|---|---|
| All | Context length, KV-cache type, flash attention, GPU layers, parallel requests, batch size |
| vLLM | Also its memory share, maximum sequences, dtype, and a chat-template override |
| llama.cpp | Also **Vision** (its projector) and **MTP**, which are on when the model has them |

- MTP is multi-token prediction from an MTP file or from the layers of the
  model, with its draft tokens.
- A vision projector and an MTP file go with a model. They are never their
  own models.
- The host saves these settings with the placement of the model.
  Administrators set them for shared hosts.
- The settings apply at the next load of the model. **Reload now** is
  available when the model is idle.

#### Stretch

Stretch applies to text models on a host. It is YaRN with a factor and the
original context.

- It increases the limit of the context length from the trained length to
  that length multiplied by the factor.
- It gives llama.cpp and vLLM the flags that the publisher of the model
  documents.
- It is off unless the user sets it, because static YaRN has a small cost
  on short prompts.
- If the host cannot read the trained length of a model, the model needs
  the original context.
- A factor above that of the publisher needs **Save anyway**, or Allow on
  the permission card. The card names the documented factor.
- The host counts the KV cache for the layers that have one. Thus it places
  a hybrid model (Qwen3.5 and later) by its real need.

#### Recommended settings

**Recommended settings** come from the card of the model.

1. The fetch service of the host reads `config.json` and `README.md` of the
   repository on Hugging Face or ModelScope. It saves them nowhere.
2. It gets the native length and the YaRN recipe.
3. For a quantization, it follows `base_model` one hop.
4. It keeps the result with the model.

The result is filled at download, or by **Look up** in the library.
Recommended values show as placeholders. The lookup sends a repository name
and a revision. It never sends thread text.

#### The `models` tool

The agent has a `models` tool in general threads.

- `lookup` gives the recommended settings of a model and the fit estimate
  of the host.
- `propose` sets a context length. If no model is named, it applies to the
  model of the thread.
  - If the value is not larger than the context that the model is served
    with, it limits this thread and its children. No card shows.
  - If the value is larger, or for a different model, it asks the
    administrator or the owner of the copy on a card. The cause is that one
    loaded copy serves all threads.
  - It applies on Allow. On a host, it saves and reloads. On LM Studio, it
    loads the model again with the new context.
- The Models page shows the change immediately (live sync).
- The same tool lists, reads and changes the settings of custom workflows
  on hosts that the user manages. It also restores their revisions (see
  "Custom workflows").
- Private threads and local-only threads have no `models` tool. See
  [docs/briefs/model-settings-by-asking.md](docs/briefs/model-settings-by-asking.md).
- In those threads, the agent also has `model_files` and `download_model`
  for users who manage a host. The agent downloads a model when it is
  asked. If there are two or more hosts, it asks which host to use. It
  shows a permission card before the download.

See also
[docs/briefs/context-stretch.md](docs/briefs/context-stretch.md).

#### Context length

The context length is the window that the harness plans for. Compaction
uses it. A group also uses it when it skips a member that is too small for
the conversation.

- For other endpoints, the harness discovers it where the endpoint reports
  it. On LM Studio, this is the context of a loaded model. The user can
  also set it manually.
- When a thread has its own context limit, that limit makes the window
  smaller for that thread.

### Visibility of the model

The current model and the endpoint are always visible in a thread, with a
clear cloud badge or local badge. It is easy to select an endpoint, public
or custom.

### Shared endpoints

An administrator can set up endpoints one time for all users, for example
OpenRouter or the GPU machine. These endpoints are in `self.db`. Users can
also add their own endpoints in their `user.db`.

### Hardware

- Lyrica runs in a VM with an RTX 3090 (24 GB).
- The larger models run on the workstation of the owner, on the LAN, with
  two RTX 6000 Pro Blackwell GPUs.
- The workstation is also the gaming machine of the owner and dual-boots
  Windows. Thus it is **not always available**. The 3090 VM is the base
  that is always on.
- The two machines count as **local**: the data stays on the network of the
  owner.

### What "local" means

**"Local" means on the network of the owner:** the LAN, or the Tailscale
tailnet of the owner.

- A model host, an SSH target or an allowed host that is reached through
  Tailscale counts as local, as one on the LAN does. Tailscale addresses
  are `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, or a `*.ts.net` name.
- The user still declares an endpoint as local. As a guard against errors,
  the harness gives a warning when a local endpoint resolves to an address
  that is not in the private, loopback or tailnet ranges.

### Model hosts

**The harness manages the models that it uses.** A small **model host**
runs on each GPU machine: the 3090 VM and the Blackwell workstation. It
serves text models through vLLM or llama.cpp (`llama-server`). It serves
images through ComfyUI (see [Images](#images)).

#### Containers

- The model host is supplied as a Docker Compose file with pinned images.
  It runs with Docker on Linux. Podman is not supported, because the egress
  rules need the firewall chain of Docker.
- Containers keep the GPU stacks (CUDA, ROCm or Vulkan, vLLM) pinned and
  apart from the other software on the machine. This is important on a
  personal workstation.
- Windows is not a model host. When the workstation starts in Windows, it
  is away.
- `lyricad` stays a native service (see Deployment).

**NVIDIA and AMD.** A compose profile for each vendor supports the two.

- The images use CUDA or ROCm.
- llama.cpp uses Vulkan on AMD GPUs that the ROCm images do not support.
- Integrated GPUs count their shared memory.
- The machine needs only the GPU driver and the GPU support of the
  container runtime.

**Images pinned by digest.** The host API image and the ComfyUI image are
our images, built in CI from pinned versions. vLLM and llama.cpp use their
official images, also pinned by digest. Nothing is pulled as `latest`.

#### Optional parts

**API access.** The operator can let their own programs use one model on a
host through the OpenAI API.

- The host makes a key and shows it one time.
- The API has its own listener, which exists only while API access is on:
  LAN port 7237, or `/v1/` on the tailnet name.
- The host keeps that model loaded, as it keeps a pin.
- Unless the operator shares the prompt cache, the requests cannot use or
  see what the chats of Lyrica left in the cache of the model server.
- The operator sets API access only on the dashboard of the host. Lyrica
  shows it on the host card (host/API.md, "API access").

**gpu-unlock.** On GeForce RTX 20/30/40 cards, a kernel module can remove
the half-rate limit on FP16/BF16 tensor math at boot, before the driver
loads.

- It is off unless the operator sets it to on (`host/gpu-unlock.sh`, or
  `services.lyrica-host.gpuUnlock` on NixOS).
- The install and the updates never change the kernel (host/README.md,
  "gpu-unlock").

**CMP unlock.** An upstream unit can unlock the throttled tensor cores and
the PCIe link of a CMP 100-210 at each boot, before Docker starts.

- The unit is `host/cmp-unlock.sh`, or `services.lyrica-host.cmpUnlock` on
  NixOS. `install.sh` offers it on such a host. Updates never run it.
- The unlock does not stay after a reboot. Thus the images for the CMP
  measure the tensor cores at each start and select their kernels to agree.
- All CMP behaviour depends on the PCI IDs of the card, never on its name
  (host/README.md, "CMP 100-210 unlock").

**SGLang, a trial.** On RTX PRO 6000 cards, `install.sh --glm5.3f-sglang`
adds one third-party SGLang image. The image is pinned by digest and runs
as vLLM does (models network, no logs). It is for GLM 5.3 Flash NVFP4 only
(host/README.md, "SGLang"; docs/briefs/sglang-glm.md).

#### One way in

Only the host API container is reachable from outside. The harness
connects to it with mutual TLS and pinned keys (see Pairing). The host API
passes requests to the model servers (vLLM, llama.cpp, ComfyUI).

- The model servers are on an internal Docker network. The host API can
  reach them. They cannot reach the internet or anything else, and nothing
  outside can reach them directly.
- **Through Tailscale**, the stack runs its own Tailscale container. The
  model host is then its own device on the tailnet (for example
  `lyrica-blackwell`). The access rules of Tailscale can permit only the VM
  of Lyrica.
- **On the LAN**, the published port is bound to the LAN address of the
  machine, never to all interfaces. The cause is that the published ports
  of Docker bypass the firewall of the machine. The host API also accepts
  only the addresses of the Lyrica servers that it is paired with.

#### Models folder

The operator selects the models folder when the host is installed. It can
be, for example, a shared folder on a different drive that LM Studio also
uses.

- To change it, run `install.sh --models` again. Alternatively, use Change
  on the card of the host in Lyrica, which asks the root updater of the
  host. The dashboard shows the folder and that command.
- The folder is mounted read-only into the model servers. Downloads go into
  a `lyrica` subfolder of it.
- llama.cpp loads GGUF files from it directly. ComfyUI finds checkpoints
  and LoRAs through its extra model paths.

#### Downloads

A download starts from the model library of Lyrica or from the dashboard of
the host. The source is Hugging Face, ModelScope, Civitai or an https link.
A shared host accepts requests from administrators only. A personal host
accepts requests from its owner.

- **The fetch service.** A small **fetch** service is the only container
  with internet access. It can write only to the `lyrica` subfolder. It has
  no GPU and no path to the other containers. `host-api` asks it to list
  the files of a repository and to download one. Thus nothing needs the
  Docker socket.
- **Accepted files.** The host accepts only GGUF, safetensors and ONNX
  files, with the small files that a model folder needs, the raw
  `voices/*.bin` arrays of a voice model, and the `ggml-*.bin` files of
  whisper.cpp. It checks the format of each file on arrival.
- **Refused files.** Pickle formats (`.bin`, `.pt`, `.ckpt`) can run code
  when they load. Thus the host refuses them. The host never runs a model
  that needs `trust_remote_code`.
- **Checksums.** The host checks each file against the checksum that its
  hub publishes, or against one that is given with a link. A link without a
  checksum gets the mark **unverified**. A file downloads with a temporary
  name and shows only after the check.
- **Links.** Links are https only. Fetch checks each address that it
  connects to, redirects included. It refuses this machine, the LAN and the
  tailnet.
- **Tokens.** An access token for a gated repository comes from the saved
  tokens of Lyrica (see Accounts) and goes with each request. The host
  never stores it.
- **Deletion.** The host deletes only files that fetch downloaded. Fetch
  keeps a record of each download, with its path, size and checksum. It
  deletes only a file in that record that did not change since. It never
  deletes a file that a person put in the `lyrica` subfolder, or anything
  in other parts of the shared folder, for example the files of LM Studio.
  It unloads a loaded model first.
- **Other rules.** The host checks the free space first. A paused host
  still downloads. A completed model gets its offering ID immediately, and
  the harness suggests that the user adds it to a group of the same model.

#### No prompt logs and no Docker socket

**No prompt logs.** By default, Docker keeps container output on disk. Thus
the serving containers log nothing. The folders of ComfyUI are in memory
(`tmpfs`).

**No Docker socket.** The host API manages VRAM through the API of each
server: sleep and wake for vLLM, model loading for llama.cpp, and `/free`
for ComfyUI. It never uses the Docker socket, which is equivalent to root.

A process that used a GPU keeps a CUDA context there until it exits. Thus:

- ComfyUI runs only while a recipe is loaded. A small gate in its container
  starts and stops it when `host-api` asks.
- The speech servers (Kokoro and Qwen3-TTS) exit when nothing is loaded,
  and Docker starts them again.

#### Dashboard

The host API serves the dashboard on port 7236. It shows:

- GPUs and VRAM, loaded models, pinned models, and the queue
- usage statistics: requests, tokens, images and time for each model. It
  never shows prompts, results or who asked, and nothing leaves the machine
- pause, resume and restart
- the models folder, the downloads, the permitted servers and the free
  margin of each GPU, and the placement and the pin of each model

There are three methods to open it:

- **At the machine:** `http://127.0.0.1:7236`, with no login.
- **From a different machine,** for a headless host: the same dashboard
  through Tailscale or the LAN. A password, set at the first start,
  protects it, and attempts are rate-limited. Through Tailscale, it uses
  HTTPS with a real certificate from Tailscale for the tailnet name of the
  host. On the LAN, it uses HTTPS with a certificate that the host makes.
- **From the control panel of Lyrica,** which reaches it through the paired
  connection.

The dashboard checks the Host and Origin headers. Thus a web page that is
open in a browser cannot control it.

#### Pairing

The identity of a host is a key that it holds, not its address. Thus hosts
can move.

**How pairing operates.**

1. At the first start, the host makes a key and a certificate, which it
   keeps in its data folder. `lyricad` has its own key in `self.db`.
2. On the Models page, **Add model host** accepts a name and one or more
   addresses (a LAN address, a tailnet name). The harness tries them in
   sequence.
3. The dashboard of the host shows a one-time **pairing code**, which is
   never logged. The code is approximately 16 characters long and expires
   after 10 minutes. The user pastes it into Lyrica.
4. Each side proves that it knows the code, bound to the two certificates
   as it sees them. Thus a machine in the middle, or a person on the LAN
   without the code, cannot pair.
5. Each side then pins the certificate of the other side.

Each connection is mutual TLS with those keys. There are no tokens. Through
Tailscale, the connection also runs in WireGuard, and the access rules of
Tailscale stay as an outer barrier.

**Addresses.** The user can edit the addresses at all times, and trust
stays with the key. A host whose key changed must be paired again, and the
harness says so plainly.

**Unpairing.**

- Unpairing operates from each side: remove the host in Lyrica, or revoke a
  Lyrica server on the dashboard of the host.
- A removal in Lyrica also unpairs this server on the host. The exception
  is when a different endpoint (shared, or of any user) still uses that
  host.
- The harness also removes a host that it cannot reach. It then says to
  revoke the server on the host.
- A host can be paired with two or more Lyrica servers, for example a test
  instance.
- A host that revoked this server shows **Unpaired** on the Models page,
  not down. Its card has **Pair again…**, because a new pairing is the
  correction.

**Shared and personal hosts.**

- Administrators pair **shared** hosts, in `self.db`, for all users.
- Each user can pair a **personal** host, in their `user.db`, that only
  they can use.
- Hosts are always local endpoints. The usual warning shows if an address
  resolves outside the network of the owner.

#### Management API

Each host serves an OpenAI-compatible endpoint and a small, authenticated
management API: list, load, unload, status, and download models. The
harness can start, stop and change models on the host.

#### Placement of models on machines

The same host software runs on each GPU machine. An administrator decides
what runs on which machine.

- The **3090 VM** is the base that is always on. It holds the small text
  models (titles, embeddings, cheap subagents), a capable fallback chat
  model, and a small image model.
- The **Blackwell workstation** runs the large models and the best image
  models when it is up. Profiles list it first and the 3090 second. Thus
  Lyrica continues to operate when the workstation is off, paused or
  started in Windows.

**Pause**, for example for games, is on the dashboard and in the control
panel of Lyrica. The host completes the current job, unloads all models,
and declines new work until it is resumed. The harness then uses its
fallbacks.

**Sleep** runs on the models of the 3090 when the workstation is away at
the scheduled time. If the sleep model of a pool is set to the workstation
only, the pool waits until the workstation is back. This is the same as for
any endpoint that is offline.

#### VRAM management

**The host manages the VRAM of each GPU.** No program can take a GPU
without the host.

**Each model has a placement**, set on the dashboard or in the control
panel of Lyrica:

| Setting | Meaning |
|---|---|
| **Auto** (the default) | One GPU that has sufficient room. If there is none, the model is split across the GPUs that it can use. |
| **Chosen GPUs** | One GPU, or two or more for a model too large for one GPU, with the split method. llama.cpp splits by ratio. vLLM uses tensor parallel across GPUs that are the same, and pipeline parallel in other cases. |
| **Context length** | By default, the largest that fits the GPUs of the model, up to the limit of the model. System RAM counts only for a model that cannot fit its GPUs at all. |
| **Memory share** (vLLM) | Lets one large GPU hold two or more vLLM models at the same time. |

**Each GPU says what it can run** (llama.cpp, vLLM, images, speech) and how
much memory to **keep free**. The operator can also exclude a GPU fully,
for example a GPU that is kept for the display. If the image of a server
has no kernels for an old GPU (by compute capability), that GPU never runs
that server.

**Rules for loads.**

- One GPU can hold two or more models in any mixture. The share of a vLLM
  model is reserved while that model is loaded.
- A model that is split across GPUs loads only when each GPU has room. It
  counts against each GPU, and it unloads from all of them at the same
  time. Unless a split is set, each GPU takes a share in proportion to its
  free memory.
- Models can be **pinned** (always loaded, for example the embedding model
  and the title model). All other models load on demand.
- The host refuses a placement that cannot operate when the placement is
  saved, and gives the cause. The causes are: GPUs that do not permit that
  server, too little memory with the GPU empty, or vLLM tensor parallel
  across GPUs that are not the same.

**System RAM.** This is off until the operator gives the host an allowance.

- It lets a llama.cpp model that is too large for its GPUs keep the missing
  part in system RAM. This is slower, but the model operates.
- The expert weights of a mixture of experts go to RAM first. In other
  cases, full layers go.
- Each model opts in with its own limit. Its automatic context is then the
  longest that its GPUs and that limit hold. A context that is set manually
  fills the GPUs first.
- Spilled models share the allowance as models share a GPU.
- llama.cpp never puts the per-layer embedding table of a model on the
  GPUs. The host can keep that table in RAM from the same allowance, and
  then does not read it from the file when necessary.

**Eviction.**

- When a model needs room, the host unloads idle models. It starts with the
  model that was used least recently.
- It never unloads a pinned model or a model in use.
- It stops ComfyUI after ComfyUI is idle for some time.
- ComfyUI takes the memory of a recipe during each job and releases much of
  it after the job. Thus a GPU that holds a recipe counts the measurement
  of the recipe as a minimum. A different model cannot load into the room
  that the next job needs.

**The queue.**

- Requests wait in a queue for each GPU. A split model waits for all of its
  GPUs.
- The host serves chat first, then images, then background work. The
  harness does not yet mark sleep or cheap subagents as background. Thus
  they run as chat (docs/contracts.md, Planned).
- A request that cannot fit fails with a plain cause, for example "the GPU
  is busy with a chat model". It does not run out of memory.
- The text, voice, embedding, image and video requests of Lyrica first wait
  for a maximum of 15 minutes. Thus a very large model can load, or the
  images of a different recipe can complete. A chat thread says what it
  waits for. Then the harness tries the next model in the list.

**Measurement.**

- llama.cpp measures the placement of a llama.cpp model before the model
  loads. The router reads the file and the preset. It reports the weights,
  the cache and the compute buffers for each GPU, and allocates nothing.
- If a GPU has too little room, more of the model moves to system RAM. The
  estimate decides only when there is no measurement.
- The host then measures the VRAM use of each model for each GPU at load,
  with each placement. It keeps the larger saved value.
- After the first completed request that it can attribute to the model, the
  host keeps the larger measurement. This includes buffers that grew on
  first use. Thus eviction counts the memory that these buffers release.
- If a measurement is larger than the room of a GPU, the host does not use
  it, and uses the estimate.
- The control panel shows the use of each GPU, what is loaded, and the
  queue.

## Images

Lyrica can create and edit images, as ChatGPT does. The agent writes an
image prompt from the conversation and checks the result. If the result is
not correct, the agent tries again.

### The `image` tool

There is **one `image` tool**. It has the actions `create`, `edit` and
`upscale`. It also has `reject`, `pick` and `clear_rejected` to sort the
attempts of the agent (2026-10-26).

**Tiers.**

- The agent selects **fast** or **quality**, never a model. If it selects
  nothing, the tier is fast (2026-11-13).
- The tasks **Fast images** (`image.fast`), **Quality images**
  (`image.create`) and `image.edit` of the presets give the tiers their
  models. Thus the rules of the router apply as for text.
- Private threads and local-only threads use local image models only.
- Each recipe or cloud image offering has the tag **fast**, **quality** or
  the two tags (2026-10-12).
- Each tier has its own list (2026-11-13). The list contains only models
  with the tag of the tier or with the two tags. A tier uses the first
  model in its list whose tag agrees, and falls back down the same list.
- If Fast images has no list yet, it uses the list of Quality images.
- Cloud adapters map the tiers to low quality and high quality.

**Where the tag is set.**

- **Use for** in the recipe block of each host on Image models saves the
  tag immediately.
- Cloud model blocks there and in Hosts and endpoints save Use for
  immediately. They also save the Image generation switch and the Image
  editing switch immediately.
- The tag is an optional `useFor` field in the `recipes.json` of the host.
  Cloud tags and the image and edit flags are in the existing hand JSON of
  the offering. If the field is absent, the two tiers apply.

**Results.**

- Results go to `images/` in the encrypted folder of the thread, with the
  prompt metadata removed.
- They return to the agent as image content, with text that names the model
  and the host or endpoint that made them.
- Messages and `tool_end` contain the image paths, the model and the create
  tier. The prompts stay in encrypted tool calls.
- The authenticated file API serves only the folder of the thread.
- The web UI shows inline thumbnails, model and tier facts, a lightbox and
  image actions.

**Rejected attempts.**

- The agent **rejects** an attempt that does not agree with the prompt
  before it tries again. The attempt moves to `rejected/` in the images
  folder and still belongs to the user.
- The chat folds the rejects of a turn into one closed group. It shows the
  picked attempt, or the latest attempt, separately after the group.
- **Pick** brings back an earlier attempt that the agent prefers.
- From the eighth reject in a turn, the tool tells the agent to stop, pick
  the nearest attempt and ask the user.
- **Clear rejected** deletes the rejects of the thread permanently, only
  when the user asks. The files, thumbnails and records go with them, and
  with the thread.

**Content refusals.**

- A content refusal stops the fallback and shows `image_refusal`, with the
  small text links Edit message, Resend and Try <model>.
- Edit message copies the source into the composer only while it is the
  last message of the user.
- Try offers the next eligible model on a different endpoint in the current
  task list.
- Each retry checks privacy again and saves its result in the thread. It
  does not change the saved task lists.

**Exact layouts.** Exact layouts and diagrams are HTML or SVG. The headless
Chromium of the sandbox renders them to PNG with the internet off. They are
not calls to an image model.

### Local images on ComfyUI

**Local images** run on **ComfyUI**, in the model host on a GPU machine. On
a CMP 100-210, stable-diffusion.cpp replaces it (host/README.md). ComfyUI
supports new open models when they become available: Krea 2, Z-Image,
Qwen-Image, SDXL, and edit models such as Qwen-Image-Edit.

As supplied, ComfyUI has no login, runs each plugin with full rights, and
saves prompts into images and history. Thus the host contains it:

- It listens only on the GPU machine, runs as its own user, and has no
  internet access.
- It has no plugin manager. It has only a small number of custom nodes,
  pinned to reviewed commits.
- Its input, output and temp folders are in RAM. Image metadata is off.
  Results come back through its websocket. The host clears its history
  after each job.
- The harness reaches it only through the paired API of the model host
  (mutual TLS). That API fills workflow templates: those in the repository
  of Lyrica, and **custom workflows** that a manager of a host added
  (decided 2026-11-07). A job names a recipe and gives values. It never
  contains nodes.

#### Custom workflows

**Custom workflows** are in the data folder of the host, for each host.

- A manager imports the Export (API) file of ComfyUI, or edits the workflow
  of a built-in template for one model.
- In the second case, the model gets its own revision of the workflow at
  the first save. The built-in template stays as supplied for the other
  models that use it and for updates. The model can go back to it.
- The manager edits a workflow on the Edit workflow page of Image models in
  three views: as a form, as a node graph, or as JSON. The node graph is
  equivalent to that of ComfyUI. The manager adds, links and deletes nodes
  from the node list of the host.
- The agent can change the settings of an existing workflow when the user
  asks (`models` tool). It never adds nodes.

The host checks each save. A workflow can have only:

- blanks that the host fills
- the websocket outputs of the host, and no other node that writes files
- input files only through blanks
- node types that ComfyUI reported

More rules:

- A workflow that needs a node that ComfyUI does not have is saved, but it
  does nothing.
- Each job checks the workflow again against the nodes that ComfyUI
  reported at that start.
- Each save keeps the version that it replaced, to a maximum of 50. The
  manager can restore each revision.
- A missing custom node joins the ComfyUI image only through a reviewed
  pull request that pins it. There is still no plugin manager.

See [docs/briefs/custom-workflows.md](docs/briefs/custom-workflows.md).

#### Copy of a model to a different host

A copy moves the full model: the recipe, the custom workflow and the files.

- A file that the target has is used where it is.
- A file from a hub downloads again on the target.
- `lyricad` moves each other file from the models folder of the source into
  the uploads of the target, one piece at a time.

Thus hosts never call each other, and fetch stays the only writer of
`lyrica/`. See [docs/briefs/copy-recipe.md](docs/briefs/copy-recipe.md).

### Recipes

**Image models are recipes.** An image model is not one file. Most models
need a diffusion model, one or two text encoders and a VAE, unless one
checkpoint contains them all.

A recipe names:

- each part by its role, and an encoder by its slot (for example T5 or
  CLIP-L)
- the built-in LoRAs with their strength
- the workflow template for its architecture (one for each architecture,
  not for each model)
- the default settings (steps, CFG, sampler, size)

The harness calls recipes, never individual files. The exception is a LoRA
that the user asks for by name (below).

**Parts are shared.** One T5 encoder or one VAE serves two or more recipes.
Each part shows its raw file name, its size, its precision and the recipes
that use it. The host measures the VRAM of each recipe after its first job.

**Identity** follows the rule for text models. A recipe is its diffusion
model plus its built-in LoRAs.

- An encoder with lower precision makes a copy that is different.
- A built-in LoRA that changes the results (a Lightning LoRA, a style)
  makes its own model, with a link to its base.

#### Where recipes come from

The sources follow the model manager of Invoke.

**Starter recipes.** The host is supplied with starter recipes for each
supported architecture. Each part has a known-good file and a checksum.
Download model gets only the parts that the host does not have.

**Scan folder.**

- The host reads the header of each safetensors file (tensor names only; it
  never loads the file). From the header, it identifies a checkpoint, a
  diffusion model, a text encoder, a VAE or a LoRA, and its architecture.
- The host uses files where they are. It never copies or deletes them.
- The harness proposes recipes from parts that agree, and offers to
  download the missing parts.
- A proposed recipe does nothing until the user confirms it. On a shared
  host, an administrator confirms.
- Proposals wait on their own **To review** page, with a count on the Image
  models tab. The page groups them by host and filters them by ready or
  parts missing. It has **Use**, **Download parts** and **Ignore** for one
  proposal or for many at one time. Thus a scan that finds dozens of files
  stays easy.
- A file with no template for its architecture stays as a file.

**Hubs and links.** Hugging Face, ModelScope and links are sources as for
text models. Civitai is also a source.

**Fixed parts.** Invoke lets the user select parts for each image. Here,
the parts are fixed in the recipe, because the agent makes the call. LoRAs
are the exception, and only when the user asks for one.

#### LoRAs for one call

Decided 2026-10-30. When the user asks for a LoRA by name, at a strength or
at 1, the `image` tool (create, edit and clips) adds it for that one call.

- The library is all LoRA files on the model hosts of the user.
- Each recipe lists the LoRAs whose architecture agrees with it. The host
  refuses all others.
- A name matches loosely.
- A model that accepts all the requested LoRAs goes first. The tool says
  which models it skipped because they did not have a LoRA.
- A name that no model accepts fails with the list of available LoRAs.
- The recipe does not change.

#### Edit a recipe

- **Change** on a text encoder or a VAE lists each file on that host with
  the same role, slot and architecture. The files come from the downloads
  of Lyrica or from the shared folder. **Download another** is also there.
  This is how the user selects a custom VAE or encoder.
- **Add a part** adds a LoRA with its strength. It can also add a VAE or a
  text encoder that replaces the one in a checkpoint.
- A VAE or an encoder keeps the model the same. A LoRA changes the results.
  Thus, by default, a LoRA saves a new model with a link to the original,
  and the original stays as it was.
- The user can remove LoRAs and added parts again.

#### The image library

**The image library** lists recipes. It also lists files by type
(checkpoints, diffusion models, text encoders, VAEs, LoRAs, unused files),
with a filter by architecture.

When the user deletes a recipe, the harness deletes only the parts that it
downloaded and that no other recipe uses. It says which parts it keeps, and
why.

#### More custom nodes

- Quantized GGUF diffusion models run through one more pinned custom node
  (ComfyUI-GGUF). Thus smaller GPUs can use them.
- Masked edits on Qwen-Image 2.1 run through one more (LanPaint).

### Upscaling

**Upscaling** uses **SeedVR2**, through its pinned ComfyUI node
(ComfyUI-SeedVR2_VideoUpscaler).

- SeedVR2 is an image model as the others are. Its recipe contains its DiT
  (3B or 7B, at FP16, FP8 or GGUF) and its VAE, with defaults such as the
  scale and the largest size.
- The task `image.upscale` has its own list in each preset: 7B on the
  Blackwell machine, 3B on the 3090. The `image` tool offers `upscale`.
- The same recipe upscales full clips (`upscale_video`, 2026-10-31). The
  host runs the frames of a clip through SeedVR2 in batches. It keeps the
  frame rate and the sound of the clip. It uses the same list. Thus no clip
  goes to a cloud model.

### Videos

Decided 2026-10-28. Video models are also recipes, on the same ComfyUI.

| Model | Notes |
|---|---|
| Wan 2.2 TI2V 5B | For a 24 GB card |
| Wan 2.2 T2V 14B and I2V 14B | The two experts and their speed LoRAs are one recipe, in fp8 or as Q5 GGUF quants for a 24 GB card. RIFE frame interpolation changes their 16 fps to 32. |
| LTX-2.5 | With sound, for a 96 GB card |
| MiniMax H3 | With sound, for a 96 GB card |

**How a clip is made.**

- A recipe makes a clip from a prompt (`video`) or from a first frame
  (`animate`).
- The template of the recipe sets the frame rate, the frame grid, the size
  step and the longest clip.
- The host answers with an MP4 and a poster. It sends them back through the
  websocket of ComfyUI. Thus nothing is written to disk.
- One clip runs on one GPU. A host with two or more image GPUs runs one
  ComfyUI on each. Thus clips and images run at the same time.
- Only model hosts make clips. Thus a first frame never goes to a cloud
  model.

**The task and the tool.**

- The task **Videos** (`video`) lists those recipes in each preset.
- The `video` and `animate` actions of the `image` tool make a clip. There
  is no new tool (principle 8).
- The clip is made in the background. The call returns immediately, thus
  the turn ends and the chat continues.
- When the clip is ready, it shows as an agent message in the thread. It
  wakes an idle thread to say so.
- A failure is a notice, which also wakes the thread. Lock, a shutdown or
  the deletion of the thread stops the job.
- The clip is stored in `videos/` of the thread, with its poster as its
  thumbnail. Thus the deletion of the clip deletes the poster.
- The chat shows the poster with a play button. It plays the clip in the
  player of the browser.

**Motion** (2026-10-29). A SCAIL-2 recipe does `motion`. The subject of an
image moves as the person in a driving clip moves, frame for frame. SAM 3.1
finds the person in the two. The `motion` action of the `image` tool uses
the recipe (an image and a workspace clip), through the same Videos list.

**Long videos** (MiniMax H3, 2026-10-30). A recipe whose template has a
continuation makes videos longer than its longest clip, to a maximum of
60 s.

- The host makes the video as a chain of clips of almost equal length. No
  clip is longer than the longest clip of the recipe (15 s for H3). A video
  that fits in one clip is never split.
- Each clip starts from the last 22 frames and the sound of the video until
  then. The host joins the clips into one MP4.
- The `extend` action of the `image` tool makes an existing clip longer by
  the same method.
- The longest video of each recipe is listed. A request for a longer video
  skips the models that cannot make it.

**Video edits** (2026-11-08). A MiniMax H3 VFX Edit recipe does
`edit_video`. It changes a clip as an instruction says (night for day, a
red coat). It keeps the motion, the timing, the camera and the sound, to
the length of its longest clip. The `edit_video` action of the `image` tool
uses it through the same Videos list.

### Looking at images

Decided 2026-10-25. The task `vision`, **Look at images**, has its own list
of models with vision in each preset. The person selects the models: a
model of a plan, a local model, or a paid model that they add.

- A model that has vision always looks with its own vision.
- A model of a thread or of a subagent that has no vision gets the `look`
  tool (2026-11-15, the owner: "its only job will be to read images and act
  as a set of eyes").
- The Look at images model gets only the images, or the stills of a clip,
  and the question of the agent. It answers in words.
- Thus the chat model keeps the work, and the conversation never goes to
  the vision model.
- With no list, a local model with vision looks.
- This replaced the earlier method, which changed a subagent to the vision
  model for the remaining part of its work.

### Cloud image services

**Cloud image services** are cloud endpoints as all others are. The harness
uses them only where cloud is permitted.

**Providers.** The provider table selects by the type of the endpoint:

- OpenAI-compatible image generation and image edits with a key (any model
  with the image mark)
- the Responses endpoint of the ChatGPT plan and its built-in image tool,
  with the plan token

The plan supports create and edits without a mask. Masked edits skip it.
Grok images are not supported. Host recipes keep their defaults. Cloud
adapters map fast and quality to low and high.

**How they show.**

- Hosts and endpoints shows a plan pill or an API key pill, thus plans and
  keyed services are different. Cloud rows also show the Text, Vision and
  callable Image capabilities.
- The facts of a plan show its type, "only you", and an explicit signed-in
  account when one is supplied. They do not show a placeholder URL.
- Keyed services show a masked key suffix adjacent to their URL.
- Each model choice names its endpoint. Thus copies of the same model stay
  different.
- Add endpoint suggests ChatGPT for the plan and OpenAI for api.openai.com.
  The user can still edit the names, and they accept capital letters.

**Failures.**

- Outages and limits fall down the list.
- A content refusal stops with the fixed `image_refusal` code, without the
  text of the provider. There is one exception: the harness quotes a Codex
  that declines, because Codex is the agent of the user.
- No more image calls run in that turn.

### Photos of the user

**Photos of the user** have no special rule (decided 2026-12-07). A photo
that the user uploads, or an image made from one, goes where the models of
the thread go. The privacy rules and the local-only rules of the thread
apply to it as to all other images. There is no folder for reference
photos. The user uploads photos into the thread that uses them.

### Wireframes and diagrams

**Wireframes and diagrams** are drawn as code (HTML, SVG or Mermaid). A
headless browser in the sandbox renders them to an image, because image
models are not good at exact layouts and text. Storyboards are applicable
to the image models, with reference images that keep the characters
consistent.

## Voice

The user can speak to the agent and hear its answer in English and
Mandarin. Speech is two model tasks: **Dictation** (`speech.transcribe`)
and **Read aloud** (`speech.speak`). The router resolves them as it
resolves all other tasks. Thus private threads and local-only threads use
local speech models only.

### Where speech runs

- `lyricad` routes each call and holds the audio only in memory. It runs no
  models.
- Locally, dictation runs Whisper (large-v3-turbo) on the vLLM of the model
  host.
- Speech synthesis runs in a **speech** container on the host. The host
  contains it as it contains ComfyUI: our image, pinned by digest, no
  internet, `tmpfs`, no logs.
- The two are pinned on the 3090, which is always on.
- Cloud speech is a cloud endpoint as all others are (OpenAI first).
- The harness never uses the speech functions of the browser. Chrome sends
  dictation to Google, which cannot keep the boundary between local and
  cloud.

### Consent for cloud dictation

**The selection of a cloud Dictation model is the consent.**

- The audio of a general thread goes to a cloud model only when the user
  put one in the **Dictation** list of the General column, or in the
  Dictation select of the thread. No dialog asks again (the owner,
  2026-11-16; this replaced the warning for each thread of 2026-10-11).
- With no General list, Dictation uses the list of the Private column. Thus
  nothing goes to the cloud unless the user selected it.
- The harness knows the transcription models of a plain endpoint by name.
  The ID contains `transcribe` or `whisper`, for example `gpt-transcribe`
  and `whisper-1` of OpenAI. The user can also mark a model manually when
  they add it.
- Read aloud uses the message text of the agent and follows only the rules
  of the router.

### Only text is kept

The harness never writes audio to disk and never logs it, in `lyricad`, on
the host or in the browser. The speech of the user becomes the text of
their message. Call records contain the model and the seconds of audio,
never text.

### Dictation

The microphone records until the user presses it again. The harness
transcribes the clip, and the text goes into the box at the caret. The user
can then edit and send it. Escape discards the clip. A clip has a maximum
length of 10 minutes.

### Read aloud

**Read aloud** on an agent message reads the message while the audio
arrives.

- It reads the first sentence alone, and then one paragraph at a time. It
  skips code, tables and links.
- These actions stop it: Stop reading, the microphone, a send, a different
  Read aloud, or a move away from the thread. Only one item plays at a
  time.
- A message with no agent text (only cards and markers) has no Read aloud.

**Read aloud while agent writes** is a setting for each user. It is off by
default, because speech cannot keep the pace of the model on all hosts.

- When it is on, Read aloud also shows on the streaming reply and follows
  the reply to the end. The completed message then owns that reading.
- The harness reads nothing that was not asked for. To read each reply
  aloud is part of voice conversation.

### Voice settings

Each copy of a speech model offers voices. The voice for each language and
the speed are settings of the copy. An administrator sets the shared voice,
and each user can select their own. Voice cloning from a recording is out
of scope.

### Later: voice conversation

Voice conversation is a state of the message box in any thread. It is never
a type of thread, and it is never saved.

- The wave button in the empty box sets it to on.
- End or Escape sets it to off. A change of thread, a move away from the
  page, or the lock of a phone also sets it to off.
- Mute stops the microphone, and the state stays on.
- The box keeps its shape. The placeholder is "Listening…". Mute, End and
  the elapsed time are in the row below, where "+" and the mode word
  usually are.
- Typing pauses listening. A typed message is a normal turn, and the reply
  is still spoken.
- A spoken message is stored as its text with a `spoken` flag.
- While the state is on, the turn context says that the user listens. Thus
  the agent answers in sentences that can be spoken.
- If the user speaks during the reply, the turn stops as with Stop. What
  the user said becomes the next turn.
- Only this state reads each reply aloud. It is never a setting.

## Projects

A **project** is one location for a stream of related work, as in the
Projects of Claude. It has two parts:

- the **project chat**, a continuous conversation where the user puts
  tasks, updates and questions when they occur
- the **threads** that the agent starts for the work and monitors

Agreed 2026-10-10. The back end, the project page of sleep, and the web
part are built. Recent calls can be filtered by project. The briefs are
`docs/briefs/projects.md`, `projects-web.md` and `projects-sleep.md`.

### Structure

**A project is a top-level thread with the project mark.** Its threads are
its child threads (see [Models and endpoints](#models-and-endpoints)).

- All that a child thread inherits applies: the pool, local-only, "Do not
  log", the mode and the workspace settings of the project. The settings of
  a thread are narrower or the same, never wider.
- A project is in one pool. A private project is private at all levels.
- The depth stays 1. A thread of a project delegates to subagents, but it
  starts no threads. A project cannot contain a project.
- A thread belongs to its project permanently.

### Recent work in a project

This serves principle 1.

**Read.**

- The back end lists a maximum of ten recent, logged, top-level threads of
  the same pool that are not projects.
- The selected threads supply a bounded read for that turn of the project
  chat only, through `openThreadView`.
- A local-only thread is listed or read only for a local-only project chat.

**Drafts.** `threads draft` keeps the unsaved Goal and Instructions in the
encrypted user.db, separate from the saved settings. Only the Save of the
user applies them. A discard removes them.

**Fold.**

- `threads fold` suggests IDs of existing threads. The user applies one or
  all from the call.
- A fold moves the thread and its child threads below the project. They
  keep their state, checklists and wake-ups, with cards.
- Child threads become siblings. Thus the depth stays one.
- The harness refuses these moves: moves across pools, projects, subagents,
  work that is already attached, and local-only work into a project chat
  that can use the cloud.

### Continue as project

**Continue as project** creates a new pinned project in the pool of the
source thread.

- It copies the workspace grants, the model preset and overrides, and the
  local-only switch of the source.
- The first message links to the source and asks for editable drafts of
  Goal and Instructions. It uses the model of the source.
- The child threads of the source move below the project with their state
  intact.
- The source conversation stays in its original thread. That turn asks for
  drafts, and has no directions to suggest a fold of the source.
- These back-end operations are in `daemon/src/routes.ts`.

**Starters.** An empty project chat shows three secondary starters:

| Starter | What it opens |
|---|---|
| Set up from recent work | The existing dialog, with the recent threads selected initially |
| Add repository | The existing popover |
| Make a plan | A separate Plan thread in Plan mode. It proposes the plan and then suggests the threads of the project on its own card. |

**Move to project.**

- Move to project, in the menu of a top-level thread, lists the pinned and
  recent projects of the pool of the thread. It keeps local-only work in
  local-only projects.
- It uses the same confirmation as the Fold in card. The confirmation lists
  the children and the losses before anything moves.
- The access checkbox, which is clear by default, widens the grants of the
  project before the fold.
- If the project is local-only, the loss of cloud models is listed. That
  checkbox cannot restore them.

Project settings opens drafts unsaved, with Save and Discard draft.

### The agent coordinates in the project chat

The persona stays the same. Only the guidance and the context are
different.

**What the agent does.**

- It answers a quick question in the chat.
- It starts a thread for each piece of work. Two or more tasks in one
  message become two or more threads.
- It sends a follow-up to the thread that already does that work, and says
  which thread.
- It posts only what needs the user.
- When the user asks for proposals first, the agent suggests threads and
  does not start them.
- The agent saves how the user wants the project to run ("two at a time",
  "only post when something is done") as a project note. It follows the
  note as guidance, not as a hard limit.

**Read-only folders.**

- Each folder in the project chat is read-only. This includes its own
  folder and `/shared`.
- The project chat reads the folders and runs checks. The threads that it
  starts make all files, and the chat reads the files in their folders.
- Grants and clones were decided 2026-10-19, after a run built a full game
  in the project chat against the guidance. The folder of the project chat
  was decided 2026-10-20, after three runs built in it.
- The `/tmp` of the project chat stays between commands, for drafts such as
  an issue body (2026-10-25).

**Reports.** A requested report is also a file. A thread writes it, and its
task includes all that the agent already found or drafted. The project chat
links the report. This was selected 2026-11-11 in preference to a writable
folder for the chat, after a chat looped with no location for a report.

### Code builds: scaffold, parts, merge

This serves principles 1, 6 and 8.

**The sequence.**

1. A `code: true, base: true` thread scaffolds the original checkout and
   resolves.
2. Parallel `code: true` parts each get worktrees of the repository roots
   of their writable host folders.
3. A `code: true, base: true` merge thread merges their branches. It runs
   the tests after each merge.

**Rules.**

- Conflicts and failed tests go back to the thread that owns them.
- The merge thread deletes merged local branches with `git branch -d`,
  which asks nothing.
- The project chat stays read-only.
- Base threads hold no exclusive lock on the original checkout
  (2026-10-25). One hold was enforced from 2026-10-21, until the
  restriction caused the agent to resolve threads that contained work.
- Nothing puts the writes of two base threads in sequence. Thus the
  guidance runs them one after the other, and each can read the checkout of
  the other first.
- The grants of a part keep the original checkout read-only and `.git`
  writable. The folder of the part holds the writable worktree.

**Worktrees at the end.**

- A resolve removes clean worktrees and keeps the branches. Worktrees with
  changes stay, with a note of their path.
- The deletion of a thread removes its worktrees, with or without changes,
  and keeps the branches.
- If a worktree cannot be made, that folder stays as granted. The prompt
  and the card give the cause.
- Forge clones keep their existing behavior.

**Outside projects.** The plain thread codes in the checkout and keeps the
base. Requested `code: true` children also get worktrees and branches. The
plain thread merges them itself. It starts a merge thread only if the user
asks.

The shared delegate helpers also serve threads. No process, tool or setting
was added.

### Threads and messages

**Each thread has an anchor.** The anchor is the message in the project
chat that started the thread: the reply of the agent, or a message that the
user selects with **Start a thread**.

- A branch of the project chat is a thread of the project. Its anchor is
  the point of the branch.
- A branch of a thread of the project is also a thread of the project. It
  is adjacent to its source, not below it. Its parent is the project chat,
  and its anchor is that of the source. Thus the depth stays 1.

**Threads send messages to each other.** Parents and children can do this,
and each thread of a project can also send a message to each other thread
of the same project.

- The message is the next turn of that thread. It has a mark that it comes
  from the sender. Only `lyricad` writes this mark. The message shows
  there, thus each exchange is readable where it arrived.
- A thread can send a maximum of 3 such messages to one thread in each
  turn. The wake of an idle thread counts against the limit of concurrent
  threads.
- Such a message follows the same rule as the update of a child to its
  parent. The threads of a project share the local-only switch of its chat.
  Thus the message of a local-only thread only goes to local-only threads.
- A thread can also read the latest messages of a different thread (logged
  threads only). The project chat can stop the turn of a thread.
- The harness tells the project chat when a thread with a task stops with
  an error, or completes without an update. This is the same as for all
  child threads.

### Question cards

This serves principles 1 and 6.

**Who asks.**

- Hosted plain chats, project chats and project threads ask the user with
  `threads ask`. The card has one question, two to four options with their
  results, one recommendation, and optional context.
- Ordinary children ask their parent. Subagents keep `ask_parent`.

**How the user answers.**

- The user can answer a card in the conversation, on its project thread
  card or in Notifications.
- A tap sends the label of the option as an ordinary message of the user,
  with the answer mark of `lyricad`.
- If the user types an answer, the card closes as answered in words.
- A replacement, the Stop of the user, and Resolve withdraw the card.
- Each thread has one open question. When it closes, Waiting on you clears
  immediately.

**Only the user ends a wait on a card.** This applies to a question of the
user and to an approval.

- The message of a different thread is held until the user answers.
- No thread can resolve the wait. Thus the yes of a thread never replaces
  the yes of the user.
- `needsYou` in a message to the project chat is a status, not a card. The
  reply of the chat goes to that thread and ends that status. Thus a
  builder can ask who must put a decision on a card.

**Storage.** Only pointers and the closing state are in the `questions`
table of pool.db. All words stay in the encrypted thread log.

**Conduct.** The agent asks one time and gives its recommendation first. It
continues with steps that can be undone. It stops before a step that cannot
be undone.

### States

| State | Meaning |
|---|---|
| Working | The thread runs a turn. |
| **Waiting on you** | An approval, an update that asks the user something, or a failed turn. |
| Queued | The thread started above the limit of concurrent threads (32 for each user). It waits for its turn and is not refused. |
| Idle | The thread does nothing. |
| **Resolved** | The work has ended. |

A thread is resolved by the user, by the agent when the work is delivered
and nothing is owed, or after 7 days with no activity. A message in the
thread opens it again.

### Looks at project threads

**The agent monitors project threads** (2026-10-11). This is a project
setting, on by default. Since 2026-11-12 it is one switch, **Check on
threads**, together with the wait on threads in a turn. Before that, the
user set the wait to off and still saw looks.

**What starts a look.** A **look** follows a short time after one of these
events, batched across threads:

- the user writes in one of the threads of the project
- a thread posts an update
- the turn of a thread ends with an error
- a thread starts to wait for an approval

**What a look is.**

- A look costs one small call, not a turn (2026-10-12).
- It is one call to the **Watching threads** model. This task follows Cheap
  subagents unless it is set.
- The call uses the model settings of the project chat. Thus the look of a
  private or local-only project stays local.
- The model gets the name of the agent, the goal and instructions of the
  project, the lines of its threads, what was said, and what the last three
  looks told threads.

**What a look answers.**

- It says which threads to tell. The maximum is 3 threads, open threads of
  this project, with one or two lines each.
- It never tells a thread that the look was about, unless that thread asked
  something. `lyricad` checks this.
- Rarely, it gives one line to raise with the user.
- Each line goes to its thread as a message from the project chat.

**What is kept.**

- The look is kept in the project chat as a short entry, without a turn.
  The entry says which threads the look was about and why, and who was told
  what. It never contains the quoted words.
- Only a raise starts a turn of the project chat, on the model of the chat,
  with that entry and the raised line.

**What is excluded.** A thread that is not logged is excluded. A local-only
thread is also excluded unless the project chat is local-only too, because
the call quotes the words of the user.

**Limits.**

- Each look counts in a run of 3 in sequence without the user.
- After that, the messages of the user and updates cause no look until the
  user writes in the project again.
- A failure or an approval still causes a look. That look tells no thread,
  but it can raise. Thus threads cannot keep each other in operation.
- Each failure or approval counts one time in a turn. The look mentions it
  only while it still applies (2026-12-09: looks raised a failure after the
  thread operated again, and an approval that was already answered).
- With the switch off, there are no looks.

### Project context

**The context is set one time.** Each thread of a project starts with the
same project context. The harness assembles it in each turn, in its own
budget.

| Part | Contents |
|---|---|
| **Goal** | One line that the user writes |
| **Instructions** | Text on the page of the project in memory |
| **Project knowledge** | The other parts of the project page. Sleep keeps them from the notes and threads of the project, and cites them. |
| **Project notes** | Notes that the agent wrote in any thread of the project since the last sleep |
| Thread list (project chat only) | The threads with their state, what each waits for, and the first line of its last update |

**Instructions.**

- Instructions are User introduced. Thus they are authoritative, and sleep
  never writes them again.
- The user writes them. The project chat can also save them (`threads
  instructions`).
- While **Ask first** of the project is on, the change of the agent waits
  as a draft. The user saves or discards it.
- The agent can set **Ask first** to on when the user asks. Only the user
  sets it to off.

**Project notes.** The harness finds the notes by their citations. It does
not store them separately. Thus a decision that is remembered at noon is
available to a thread that starts at one.

**Privacy.** All of this context is in the pool of the project. Thus the
memory of a private project never goes to a general context or to a cloud
model. A project that is not logged keeps no notes and no page from sleep.
Its instructions still apply.

### Files of a project

- The folder of the project chat is the project folder. Each thread of the
  project gets it (read-only for a read-only thread).
- The Files panel of each thread shows it as a root with the name of the
  project.
- When a folder, a machine or a repository is removed from the project
  chat, it leaves the running threads immediately (decided 2026-10-11;
  folders in
  [briefs/folder-narrowing.md](docs/briefs/folder-narrowing.md)).
- Two threads can write one file. The guidance asks for a subfolder for the
  outputs of each thread.

**A thread family reads the folders of its members** (2026-10-25). A family
is all threads of a project, or a thread and its children outside a
project.

- Each member mounts the folder of each other member read-only at
  `/thread-workspaces/<id>`, worktrees and git state included.
- Thus work is handed over by path. The project chat sees what its threads
  have on disk before it starts a new thread.
- The family also shares the `shared/` folder of the top thread at
  `/shared`. Each thread writes only in its own `/shared/<id>/`.
- The folder of a local-only member never goes to a member that can call
  the cloud.
- Nothing crosses pools.
- A member that started with fewer folders gets none of the folders of the
  others.
- Messages contain words, not files. The threads tool refuses long messages
  and encoded messages (docs/workspace.md, "Handing files over").

### What the user sees

**Sidebar.**

- A project is a thread row with a project icon. Its threads are below it,
  with their state and their count of unseen items.
- Resolved threads are folded below one **Resolved** row.
- The project shows an amber dot when a thread waits for the user.
- Projects are in the thread list, sorted and grouped as all threads are.
- A project is **pinned** when it is made (New project or Make project).
  Thus it stays at the top. Unpin operates as for all threads.
- **New project** is on the context menu of the empty space of the thread
  list. It opens an empty project chat, as New thread does.
- The Sort menu can show only projects or exclude them.

**Facts line of the project chat.**

- The line adds **Threads** with a count. It opens the threads panel from
  the split width. Below that width, it opens a popover that is grouped by
  state.
- The line adds **Tokens** for the full project. Tokens opens the model
  shares, Total, **By thread** (This chat first, then the threads by
  tokens), and a **Recent calls** link with the project filter.
- On a phone, Tokens is at the bottom of the Threads popover.
- The actions are **Project**, **Files** and **Settings**. Settings here
  opens the settings of the project.

**Thread cards.**

- Each thread has one card, below the message that started it. The card is
  updated where it is.
- The card shows the title, the state, what the thread waits for, the first
  line of its last update, and the files that it made.
- The pending bar of the chat also shows a card that waits for the user.
- **Suggested threads** is a card as the plan card is, with **Start** for
  each thread and **Start all**.

**Project settings.** The **Settings** of the chat opens this page. It has
**Pause** in its header and five sections, each with its own Save:

| Section | Contents |
|---|---|
| Project | Goal; Instructions with the **Ask first** switch and a link to the project page in the memory browser; Group |
| Threads | **Check on threads**; the model, thinking, fallback and Code mode with which new threads start |
| Access | The **Folders**, **Machines**, **Repositories** and **MCP servers** that each thread of the project inherits, narrower or the same |
| Code | Install, Checks, Command rules |
| Files | Files \| Images \| Videos, where the user manages the project folder |

A **Chat settings** link below the sections opens the models, the network
and local-only of the project chat in its drawer. Files in the header of
the chat stays the quick view.

**Pause, Hide and Delete.**

- **Paused** stops the working threads of the project and starts nothing
  new.
- **Hide** also stops it.
- **Delete** forgets the project chat, its threads, its page, the notes
  that came only from it, and its folder.

**Waiting on you** is a type in Notifications.

### Checklists

Decided 2026-10-12. Each thread with the `threads` tool keeps a short
checklist of its own work (`threads steps`). The checklist has a maximum of
12 steps. Each step is todo, doing or done. It is stored in the pool of the
thread.

- The person follows the progress of a thread on its card and header, and
  does not have to read the thread.
- The parent or the project chat sees the status of each thread in
  `threads list`.
- A display switch, **Checklists**, sets it to off for a person who prefers
  only the messages. The agent is then not offered checklists.

### Wake-ups

Decided 2026-10-12. Each thread with the `threads` tool can set a one-shot
wake-up for itself: `threads later`, with minutes (1 minute to 7 days) and
a note to itself.

- At that time, the note starts a turn in the thread, or joins the turn
  that runs. The turn has the wake-up mark, which only `lyricad` writes.
- A wake-up wakes only the thread that set it.
- A maximum of 3 wake-ups wait for each thread.
- Wake-ups and routines together fire a maximum of 24 times for each thread
  in a rolling day. At the cap, wake-ups wait, and new wake-ups are
  refused.
- A wake-up counts against the limit of concurrent threads. It waits while
  its project is paused.
- The wake-ups of a locked user fire at unlock, and say when they were due.
- A wake-up is stored in the pool of the thread. Thus it stays after a
  restart.
- The user sees **Wake-up** and the next time in the facts line of the
  thread, with Remove on each. The card of a project thread shows the time.

### Routines

Decided 2026-10-12. A routine is a wake-up that repeats, for project work
and for life routines. The user sets it up through the agent
(`threads routine`). A routine belongs to one thread.

**Schedules.** A routine has one of these schedules:

- daily, weekdays or weekly at a time
- yearly on a date
- each N hours (minimum 1, maximum 168)

**Runs.**

- Each time, the routine starts a turn in its thread, with the routine mark
  and the note that the agent wrote when the routine was set.
- The agent can open a new thread when the routine needs it. The Sleep rule
  that items never open a thread is about dream content that was not asked
  for. It does not apply to a routine that the user asked for.
- A thread has a maximum of 10 routines, paused routines included.
- Paused routines, queued threads and paused or hidden projects wait.
- Routine turns share the limit of concurrent children, also in standalone
  chats.
- A run is skipped, and the next time advances, in two cases: the last run
  still operates, or the shared cap of 24 fires for each thread in a
  rolling day is reached.
- In other cases, missed runs fire one time after unlock, and say how many
  were due.
- A routine is stored in the pool of the thread. Thus its privacy follows
  the pool.

**What the user sees.**

- The facts line of the thread shows **Routine** and the next time.
- **Settings → Routines** shows each routine, with its title and a tooltip
  for its purpose, and **Pause**, **Resume** and **Remove**.
- Optional display labels are separate from execution notes. The user can
  edit them without a new schedule, or clear them.
- A routine without a title shows "Routine" and its ID, and an honest
  fallback to its destination for its purpose.

One-shot reminders stay wake-ups. A calendar is Later.

### CI wakes

Decided 2026-10-13. `lyricad` monitors a pull request that a run opens
through its relay. Thus the thread does not schedule its own wake for CI.

**When the thread wakes.**

- The thread gets one turn when all checks on the head commit are complete,
  or when a different person reviews or comments. The turn has the wake-up
  mark.
- The turn has a note that `lyricad` writes, with metadata only: the pull
  request number, the short hash of the commit, the names and results of
  the checks, and the authors and types of the reviews. It never contains
  log text or comment text.
- A pull request that is merged or closed ends the watch with one more turn
  that says so (2026-10-23). The exception is a merge by the account of
  Lyrica.
- A re-run that completes on the same head wakes the thread again. A GitHub
  re-run is a new check run. A commit status counts only when its result
  changes.
- A check suite that is not complete counts as a pending check. Thus a
  workflow between its jobs does not look complete.
- A pull request that a subagent opens wakes the thread that delegated to
  the subagent.

**Polling.** `lyricad` polls GitHub each 2 minutes. A Forgejo or Gitea
account whose host resolves into the network of the deployment also gets a
signed tailnet webhook. The webhook causes a poll immediately, and polling
stays as its fallback.

**Failed checks.**

- If not all checks passed, the note asks the agent to read the log of the
  failure and push a minimum of one fix before it reports a block
  (2026-10-24).
- The agent can call a failure flaky only after a re-run of only the failed
  jobs passes.
- The agent can call a failure unrelated to its changes only after the log
  of a run on the base branch shows the same test failure (2026-10-25).

**Manual watches.** `threads watch` with `pr` (`owner/repo#number`)
monitors an open pull request in one of the repositories of the thread that
the sandbox of the agent did not open. Examples are a pull request that a
person opened, or one whose watch ended (2026-10-24).

**Limits.**

- Watches are stored in the pool of the thread, as wake-ups are, with a
  maximum of 10 for each thread.
- They share the limit of concurrent threads and the paused projects with
  wake-ups.
- They have their own cap of 48 wakes in a day for each thread. Thus a busy
  pull request does not use the ordinary cap of 24 wakes and does not wait
  for it (2026-10-24).
- `threads later` stays for all other uses.

### Not in projects

- The move of an existing thread into a project.
- The share of a project. Share with copies one thread. A Lyrica file
  exports and imports a full project.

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
