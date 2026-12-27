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
  that time or later. A turn that runs on a cloud model when the switch is
  set stops before its next request.
- The memories of the thread belong to the general pool. But `lyricad`
  keeps them out of all work that can call a cloud model. This work is
  recall and `read_memory` in a thread that is not local-only (subagents
  included), general sleep with any models, and a cloud Embeddings model.
- The words of the thread are its entries and the lines that cite them. The
  words of a local-only project chat also include all the memory of its
  project: its pages and lines, and its title and summary in the list of
  projects.
- You set local-only on a top thread or a project chat. The setting applies
  to the threads that start from it and to its branches, which work in the
  same folder. Thus no thread that sends messages to it, or reads it, can
  call a cloud model. To give a branch a setting of its own, detach it.
- If you turn local-only off, the words of the thread can go to cloud
  models from that time, with what the thread looked up in other local-only
  threads. The switch asks first and says so.
- A skill from a local-only thread that you approve, and a memory export that
  you import, are not kept from cloud models. The approval of the
  thread's first skill and the Export dialog say so first.
- If you delete the thread or the project, the words
  that stay in memory stay local-only.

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

**Keep the conversation in view (principle 1).** Someone switching
between projects should be able to find a waiting thread, make a decision
and return to the conversation without losing a draft or a place in the
tree. Keep several projects open together. On a wide screen a child thread
or Files can open alongside the conversation. On a phone the same tree
slides in and the destination gets the full screen.

Give a common action a stable place beside its subject. Keep Send and
Stop in the message box. Use spacing and alignment to separate groups.
Secondary actions are borderless, links use the accent, and a solid fill
identifies the main action. Use short, effect-first wording. Keep the
installed agent's name separate from the harness.

A drawer edits one thing. Keep Close in view and explicit saves at the
bottom right. Group occasional settings under names with counts or
warnings. Immediate changes still apply individually. Restoring a model
preset clears every task pick together and leaves independent network
and access decisions alone.

The [interface guide](docs/ux.md) defines the controls, copy and review
checks for the web app and standalone model host dashboard. Its
[index](docs/ux.md#6-where-things-live) records where each action lives.

### Where things are

#### Sidebar

The sidebar has these items, from the top:

1. New thread, New project, Search (with a Pinned messages view), **Notifications** with
   its count (in orange), Memory and Sleep (with a count).
2. The items from the sleep of last night.
3. The project tree and standalone threads. Several projects can stay
   open at once, each with its own threads and their states. A child can
   open beside the conversation on desktop (see [Projects](#projects)).
4. A line of host status.
5. The button of the user.

#### Thread list

**Sort.** The user can sort threads in four ways: by date (the default), by
last activity, by start date or by title. The date sort has the groups
Today, Yesterday, Previous 7 days, Previous 30 days and Older.

**Groups of the user.**

- Custom groups appear below the pinned sections in all sorts. Each
  group folds independently and follows the selected sort.
- Ungrouped projects follow in **Projects**, then standalone conversations
  in the sections of the sort. Each row appears once.
- The user makes groups, gives them names and moves threads into them. The
  controls are the header of a thread, the thread menu, the Sort menu and a
  right-click on empty space in the thread list (**New group**).
- The sort, the folded groups and the groups are saved for each user, in
  `user.db`.
- A group can contain general and private threads. If the user hides a
  pool, its threads are still hidden.

**Pins.** **Pinned projects** and **Pinned** head the list in all sorts,
each ordered by last activity. The pin of a thread is a setting of the user. It is in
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
| **Continue as project** | C | A top-level thread that is logged in memory |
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
(docs/daemon.md, "Export and import of threads and projects").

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

- Lines that cite those threads follow at the next sleep. This is an edit
  by sleep and never an edit by the user. It includes the lines of the
  user.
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
- **Local:** through model hosts, or an OpenAI-compatible server such as
  LM Studio or KoboldCpp. The Qwen models and a local copy of DeepSeek run
  there.

**Lyrica Local** (`local/`, [local/README.md](local/README.md)) is a
second client for model hosts that runs without lyricad: a native Linux
app with several chats, image making, image text translation and
commands confined to its own folder. It pairs with each host as lyricad
does (host/PAIRING.md), calls only the host routes host/API.md marks
"Used by Lyrica Local", and uses no cloud model, no memory and no other
network. Everything it keeps is sealed under a passphrase in the folder
that holds the binary.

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

#### Copies on several endpoints

The same model on several endpoints is several entries, one for each
endpoint. A list that should try the model on a different machine names
each copy in sequence, as with any fallback.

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
For each task, it gives an ordered list of models, or it refers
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
task. This includes the conversation and its subagents. It applies to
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
model for each tier. The coder role uses the strong subagents, as its tier
says. A write step with no role uses coder in a thread with a repository,
and worker in other threads.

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
- A parent sends nothing more to a child that has not answered its last
  message, from an earlier turn, until the child sends something or the
  person writes in the parent (2026-12-21, after parents kept messaging
  threads the person had already answered). The harness refuses it, so
  the rule does not depend on the model.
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
- The harness compares a `remember` result without the line IDs in it. Thus
  it refuses a third save of the same lines.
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

- Lines that were written in those turns go too. Sleep and search never get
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
- Tidy is shown the pins as a sign that the message is important.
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
  model on each endpoint.
- **Raw names.** Each copy shows its **raw name**: the file below the
  models folder, or the model ID of the endpoint. Search also finds raw
  names.
- **Search and filters.** The user can search, and can filter by type, by
  endpoint and by function (chat with tools, vision, embeddings, images).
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
  base. The library never lists it below the base.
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

- Only the first model in a list then answers.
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

A session's first turn has no measurement yet, so its line holds only the
tokens. The line is taken when the turn starts. Each sandbox command also
gets the count at its own start, as `LYRICA_TOKENS_USED`. Thus the agent can
say what a change cost, also in the turn that made the change.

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
  operates when the model has difficulty. It uses the model that would
  answer now, by the settings of the thread at that moment.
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
  model, with its draft tokens. A model with a DFlash file drafts with it
  instead, on vLLM too.
- A vision projector and an MTP or DFlash file go with a model. They are
  never their own models.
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
  docs/models.md, "The setting of a thread".
- In those threads, the agent also has `model_files` and `download_model`
  for users who manage a host. The agent downloads a model when it is
  asked. If there are two or more hosts, it asks which host to use. It
  shows a permission card before the download.

See also docs/models.md, "Stretch and recommended settings".

#### Context length

The context length is the window that the harness plans for. Compaction
uses it. The router also uses it when it skips a model that is too small
for the conversation.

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

**Engines are a choice.** A host has llama.cpp, and the engines the operator
picks: at setup in `install.sh`, or later on the host's dashboard or in Lyrica, where
the updater downloads an engine while the host serves and then switches. An engine that isn't
picked is neither downloaded nor started, and an update keeps the choice.
A model whose engine isn't there keeps its files and settings, and a request
to it says which engine is missing. See [Engines](host/README.md#engines).

**Project Maya, optional.** On NVIDIA hosts, the engine `maya` builds
Project Maya's image from one pinned commit. It runs as vLLM does (models
network, no logs) and serves DeepSeek V4.1 and GLM-5.3 GGUFs, and its own GLM-5.3-Flash and Mistral 5 Nano quants, in llama.cpp's place,
taking its GPUs whole. The host pairs each model with its supported files.
Vision and drafting apply to a load. DeepSeek's automatic DSpark choice
uses Maya's speed calibration. Refusal ablation is a request field. The
clients resolve a thread override over a personal default for that copy,
initially on. See [Project Maya](host/README.md#project-maya).

**Strata, optional.** On a V100-class card, the engine `strata` serves the
Muse Glimmer GGUFs the card holds whole, in llama.cpp's place, one request at
a time and filling the card. See [Strata](host/README.md#strata).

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

- To change it, run `install.sh --models` again. Alternatively, use Edit
  on the card of the host in Lyrica, which asks the root updater of the
  host. The dashboard shows the folder and that command.
- Up to 8 extra models folders on other drives (`--models-extra`, NixOS
  `extraModelsDirs`) are read with it as one. A model's ID is its path
  inside whichever folder holds it, never naming a folder, so it keeps its
  ID on any drive; the first folder wins when two hold one path. A folder
  whose drive isn't mounted (no `lyrica/.lyrica-folder` marker) is left
  out until it is. Downloads go into the folder with the most free space
  unless one is picked (docs/briefs/models-folders.md).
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
- **Accepted files.** The host accepts GGUF, safetensors, ONNX, `.bin`
  and model support files. It checks known formats, including the
  `voices/*.bin` arrays and `ggml-*.bin` whisper.cpp models. Other `.bin`
  files can contain arbitrary data, including executable pickles. The
  person installing a file decides whether to trust the publisher.
- **Refused files.** The host refuses code and explicit pickle formats
  (`.pt`, `.pth`, `.ckpt`, `.pkl`, `.pickle`). It never runs a model that
  needs `trust_remote_code`.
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
- **Deletion.** A delete is the person's own choice: the host deletes a
  model's files whether fetch downloaded them or not (a file put in the
  shared folder by hand, LM Studio's), and does not check them again (a
  checksum pass took minutes on a large model). It deletes only a model's
  own files (its file, its folder's files, a split GGUF's shards, an
  image recipe's parts no other recipe uses), never other files of the
  shared folder. Fetch, which can write only `lyrica/`, deletes there; the
  host's updater, as root, deletes elsewhere in the models folder after
  checking the path again (inside the folder, not in `lyrica/`, no symlink,
  a regular file, every folder on the way writable only by root or the
  folder's owner). A models folder can't hold a system folder.
  Fetch keeps a record of each download, with its path, size and checksum.
  It unloads a loaded model first. In the host dashboard, **Text models
  → ⋯ → Delete from host…** lists the model's files and their combined
  size before confirmation. A split model starts with the first shard so
  a model in use can refuse the operation before any file is removed.
  Both interfaces show that deletion is running. Deleting a copy
  in the harness retires its entry on that endpoint. Only an unexplained
  disappearance needs a Missing entry.
- **Other rules.** The host checks the free space first. A paused host
  still downloads. A completed model gets its offering ID immediately.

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
   addresses (a LAN address, a tailnet name). The harness uses the
   first that answers.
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
  model that was used least recently. Embedding models and rerankers go
  last, and a model that makes no difference stays.
- It never unloads a pinned model or a model in use.
- It stops ComfyUI after ComfyUI is idle for some time.
- ComfyUI takes the memory of a recipe during each job and releases much of
  it after the job. Thus a GPU that holds a recipe counts the measurement
  of the recipe as a minimum. A different model cannot load into the room
  that the next job needs.

**The queue.**

- Requests wait in a queue for each GPU. A split model waits for all of its
  GPUs.
- A later request for a loaded model waits while an earlier one needs that
  model's room.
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

The user's requested framing and references take priority over general
photography advice. Starters use negative prompts for technical defects.
The expanded recipe shows the active exclusions. A job can inherit, clear
or replace them. Matching a template alone never imports another model's
negative prompt.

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
SDXL, and models that also edit, such as Qwen-Image 2.1.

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

See host/API.md, "Custom workflows".

#### Copy of a model to a different host

A copy moves the full model: the recipe, the custom workflow and the files.

- A file that the target has is used where it is.
- A file from a hub downloads again on the target.
- `lyricad` moves each other file from the models folder of the source into
  the uploads of the target, one piece at a time.

Thus hosts never call each other, and fetch stays the only writer of
`lyrica/`.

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

**Starter recipes.** The host is supplied with starter recipes for the
current version of each supported model; an older version has none once a
newer one replaces it. Each part has a known-good file and a checksum.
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
- A refusal or a successful Codex run without an image stops
  further create and edit attempts in that turn. A question alone is no
  evidence of a refusal. Other actions remain available. A partial batch
  keeps its images and retries only the outstanding count on request.
- Local models may use earlier cloud results. The current thread's privacy
  rules govern every outbound request, including manual retries.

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
- Locally, dictation runs Whisper (large-v3-turbo) on the vLLM or
  whisper.cpp of the model host.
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
part are built. Recent calls can be filtered by project.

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

**Drafts.** `threads draft` keeps unsaved Instructions in the
encrypted user.db, separate from the saved settings. Only the Save of the
user applies them. A discard removes them.

**Fold.**

- `threads fold` suggests IDs of existing threads. The user applies one or
  all from the call.
- A fold moves the thread, its child threads and branches, and theirs below
  the project. They keep their state, checklists and wake-ups, with cards.
- All of them become siblings. Thus the depth stays one.
- The harness refuses these moves: moves across pools, projects, subagents,
  work that is already attached, and local-only work into a project chat
  that can use the cloud.

### Continue as project

**Continue as project** creates a new pinned project in the pool of the
source thread.

- It copies the workspace grants, the model preset and overrides, and the
  local-only switch of the source.
- The first message links to the source and asks for an editable draft of
  the Instructions. It uses the model of the source.
- The child threads of the source move below the project with their state
  intact.
- The source conversation stays in its original thread. That turn asks for
  drafts, and has no directions to suggest a fold of the source.
- These back-end operations are in `daemon/src/routes/threads.ts`.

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
  an issue body (2026-10-25). Since 2026-12-14 the `/tmp` of every thread
  stays between commands, so that the agent does not repeat its work. It is
  in a tmpfs of `lyricad`, for speed.

**Reports.** A requested report is also a file. A thread writes it, and its
task includes all that the agent already found or drafted. The project chat
links the report. This was selected 2026-11-11 in preference to a writable
folder for the chat, after a chat looped with no location for a report.

### Code builds: scaffold, parts, merge

This serves principles 1, 6 and 8.

**The sequence.**

1. A `base: true` thread scaffolds the original checkout and resolves.
2. Parallel parts each get worktrees of the repository roots of their
   writable host folders and their clones. Every child thread that is not
   a base thread and has writable folders or repositories gets them.
3. A `base: true` merge thread merges their branches. It runs the tests
   after each merge.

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
base. Children that the user asks for also get worktrees and branches. The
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

- The message of a different thread is held until the user answers. One
  exception: a project chat's forward of the user's latest message there,
  written after the card opened and checked as a quote, answers a question card as words typed in the thread
  do. An approval still takes the user's tap.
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
- The model gets the name of the agent, the instructions of the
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
- A look that told no thread and raised nothing is not kept (2026-12-21).
  It changed nothing, and its entry only repeated what the threads had
  posted.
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
| **Instructions** | Text on the main page of the project in memory, apart from its lines |
| **Main page** | The lines of the main page of the project (`p:project-<id>`), whole: what each thread of the project must know. The agent saves on it in any thread of the project, and Tidy keeps it short. |
| **Page index** | The other pages of the project, one line each |
| Thread list (project chat only) | The threads with their state, what each waits for, and when each was last active. It changes with every step of a thread, so it comes in the turn's message, again only when it changed, not in the prompt with the rest |

**Instructions.**

- Instructions are User introduced. Thus they are authoritative, and sleep
  never writes them again.
- The user writes them. The project chat can also save them (`threads
  instructions`).
- While **Ask first** of the project is on, the change of the agent waits
  as a draft. The user saves or discards it.
- The agent can set **Ask first** to on when the user asks. Only the user
  sets it to off.

**The memory of a project.** A thread of a project reads and writes the
pages of that project only ("Memory", "Projects and scope"). A line is
readable from the moment it is saved. Thus a decision that is remembered at
noon is available to a thread that starts at one. With **Outside memory**
on, the thread also reads the memory outside projects.

**Privacy.** All of this context is in the pool of the project. Thus the
memory of a private project never goes to a general context or to a cloud
model. A project that is not logged keeps no lines and no pages.
Its instructions still apply.

### Files of a project

- The folder of the project chat is the project folder. Each thread of the
  project gets it (read-only for a read-only thread).
- The Files panel of each thread shows it as a root with the name of the
  project.
- When a folder, a machine or a repository is removed from the project
  chat, it leaves the running threads immediately (decided 2026-10-11;
  `narrowGrants` in `core/src/workspace/settings.ts`).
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
- The sidebar keeps projects together above standalone conversations.
  Pins and the user's own groups take precedence.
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
| Project | Instructions with the **Ask first** switch and a link to the project page in the memory browser; Group |
| Threads | **Check on threads**; the model, thinking, LoRAs and fallback with which new threads start |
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
- **Delete** forgets the project chat, its threads, its pages and its
  folder.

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
- A watch ends when its thread loses the repository, or the Git account goes
  or changes pool.
- They share the limit of concurrent threads and the paused projects with
  wake-ups.
- They have their own cap of 48 wakes in a day for each thread. Thus a busy
  pull request does not use the ordinary cap of 24 wakes and does not wait
  for it (2026-10-24).
- `threads later` stays for all other uses.

### Not in projects

- The share of a project. Share with copies one thread. A Lyrica file
  exports and imports a full project.

## Machines

The agent works on the other computers of the owner: a VM, a single-board
computer, the NAS, and Proxmox nodes. Decided 2026-10-11 from
`/mnt/project-files/remote/proposal.md`, which examines what other agents
do.

### No agent on the machine

**Agentless.** No software of Lyrica is installed on a machine.

- The harness reaches an SSH machine with its own SSH client and a
  dedicated account on the machine.
- The user can select their own account. Before that, warnings say that
  this gives the agent all that the account can do (its files, keys,
  signed-in tools and groups). The user must also type the name of the
  machine.
- The harness reaches a **Proxmox** machine through its API with a token.
- There is no Lyrica agent on the machine. There is no full-power server of
  the type that VS Code and Zed install. This changes only if real use
  finds a limit: a Windows machine, or a policy that must be enforced on
  the machine.

### Machines and pools

**A machine belongs to one pool.** A general thread uses general machines.
A private thread uses private machines. A machine is never in the two
pools.

**A private machine off the network.** Sometimes the address of a private
machine resolves outside the LAN, the loopback and the tailnet of the
owner.

- A dialog then gives the result: what the agent reads and writes there
  leaves the network, and the private memory of the thread can also leave.
  Its one action is Add anyway.
- The row of the machine shows **Off network** while this applies.
- The harness checks the address again at each connection.
- The harness refuses a private machine that newly went off network until
  the user confirms the dialog again. The user does this from **Use
  anyway**, behind the ⋯ of the row.

**A change of pool.**

- A change of the pool of a machine removes the machine from each thread
  that grants it.
- A move from Private to General shows a dialog. The dialog says that what
  is already on the machine becomes reachable from general threads.

**Network.** The internet switch and the allowed hosts of the sandbox apply
to the sandbox only. The network of a machine is its own.

### Files from a machine

**A file of a machine is shown through the folder of the thread** (the user
asked, 2026-11-17).

- `copy` brings a file of a maximum of 2 GiB from a machine into
  `copied/<machine>/` in the folder of the thread, below its path on the
  machine.
- The copy goes piece by piece. Thus the file is never fully in memory, and
  it never enters the context of the agent.
- The agent gives the path, and the file viewer shows the file, of any
  type.
- When the original changed, the harness copies it again when the user
  asks. The new copy replaces the old copy or is put adjacent to it.
- The harness does not copy a file that contains a private key.
- The two ends are in the pool of the thread. Thus nothing crosses a pool.
- The agent writes reports for the user in the folder of the thread, not on
  the machine.

### Root and secrets

**Root stays with the user.** The harness never holds a password and never
writes sudoers.

1. For a root step, the agent writes a script on the machine.
2. The agent gives the script to the user on a question card, with its
   hash.
3. The user runs the script in their own terminal. Alternatively, the user
   types their sudo password on the card and presses Run.

When the user presses Run, `lyricad` runs the checked script with
`sudo -S -k`, with the password on its input. Thus the password opens only
that one script, and sudo caches nothing (the owner, 2026-11-16).

- The user can keep the password in the memory of `lyricad` for a maximum
  of 60 minutes. Later cards on that machine then run without the password.
  Each card still waits for Run.
- When a root command will occur again, the agent can offer exact sudoers
  lines. The user adds them.

**How much sudo the agent has** on a machine is a decision of the owner,
made manually on that machine. The options are:

- exact commands
- sudo with a password that the user selects (typed on each card; SSH
  refuses it)
- passwordless sudo for all commands, when the owner fully trusts the
  models that will run there (the owner said so on 2026-11-01)

The mode limit of the machine and the check for suspect commands still
apply to the commands of the agent.

**Secrets go to one command, never to the conversation** (the owner,
2026-11-16).

- The user types a key, a token or a password that a command needs on a
  question card (`run_with_secret`).
- The secret goes to `lyricad` as raw bytes. `lyricad` writes it to the
  standard input of the one script that the card hashed.
- The secret is masked in the output of the script. It is overwritten with
  zeros when the script ends.
- The secret never goes to a model, the text of the thread, a log or a
  file.
- The script runs as the account of Lyrica. Thus that account, and any
  other command that runs with it on that machine, can reach the secret
  while the script runs. The card and the skill of the agent say so. They
  ask for secrets that are one-off, narrow or short-lived.
- A secret that is pasted into the chat is part of the conversation. The
  agent says so and asks for a new one.

**What protects a sudo password.**

- A sudo password never goes to the conversation, a log or a file.
- Ordinary commands of the agent do not see it. The shell execs sudo,
  `lyricad` writes the password only after sudo prompts, and root copies
  and checks the script.
- A process of that account that was prepared to catch the password can
  catch it. With `ALL=(root) ALL`, that is root.
- Thus **Sudo, with password** protects against errors, not against a
  hostile model.
- Exact NOPASSWD commands, or root steps that the person runs in their own
  terminal, are the stronger options.

### Modes and grants

**A machine has a mode limit.** The limit is the loosest mode that the
agent can use there: Ask, Accept edits or Auto.

- New machines start at **Ask**. The owner loosens each machine when the
  agent proves reliable there.
- The mode of a call is the strictest of two modes: the effective mode of
  the thread (which is already the strictest of its ancestors) and the
  limit of the machine. The harness reads them at each call.
- Plan mode can `read` on a machine and can do nothing else.

**Threads grant machines as they grant folders**, from the machines of
their pool, in the settings of the thread.

- `read`, `write`, `edit` and `bash` accept an optional machine. Without
  one, they run in the sandbox.
- A subagent or a child thread gets a subset of the machines of its parent,
  never more. It is narrowed immediately when its parent is narrowed.

### Keys

**Keys and tokens** are generated or entered one time. They are stored in
the encrypted `user.db` of the user and given to the client in memory. The
agent, and anything that it runs, never sees them.

- The `authorized_keys` line that the harness gives contains `restrict` (no
  forwarding, no agent, no pty) and no `from=`. The addresses of the server
  change when it moves to a different network. A key that is pinned to them
  would lock the agent out of all machines at the same time.
- The setup of the machine puts the line in a file that root owns
  (`AuthorizedKeysFile /etc/ssh/authorized_keys/%u`). Thus no command of
  the agent can add a key to stay.
- NixOS reads no drop-in folders. There, the setup is a module for the
  configuration that does the same through `users.users` and
  `/etc/ssh/authorized_keys.d`.
- The sudo rights of the agent are what the owner writes into sudoers on
  that machine: exact commands, all commands, or all commands with a
  password that the user types on the card of each root step. The harness
  never holds a password.

**The host key is confirmed when the machine is added.** It is never pinned
on first use.

- The Add machine page shows the fingerprint that the harness sees,
  adjacent to the command that prints it on the machine.
- On the tailnet, the page also checks the key that Tailscale publishes.
- A changed key fails each call, with no fallback, until the user pairs
  again.
- Strict key exchange is necessary.

**The SSH client runs outside `lyricad`.** Each connection has a sandboxed
helper that holds the key of one machine and reaches one address. Thus a
hostile server that breaks the SSH library gets one key that it could
already use, not the keys of all users.

### Approvals

**An approval is bound to what was shown**: the machine, the exact command
or path, and the working folder on the card. The harness denies anything
different. With nobody to ask, the harness denies the call.

**An approval waits for the person, not for a clock** (decided 2026-11-11).

- An approval that nobody answers during the turn stays on its card, held.
  The turn ends there.
- Only these events end it: the answer of the person, Stop, Resolve, or a
  later held approval in that thread.
- A yes wakes the thread. It lets that one call run one time, exactly as
  shown (the content of a write included), without a question, in the turn
  that gets the answer.
- An unused yes ends with that turn, or with the Stop or Resolve of the
  person. For a subagent that the turn continued in the background, it ends
  when the subagent ends.
- A no also wakes the thread.
- While no model can answer, the yes or no waits. The next turn gets it, with
  any message that also waits.
- A browser handover, form or file applies to the moment in which it was asked. Thus
  it still has a time limit.
- There is no "allow from now on", with one exception below.

### Suspect commands

**Suspect commands always ask**, in all modes. They are a short fixed list,
documented in docs/workspace.md. The list never grows from one alarm at a
time.

The list has two parts:

| Part | Commands |
|---|---|
| Work that the agent cannot undo, on a machine and in the sandbox | A recursive `rm`; `git push --force`, `reset --hard`, `clean`, the discard of changes, the deletion of a branch or stash |
| Commands that are almost never correct on a machine | The deletion of `/`, `/*`, a home folder or a top-level system folder; `mkfs` or `dd` onto a device; a new partition table on a disk or a wipe of it; recursive `chmod` or `chown` on `/`; `userdel`; shutdown and reboot; `qm destroy` |

- A `cd` earlier on the line counts. Thus `cd / && rm -rf *` is read as
  `rm -rf /*`. This was decided 2026-11-09, with the sandbox part, after a
  comparison with the guards of other coding agents.
- In the sandbox, the harness first saves uncommitted work that git will
  discard (docs/workspace.md, "Saved before discarding"). Thus the discard
  can be undone. It asks only when that save fails, when the save does not
  include all of the work (the ignored files of `git clean -x`), or when
  the folder of git is not sure.
- In the sandbox, deleting the thread's own build output (`node_modules`,
  `dist`, test results) does not ask. The folder must be one that git
  ignores and tracks nothing in, inside the folder of the thread. Such
  output can be made again, so the rule "delete only what the agent
  downloaded" holds. This was decided 2026-12-21, after cleanups left
  several cards waiting (docs/workspace.md).
- The permission card has a warning sentence and a third option, **Allow in
  this thread**. That exact command then no longer asks in that thread, and
  it still asks in all other threads.
- The list is a warning layer. The boundary is the mounts of the sandbox,
  or the rights of the account and the keys file that root owns.
- A new project also starts with Forbid rules for `git push --force` and
  `rm -rf /` (docs/workspace.md, "Command rules").

**ShellCheck reads each command first**, in the sandbox and on a machine.

- The harness refuses a parse error, with the words of ShellCheck.
- It also refuses a delete or a move that is written incorrectly: an
  unquoted or unset variable in its path, a path that can expand to `/`, or
  a `cd` before it that can fail.
- Thus the agent corrects the command before anything is gone. The harness
  omits the other output of ShellCheck.
- Without ShellCheck, a command that deletes or moves files is refused,
  and the refusal says why; others run (decided 2026-12-14, no quiet
  fallbacks; docs/workspace.md, "Machines").

### More guards

- **The first call on a machine in a turn asks** if anything earlier in the
  turn ran in a different location (the sandbox or a different machine).
  This applies in all modes. Thus output from one location cannot steer the
  agent to a different location without a notice.
- **The sandbox comes first.** The first call of a thread on a machine
  asks in all modes, Bypass permissions included, until the person selects
  **Allow in this thread** for that machine. Thus a granted machine is
  available but not used without a request. A call that names a machine
  that the thread does not have is refused, and the refusal names the
  machines of the thread (decided 2026-12-21, after a thread tried a machine
  that it did not have and a parent used one that nobody asked for).
- **A floor that no mode removes** applies to `write` and `edit` on a
  machine. The harness refuses `~/.ssh/`, `/etc/ssh/` and `/etc/sudoers*`
  before any approval card.
- **Output** has a cap as in the sandbox. The harness removes terminal
  control sequences, but keeps the cursor moves that a terminal would play.
  It replaces private-key blocks in the output with a marker before the
  agent or memory sees them.
- Secrets are on machines. Thus a machine that holds secrets belongs in the
  Private pool.

### Proxmox

**Proxmox** is a type of machine that the harness reaches through its API,
never through a root shell.

**The token.**

- The owner makes a privilege-separated token:
  `pveum user token add lyrica@pve agent -privsep 1`.
- The token has a custom role with `VM.Audit` and `VM.PowerMgmt` on the VMs
  or the pool that the agent can touch, plus `PVEAuditor` on `/` for reads.
- It never has the built-in PVEVMUser role. The console rights and the
  guest-agent file rights of that role are equivalent to code execution in
  the guest.
- It never has `Sys.PowerMgmt`.
- The user can select their own Proxmox user for the token, after warnings.
  The token is still privilege-separated with only those roles. The harness
  checks this with Proxmox before it saves the token.

**The tool.** There is one tool, `proxmox`, with named actions: status,
list, start, stop, shutdown, reboot, and snapshots (list only). There is no
destroy.

- Shutdown follows the mode limit of the machine, as a command does.
- Stop and reboot are on the suspect list. They ask with the warning in all
  modes until they are allowed in a thread.
- The node that runs the VM of Lyrica is not added until the owner finds
  the agent reliable. The Add machine page refuses that node where it can
  identify it.

### Records

**The record is the thread.**

- Each remote call is a thread entry, encrypted in its pool.
- `write` and `edit` changes are recorded with snapshots as in the sandbox.
  Thus the removal of the turns undoes them.
- The harness cannot undo commands on a machine.
- The auth log and the journal of the machine record each login and each
  command independently, with the key comment `lyrica:<user>:<machine>`.
- No command text goes to the log of `lyricad`.

### Machines in the interface

- Settings has a **Machines** section. Its rows open the drawer. **Add
  machine** is a page, as the pairing of a host is.
- Machines are adjacent to Folders in the settings drawer of the thread and
  in the header facts.
- The name of the machine is first in the title of the permission card.
  Markers name the machine.
- The mode word in the message box stays the mode of the thread. In the
  mode menu, a mode above the limit of a granted machine reads "Asks on
  <machine>".

See docs/ux.md.

### Later

These items come later, only when real use asks for them:

- shared machines that an administrator offers to other users. Each user
  gets a remote account, because users are protected from each other.
- short-lived SSH certificates from a Lyrica certificate authority
- an installed Lyrica agent

## MCP servers

The harness is an MCP client. Thus a service with an MCP server (Home
Assistant, a calendar, Gitea, a docs site) gives its tools to the agent
without code of ours. Decided 2026-10-12.

### The client and the servers

**The client of Pi** (principle 3). Each granted server is registered for
the session. Nothing about servers is written to disk outside the encrypted
database of the user.

**A remote server** is a URL (streamable HTTP) and an optional token.

- The token is sent as a bearer token. For a general server, it is sent
  through https only.
- The token is stored as the token of a Git account is.

**A local server** is a command (the program and its arguments) and its own
environment (its keys, stored as a token is).

- The owner removed the rule against stdio servers on 2026-11-01. A server
  that is supplied only with stdio must not be out of reach. It was built
  for the eBay server.
- The program starts in the sandbox of the thread, with the folders, grants
  and network of the thread. The environment of the server is below that of
  the sandbox. The program never runs in the process of `lyricad`.
- Its stderr is held in memory, only to say why a start failed. Nothing
  that it writes goes to disk.
- It holds one of the background-command slots of the thread while it runs
  (principle 8). Thus `jobs` lists it and stops it.
- It is added, checked, granted and gated exactly as a remote server is.
- It starts with each session and goes with the session. A server that
  keeps state only in memory loses the state then. This causes no problem
  for the eBay server.

OAuth sign-in comes later.

### Adding and granting

**Servers are added as Git accounts are, and granted as repositories are.**

- Settings → MCP servers contains the servers of each user. Each server is
  in one pool. The harness checks a server before it saves it.
- A thread gets a server only when the server is granted. There is an MCP
  servers row in the thread drawer and in Project settings → Access. Thus
  the threads of a project inherit the server, narrower or the same.
- When a server is removed from a project, running threads lose it
  immediately.

**Pools.**

- Private threads and local-only threads use only servers with the Private
  mark. General threads use only General servers.
- A private server is on the network of the deployment (the LAN, this
  machine or the tailnet). The harness checks this as it checks the host of
  a private Git account.
- When the server is not on that network, **Off network** and the "Use a
  host outside your network?" dialog show.

### Approval

- A call to a tool that its server marks as read-only runs without a
  question. Only those calls run in Plan mode.
- Each other call leaves the server. Thus it always asks, in all modes,
  with **Allow in this thread** for that tool.
- The hints of a server are its own claim. Do not add a server that you do
  not trust.

**Subagents.**

- A read-only subagent keeps the servers of its parent (decided 2026-11-17,
  thus scouts and reviewers can use lookups such as those of NixOS).
- Its calls without the read-only mark ask as those of its parent do. There
  are two exceptions. In Bypass, a server with its own Allow bypass on does
  not ask, because the owner wants no cards there. A tool that is allowed
  in a thread above the subagent does not ask.
- An offline subagent, a subagent with narrowed folders, a writer in a
  worktree, and a narrowed child thread get no servers. The cause is that a
  server is reached outside the folders of the sandbox and, for a remote
  server, outside its network.

### Budgets

**Tool budget.** MCP tools are deferred. `tool_search` loads a tool when
the agent needs it. All MCP tools together count as one tool (principle 8).
Tools stay loaded for the thread. A new session on the thread (after idle
time, a restart, a settings change, or a compaction) loads those tools
again without a new search.

**A call budget, when the service has one** (decided 2026-11-09;
docs/workspace.md, "MCP servers").

- A server can have **Calls per day** and **Calls per minute**. The two are
  empty by default, which means no limit. Thus a server that the operator
  runs for the agent (mcp-nixos, a server on local data) is never counted
  or held back.
- When they are set, they apply to each tool call that the agent sends to
  that server, across the threads of the user.
- The day limit is for the quota of a service (5,000 calls in a day for
  eBay). The day is UTC, as such quotas count it.
- The minute limit prevents a loop that does not stop from causing a ban of
  the account.
- A call above a limit never leaves the machine. The transport answers it
  as an error of the tool, and says which budget applies and when it
  resets. Thus the agent tells the user and does not try again.
- The count is of calls to the server. It can be larger than what the
  service sees, because the local lookups of a server count too. This is
  the safe side.
- The log for the count is the name of the server and a time, in the
  database of the user. The harness prunes it after two days.

## Claude on the user's plan

Anthropic does not permit other applications to hold the sign-in of a
Claude plan. But it lets a person run the unmodified `claude` program on
their own plan. Thus a Claude plan endpoint is a chat model whose calls
each run that program, and the program holds its own sign-in.

Decided 2026-12-04. This replaced Claude
Code in the sandbox and the `claude` delegate role.

- **A model, not a tool that the agent runs.** Claude Code only answers,
  with its own tools off. The tools of the harness reach it through an
  in-process MCP server. They run through the modes and approvals of the
  agent, as for all models. The bash of the agent has no `claude`.
- **Its own sign-in.** `lyricad` runs `claude auth login` with the config
  folder of the user. Settings shows its address and passes back the code
  that claude.ai shows. The harness never reads, stores or relays the
  credential.
- **One plan for each user, in their encrypted home.** The config, the
  transcripts and the pointers are in `claude-plan/` there. No sandbox
  mounts that folder. While the home is locked, the model is not available.
  The child process gets no key, base URL or token of `lyricad`.
- **A cloud model.** Private threads, and anything local-only along the
  chain, never get it. Its usage limit waits as that of any plan does.
- **"Claude" in words refers to this model** (from 2026-11-01, when it
  referred to Claude Code). Some delegation steps name Claude itself
  ("Claude", "Claude Opus", "Sonnet") and not one of the models of the
  thread. Such a step runs on the Claude plan model where the thread has
  one. A paid Claude that an endpoint serves, named in words, waits for the
  word of the person (docs/delegation.md, "What a run is").
- **Plain prompt** is an endpoint setting. It omits the system prompt of
  the agent, and each turn contains only the time. The request then reads
  as Claude Code with an MCP server, and its cache is shared across
  threads. The cost is that the persona and automatic recall are not there.
- **Installed** with Lyrica. This is the bundled copy of the Agent SDK. On
  NixOS, it is the same copy linked for NixOS, through
  `claudeCodePackage`.

## Storage, encryption and unlocking

### Databases and keys

- The memory and the threads of each user are in encrypted SQLite
  (SQLCipher): a general database, a private database, and a `user.db` for
  settings.
- A shared `self.db` holds the persona of the deployment, the global
  settings, and the user index. The index contains logins, administrator
  flags, profiles, and the password-wrapped key of each user.
- Thus the display name and the pronouns of a user are readable when
  `lyricad` is unlocked, also while that user is locked. The memory of the
  user is not readable.

**The data key of a user.**

- The password of the user wraps the data key.
- The key becomes available when the user logs in. If the user selected
  **save credentials**, it becomes available at startup. It is then kept
  with systemd credentials, and sealed to the TPM where one exists.
- The key is also kept under a **recovery key** that is in `self.db`. Thus
  an administrator can set a new password without the loss of the data of
  the user. That copy is readable only while `self.db` is unlocked.

**The passphrase.** `lyricad` needs a passphrase to unlock `self.db`.

- As a service, it starts **locked**, and the web UI shows an unlock page.
- When a person runs `lyrica serve` manually, it can prompt in the
  terminal.
- A "save credentials" option skips the two. Thus `lyricad` can start
  unattended.

### Setup

**Before `self.db` exists, `lyricad` is in setup** (2026-10-11). It starts
and serves a **Set up Lyrica** page where the unlock page usually is.

1. The page creates `self.db`, the persona, the name of the agent and the
   first administrator in one step. It signs that administrator in.
2. Then it joins the tailnet, sets web access to on, and pairs model hosts
   or adds OpenAI-compatible endpoints through the normal API. The first
   local chat model becomes the Conversation model of General and Private
   threads. A cloud one takes General threads. A later local one takes
   only threads that have no model yet (2026-12-16).

**The setup code.** The page asks for a one-time **setup code**. `lyricad`
logs the code at start, and the install script prints it.

**How the page is reached.** The host is headless. Thus the user opens the
page from a different machine.

- `lyricad` starts in the **Direct** web access mode (below). This is HTTPS
  on the LAN addresses of the machine with its own certificate. The install
  script prints the fingerprint of the certificate adjacent to the code.
- It also listens on the Tailscale addresses of the host, if the host has
  any. HTTPS applies there too. The cause is that the login cookie is
  `Secure`, and a browser keeps such a cookie only with HTTPS or on
  localhost.
- The passphrase and the first password cross the network only with TLS.
- A device on the LAN or the tailnet cannot claim the installation without
  the code.

`lyrica admin init` does the same from a terminal. The two call one
function. At setup, no user data exists. Thus the code and TLS are the full
barrier (principle 2).

### Backups and exports

- Memory never goes into a git repository. Backups are encrypted.

**Settings leave only by the export of the person** (the owner,
2026-12-01).

- A user backs up their own settings. An administrator backs up those of
  the server.
- The backup is a Lyrica file, sealed with a passphrase that is typed at
  export (Argon2id, AES-256-GCM).
- Keys, tokens and sign-ins go only in a sealed file. A file without them
  is plaintext.
- An import adds and replaces by name. It never deletes.
- The server identity that model hosts recognise is restored only when the
  administrator asks for it.
- Users, passwords, threads and memories are not in the file
  (docs/daemon.md, "Settings backup").

### What the encryption protects

- It protects against a stolen disk, a leaked backup, or a person who reads
  the files while a user is locked.
- It does not protect against root on the running server while `self.db` is
  unlocked. The key of each user is then recoverable, that of a locked user
  too.
- It does not protect against the person who holds the `self.db`
  passphrase.
- It does not protect anything that was already sent to a cloud model.

## Memory

### Threads with a repository

A thread with a repository is a coding thread. This serves principles 1, 2,
6 and 8. There is no Code mode, no Coding task and no switch: the owner
removed them on 2026-12-14 (#1529), because a
switch that changed the model, persona and tools in the middle of a
conversation made changes nobody asked for.

**When.** A thread **has a repository** when it has a worktree or a clone,
or a writable granted folder inside a Git work tree. `lyricad` decides
this on each turn; the model has no action that changes it. When the user
adds or removes a repository, the next turn follows. If the thread's
folders can't be reached, the thread shows a notice and `lyricad` logs the
reason; that turn goes on with the persona and memory but without the
coding context.

**The prompt.** Every thread gets the complete persona (SOUL, STYLE,
REGISTER, topic routing, WAKE), whatever its repositories. A thread with a
repository also gets, from its first turn:

- the AGENTS.md (or CLAUDE.md) of each checkout as stable prompt text, with
  a cap, and with a list of its nested instruction files. Thus the agent
  follows the rules of each repository as Claude Code and Codex do
  (decided 2026-10-20);
- five coding guidelines and the same two execution guidelines for all
  models. Check facts with tools and never invent a blocked result.
- one time in each turn, the repository branches, a maximum of ten commit
  subjects since the default base, and the cached checks of open pull
  requests.

It keeps all its tools. The model, preset, permissions and grants are the
thread's own; a repository changes none of them.

**Where the agent codes.**

- Outside a project chat, the agent codes in the thread. It starts a child
  thread only when the user asks for one, and delegates a small change on
  the side to the `coder` role.
- A project chat divides a build with two or more parts into parallel
  threads, one for each part. One base thread first sets up the shared
  interfaces. A separate base thread merges the parts and tests each merge.
  The project's repositories make these threads coding threads.

**Project checks.** The checks of a project are the commands that the
person sets in Project settings.

- They run in the sandbox when a turn that changed something ends in a
  thread with a repository.
- A failure goes back to the agent for a fix, for a maximum of three
  rounds.
- The thread shows which checks passed or failed (docs/workspace.md,
  "Project checks").
- When the rounds of a child thread are used up, `lyricad`, not the model,
  tells the parent immediately which checks fail, where, and at which
  commit. Thus the parent can separate the work of the thread from its
  environment (2026-10-24).

**Help for small models.**

- If a file that the agent writes (.js, .json, .py) does not parse, the
  result of the write says so.
- A tool call of a small model that is almost correct runs, and does not
  fail on its shape. Examples are an object that is sent as a JSON string,
  and the tool name of a different harness (docs/workspace.md, "Syntax
  check after a write" and "Tool-call repair"; decided 2026-11-01).

**Dependencies.**

- Each clone comes with its dependencies. After a clone or a fetch,
  `lyricad` runs the setup command of the project. If there is none, it
  runs the install that the lockfile names.
- This runs in the sandbox of the thread one time, and again when the
  command or a lockfile changes.
- A failure is a plain line in the prompt of the agent. Without this,
  checks stop with "command not found" (docs/workspace.md, "Dependencies";
  decided 2026-10-29).

**Coder subagents** run on the Strong subagents list, as their tier says.
They use their role prompt without the persona, and the task of their step
as their first message. They read memory through their existing thread
view, as any subagent does.

### Pages and lines

Decided 2026-12-14 (the owner), with a complete reinstall of each
deployment.

**Memory is the conversations and pages of short lines.** A page is one
subject. A line is one fact, preference or decision, with the message that
it came from as its source. WAKE is the orientation that sleep writes. The
journal is apart: sleep's dream, for the user to read, which no thread
reads.

- **The agent writes lines during conversation** (`remember`), on the page
  where each belongs. A correction replaces the line in place. Sleep
  tidies. It does not build memory.
- **A fact is in one place.** There is no layer of notes below the pages,
  and no second copy of a fact that can disagree with the first.
- **No tags.** A page is the only way to group memory. A line and a page
  have no tag, category or folder (docs/memory.md, "No tags").
- **Caps, enforced at the write.** A line, a page, the page about the user
  and a page index each have a size (docs/memory.md, "Caps"). A write past
  one is refused with what to merge or shorten. Nothing is cut to fit.
- **Lineage:** a line names its sources. A deletion follows them.

### Projects and scope

- **A project has its own memory**, in each pool: its pages, with its main
  page `p:project-<id>`, and its conversations. The mark is stored on the
  page.
- **The view enforces the scope.** `openThreadView` opens a thread with its
  pool, its project and the setting of the project. Search, `read_memory`,
  the page index and the prompt sections take only that scope. The model
  has no parameter that widens it.
- **Outside memory** is one switch for each project, off for a new
  project. When it is on, the threads of the project also read what a
  thread outside projects of the same pool reads, except WAKE.
- A thread outside projects sees one line for each project and nothing
  else of it.

### Skills

A skill is a named procedure with a description, steps and an author. It
comes from the built-in skills, a granted repository's `.claude/skills` or
`.agents/skills` (`SKILL.md`), the person (Settings → Skills), or the agent
(`save_skill`). It serves principles 1, 2 and 8.

- **Storage and scope.** Skills live in each pool's database (`skills`),
  at most 100 per pool, reached only through `openThreadView`. A skill is
  **universal** or belongs to **one project chat** (`project`). Universal
  skills are read by every thread in their pool, its project threads
  included, and private threads read general universal skills as today. A
  project skill is read only by that project chat and its child threads;
  threads outside projects never see it. A project skill wins over a
  universal skill of the same name in that project. Saving replaces the
  skill of that name and scope only. Existing skills are universal.
- **Approval.** The person's own skill is active at once. A skill the agent
  saves always waits for the person's approval; there is no automatic
  approval. A draft from a project thread keeps its project and offers
  **Save project skill** and **Save universal skill** on its card, in
  Settings → Skills and in Notifications; a draft outside a project offers
  **Approve**. **Decline** leaves it out of Settings. A waiting draft is
  beside the active skill of its name and scope. One draft of a name waits
  at a time: the thread that saved it can revise it, and another thread's
  draft of that name is refused, so the agent picks another name.
- **In the prompt.** A stable `skills` section lists each visible skill as
  its name and description, capped at 40 skills and 4,000 characters. The
  agent reads steps with `read_memory` and `s:<name>`, or with `read` at the
  path of a repository skill. Subagents do not get the list.
- **Deletion and wipe.** A universal skill the agent saved from a deleted
  thread goes with the thread unless **Keep memories** is selected; then it
  stays active without a link to the thread. A project skill goes when its
  project is deleted, even with Keep memories, or when its own thread is
  deleted. A wipe removes skills with its pools; with **Keep universal skills** it
  carries active universal skills into the fresh pools and drops project
  skills.
- **Export and import.** Settings → Skills exports the active skills of
  shown pools as one Markdown file; a project skill names its project chat.
  Import keeps a project skill for that project when it exists in the chosen
  pool; otherwise a warning dialog names the skills that will be dropped,
  and they are not imported. Nothing already there is replaced; a clash in
  the same scope takes `name-2`.

### Recall

**Recall once** (the owner, 2026-12-14). Automatic recall runs on the first
message of the user in a thread and on the first message after a
compaction, and at no other time. It shows the sections of pages that match
the message, never a past message. After that, the agent uses `recall` and
`read_memory`. Recall on each message cost context and brought up what was
not about the message.

**Reranking** (the owner, 2026-12-01;
[briefs/recall-rerank.md](docs/briefs/recall-rerank.md)).

- A measurement on a real memory showed a problem. Most of what automatic
  recall showed for the first message of a new thread was not about its
  subject. No score cut-off corrected that.
- The optional Reranking task can have a model in its list (a
  Qwen3-Reranker on a model host). Recall then asks the model which of its
  ten best hits are about the message. It shows only those, a maximum of
  five, or none.
- Without such a model, recall shows the first five lines as found.
- Private threads and local-only threads use a local reranker only.

**Recall by meaning** (the owner, 2026-11-01;
docs/memory.md, "Recall by meaning").

- Automatic recall and `recall` search by words (FTS5) and by meaning. The
  vectors come from the model of the Embeddings task and are kept in the
  pool database. Rank fusion merges the two results.
- The Embeddings list contains the fallback: first a copy on a GPU, then a
  copy of the same model on a CPU.
- Memory needs an Embeddings model. If no copy is reachable, the search is
  by words only and says so, to the agent in the result and to the
  operator on Status. The embedder makes the missing vectors later.
- Each index has one model. A changed model embeds the pool again.
- There is no index server and no native extension. The daemon scans
  vectors that it holds in memory at one byte for each number, and scores
  the results again exactly.
- All pools together use less than 2 GiB (the limit of the operator is
  4 GB). The pool that was used least recently is released first.

### About you

Each pool has one page about its user, `p:about-user`. The page says who
they are, what they prefer, what they do not like, and what is important to
them.

- Each thread outside a project gets the page whole, as its own section
  adjacent to WAKE. Thus a stated dislike is not forgotten in an unrelated
  conversation. A thread of a project gets it only with Outside memory on.
- The page has its own cap, so it is never cut.
- A private thread gets the private page first, then the general page. A
  general thread gets only the general page.
- The private page contains only what the general page does not say.
- The agent saves on the page during conversation, and Tidy keeps it
  current. Edits of the user are authoritative, as for all memory.

### Writes

- The agent saves lines without a question, one fact for each line, on the
  page where it belongs. It does not save what a repository already
  records, or what matters only in the conversation.
- Sleep adds what a conversation did not save, folds repeats and divides
  large pages.
- Each write keeps the previous text as a revision.

### Review and editing

Users can search, edit, restore and delete all of their memories (pages and
their lines, WAKE, journal) in a memory browser in the web UI.

- Each edit is a revision. There is one exception (agreed 2026-11-08). An
  undo of the newest night removes the revisions that sleep wrote that
  night, because they were its own draft without a review (docs/sleep.md,
  "Undo").
- Name tokens stay through edits.
- A line or a page that the user wrote or edited is authoritative. The
  agent and sleep can't change, merge, move or delete it. Sleep raises a
  question if a conversation contradicts it.
- A memory that is opened from a conversation (a recall marker, a citation)
  shows in the panel adjacent to it, as a thread does.

#### The memory browser

**The browser reads as a notebook** (2026-10-11, after Obsidian;
docs/memory.md, "The memory browser"; docs/ux.md, "A user's memory"):

- **Scope.** General and Private show each pool's memory outside
  projects. Projects lists the visible projects in both pools, with a
  lock on private projects. Opening a page keeps its own scope.
- **Browse pane.** In a pool, search sits above Pages, WAKE and Journal.
  Under Pages, the page about the user comes first under Always read.
  In Projects, the list shows summaries and page and line counts.
  The reader shows the selected project's summary, the lines every
  conversation in it receives, then links to its other pages.
  On a phone the reader takes the place of the list.
- **Links.** In the text of a page, a page link reads as the title of the
  page. The source of a line reads as a small dated source mark. A thread
  citation reads as the title of the thread. Each shows a preview on hover
  or focus. The stored text keeps its IDs.
- **History.** Each line has its own history under it, with the word
  differences and Restore. WAKE and the journal show the newest earlier
  version, and Show all opens numbered history pages with search.
- **Edits.** The user edits one line at a time where it is, and adds a
  line at the end of a page. Each is the user's from then on.
- **No graph and no tags** (principle 5).

### Memories that the user adds

**Users can add their own pages and lines**, in each pool.

- A line that a user adds or edits is marked **yours**. The agent treats
  it as authoritative and never writes it again.

**Workspace activity is also memory.** File reads, edits and commands are
thread entries, which `recall` finds. The agent saves what the work
settled as lines.

### Do not log

**Do not log thread in memory** is a checkbox on each thread.

- An unlogged thread is not indexed, sleep does not read it, and no lines
  come from it. But the agent can still read existing memory in it.
- Derived threads (subagents, forks, exports) inherit the setting and
  cannot set it to off.

### Deletion

**Deletion is plain code** (the owner, 2026-12-14). Deletion takes effect
immediately, without a model call or a wait for sleep.

- **A line or a page** that the user deletes goes with its history, its
  index row and its vector.
- **A thread** that the user forgets takes each line that has it, or one of
  its messages, as a source, but not a line that the user wrote or edited.
  A rewind does the same for the messages that it removes. A line that sleep merged from more than one conversation goes
  when any of them goes.
- **Skills.** A universal skill the agent saved from a deleted thread goes
  with it unless Keep memories is selected; then it stays active without
  the thread link. A project skill goes with its project or its thread,
  even with Keep memories.
- **Tombstones.** Deleting a line reserves its ID and excludes every
  message it came from as a source of new memories. Sleep skips the whole
  message, including any facts it missed. Existing lines from the same
  message stay. The pool stores only the message ID for each exclusion
  and drops it with the last copy. Other messages remain eligible, even
  when they repeat the same fact ([Tombstones](docs/memory.md#tombstones)).
- **Dreams.** A dream goes with what it read. Each journal entry keeps the
  IDs of the lines and threads that its dream was shown. When one of them
  is deleted, the entry is deleted.
- **Undo.** A night can't be undone after a deletion. Thus an undo never
  brings deleted words back.
- **Sleep threads.** The threads of sleep are never indexed. The harness
  forgets them 36 hours after each run. Thus a deleted memory does not stay
  in a sleep transcript.

## Sleep

Details are in [docs/sleep.md](docs/sleep.md).

- **Cycle:** Tidy → Dream → Wake, adapted from Monika. Each phase is an
  agentic session in the voice of the persona, with access only to memory
  tools.
- **Tidy** is one session for the memory outside projects and one for each
  project, each in its own scope. It adds what conversation did not save,
  folds repeats, corrects what changed and divides large pages. A night
  that fails costs tidiness, not memory.
- **Wake** writes WAKE for the pool outside projects. A project has no
  WAKE: its open work is on its main page.
- **Schedule:** each pool has its own schedule. By default, sleep runs each
  night at 04:00 (or at the time of the pool), when the pool has new
  activity or the user deleted memory since the last sleep (WAKE can still
  say what went). `/sleep` runs it manually. A pool in **manual** mode operates
  as Monika did: it sleeps only on `/sleep`. Sleep never creates a thread
  that the user sees.
- **Pools:** general sleep and private sleep run separately, each with its
  own model. The pools of one user sleep one after the other. Different
  users sleep side by side: one long night never holds up another user.
- **Budget:** each phase can use 600k tokens, or four context windows of
  its model if that is more. This applies to all models, paid models
  included (the decision of the owner, 2026-10-21): a model with a large
  context must use its context.
- **Skips:** sleep skips a user whose key is not available, and a pool
  whose endpoint is offline. It tries again at the next due time. Nothing
  is lost. The next sleep includes a longer period. A night that was missed
  because the key was not available is slept when the key comes back.

### Items from sleep

**Items from sleep** are questions from Tidy, thoughts from Wake and
persona suggestions from the dream. They never open a conversation by
themselves.

- Each item shows in the **Sleep** section of the sidebar, with a badge.
  **Start a chat** opens a new thread in that pool, where the agent starts
  with the item. The user can also dismiss items.
- WAKE is orientation only: the current status and the work in progress. It
  contains no dream content. Thus a new thread does not start with dreams.
- **The dream is disconnected** (the owner, 2026-12-14). The journal is for
  the user to read. It is not in the search index and has no citations, so
  recall, `recall`, `read_memory`, WAKE and each prompt never contain it.
  `readView` refuses a journal entry and the threads of sleep. A persona
  suggestion is the only output of the dream; it raises no other item.

**UI:** the **Sleep** section in the sidebar shows these items and what
sleep did each night.

## Persona

### Seed files and name

- The v1 persona files in `persona/` describe Lyrica, the default agentic
  persona. They seed the persona on a new deployment, separately from the
  code that runs the agent.

**The name of the agent is a deployment setting** (2026-10-11). Each
install has one name. The default is Lyrica.

- The name is set at setup. Administrators change it in **Administration →
  Agent name**. It is stored as `self.name` in `self.db`.
- The `REGISTER.md` of the seed keeps `Name: Lyrica`. A read of the persona
  puts the configured name in that line. It does not edit the stored
  persona.
- The header, the unlock page, the message labels of the agent and the
  subagent preambles use the configured name.
- A rename is a change of a harness setting, not a persona revision. Thus
  it needs no persona review (principle 9).
- What was written with the old name stays as written (principle 7).
- There is no nickname for each user. One installation uses the same name
  for all users.

### Changes to the persona

- The agent proposes persona changes when it is asked to think about how
  the work went, and in the dream journal. Each change keeps a revision.

**The size limit.**

- The persona core (SOUL, STYLE and REGISTER) is in each prompt. It
  contains a maximum of 12,000 characters, measured as if the name of the
  agent were 40 characters long.
- The harness refuses a proposal or an edit that would exceed the limit.
  Thus a proposal, an edit or a rename never causes the prompt to cut the
  core (2026-10-12).
- Most growth goes in topic files. They have no such limit, because they
  load only when they are routed.

**Who sees a proposal.** A proposal comes from the conversation or the
dream of one user. Thus it can contain details of that user.

- That user sees the proposal first. The user can edit it, send it on, or
  discard it.
- Only a proposal that the user sends on goes to the administrators, who
  approve or reject it.
- A proposal from the General conversation or dream of an administrator
  goes directly to review.
- A proposal from Private, also that of an administrator, stays the draft
  of that user with the Private mark. Approved text is in each prompt,
  cloud prompts included. Thus it leaves Private only when the user sends
  it on (2026-12-01).

### The self-primer

The harness ships repository guidance in `extension/src/primer.ts`.
The topic router selects this **self-primer** when the turn names the
harness (`lyrica`, `lyricad`, its own code, self-editing, an update note,
PRINCIPLES.md), and on every turn of a thread that has the Lyrica repository
(`isHarnessRepository`: a repository whose name ends in `lyrica`). Work on
any other repository does not bring it. It points to the design, interface rules and component guides in the
checkout, and asks the agent to keep them current. It applies independently
of the deployed persona, name and pronouns.

Lyrica starts new, with no v1 memories imported.

<a name="what-she-does"></a>

## What Lyrica does

- **Work in progress and coding** come first: projects, threads that the
  agent starts, its own repositories and the machines of the owner.
- **Later: a calendar and the sorting of data.** In the original plan, the
  first tasks of Lyrica were to keep a calendar (Google Calendar, iCloud,
  CalDAV) and to sort files, notes, downloads and email. Nothing is built
  for them. They wait until real use asks for them. The MCP server of a
  service can supply one without code of ours (see
  [MCP servers](#mcp-servers)).
- **Machines:** the agent works on the other computers of the owner through
  SSH, and on Proxmox through its API. The owner adds one machine at a
  time, when the owner finds the agent reliable (see
  [Machines](#machines)). The Proxmox node that runs the VM of Lyrica waits
  until then.

## Runtime

### The harness and `lyricad`

- The harness runs the agent independently of its identity, persona or
  pronouns. The Pi extension assembles the context, which includes the
  persona text of the deployment in the prompt of the agent. It also
  supplies the memory tools and sleep.
- **`lyricad`** is one Node process. It embeds Pi through the SDK of Pi.
  Each active thread is a Pi session object in `lyricad`, not a separate
  `pi` process.
- All interfaces go through `lyricad`, with the same extension. It is the
  only process that writes the databases of Lyrica.

**Truthful continuation** is operational guidance in the prompt of the
agent (not in the prompts of subagents). It is not a controller and not a
persona rule.

- Work that can be done runs before the final reply, which ends the turn.
- A claim about background work names a mechanism that started or was
  queued successfully. It says if the work is queued or running.
- In other cases, the agent reports where it stopped and that it is idle.
- Routines that repeat need a request from the user.

### Coding tools

The agent has the `read`, `write`, `edit` and `bash` tools of Pi. They
never run in `lyricad`. Details are in
[docs/workspace.md](docs/workspace.md).

**Where operations run.**

- Each operation goes to a bubblewrap sandbox or to one of the machines
  that are granted to the thread (see [Machines](#machines)). The sandbox
  sees only the folders that are granted to the thread.
- A long command runs in the background. It is approved as all commands
  are. It returns a job id immediately. The thread is told when the job
  ends, and an idle thread is woken. Jobs are only in the memory of
  `lyricad`.

**Folders.**

- An administrator decides which folders each user can grant, with separate
  lists for the general pool and the private pool. The lists are in
  `self.db`. Thus the password of the user is not necessary, and users
  cannot extend their own lists.
- Shared drives (Samba, NFS) are host mounts, granted as all other folders
  are.
- Each user has an encrypted home workspace (gocryptfs) for uploads and
  working files. The key of that user unlocks it. Each pool there has one
  Nix store and one download cache, which no other pool or user shares.
  When the work of a thread ends, the harness removes the packages that
  its installs put in its clones (docs/workspace.md, "Dependencies").

**Network.**

- Each thread has two network switches for its tools: **internet** (on by
  default in general, off in private) and **local services** (off by
  default in the two pools). There are defaults for each user and overrides
  for each thread.
- Each thread can also have an **allowed hosts** list: IP addresses,
  address ranges (CIDR), hostnames, or URLs, each with an optional port
  limit.
- Listed hosts are reachable also with the internet off. Thus a private
  thread can use one service on a different machine on your network and
  nothing else.
- Each user sets a default list for each pool. Subagents get the list of
  their parent, or less.
- Hostnames are resolved when the sandbox starts and pinned in its
  `/etc/hosts`. With the internet off, the sandbox has no DNS. Thus a
  lookup cannot be used to send data out.
- When one of these settings is on, the sandbox gets its own isolated
  network (`pasta` plus firewall rules in the namespace of the sandbox),
  never the network of the host.
- The API of `lyricad` (on all addresses) and the Unix sockets of the host
  are never reachable, also when they are listed.

**Workspaces.**

- A workspace is a thread with granted folders. It has the same settings as
  all other threads: models for the conversation and subagents,
  local-only, internet, folders and permission mode.
- Subagents work in the workspace of their parent. They can only narrow its
  settings, never widen them.

### Modes

**The modes are in the message box,** as in Claude Code. A picker adjacent
to the message box selects the mode (Shift+Tab cycles). The mode is set for
each thread, with a default for each user.

| Mode | What it does |
|---|---|
| **Ask** | Asks before commands and file changes. |
| **Accept edits** | File changes go through. Commands ask. |
| **Auto** (the default) | Works freely in the grants of the thread. |
| **Bypass permissions** | Commands and file changes in the sandbox do not ask. Available only after the user sets **Allow bypass** to on in Settings. |
| **Plan** | The agent can only read, recall and use read-only subagents. |

**Bypass permissions.**

- Commands and file changes in the sandbox do not ask, also for deletes and
  force pushes.
- These still apply: Forbid rules (which also refuse a command that they
  cannot see into), the Ask rules of the user, the cards that ask in all
  modes, and machine limits.
- Each MCP server has its own **Allow bypass** in its drawer. It shows only
  while Allow bypass is on. It is off by default, and the user sets it to
  on only through a warning.
- That switch also removes the card of that server, in subagents too. This
  was decided 2026-11-17: the user selects which servers skip cards, and
  this replaced one switch for all servers.
- Forms, attachments and open-world tools still ask.

**Plan.** The agent writes a plan and asks to continue. When the user
approves it, the thread changes to the mode that the user selects, and the
agent continues.

**Command rules.** The rules are Allow, Ask or Forbid prefixes in two
lists.

- The list of the user is edited below Command rules in Settings →
  Permissions. It applies to each thread of the user and its subagents.
- The list of a project is edited in Project settings → Code. It applies in
  addition to the project chat, its threads and their subagents.
- Each list decides, and the strictest decision applies.
- Forbid refuses `bash` in all modes and locations. Ask always asks.
- Allow skips mode prompts only in the sandbox. It never skips machine
  limits or prompts for actions that cannot be undone.
- A command card of the sandbox can save its computed prefix with **Always
  allow**. The prefix goes into the list of the project, or into the list
  of the user outside a project.
- Opaque commands ask when a list has a forbid rule.

**Project checks.** A project has a maximum of 8 check commands, edited
below Checks in Project settings → Code. They run without a card when a
code turn in the threads of the project ends after a change, because the
person wrote them.

**Project setup.** A project has one setup command, edited below Install in
Project settings → Code. It runs without a card in each new clone and when
a lockfile changes, because the person wrote it. Without one, the install
of the lockfile runs, and install scripts are skipped.

**Rules that apply in all modes.**

- Actions that cannot be undone and that leave the server always ask.
- Subagents and child threads get the mode of the parent or a stricter
  mode. They follow the parent when it is made stricter later, at any
  depth.
- The subagents of a parent in Plan mode are read-only.
- There is one exception. The user can select any mode for a thread of a
  project. Thus one thread can run in Bypass permissions while the project
  chat stays in Auto. That thread then limits its own subagents and
  branches. The agent cannot set this.
- The `tool_call` hook and the set of active tools enforce these rules.
  Instructions do not.

### Switches in the message box

**The switches are in the message box,** as in Open WebUI. A "+" adjacent
to the message box sets tools to on or off for this thread, and the user
does not have to open the settings of the thread.

| Switch | What it controls |
|---|---|
| **Web search** | `web_search`, `web_fetch` and `browse` |
| **Internet for commands** | The internet switch of the sandbox |
| **Images** | The `image` tool |

- A switch that is off removes the tools from the session. Thus the agent
  cannot use them.
- A subagent or a child thread cannot set back to on what its parent set to
  off, also later.
- Local-only and the pool are not switches here. They stay in the settings
  of the thread, where a change is deliberate.

#### Web search

- Search goes to one SearXNG that an administrator sets for the server
  (Administration → Web search).
- The NixOS module runs one on 127.0.0.1 by default. `install.sh` on Debian
  or Ubuntu can run one in Docker. Each of them fills in the setting.
- Search is available in each thread, private and local-only included. A
  new private thread starts with Web search off.
- Without a SearXNG, the switch gives only `web_fetch`, which runs in the
  sandbox of the thread with its network switches.
- SearXNG hides who asks from the search engines that it uses. But it sends
  the query text to them. Thus the query of a private thread leaves the
  network of the deployment as an anonymous query.

#### Offline Wikipedia

An offline copy of Wikipedia is a ZIM file that kiwix-serve serves. The
Kiwix address is in the same section of Administration. The `zimDir` option
of the NixOS module and the ZIM folder of `install.sh` run one.

- The copy joins each plain search.
- It answers alone a search that names Wikipedia. The web is used only when
  the copy has nothing.
- It answers a fetch of a wikipedia.org page, and its pictures, before the
  sandbox goes online.
- With kiwix-serve on this machine, as the install sets it up, that part
  never leaves the machine. Thus it operates with the internet off, in a
  local-only thread, and when all search engines rest.
- `lyricad` reaches a copy on a different machine as it reaches SearXNG,
  outside the switches of the thread. That copy sees the query and the
  title of the article (decided 2026-10-31).
- The two tools accept `online` to skip the copy when the user asks for the
  live site (2026-11-01).

#### The `browse` tool

**The agent can use a page, not only read it** (2026-11-10;
docs/workspace.md).

- `browse` uses one Camoucat profile per thread. `web_fetch` uses curl
  and opens a fresh Camoucat session only for a page that needs JavaScript
  to show its text. Chromium renders offline previews, diagrams and PDFs.
  Both browsers are required. A failed launch never switches engines.
- The interactive browser runs with the network switches and allowed hosts of the
  thread, and with nothing else of the thread (no folders, no credentials).
  When these change, an open browser closes at once, and the next page opens
  with the new settings (2026-12-26).
- Each action answers with the page as text. Each link, button and field
  has a number on which the agent can act. Thus a model without vision can
  use it. A screenshot is an image as all others are.
- The profile is a folder in the encrypted home of the user. Thus a login
  stays.

**Browser handover.** A person can take control of the thread's live tab
for a login, verification or another interactive step. The agent offers
the tab in a card and waits. A drawer shows the current site and streams
the page. On a phone it fills the screen. The browser stays headless.
The person confirms each document submission other than GET and HEAD.
**Resume** returns the same tab to the agent. **Cancel** or timeout closes
the browser if the person opened the view. The request is never held for
a later turn. Subagents and Plan mode cannot offer a handover.

**Forms.**

- To send a form, the tool asks first in all modes. The card shows the site
  and what would be sent (a password as dots).
- The driver of the browser decides from the page what sends a form. It
  acts only with the yes of the gate for that call, and only while the form
  is the one the card showed. The browser stops a
  page load that posts without one.
- A form that only searches does not ask. A posted form that is one plain
  text box also does not ask, unless it says that it deletes or removes
  (the owner, 2026-11-11).
- A plain click can still cause the script of a page to send something, as
  a command in the sandbox can.

**Files and frames.**

- A file that a page offers is saved in `downloads/` of the thread.
- To attach a file from the sandbox, the tool asks first.
- A frame is read where it is and used with the same rules. A form in a
  frame asks in the same manner.

**Who has it.** The main conversation and a project chat have `browse`. A
subagent has it when its role lists it (the researcher). The browser and
the profile of the subagent are its own, with none of the logins of its
parent. They close when the subagent ends.

#### Mullvad

**Browsing can leave through Mullvad** (the owner, 2026-11-24;
docs/workspace.md, "Mullvad").

- The **Mullvad** switch of a thread sends the internet traffic of its
  commands, fetches and browser only through the relay of the run and one
  WireGuard tunnel.
- `lyricad` runs that one tunnel for all such threads. The tunnel is
  wireproxy, a child of `lyricad`, in userspace and without root. An
  administrator pastes the configuration from the site of Mullvad.
- While the tunnel is down, the traffic is refused. It is not sent
  directly.
- **SearXNG through Mullvad** in Administration does the same for search.
- This is not the Mullvad application. That application would tunnel the
  full machine, model calls and the tailnet of the deployment included.

### Deployment

`lyricad` runs as a systemd service. In practice, it runs on a NixOS VM on
the Proxmox of the owner (the expected deployment, decided 2026-10-12), or
on Debian or Ubuntu in an LXC container or a VM. There is no Docker.

The host needs bubblewrap, gocryptfs, pasta, FUSE and unprivileged user
namespaces. In an LXC container, set the nesting feature and the FUSE
feature to on.

**On Debian or Ubuntu**, one install script sets up:

- the service users
- the unit of `lyricad`
- the built-in Caddy
- a **dedicated tailscaled** (`lyrica-tailscaled.service`). This is the
  daemon of the `tailscale` package in userspace-networking mode. It runs
  as the `lyrica` user, with its own state and socket.

With the dedicated tailscaled, the deployment is a separate tailnet device,
independently of what the host does. It joins, leaves and serves without
root. It never changes the Tailscale of the host, if there is one.

**On NixOS:**

- The flake of the repository gives a package and a module,
  `services.lyrica`. The module declares the same users, units and
  hardening as the install script. It runs the same second tailscaled from
  `pkgs.tailscale`.
- The sandboxes there mount the tools of the module as `/usr`. From
  `/nix/store`, they mount only the closure of those tools, never the full
  store.
- The pool of each user has its own Nix store in the encrypted home,
  mounted at `/nix`. Thus the Nix builds of the agent stay between commands
  (docs/workspace.md, "Nix"). Nix collects its garbage when free space is
  low, and the nightly sweep collects a store that had no run for 7 days.
- Updates on NixOS use the same Update button, through a Nix profile that
  only Lyrica uses (Updates and self-editing).
- A rebuild never installs an older release. To go back, use Roll back.

Details are in [docs/daemon.md](docs/daemon.md), "On NixOS".

### Reaching the web UI

`lyricad` serves plain HTTP on `127.0.0.1` behind an HTTPS proxy. The
browser never gets plain HTTP, because login cookies are `Secure`.

**The wrong door** (2026-10-31). A request on a plain listener is a
**wrong door** when it is addressed to anything but this machine, or when
it has no Host header. The harness sends it to the HTTPS front door, or
tells it how to set one to on. It never logs such a request in.

**Forwarded headers** (2026-11-08).

- Each listener trusts the forwarded headers of loopback only while its own
  proxy is in front: the built-in Caddy on the main port, `tailscale serve`
  on the serve port. Before unlock, it reads this from
  `<runtime>/web-front`.
- Also then, it trusts them only for the names of the front in Host and
  `X-Forwarded-Host`. Thus a web page that rebinds its name to 127.0.0.1
  cannot act as the proxy.
- A Tailscale ACL that permits only port 443 to the machine closes the
  plain ports to peers (docs/daemon.md, "Starting and unlocking", "The
  tailnet").

**The name.** The name is a subdomain of the domain of the owner (for
example `lyrica.example.net`). Its DNS record points to a Tailscale
address. On the LAN, local (split) DNS gives the same name a LAN address.
Thus one certificate is correct for the two.

**Certificates.** Certificates come from a **DNS-01 challenge** through the
API of the DNS provider. The usual HTTP challenge cannot reach a Tailscale
address.

#### The deployment on the tailnet

**The deployment is a separate device on the tailnet** (2026-10-11),
managed from Administration.

- The actions are Connect with an auth key, Disconnect, Leave, and Connect
  to another tailnet. Connect accepts a hostname, which defaults to the
  name of the agent, and a control server for Headscale.
- The actions use the `tailscale` CLI on the socket of the dedicated
  tailscaled.
- The deployment gets its own address and MagicDNS name,
  `<name>.<tailnet>.ts.net`. If the host is also on a tailnet, the
  deployment is adjacent to it.
- The deployment cannot change the membership, the SSH or the routes of the
  host.
- An auth key is used for the join and is never stored. The dedicated
  tailscaled keeps the node key in its state. `lyricad` reads the tailnet,
  the address and the name back from it, and keeps no copy.
- The access rules of Tailscale decide who can reach the deployment on the
  tailnet. Login still goes through `lyricad`.

**Two limits.**

- `lyricad` runs only a fixed list of subcommands: status, login, up, down,
  logout, set --hostname, serve on 443 to loopback, and serve reset. It
  never runs funnel, SSH, routes or exit nodes. Thus the login page cannot
  go to the public internet (AGENTS.md: boundaries are structural).
- The harness refuses a Disconnect, a Leave or a switch that is requested
  through the tailnet address of the deployment (409, with the cause). This
  is the rule that a change never locks the administrator out.

**Outbound calls** (2026-10-22). The userspace device carries inbound
connections to the deployment, and also the calls of the deployment to
tailnet peers.

- Userspace networking gives the machine no route to the tailnet. Thus the
  dedicated tailscaled opens an HTTP proxy on loopback (`127.0.0.1:1056`).
- `lyricad` sends tailnet addresses, and names with the MagicDNS suffix of
  the tailnet, through that proxy. This applies to model hosts, endpoints,
  Git accounts and machines (SSH and Proxmox).
- TLS runs in the tunnel. Thus the pinned key of a model host is checked as
  on a direct connection.
- All other addresses are dialled directly. A tailnet address is also
  dialled directly when nothing listens on the port of the proxy (a machine
  with its own Tailscale).
- Each process on the machine outside the sandboxes can use that loopback
  proxy to reach the tailnet as the node of the deployment. The sandboxes
  never get its port, also with Local services on.

#### Web access modes

An administrator selects the proxy in the control panel, below **Web
access**.

**Direct** (2026-10-11) is the initial mode.

- `lyricad` serves HTTPS on the LAN addresses of the machine, with a
  certificate that it makes for those addresses. It follows the addresses
  while it runs, and leaves out the bridges of its own containers and VMs. This is the certificate
  that the external-proxy mode already makes. Web access shows its
  fingerprint, and the install script prints it, for the one-time warning
  of the browser.
- It serves the same on the Tailscale addresses of the host (HTTPS too,
  because the login cookie is `Secure`).
- A headless host is set up through this mode.
- The mode stays on until an administrator sets it to off or a different
  mode replaces it. Thus a setup that is completed without a tailnet never
  locks a person out.
- Its HTTPS and the HTTPS of the external proxy use HTTP/2 with HTTP/1.1 as
  the fallback.
- Plain HTTP still never crosses the LAN.

**Tailnet** (2026-10-11) is the default after the setup page joined a
tailnet.

- The `tailscale serve` of the dedicated tailscaled terminates HTTPS for
  `<name>.<tailnet>.ts.net` with a certificate from Tailscale. The tailnet
  needs MagicDNS and HTTPS certificates on.
- It proxies to the loopback port, as Caddy does.
- No domain, DNS record or token is necessary. The front door is 443 on the
  Tailscale address of the deployment and that name.
- The built-in Caddy stays for a name in the domain of the owner and for
  the LAN.

**Built-in Caddy** is for a name in the domain of the owner.

- The install of Lyrica includes a pinned Caddy, built with the DNS plugins
  for a number of common providers. It runs as its own service.
- `lyricad` writes the full configuration of Caddy through the admin API of
  Caddy, on a Unix socket that only `lyricad` can use.
- The panel sets the name, the addresses to serve on (Tailscale, LAN), the
  DNS provider and its credentials. It shows the state of the certificate.
- Caddy also listens on `127.0.0.1:443`, where the userspace tailscaled
  passes on port 443 of the tailnet address of the deployment. Thus the DNS
  record of the name can also point there.
- Caddy serves HTTP/1.1 and HTTP/2 only. HTTP/3 packets were too large for
  the tailnet and were split into fragments, and on a relayed path the
  browser's connection to the name stalled.
- If the ts.net name of the deployment is kept with it, Caddy also serves
  that name, with its tailnet certificate. Thus the two share the port.

**External proxy** is a Caddy, or a different proxy, in a different
location on the network of the owner.

- `lyricad` also listens on one Tailscale address or LAN address. It
  accepts connections only from the proxy addresses that are listed in the
  panel.
- Through Tailscale, the hop is plain HTTP in WireGuard.
- On the LAN, the hop is HTTPS, with a certificate that `lyricad` makes.
  The panel shows the certificate, to pin it in the proxy. Plain HTTP never
  crosses the LAN.
- The panel gives a Caddyfile snippet for the proxy.
- In external mode, `lyricad` keeps the settings of the extra listener and
  its TLS key in a file that only its service user can read, as Caddy does
  with its own keys. Thus the unlock page is reachable while `lyricad` is
  locked. Until unlock, that listener serves only the unlock page.

#### Rules for all modes

- A change never locks the administrator out. The old setup continues to
  serve until the new setup has a valid certificate. The old setup comes
  back if the new setup does not get one.
- The DNS credentials are stored encrypted in `self.db`. Caddy keeps its
  own copy with its certificates, which only the service user of Caddy can
  read. Thus Caddy continues to serve, and the unlock page stays reachable,
  while `lyricad` is locked. Use a token that is limited to the one DNS
  zone.
- Sandboxes never reach the front door. On the ports of the proxy, the
  sandboxes are refused these addresses: the addresses of this machine, the
  addresses of the external proxy, and the addresses to which the name of
  Lyrica resolves when the sandbox starts.

**Phones:** the web UI operates well on a phone from the start.

### The `lyrica` command

There is **one command, `lyrica`**, written in TypeScript as the other
parts of the project are:

| Subcommand | What it does |
|---|---|
| `lyrica serve` | Starts `lyricad`. This is what the systemd unit runs. |
| `lyrica admin …` | Set up, manage users and administrators, change passwords and presets. |
| `lyrica dev` | The developer bench. See below. |
| `lyrica version` | The build, and each database's schema version and oldest reader. |
| `lyrica smoke-test` | The updater's check of a release, with test data only. |
| `lyrica chat` | Chat threads in a terminal: the `cli` interface, kept apart from the web's. |
| `lyrica mem` | Search, read, correct, restore, delete, forget and export memories at the prompt. |

- `chat` and `mem` are clients of a running `lyricad` through its Unix
  socket.
- The user still logs in with their Lyrica password. Root, the service user
  and the accounts in the `lyrica-clients` group can reach the prompt.
- The two write no file: no session, history, cache or temporary editor
  file.
- Passwords and passphrases are typed only at a hidden prompt. They are
  never passed as arguments or environment variables.

### The developer bench

**The developer bench (`lyrica dev`)** runs the terminal interface of Pi
with the Lyrica extension loaded. It is for tests of the persona, the
prompt assembly and the tools before `lyricad` exists, and for debugging
after that.

- It operates only on a separate development runtime with test users, never
  on real data. The cause is that the terminal interface of Pi writes
  plaintext session files.
- A debug flag prints the assembled prompt for each turn.
- The same in-process setup, run headless, drives the continuity evals.

The interfaces between components are in
[docs/contracts.md](docs/contracts.md).

## Updates and self-editing

Each update can be undone without the agent, and Lyrica can change its own
code only through review. Decided 2026-10-11 from
`/mnt/project-files/self-edit/proposal.md`, which gets its deploy rules
from the runbooks of Monika.

### Releases and the updater

**Releases.**

- Each version is built into its own read-only folder,
  `/opt/lyrica/releases/<commit>`. `/opt/lyrica/current` points to the
  release that runs.
- Only that release and the previous release are kept (the decision of the
  operator, 2026-12-08: old copies used too much space).
- `install.sh` builds a release by the same method. Thus a manual install
  and an update are one path.
- The version of a release comes from git, not from a file. It is the name
  of its `update/*` tag, or `main-<commit>` for the latest merge. lyricad
  and the model hosts use the same rule (docs/daemon.md, "Updates"). The
  operator chose this on 2026-12-13 in place of GitVersion: GitVersion
  needs .NET and a full clone, and a build has no `.git`.

**The updater runs as root, outside the runtime of the agent.**

- `lyrica-update` and `lyrica-rollback` are oneshot systemd units, not
  daemons. Only `install.sh` installs them, never an update. Thus a broken
  release cannot break the software that removes it.
- The updater installs only a commit on `main`. This is the commit of an
  annotated `update/*` tag. When an administrator selects Latest merge in
  Administration, it is the newest commit of main.
- The newest commit has fewer tests: it was merged after review, but no
  release note supports it yet (decided 2026-11-07).
- The updater fetches through HTTPS while the repository is public (the
  certificate of GitHub authenticates it). In other cases, it uses a
  read-only deploy key and the pinned host key of GitHub.
- A commit on `main`, requested by an administrator, is the boundary that
  the agent cannot cross.

On Debian and Ubuntu, the harness reports stale systemd units and never
writes them again. A root rewrite of `lyricad.service` could loosen the
confinement of the agent.

### An update

An update has these steps, in sequence:

1. **Build.** An unprivileged build user builds the release.
2. **Smoke test.** The release is tested on a spare port with a scratch
   home and a test user, never with real data.
3. **Drain.** The harness stops accepting new turns. It waits until no
   turn, sleep run, subagent or child thread works.
4. **Snapshot.** The updater makes a snapshot of the databases and settings
   of Lyrica. These are copies of encrypted files. Homes are left to the
   backup of the operator. The updater keeps only that one snapshot.
5. **Switch.** The updater switches `current`.
6. **Start.** The new release starts.
7. **Probation.** See below.

**Rules for the drain.**

- A subagent that only waits for an answer does not count.
- A message that waits for a model, for the reset of a plan or for the size
  of a context window does not count. The thread keeps it, and the agent
  answers it after the restart.
- New messages get "Updating". Scheduled sleep waits.
- What a running turn starts, for example a child thread, completes first.
- The drain stops after 10 minutes, with nothing changed. Thus a restart
  never cuts a turn in half.

### Probation

The release must pass its checks after unlock and stay up for 10 minutes.

- The checks are: each database opens, migrates and passes its integrity
  check; the workspace self-test; the model router; the files of the web
  UI.
- With saved credentials, the checks run at start. Without them, the checks
  run at the first unlock.
- A reboot during probation continues probation at boot, from the start.
  A reboot earlier in an update marks the update as failed.
- A crash loop or a failed check rolls back automatically. Notifications
  tells administrators which commit failed and which check. When the
  snapshot was restored, it also says from what time messages were lost.

### Rollback

**Rollback** goes back to the previous release, which is the only other
release that is kept. It occurs:

- automatically in probation
- from Administration
- with `sudo lyrica-rollback` on the console, when nothing else operates

**Schema versions.** Each database records its schema version and the
oldest schema that can still read it.

- A migration that only adds (expand) does not change the oldest reader.
- A migration that removes or renames (contract) increases it.
- A release refuses a database that it cannot read.

Thus only a rollback across a contract restores the snapshot from before
the update. What was written since then leaves the application. The dialog
says from what time. A contract waits one release after its expand. Thus
most rollbacks keep all data.

Sometimes a kept release cannot read the databases and has no snapshot that
it can read. A rollback to that release is not possible. The dialog and the
console say so and name the oldest release that can read them.

### Database changes

**Database changes stay reversible.**

- Each database migrates in one transaction. It checks itself
  (`integrity_check`, `foreign_key_check`) before the commit. Thus a failed
  migration leaves the database as it was, and the release fails probation.
- The updater checks each snapshot against its source before the switch.
- Only the newest snapshot is kept. For damage that is found after the next
  update, the only way back is the backup of the operator.
- A restore first sets aside the databases that it replaces in the snapshots
  folder. A restore that fails or is cut off puts them back. They stay
  encrypted and are kept until the next restore (the
  decision of the operator, 2026-12-08). Thus what was written since the
  update is set aside.
- A migration that removes or renames is supplied only after the release
  that stopped its use passed probation. The update note of that migration
  names it.
- CI migrates databases that are built at the floor and at each released
  schema version since (by code, never with real data). It checks that
  nothing was lost. It also checks that, after an expand, the release
  before still opens the databases.

**The floor.** After all deployments ran a release, its schema becomes the
floor (`FLOOR` in `core/src/migrations.ts`).

- The steps before the floor are deleted.
- A new database starts from one baseline step that builds the schema at
  the floor.
- A database older than the floor is refused (`SchemaTooOld`, as
  `SchemaTooNew`). It is not migrated.
- The floor of self (5) is the release of 2026-12-14. The floors of user
  (33) and of a pool (28) are the releases of 2026-12-26, because no
  deployment has older data to keep. A server with an older database is installed
  again from empty databases.

### Update notes

Each update installs an update note, never a bare commit.

- The note is an annotated tag (`update/<date>`) on a `main` commit.
- Its message starts with a one-line summary of a maximum of 80 characters.
  Administration → Updates shows the summary adjacent to the release.
- Then the message lists the merged PRs since the version that runs, what
  each PR changes, each schema change and what a rollback would lose, and
  what to check after the update.
- The agent writes the note, or the Claude thread that built the change
  writes it.
- The note is on GitHub. Thus no rollback and no lost thread can remove it.
  The updater keeps a copy adjacent to the snapshot.
- The note describes code, never conversations.
- After a failed probation, the agent writes the post-mortem as an issue
  with a link to the tag.

**Updates are manual.** An administrator presses **Update** in
Administration. The agent can say that an update is ready, but it cannot
press the button.

### Model host updates

**Model hosts follow the release of the daemon.**

- The **Update** of a host on the Models page asks the host for the version
  that `lyricad` runs, never a different one.
- That version is the tagged release with its commit (the tag must still
  point to it), or the latest merge. The latest merge is the commit alone,
  which must be on `main`.
- The updater of the host runs as root outside host-api, and host-api keeps
  no route out.
- The updater makes the same tag checks on what it fetches. It fetches
  through HTTPS while the repository is public (the certificate of GitHub
  authenticates it). In other cases, it uses its own read-only deploy key
  and the pinned host key of GitHub.
- It pauses the host, thus running jobs complete.
- It installs the release from its own tree that root owns, never from the
  checkout of a person.
- It goes back to the commit before if host-api does not start on the new
  commit in 5 minutes (host/README.md, "Updates").
- A NixOS host is updated from its configuration.

### Git accounts and repositories

Decided 2026-10-12 from `/mnt/project-files/repositories/proposal.md`. This
replaces the checkout that an administrator named.

**A Git account** is a row in Settings, as a machine is. It has:

- a type (GitHub, Forgejo, Gitea or Other)
- a host
- an account name
- a token, kept encrypted in `user.db` and never shown again
- a pool

A user can have two or more accounts, also two on one host. A private
account is self-hosted on the network of the deployment (the LAN, loopback
or the tailnet). It is never GitHub. The check is that of private machines,
with **Off network** and its dialog when the check no longer passes.

**A repository** is `owner/name` and the account that it uses. It is
granted to a thread as a folder is.

- There is a Repositories row in the thread drawer and in Project
  settings → Access. Thus each thread of the project gets the repositories,
  narrower or the same.
- The agent can add a repository to a thread from an account of its pool,
  with the approval of the user. This is the same as for each change that
  reaches outside the thread.

**Clones.**

- Each thread clones its repositories into its own folder in the encrypted
  home workspace (`repos/<name>`). The harness fetches at the start of a
  turn. Thus two threads never share a working tree.
- A clone goes only with its thread. A repository can leave a thread: it is
  removed or narrowed away, or its account is removed or moved to the other
  pool. The credential then stops immediately, and the clone stays. The
  clone can contain work of the agent that is not pushed, and Lyrica
  deletes only what it downloaded.
- A repository or an account that is removed leaves running threads
  immediately, as a folder or a machine does.

**Tokens.** A sandbox run can use the token of a repository only when all
of these are true:

- the pool of the thread is the pool of the account
- the thread has the repository
- the run can reach the host (internet on, or an allowed host)

**The token never enters the sandbox** (2026-10-12).

- The run holds a placeholder, bound as a git credential to the URL of that
  repository.
- The run reaches the host through its relay in `lyricad`. The relay ends
  TLS with a certificate from an authority that was made for that run.
- The relay puts in the token only on the paths of that repository and the
  API of its host.
- Two accounts on one host never mix. Nothing that a command reads can take
  a token out.

**Forge clients.** The forge clients are thin wrappers in the tools image.

- `gh` selects its placeholder by the remote of the current repository.
  Thus two GitHub accounts in one thread stay apart.
- `tea` reads its logins from a config file. Thus the wrapper writes one
  onto the tmpfs of the run, and the file goes when the run ends.
- Tokens only are supported, not SSH keys. Use `gh` for GitHub, `tea` for
  Gitea and Forgejo, and plain git for Other.

### Git etiquette

Decided 2026-10-12. A short Git guide is supplied with the code. It is in
the prompt of each turn of a thread that has repositories. Its rules are:

- Never commit on the default branch. Use one branch for each piece of
  work, with a name that describes it.
- Make small commits with clear messages. Never commit a secret or private
  memory.
- Fetch, and merge or rebase the base, before a push. Do not force-push on
  a shared branch.
- Open a pull request, then wait for CI. Never merge when CI fails. Use the
  merge queue or the auto-merge of the forge where there is one.
- Remove the local worktree and branch after the merge (`git branch -d`).
  Where the forge deletes merged branches, leave the copy on the forge to
  the forge. The cause is that a remote delete or a forced delete asks the
  person.

Project instructions override these defaults, and the guide says so. The
section of the self-primer is the part specific to Lyrica, in addition to
the guide.

### The code of Lyrica

**The code of Lyrica** is the `xlc2022/lyrica` repository in the "Lyrica"
project. The agent reaches it with its own account. Thus each thread there
clones it.

- A private thread cannot have it. That account is general, and the code
  goes to the forge and to CI.
- The agent works as a feature thread does: one branch and one pull request
  for each piece of work, with typecheck and tests in the sandbox.

**The GitHub account of Lyrica** is one of the Git accounts of the agent.
It is a collaborator on this repository and on no other.

- It has a classic `public_repo` token. A fine-grained token cannot write
  to the repository of a different personal account.
- That token reaches each public repository to which the account can write.
  Thus the account stays a collaborator on this repository only.
- The agent pushes branches to the repository, never to a fork. Thus its
  pull requests run the same CI as those of Claude (docs/ci.md), with no
  approval for first-time contributors.
- The work of the agent reaches `main` only through pull requests with
  green CI.
- The agent checks the runs on the head, independently of the enforcement
  of GitHub. It never accepts an enabled merge button as proof.
- `main` needs no approval on GitHub. The reviewers of Lyrica act through
  the same account, and GitHub does not count that account on its own PR.
  Thus their verifieds are recorded on the PR.
- The account of the owner can bypass the rules as administrator, because
  the threads of Claude work through it.

### Review of the work of Lyrica

**The project of Lyrica reviews its own work.**

- The thread that builds a PR merges it on green CI.
- Only a risky PR (boundary code, the daemon, the host or install,
  security, the private/cloud boundary, a migration, the agent loop, or a
  changed principle or decision) first goes to the Review thread of the
  project. It merges after the verified of that thread
  and green CI apply to the same head (docs/workflow.md, "Lyrica's
  project").
- The owner does not read each change.
- The project of Claude does not review or approve these PRs (the owner,
  2026-11-10: Lyrica has full control of its work). Before that, from
  2026-10-24, the PR review of Claude approved each one.

**Boundary code needs the owner** (the owner selected a rule in preference
to a gate, 2026-10-11). Boundary code is: keys, the privacy boundary, the
model router, the sandbox, authentication, deployment, the updater and CI.

- `CODEOWNERS` names the owner for those paths. Thus GitHub asks for the
  review of the owner on each PR that touches them. The agent waits for the
  approval of the owner on its PRs.
- The threads of Claude act through the account of the owner. Thus GitHub
  cannot separate a review by those threads from a review by the owner.
  This is a rule that the agent follows, not a gate.
- By convention, the branches of Lyrica are `lyrica/*` and its tags are
  `update/*`. No ruleset limits the account (the owner, 2026-11-10).

### Work with Claude

There is one repository. AGENTS.md says how all contributors code.
docs/workflow.md gives the review of each side.

- **Claims.** Work is claimed as a GitHub issue with one assignee: the
  account of Lyrica, or the owner. Thus two builders never build the same
  thing.
- **The main builder.** Lyrica is the main builder (the owner, 2026-11-10).
  The agent accepts all types of work, from issues that are found in use
  (the friction log from the Evaluation section of PRINCIPLES.md) to
  planned features. It writes its own briefs. The threads of Claude build
  what the owner gives them.
- **Branches.** The branches of Lyrica are `lyrica/*`. Those of Claude are
  `feature/*` and `claude/*`. The side that merges second merges `main` in
  first.
- **One channel.** GitHub is the only channel between the two, in the two
  directions. Lyrica cannot reach the threads of Claude. Claude does not
  send messages to the threads of Lyrica, also on a deployment where an
  operator session could.
- **Requests.** Lyrica asks for work in an issue with the `claude` label.
  Claude answers on the issue. Claude asks for work when it assigns an
  issue to the account of Lyrica.
- **Design records.** The review of each project records the design points
  that its own changes decide, in PRINCIPLES, DESIGN, the contracts and
  docs/ux.md. The owner decides what is open.
- **Update notes.** An update note includes all that was merged since the
  version that runs, the PRs of Claude included.

**The project of Lyrica.** The agent starts with no memory of how this
project runs. Thus the handoff is written down.

- There is a project "Lyrica" in Projects, with its own instructions: one
  issue and one thread for each piece of work, threads that report one
  time, and hard rules.
- It has two pinned standing threads: Review, for boundary code and the
  design docs, and Friction log.
- The other PRs of Lyrica merge on green CI
  ([briefs/lyrica-project.md](docs/briefs/lyrica-project.md)).
- A routine in the project of Claude gets `claude` issues from GitHub.

### GitHub is replaceable

- The agent reaches the forge only through git and its command-line client
  in the sandbox (`gh` at this time). There is no dedicated agent tool.
- The updater needs only git and a read-only key.
- Update notes are git tags.
- CI is workflows in the Actions syntax.

A move to Forgejo or Gitea has these steps:

1. Add a Git account of that type.
2. Create the account of Lyrica and the branch protection again there.
3. Run their Actions runner on the VMs of the owner with the same label.
4. Add `CODEOWNERS` and the branch limit in the rules of that forge.

The client (`tea`) follows the type of the account. The project threads of
Claude are the part that is bound to GitHub.

### Limits of the update design

- **The outer net belongs to the operator:** a scheduled Proxmox backup of
  the VM or the container. The updater cannot make a snapshot of the
  machine in which it runs.
- **Not included:** the persona of Lyrica, which has its own revisions; and
  model hosts, which keep `host/install.sh` until this design is proved.

## How the project runs

- **Claude does most of the rebuild.** Lyrica edits its own code with other
  models only after the agent is usable again.
- **The PR review thread** owns PRINCIPLES, this document, the contracts
  and docs/ux.md. It keeps its coding to a minimum. Roles, review and
  merging are in [docs/workflow.md](docs/workflow.md).
- Contributor rules for all contributors, other models and later Lyrica
  included, are in [AGENTS.md](AGENTS.md).

**Feature threads** are separate sessions, one for each area: Core, Memory,
Workspace, Models, Delegation, Daemon, Web UI, Sleep, Model host, Models 2,
Images, Delegation 2, Child threads, Modes and Projects.

- Each thread works from a brief in `docs/briefs/` on its own branch and
  ends with a pull request.
- A maximum of two or three are active at the same time.
- Sessions hand off through the repository (briefs, docs, PR descriptions),
  never through chat transcripts.

**Use the cheapest model that does the job well.** Before you start a
thread or a subagent, estimate how difficult the task is.

- Work that builds or reviews a boundary (privacy, cloud, sandbox, keys,
  authentication) uses the strongest model.
- Small work with a clear specification uses a cheaper model. Examples are
  copy changes, a UI page from a completed mockup, a mechanical refactor,
  and runs of checks.
- A cheaper model gets a complete prompt: the files to touch, the exact
  change, how to check it, and what not to change.
- Do checks that need no judgement (test runs, screenshots) directly,
  without a subagent.

## History

These are the points where the design reversed an earlier decision. Do not
open them again without new evidence.

### Restart (2026-10-09)

v1 had grown to approximately 41,000 lines for one user: 12 compose
services, 37 slash commands, 14 model tools and 48 SQL tables.

- Most of it was policy machinery: accounts, session presets, memory tiers,
  forgetting receipts, leases and a delegation ledger.
- At the same time, the persona gave the agent a secretarial role, with no
  calendar tools or task tools. `SOUL.md` was 14 lines.
- The pieces were careful. But there was no single thesis against which to
  rank them. Thus each review added guards, and nothing was removed.
- **Kept:** the persona seed, topic routing, and the WAKE/journal shape of
  sleep.
- **Left behind:** the session-policy presets of v1, the General/Sensitive
  tiers, the controller with leases and fences, the delegation ledger, and
  forgetting receipts.

### Storage, users and privacy

- **Plain files in git → encrypted SQLite (2026-10-09).** Readable markdown
  in a repository was not sufficiently private.
- **No accounts → personas as users (2026-10-09).** The personas of the
  owner need separate credentials and fully separate data.
- **"Spaces" → users with general and private pools (2026-10-09).** This is
  simpler than flags for each space. It is safe for private to read
  general, because private runs only on local models.
- **Personas → users who can be different people (2026-10-09).** The
  partner of the owner can also use Lyrica. A switch without a password is
  now limited to linked users. Persona proposals need the consent of the
  user from whom they come before an administrator sees them. To stay
  unlocked after logout is a choice of each user.
- **Local-only means never to the cloud (2026-12-01, replacing
  2026-10-09).** The 2026-10-09 decision let the memory of a general
  local-only thread go to cloud models later, through recall and general
  sleep. Now the words of a local-only thread never go to a cloud model,
  for any purpose, also later. General sleep omits them, with any models.
  Thus its pages and WAKE never contain them.

### The `delegate` tool

**Own `delegate` in place of `pi-subagents` (2026-10-09).**

- `pi-subagents` 0.76 is approximately 15,500 lines of source.
- It writes child transcripts, event logs and run receipts to disk in
  plaintext. It runs background children in a separate process.
- It resolves models outside our router.
- Monika needed a 4,800-line patch to make it applicable.
- Our needs do not agree with it: encrypted storage, `lyricad` as the only
  writer, the local-only router, sandboxed tools, and nested threads in the
  web UI. The estimate for our own version with all functions is 1,500 to
  2,500 lines on the SDK of Pi.
- We use its role prompts and its feature list, not its runtime.

### Model hosts and models

- **Model host: native install → containers (2026-10-09).** The Blackwell
  machine is the personal workstation of the owner. A Compose stack keeps
  the GPU stacks pinned and apart from the other software on the machine,
  with images for each GPU vendor. It is easy to add or remove. Windows is
  not a model host. `lyricad` stays native.
- **Image models: files → recipes (2026-10-09).** Most image models need
  two or more files that operate only together, and many share parts. The
  agent cannot be asked to select encoders and VAEs. Thus the user decides
  them one time in a recipe. The image library is separate from the text
  library.
- **Model downloads: one-off container → fetch service (2026-10-09).** The
  host has no Docker socket. Thus nothing could start a one-off container.
  Downloads also became open-ended (Hugging Face, ModelScope, links), in
  place of a pinned catalogue. Thus the checks moved into fetch: file
  formats, checksums and addresses.

### Budget changes

- **Tool budget: 6 → 8 → 30 (2026-10-09).** The first increase made room
  for web research. The second came because Lyrica works as a coding agent
  does (files, commands, SSH). The budget still exists, thus each tool must
  justify itself.
- **Tool budget: → 50 (the owner, 2026-11-10).** This came when `browse`
  became the 31st tool, in a count that includes the tools that only sleep
  has.
- **Slash-command budget: 6 → 12 (the owner, 2026-11-15).** The "/"
  commands of the message box came to ten with the /sleep of the terminal.
  Five act: compact, model, thinking, mode, new. Five reach a control that
  is already one tap away: context, code, web, images, rename. The owner
  decided to keep all ten and not to cut them to five.
- **Core extension budget: approximately 2,500 → approximately 8,000 lines
  (2026-10-12).** The extension had grown to approximately 4,150 lines
  (delegation, child threads, sleep, MCP, web search and the models tool)
  against a budget of approximately 2,500. The owner increased the budget
  to approximately 8,000 lines, in preference to a move of working code out
  of the extension.
- **Core extension budget: approximately 8,000 → approximately 10,000 lines
  (2026-11-12).** A code audit found `extension/src` at 9,316 lines (6,919
  without blank lines and comments), with almost no duplicated or dead code
  to remove. The owner increased the budget again, and fixed the count as
  all lines in `extension/src`.
- **Core extension budget: removed (2026-12-06).** A docs audit found
  `extension/src` at 14,563 lines (10,548 without the Claude plan bridge in
  `claude-plan/`). The owner removed the line budget from principle 8, in
  preference to a third increase. The other budgets stay.
- **Operator guides added to the docs budget (2026-10-11).** The owner
  asked for documentation that people can read on how to run Lyrica: the
  bootstrap on a new system, the deployment of model hosts, and the
  addition of CI runners.
  - The guides are in `docs/guides/`, one page for each task, written from
    the scripts and the component docs.
  - They follow the component docs and never replace them. A behaviour is
    described one time, in the page of its component. A guide says which
    steps to do and what is not yet tested.
  - The Operator docs thread keeps them current. It gets a notice from
    threads whose merged PRs change what an operator does manually. A
    weekly drift check also applies.

### Machines and deployment

- **Remote machines: "much later" → now (2026-10-11).** Work on the other
  computers of the owner was deferred until the agent was proved reliable.
  It now comes earlier, as an extension of the SSH targets that already
  exist. Each machine starts at Ask and is loosened one at a time. Proxmox
  goes through a narrow API token, not a root shell. The node that runs the
  VM of Lyrica still waits.
- **NixOS (2026-10-11).** The owner asked for a deployment to NixOS, as a
  flake.
  - The flake packages `lyricad` and exports a NixOS module that declares
    what the install script does. Packaging in nixpkgs was omitted while
    Lyrica changes each day.
  - NixOS has no `/usr` to share. Thus sandboxes get the tools of the
    module as `/usr`, with only their closure in `/nix/store`. The cause is
    that the full store contains generated system configs.
  - The owner selected the same Update button on NixOS (through a Nix
    profile that only Lyrica uses), in preference to updates only with
    `nixos-rebuild`.
  - It is documented in daemon.md, not on its own page.
- **Updates: copy over → releases with rollback (2026-10-11).**
  `install.sh` replaced the code where it was. Thus a bad update could only
  be corrected manually. The owner asked for a method by which Lyrica can
  edit its own code without permanent damage to the installation. Each
  update now keeps the previous release and a database snapshot, and rolls
  back automatically. The code changes of Lyrica go through the same review
  as those of Claude.
- **First run: a CLI step → the setup page (2026-10-11).** These steps were
  between the installation and the first reply: `lyrica admin init` at a
  terminal, then an SSH tunnel, Start unlocked, Web access with a domain
  and a DNS token, and Endpoints. The owner asked for the web UI to do
  them.
  - `lyricad` now starts without `self.db` and serves the setup page,
    behind a one-time code.
  - The tailnet is joined from that page and managed from Administration,
    not manually. A dedicated tailscaled makes the deployment a separate
    device that cannot change the membership of the host (the question of
    the owner and PR review, the same evening).
  - A Direct mode serves the setup page of a headless host through HTTPS on
    the LAN.
  - A Tailnet web access mode through `tailscale serve` replaces the domain
    and the DNS token for the common case.
  - The agent also gets a name for each deployment. Thus two installs are
    not confused.

### Interface

- **Project tree and quiet controls (2026-12-14, principle 1).** Working
  across projects made a mixed date list hard to scan. Outlining every
  action and showing every model picker made common controls hard to find.
  The owner chose the project tree, borderless secondary actions and
  expandable groups in drawers. Preserve access to every function.

### Scope

- **Calendar and sorting: first duties → later (2026-10-12).** The
  direction of the owner is work in progress and coding now, and functions
  for AI companionship later. The calendar integration and the sorting
  integration had no code. They left the contracts and wait until real use
  asks for them.
