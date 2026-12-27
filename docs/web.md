# Web UI

The browser interface to `lyricad`, in `web/`: React and TypeScript, built
with Vite into `web/dist`, which `lyricad` serves under its Content Security
Policy (`serveStatic`: a `HEAD` gets the headers alone, and a file that
can't be read ends only its own response). It talks to the API in `daemon/src/api.ts` with `fetch` and one
`EventSource` per open thread plus one for the signed-in user, and imports
only its types (and `STARTS_MAX` and `THREAD_TASKS`; the shared ones are defined in `core/src/types/`), plus a few pure modules of core with no
I/O: `mentions.ts` (to render mention tokens), `workspace/terminal.ts`
(command output), `workspace/sudoers.ts` and `workspace/machine-cleanup.ts`
(the Machines page's commands) and `models/settings.ts` (`replyCap`).

## Interface patterns

Use [the interface guide](ux.md) for placement, copy and review. The
project tree and home composer live in `Shell.tsx`. Thread composition
lives in `Composer.tsx`. Both use one message box with the frequently
used actions inside its lower edge. Shared styles live in `app.css`.

Use `useDrawer` from `ui.tsx` for a drawer: the focus moves in once, as it
opens, and Escape closes it (and only it: a dialog over the drawer goes first, one around it stays). Use `DrawerClose` and `DrawerMenu` in the header. Escape
closes the menu first and returns focus to its trigger. Use `DrawerForm`
for explicit saves. The fields scroll inside the form and the footer stays
visible with the primary action last. Keep immediate settings in their own
scrolling body. The [model host](../host/README.md#the-dashboard) serves
its own markup and styles.

A part loaded on demand (the emoji picker, the workflow graph) stands in an
`ErrorBoundary` that shows `Failed`: what didn't load, and **Reload**. One
around the whole app says the page stopped working. After an update, the page loads again once a login or
unlock is done (`App.tsx`, by the `build` in `/api/state`).

A form saves only what the person changed. An edited list (rules, checks,
folders, machines) is read again on Save and gets the edit's additions and
removals (`src/lists.ts`), so a change made elsewhere meanwhile stays.

## Pages

Routes are in the URL hash (`#/u/<user>/t/<pool>/<thread>`, `…/p/<pool>/<project>/<section>`
for a project's settings, `…/memory`, `…/notifications`, `…/settings/<section>`, `…/admin/<section>`,
`#/login`), so `lyricad` serves a single file. The old `…/panel` opens Settings.
A thread's address may carry what the panel beside it shows:
`…/t/<pool>/<thread>/panel/t/<pool>/<other>`, `…/panel/p/<pool>/<project>/<section>`
or `…/panel/t/<pool>/<project-thread>/threads`. A project's threads list is
`…/t/<pool>/<project-thread>/threads`: what the panel shows beside its chat from 1180 px up.

- **Unlock** while `lyricad` is locked, then **login**. A browser holds one
  person's users: the user menu at the foot of the sidebar opens Models,
  Settings and Administration, switches between linked personas (separate users of the same
  person), logs in as another, and has **Lock** and **Log out** for the
  current user. Logging in as a
  user who isn't linked signs the browser's users out first, and a short
  notice says so without naming them. Logging out says when the user stays
  unlocked because another browser still holds them.
- **Sidebar:** the app's name links home, marks it as current
  there, and closes the phone drawer when pressed. New thread and New project:
  each row stays put and opens its General / Private choice in a row directly
  below it, as Search does with its field; clicking the row again or pressing
  Escape closes the choice, and opening one closes the other. Search (`src/Search.tsx`,
  "Search titles and messages": the list filters by title as it is typed;
  from 2 characters (`searchable`: one in a script without spaces), 300 ms after the last key, `GET …/search` turns it
  into a group per thread in the order of their newest hit, the thread's
  row then up to three hits of up to two lines, each who wrote it and its
  time in mono (as a message shows it: HH:MM today, "11 Oct 14:32"
  otherwise, the full date as its tooltip) with the sentence and its
  matches marked, and "<n> more in this thread" to
  open the rest in place; after the groups, the threads whose title alone
  matched; **Show more** under a full page of 50; "Nothing matches." when
  nothing does; Escape clears it. Going to any page that isn't a
  conversation — another section, or another page within the same area — closes
  the field and clears its query, as navigating already closes the phone
  drawer, so that page's list is the list again; while a conversation is the
  page they stay (its hits, another thread, what opens beside it), since you
  are still choosing among them. A hit opens its thread at that message,
  loading older messages as needed, and marks it a moment, as the Pinned
  popover does; only the thread and the message number wait in session
  storage for a thread not yet open), **Notifications** with the count of decisions waiting (read with
  the thread list, groups, Me/display settings, Sleep and the Models area
  (its page, the text library and an open copy's settings, through
  `ShellContext.changed`; the Notifications page and the welcome page's
  Notifications card read their lists again the same way, so an item acted on
  elsewhere, such as a sleep item dismissed on the From sleep card, leaves them too; an open copy's serving fields take the new values
  unless the user has edited them, so Save never puts old ones back) on the user stream's `hello` and `changed`
  events, and on focus; the stream reconnects automatically,
  with a fresh connection after a terminal HTTP error), Memory, the Sort menu, the thread list, the **status panel** (`src/SideStatus.tsx`: above the user row, its own divider line; up to two most-used local endpoints side by side and up to two cloud ones on their own lines — each a dot and name (docs/ux.md §5), a short state word when it isn't simply online ("Blackwell · paused") or else, for an endpoint serving a text model, its recent output speed ("· 42 tok/s", nothing with none; prompt speed and turn count, or "no turns in the past day", in the tooltip, from `endpointUses`), plus "· checked 20 s ago" in mono for the cloud ones, ticking as time passes; each item's tooltip holds the whole line; ranked by `GET …/models/page`'s `endpointUses` counts; nothing is drawn with no endpoints), and the user. The **Sort
  menu** ("Sort: By date ▾") has the sorts By date (sections Today, Yesterday,
  Previous 7 days, Previous 30 days, Older), Last activity, Start date and Title, and a New group
  form under them, then the General, Private and Hidden checkboxes (Hidden's tooltip:
  "Hidden threads are left out of the list and of search."; a hidden project or thread takes the threads under it along), then All threads,
  Only projects or No projects. The sort, the checkboxes and the projects
  choice are saved per user (`Display`). **Pinned projects** and **Pinned**
  come first under every sort, each by last activity. Then the user's
  groups, each a row (`.group-head`, a button with `aria-expanded`) with a
  chevron, the name (ellipsized) and its count in mono at the row's end, folding its threads shut, the
  threads inside in the sort's order and not indented; the folded groups are saved per user
  (`Display.folded`), and a folded group with a thread waiting on the user
  shows an amber dot. The remaining projects appear together
  under **Projects** in the chosen order. Standalone conversations follow
  in the sort's sections. Each top-level row appears once. A thread unread for this user
  is bold; private threads carry a small lock in the private colour; a
  thread at work (`busy`, `making` while a clip is made after its turn, or a
  project thread's `working` state) pulses its
  pool dot or lock, steady under reduced motion; child
  threads (Lyrica's, branches, forks, copies) sit behind `›`, a child
  showing when it works or waits and a count of its unseen updates (at most
  two badges a row: waiting, then the count, then hidden).
- **Projects in the sidebar:** a project row has the project icon in the
  pool dot's place (amber-dotted when one of its threads waits on the user)
  and its threads nested under it. Several projects can stay open
  together. Their threads show by default, each with its pool dot,
  its state as a word (Working, Waiting on you, Waiting for approval,
  Queued, Blocked, Idle; Blocked's tooltip reads "Blocked until it agrees
  with <thread> on who changes <file>.") and its unseen count, the ones pinned from their cards
  first; resolved ones fold under a **Resolved** row with their count. The
  list's own menu (right-click or a long press on its empty space) has
  **New project** (General or Private: an empty, pinned project chat),
  **New group…** and **Import…** (I: the file chooser, then the Import
  dialog of `src/Transfer.tsx`; a `.lyrica` file dropped on the sidebar
  opens it too. The browser reads only the file's first line, with
  `DecompressionStream`, and sends the file as it is to
  `POST …/threads/import`, polling `GET` on it for the step; a settings
  file, known by its first line's `kind`, is handed to the Backup section
  it belongs to instead (`handSettingsFile` in `src/Backup.tsx`, which
  holds Export… and Import… for Settings and Administration: the export is
  a `POST` whose answer the page saves, and the import sends the file as
  base64 in JSON with the passphrase, so neither is ever in an address)).
- **Thread menu** (`src/ThreadMenu.tsx`): right-click a thread, or hold it
  for half a second on a touch screen. Sidebar thread and list context menus,
  including their flyouts, render outside the sidebar so they overlay adjacent
  UI without being clipped by its scrolling or slide transform.
  **Open beside** (B) first, on a child
  row where the sidebar passes it (from 1180 px up with a thread open): it opens
  the child in the panel beside the open thread; Shift+click or Shift+Enter on
  the row does the same, and below 1180 px Shift+click navigates itself. Mark as unread or read (U), Rename…
  (R, inline), **Share with** (S: the other users on this server, from
  `GET …/people`, linked personas marked; picking one confirms in a dialog
  that says the copy is as it is now, that later messages and memories
  don't go, and that the thread is private when it is; `POST …/share`;
  not on a project chat or a subagent's thread; a private thread's
  notification offers Add to Private only), **Export** (X: Markdown, saved
  from `POST …/export/markdown`, asking first for a private or local-only
  thread; Lyrica file…, the Export dialog, which shows `GET …/export` and
  polls `GET …/export/counting` until that answers, then a plain download of
  `GET …/export/lyrica`; not on a subagent's thread), Move to group (M: the groups, Not in a group, New group… N; with a mouse, dragging a top-level row onto a group or out of one does the same),
  **Pin** or **Unpin** (P, top-level threads; a toast says "Pinned to the
  top" or "Unpinned", the shell's one, gone after 4 s), **Make project…** (K, a
  top-level thread; confirms in a dialog, since there is no way back),
  **Continue as project** (C, keeps the source; not on a thread that isn't
  logged in memory), **Detach…** (T, a row
  with a parent that is neither a subagent's nor a project's thread;
  confirms in a dialog, then `POST …/detach`; a refusal such as a working
  thread shows in the dialog, as for the menu's other dialogs, success says
  "Now a thread of its own" in the toast), and **Move to project**
  (top-level, non-project, non-subagent threads only): pinned then up to ten recent
  visible projects of the same pool, local-only destinations only for
  local-only work; omitted when none qualify. It reuses the hover flyout
  and phone submenu. Picking a project opens the shared `FoldConfirm.tsx`
  dialog used by FoldCard, listing children, losses and the one-way warning;
  Cancel leaves the work in place, Fold in calls the existing fold route
  and opens the project chat. Its unticked access box grants permissions
  through settings before folding. Losing cloud models is listed as
  "Cloud models" and cannot be restored by that box.
  **Resolve** or **Reopen** (E, a project's thread), Hide or Unhide (H), and
  Delete… (D), which confirms in a dialog and offers
  to delete child threads too. From the keyboard, Shift+F10 or the Menu key
  on a focused thread opens it under the row; the arrows move between items
  and Escape closes it. The thread header's ⋯ (Thread actions) opens the
  same menu under it, and pressing it again closes it; in the panel,
  Delete closes the panel. A project's thread also has a **Resolve** toggle
  in its header before the ⋯: a press resolves it (`POST …/resolve`); while
  resolved it stays, filled in the ok color, reads **Resolved** with the
  tooltip "Reopen", and a second press reopens it (`POST …/reopen`). The user menu works the same way. Groups and unread marks are
  the user's own (`thread_groups`, `thread_prefs` in `user.db`); opening a
  thread clears its unread mark.
- **Hidden pools:** with Show general or Show private off, a thread or
  memory from that pool shows "General is hidden" or "Private is hidden"
  instead, and memory search leaves the pool out.
- **Renaming in place** (`InlineRename` in `src/ui.tsx`): a double-click on
  a thread's or project's title, in its sidebar row or the thread header's
  h1, swaps the title for a field in the same place with the title
  selected; Enter or blur saves through `PATCH …/threads/:pool/:id`
  (`{ title }`) and reloads the list, Escape or an unchanged name puts the
  title back. Clicks inside the field never reach the row's link.
- **Thread:** a header with the title; under it the pool word, the model
  badge (cloud or local, model and endpoint; it opens the model picker,
  whose search box matches every word against model, endpoint and kind,
  `matchesModel` in `ModelLabel.tsx`), the
  thread's group as a link that changes it, the folders as words with the
  paths in their tooltip, and the granted machines', repositories' and MCP
  servers' names in mono; at the right Files, Settings and ⋯, which opens
  the thread menu. Below it the conversation and the composer.
  After the group, **Context** and the percent (`src/ContextMeter.tsx`)
  open a popover of the parts, the reserve and what's free, when measured,
  and the last turn's speed. It reads `ThreadSettings.context` and then each
  `context` stream event, so it follows every turn without a reload. After
  a rewind it is hidden until the next turn measures again; a `reset` (the
  stream reconnecting past its replay buffer, as on a long turn) keeps it.
  Then, while the thread has a checklist (set by `threads steps`),
  **Checklist** and "2 of 5", its numbers in mono (`src/Checklist.tsx`),
  open a popover (full width under the header on a phone) listing the steps
  in order, each a mark in mono (✓ done, ✱ doing, ○ to do; hidden from
  screen readers, which read Done, Doing or To do) and its
  text, done ones muted and the doing mark in the accent; no heading, no
  buttons. It reads the stream's `steps` event (`live.steps`) once one
  came, else `ThreadSummary.steps`, so a new list redraws the fact and
  the open popover in place; with Checklists off it shows none, a list
  already streamed included. The tool call itself is a marker.
  **Tokens** follows Checklist once a counted turn exists (`src/Usage.tsx`,
  `GET …/usage`, reloaded after turns and child updates). Its mono count and
  caret open model rows with muted local/cloud kind, mono **Input**, **Output**
  and **Total** tokens, **Cached** (the cache's share of input, `cacheHit`, or a muted “—”) and local **GPU time**, then Total; Input's header tooltip says “Counts every request, cached reads included.” and Total's
  “Tokens counted before input and output were kept apart count here alone.”
  On a phone it opens rows in place at the foot of Context.
  **Jobs** follows Tokens once the thread has started a background job
  (`JobsFact` in `src/CommandOutput.tsx`, `GET …/jobs?q=&sort=`, its search box
  read on the server as the Files search's is, `SEARCH_TIP` its tooltip; reloaded on
  the `jobs` event and while the search or sort changes): its popover's
  cards open to an `OutputBox` of the job. The same `OutputBox` is a `bash`
  call's open marker (`src/Messages.tsx`): it reads `GET …/outputs?call=` (or
  `…/outputs/:id`), then appends the `output` events for its command,
  skipping any piece before the bytes it already holds and showing at most
  the last 2 MiB while it streams; `src/stream.ts` hands `output` and `jobs`
  to the listeners in `CommandOutput.tsx` rather than to the turn. A call
  with nothing kept (from before, or failed before printing) shows its
  stored result.
  Then, while the thread has wake-ups waiting (`ThreadSettings.wakeups`, soonest
  first), **Wake-up** and the soonest time in mono (`wakeTime`: HH:MM today,
  the date before it otherwise) open a popover with each one's time and an
  ✕ (Remove, `DELETE …/wakeups/:id`), never the wake-up note. Each `wakeups` stream
  event replaces the list, so one set, removed or fired shows at once; the
  fact goes when none is left.
  **Changes** (`src/Changes.tsx`, docs/ux.md §6 "A thread's branch and pull
  request"): after the folder, machine, repository and MCP badges, one badge
  per checkout from `GET …/changes` (docs/daemon.md "Changes"), fetched when
  the thread opens and again when `ShellContext.activity` moves (a finished
  tool call or turn) or a `pull` stream event comes (`Live.pull`: the forge
  watcher's poll saw the pull request's checks, head or draft change, or it
  close); a 409 (a locked home, an SSH machine) shows nothing.
  It opens `ChangesView`, a `dialog` like the file viewer: `…/changes/commit`
  for one commit's files, and `…/changes/files` once for the two sides of the
  first forty open files (a file folded past them reads alone when opened),
  read again, except for one commit's, each time the badge's changes are, with
  the old lines shown until the new ones come,
  which `diff.ts` compares in the browser (Myers over the lines, the middle
  shown as replaced past 2,000 edits; a change's line pairs get `wordDiff`'s
  marks, changed spacing included; unchanged stretches fold past three lines of context and open twenty
  at a time). **Unified | Side by side** is kept in `localStorage`
  (`lyrica.changes.view`); below 1180 px it is unified. Nothing of it is
  stored or logged: the texts come to this browser and go nowhere else.
  **Routine** (`src/Routines.tsx`, `ThreadSettings.routines`) opens the
  same style of popover listing each routine's title with its purpose tooltip,
  schedule, next time in mono, Pause or Resume and Remove, never execution
  notes. Title and purpose fall back independently: "Routine" and its ID (the
  thread is the popover's own, or its link beside it in Settings), and saved
  instructions here/in a new thread. Neither parses the note.
  The title reuses `wl`/`preview`: hover, keyboard focus or a touch tap reveals
  its `aria-describedby` tooltip; Escape dismisses it before the popover.
  Long titles wrap within the text column, with 44 px touch targets. Its fact shows the earliest active next
  time, or Paused when all are paused, and disappears when none remain.
  In a project chat it also holds the project's threads' routines
  (`projectRoutines`: the user's `GET …/routines`, kept to the threads of the
  project's overview in its pool, sorted by thread after the chat's own), each
  with its thread's link; it reloads with the overview and the chat's settings.
  Web Pause, Resume and Remove reload settings and publish the existing
  `settings` event to the source thread; finished turns and focus refresh
  routines too.
- **Project chat** (`src/Project.tsx`): the facts line adds **Threads** with
  the count. From 1180 px up it is a toggle (`aria-pressed`, pressed look while
  shown) for the panel beside the chat showing the project's threads list
  (`{page:"threads"}`: `ThreadsPage`, the same groups as the popover below, each row
  its state word and its time in mono); below it a popover of the project's
  threads grouped Waiting on
  you, Working, Queued, Blocked, Idle and Resolved (each a link, with its unseen
  count). Each row carries the thread's **chips** (`ThreadChips`, root `.tchips`, docs/ux.md
  §6 "A project's threads at a glance"), plain spans inside the row's link:
  its checklist's count from `ThreadSummary.steps`, its open pull request
  from `ThreadSummary.pull` (the number, **Draft** muted while
  `OpenPull.draft`, and the checks' dot as the changes badge colours it,
  pulsing as the badge's does while checks run (`.dot.pending`),
  with the checks in a word for screen readers), and `ThreadSummary.subagents`, the subagents working
  for it now; a chip without anything to say is left out. In the popover, and where the
  panel's list is under 520 px wide (container `tlist`), the chips wrap onto
  a second line under the title. The facts line also carries **Tokens** for the whole project. Its rows add **By thread**,
  This chat first, then thread links by descending tokens, and **Recent
  calls** linking to the project's filter. On a phone Tokens opens in place
  at the foot of the Threads popover. The header has a **Project**
  button before Files and the Settings link (a project chat's opens
  Project settings, beside the chat from 1180 px up and closed by a second
  press; the chat's own drawer is that page's **Chat settings** link): from 1180 px up it toggles the project's
  overview beside the chat, the same `ThreadsPage` the Threads fact shows,
  pressed while it shows (`aria-pressed`); below 1180 px it opens that
  page. The overview's header holds one link, **Project settings**, to the
  project settings page (one crumb deeper in the panel). The
  `child` stream event, and a child's update or wait notice, reload the
  overview (`GET …/overview`) and the thread list, so cards and state words
  follow; the panel's threads list reloads with the user stream's `changed`. A reload that is still on its way never hides an answer that
  already came back: `useLoad` shows each answer newer than the one shown
  (`answers.ts`). A resolved project thread
  has a **Reopen** link where its message box was.
- **The panel** (`Shell.tsx`, docs/ux.md §6): from 1180 px up, a link in a
  conversation to a thread or a project's settings (a thread card or its
  **View thread**, a mention, the Threads fact, the header's Project button) opens it in a third column
  instead of navigating, and the address gains `/panel/<its path>` (a file's
  link pressed again, its address unchanged, opens the file again: `OPEN_FILE_EVENT`); so do
  **Open beside** (B) in a child row's sidebar menu and Shift+click or
  Shift+Enter on such a row (`showInPanel`, with the breadcrumb starting
  there). With the open thread the row's parent (`ThreadLink`'s
  `besideOnClick`: the project chat, or the thread the child was started
  from), a plain click on a child row opens it beside too, replacing what
  the panel shows. The sidebar's other rows navigate as before, and so does any other
  modified click. The row of the thread in the panel carries `data-beside`,
  drawn as a thin box without the open row's fill. The column
  is 280 to 1000 px (420 to start), dragged on its divider (a `separator`
  that the arrow keys move too), the width kept in `localStorage`
  (`lyrica.panel-width`); the grid holds it short of leaving the
  conversation under 48ch, and a conversation under 600 px wraps its
  header as on a phone. A link inside the panel replaces what it shows and
  the breadcrumb above its title grows (each crumb goes back to that page);
  a link to the conversation's own thread closes the panel (the Thread
  settings link opens the drawer). The page in the panel is the same
  component as on its own, rooted in a block instead of `main`, and its
  header gains **Open as a page** (a link to the page's own address) and **Close panel**; Esc closes
  it, and focus lands on its heading each time it shows something else. Open as a page remembers the
  conversation it left (in `sessionStorage`, `lyrica.beside`), so that page's header shows **Open in
  panel** instead, from 1180 px up, a link back to the conversation with the page in its panel as it
  is now (its drawer, file or section); Esc follows it too. Opening any other page forgets it. The
  panel is `role="complementary"` named by its breadcrumb. Below 1180 px the
  same address shows the panel's page on its own.
- **The Files panel** (`Files.tsx`, docs/ux.md §6): **Files** in a thread's
  header is a link to `…/t/<pool>/<thread>/files`, which the split view opens
  in the panel column (and the same link closes it); below 1180 px, or on a
  phone, it is the page. In the panel, **Expand** (`PanelButtons`'
  `onExpand`, in place of Open as a page) moves the same page's content into
  a modal `dialog.files-dialog` portalled to `body`, so the panel's
  narrow-column container rules don't reach it; its state stays, the address
  doesn't change, and Close, Esc, a click on the scrim, a hash change, Attach to message or Show in
  thread put it back in the panel. `…/files/<encoded path>` opens with that file shown
  and its folders open (a folder: opened), or says it wasn't found. A path in the thread folder
  that isn't there, as a relative link resolves, is looked for at the same place under `/shared`, then
  under each grant, first. Files lists one folder at a time from
  `GET …/files?dir=` and then adds folder sizes from `GET …/files?dir=&sizes=1`
  (docs/daemon.md "Files"; `withSizes`, which also keeps the last sizes while a reload counts again), the thread folder open at the
  start, then `/shared` for a thread with a folder of its own, such as a code thread (shown as Shared folder), then each grant. In a
  project, a thread's folder under `/shared` or `shared/` is labelled by its title
  from the project thread list (the real path in the tooltip, the original name
  if no thread matches). File sizes and known folder contents sizes are shown
  before the Rename and Delete column at the right. In a project chat the
  thread folder is shown as **Project folder**,
  and after the grants **Threads** (open at the start, folded by
  its own row, never listed itself) holds each `member` root, the folder of
  one of its threads at `/thread-workspaces/<id>`, by that thread's title in
  the thread list's order. The project chat's mount stays read-only. Rename
  and Delete on entries inside a member folder use that thread's Files routes
  with `/workspace` paths; the roots themselves are not editable. A path in one
  is named by the title (`Alpha/report.md`) and its file opens with that thread
  beside it. A search runs under every root; a file,
  an image from Images (`…/files/images`, filtered by source and ordered by
  **Sort**, `MediaTools.tsx`, kept in `localStorage` as `lyrica.media.sort`), or a clip from
  Videos (`…/files/videos`, the same filter and sort, each tile its poster thumbnail or,
  for a clip without one, its own first frame, with its length (`seconds`) at the lower right
  when lyricad knows it, `VideoThumb` in `paths.tsx`), opens in
  the **file viewer** (below). The right-click menu (a long press, or the
  viewer's ⋯, which renders the same menu inside the viewer's dialog) attaches
  (the path goes into this thread's message box through a window event, or
  waits in session storage when the page has no box), selects, shows in the
  thread (the conversation scrolls to the first message naming the path, an
  upload or the tool call that wrote it, through the same channel), downloads (one file by its address, several as `…/files/zip`), copies
  the files (**Copy**) or their paths, pastes (**Paste**, on a folder's menu while something is copied), renames and deletes
  (a confirm dialog), uploads and makes folders, and on images and clips names them with
  **Auto-name** (`AutoNameDrawer`, also in Project settings → Files: one
  `…/files/auto-name` ask per file, three in flight at once, shown as each answers, renamed with
  `…/files/rename` only on Rename; a name a person chose shows **Kept** until **Overwrite existing names**, unticked each time the
  drawer opens, asks again with `all`; only closing the drawer stops the asks, never a render of the page around it);
  dropping files on the panel uploads them to the folder last opened. On the Files, Images and Videos tabs the keys
  act while the panel was the last thing pressed or focused, never in a text field and never while a menu, dialog or
  the viewer is up: **Ctrl or Cmd+C** copies the selection (kept in the page for any of the user's panels; on the
  system clipboard as its paths, or as the image itself, made PNG, when it is one image), **Ctrl or Cmd+V** pastes
  into the folder last opened (on Images and Videos a same-thread copy beside its original instead; within the thread `…/files/copy`; from another of the user's threads each file is read
  and uploaded, folders refused, and never from a private thread into a general one nor from a local-only thread into one that isn't; a screenshot or files copied
  outside Lyrica upload as a drop does), and **Delete** or **Backspace** opens the selection's delete confirm. After a
  change the folders it touched are reloaded. A rename rewrites the stored
  messages that named the file (docs/workspace.md, "Renaming keeps links"),
  and each open thread's stream then sends `renamed`, on which `useThread`
  (`src/stream.ts`) loads again every message it shows, older pages too, so
  chips and images follow the new name. An editable row has **Rename** and
  **Delete** icon buttons after its size (`.frow-acts`,
  shown on hover or focus-within, always where nothing can hover): Rename
  edits the name in place (`InlineRename`), Delete opens the menu straight
  at its confirm (`MenuAt.sub`). The tree follows the thread: the shell
  counts each open thread's finished tool calls and turns
  (`ShellContext.activity`, from the stream's `tool_end` and `turn_end`),
  and the panel reloads every folder it has listed when that count moves,
  and again when the window regains focus (the page on its own, below
  1180 px, has no stream and relies on focus). The grid shows each image's
  thumbnail (`…/files/thumb`, docs/daemon.md "Files"), or the image itself
  where the server makes none.
  The image tool also supplies `ImagePart` path/model/tier metadata on
  messages and `tool_end.image`, and an owner-only `…/file?path=` route.
  Messages render that part inline as described below.
- **The file viewer** (`Viewer.tsx`, docs/ux.md §6): a modal dialog almost
  the window's size (the whole screen on a phone) holding the file large and,
  from 1180 px up, the thread whose library it is beside it (a `Thread`
  inside a `PanelFrame`, so its header carries Open as a page, then the
  viewer's Close at the far right, taken from the file's header while the
  thread shows beside it; below 1180 px Close panel in its place, which goes
  back to the file). That thread is
  the one that wrote the file (the entry's `madeBy`) when it is recorded and
  still in the list; otherwise the Files panel's own thread for a file in its
  thread folder, and the project chat for a file in Project settings → Files. A file in a grant has none and shows on its own. Below
  1180 px the **Thread** toggle (a labelled button, pressed while the thread
  shows) switches between the two; from 1180 px up it shows or hides the
  thread. The header names the file (mono), its facts
  (kind, size, time; an image or clip adds its own pixels and format there, a
  clip its length too, read from the file itself once the browser has it and
  absent while any is unknown), **Preview | Source** for HTML, SVG and Markdown, then
  **Actual size** for an image or clip larger than its room (`useFit` and
  `ActualSize` in `paths.tsx`, shared with the Lightbox: a ResizeObserver
  compares the shown size to the picture's own; pictures sit in a flex box
  with auto margins, so they fit both ways and, at Actual size, scroll from
  their edge), **Download** and **Copy** as icon buttons (`CopyIconButton`,
  reading Copied for 2 s: **Copy**, the text itself, once the pane has read
  the file as text; **Copy path** for anything else), and the library's ⋯
  where it has one.
  What it shows depends on the name: HTML in an `iframe` of
  `…/files/view` with `sandbox="allow-scripts allow-popups"`, its console
  messages (posted by the route's bridge, taken only from that frame's
  window, at most 200, shown as text) in a **Console** section under it;
  with the thread's internet off (its settings' `network.internet`) the
  route runs nothing, and a muted line above the page says "Scripts don't
  run here: this thread's internet is off.";
  SVG as an `img` of `…/files/view`; a PDF in an `iframe` of
  `…/files/view` (the browser's own viewer); images, audio and video from
  `…/files/content` in their own elements; Markdown rendered by `Prose`
  (raw HTML skipped); other names by the type `…/files/content` answers,
  text up to 512 KB as text and anything else with Download. An image or
  SVG opened among others (the caller's `list`: the Files panel's folder,
  its search hits or its Images grid, as filtered; Project settings' folder
  shown or its Images grid) steps through the images and SVGs of that list
  with **Previous image** and **Next image**, round 44 px buttons on its
  sides, and with Left and Right, heard on the document so they work with
  nothing focused (a Safari click focuses no button), except in a field, a
  menu, a drawer or the thread beside. It stops at the ends, where that button is disabled, and the
  facts read "Image 2 of 4". Escape closes
  a menu or drawer inside first, then the viewer, then the expanded Files it was opened
  from; any navigation closes them all.
- **Artifacts** (`Artifacts.tsx`, docs/ux.md §6, DESIGN.md "Artifacts"):
  an `artifact` part of the agent's message draws as `ArtifactCard`; the live
  stream's `tool_end.artifact` adds the same part. `openArtifact({ pool, id,
  version? })` dispatches a window event that `ArtifactHost`, mounted once
  in the shell, answers with `ArtifactViewer`: the file viewer given a
  `from` (`ViewerSource`: the artifact's `…/content` and `…/view` addresses
  for the picked version, its thread's settings address for the internet
  line, and its own heading, Version select and ⋯ menu), so the sandboxed
  frame, console, Preview | Source and the thread beside are the viewer's
  own. A React artifact shows its built page as HTML and its component as Source;
  its source is `sealed`, so with the thread's internet off the page still
  runs and the muted line reads "It can't load or send anything: this
  thread's internet is off." The Files panel's
  **Artifacts** tab (`ArtifactsTab`, in `Files.tsx`'s tabs) lists
  `GET …/artifacts/<pool>?thread=` and imports files into the thread by
  posting each one's bytes (`importArtifacts`, which a drop on the panel
  calls too); it reloads when the thread finishes a tool call and, through
  a second window event, on a change made in the viewer.
- **The changes view** (`Changes.tsx`): the same kind of dialog for a
  thread's branch, described under Chat ("Changes").
- **Project settings page** (`…/p/<pool>/<project>/project`, `/threads`,
  `/access`, `/code` or `/files`; the old `/general` and `/memory` open
  Project), sections at the left, each a form of rows (a label at the left,
  its control at the right, stacked when the card is narrow) with its own
  Save, which stays in view at the card's foot. The header holds **Pause**
  (**Resume** while paused, with a Paused word in the facts line), which
  patches `paused` at once. Under the sections a **Chat settings** link
  opens the project chat with its drawer showing
  (`…/t/<pool>/<thread>/settings`), for its own models, network and
  local-only; the chat's model and Mode are not on this page.
  **Project**: Instructions kept on the project page (5,000
  characters, counted under the box) with a link to that page in the memory
  browser and the **Ask first** switch (`askFirstInstructions`: the agent's
  `threads instructions` then fills the box as a draft). A change or draft that comes while the
  box holds unsaved text leaves it alone and is named in a line under it. Save sends
  only the fields that changed, and a drafted field as edited. There is no
  Goal box. **Threads**:
  **Check on threads** (one switch for `watchThreads` and
  `checkInOnThreads`: on only when both are, and a change sets both; under it "Last check
  failed <time>: <reason>" while `watchFailed` is there),
  **Thread starts** (`threadsStarts`, a typed number wide enough for its placeholder, with "of 32" beside it,
  clamped on leaving the box; empty shows `Default (<startsDefault>)`), then
  **New threads**: Model, Thinking, LoRAs and Fallback the project's
  threads start with.
  LoRAs is `LoraStrengths` for the project chat's model's adapters, shown
  only while that model has some and Model is unchanged; changing Model
  sends `threadsLoras: null`. Each
  select's empty choice is **Default**, with the project chat's own value
  in brackets. A Model pick seeds Conversation in new project threads
  (including routines' new threads); its tooltip is "Conversation model for new
  threads. Default keeps the inherited model." Save patches what changed of `threadsModel`,
  `threadsThinking`, `threadsLoras`, `threadsFallback`,
  the two watching fields and `threadsStarts`. **Access**: **Folders**, **Machines**,
  **Repositories** and **MCP servers**, the drawer's own controls; Save
  patches the chat's settings (`grants`, `machines`, `repositories`,
  `mcpServers`) and `lyricad`'s reason shows when it refuses. Every thread
  the project starts gets these or fewer, and one taken off here leaves
  the project's running threads at once. **Code**: **Install** (`setup`,
  one mono command, empty meaning the lockfile's), **Checks** (a mono
  command field per check, Remove, and **Add check**, at most 8; empty
  reads "No checks: <name> runs what the repository asks.") and **Command
  rules** (a mono prefix field per rule, an Allow | Ask | Forbid segment,
  Remove, and **Add rule**; empty reads "No rules: commands ask as the
  mode says."). Empty rows are dropped on Save; a multi-line or over-long
  command and duplicate prefixes (spaces collapsed) fail validation and
  disable Save. **Files**
  (`ProjectFiles.tsx`): the project folder (the project chat's `/workspace`)
  through the Files panel's routes on the project chat, one folder at a time
  with crumbs, Files | Images | Videos, Upload… (to the folder shown, or by dropping
  files on the section), New folder, and per row Open (a folder in the list,
  a file in the file viewer with the project chat beside it) and a ⋯: Download, Copy path, Rename… in place, Move
  to… (a drawer listing up to 500 folders, found folder by folder; `rename`
  moves) and Delete… with its dialog. Images is the panel's grid with its
  filter, a tile opening the image in the file viewer; Videos is the same for clips. It reloads when any thread finishes a tool call or a turn, and on
  focus.
- **Thread settings drawer:** Models has the preset, **Conversation** (the
  `chat` task, as `ModelBadge`; it, the badge's picker and `/model` save it
  through `taskModels`), **Thinking**
  (`thinking`, Default while `thinkingSet` is false), **LoRAs** (only while
  the chat model has adapters: one typed strength "of 2" per adapter, its
  placeholder the model's own strength, clamped to 0 to 2 and saved as
  `loras` on leaving the box; empty follows the model; a muted line says
  chats with other strengths take turns while a value differs; a change of
  model drops them), Fallback, then the
  independent disclosures **Helpers** (subagents, Titles, and **Watching threads** only in
  a project chat) and **Images and speech** (**Fast images**, **Quality images**, **Image edits**, **Image translation** and
  **Image upscaling**, offering the models that do each, recipes by name;
  **Videos**, offering host recipes that make any kind of clip;
  Dictation, Read aloud). Both groups start folded, showing a task
  count or **Model unavailable** if a task reports a problem. Folding keeps
  the controls mounted. Each option says cloud or local first, and each
  model select's label shows `TaskModel.fallbacks` as "+N fallbacks" or "no
  fallback". The count and any error describe the field. Its accessible
  name stays the task name. A problem shows in red only for the thread's own
  model, a choice made in the thread, or a refusal, never for an optional
  task nobody set. **Privacy and network** has Local-only (disabled in a private thread, and in a child
  thread or a project's thread, which follows the thread that started it),
  the internet, Uploads (disabled
  while Internet is off), Mullvad (disabled while Internet is off, or while
  no administrator has set Mullvad up and it is off: `Me.mullvad`), Page
  reader and Local services (localhost) switches (each
  following the user's default until changed), and allowed hosts.
  **Restore defaults** appears beside Close when the thread has overrides.
  **Restore preset** clears all task picks together in one settings patch,
  including picks in collapsed groups. It keeps the selected preset.
  Fallback and each network override, including Allowed hosts, have separate
  entries in the same menu. Each clears only that override. Subagents
  inherit their settings and have no restore menu.
  Under **Access**, four independent disclosures show the number granted
  or **None** (**Sandbox only** for Machines). They hold **Folders** from
  the allowed paths (read-only or
  read-write), **Machines** (the sandbox, always, then each granted machine
  in mono with its limit and an ✕ to take it off, a machine that no longer
  exists included; **+** (Add machine) opens a search of the pool's other
  machines by name or address, Enter picks the first), **Repositories**
  (each `owner/name` in mono with its account muted and an ✕; **+** (Add
  repository) opens a search, "Search, or paste a URL", of what each Git
  account of the thread's pool can see, grouped by account, a pasted URL
  under each account on its host, with a **Git accounts** link at its
  foot; a change applies at once), **MCP servers** (each name in mono, its host muted, with
  an ✕; **+ Add server** opens a search of the pool's other servers, "No
  general MCP server yet" when there's none, with an **MCP servers** link at
  its foot; a change applies at once), the mode, the
  Web search and Images switches, "Do not log thread in memory", and **Hide thread** under Thread (Unhide thread while hidden; renaming is in the title or thread menu; deleting is the thread menu's Delete…). `lyricad` validates every
  change and its reason is shown. There is no Code mode switch: a thread
  with a repository gets the coding context by itself. The `chat` task is
  named **Conversation** everywhere (`TASK_LABELS`, `TASK_WORD`), Models →
  Tasks included, which has no Coding row.
- **Subagents live inline**, not in the sidebar: see the `delegate` card
  under Chat. Opening a subagent's thread by link shows the same thing as
  its card: a link to its parent, its transcript and a message box, never
  the composer or settings.
- **Subagents drawer** (`src/Subagents.tsx`): once a thread has delegated,
  its header shows **Subagents** with the count after Files. It opens a
  drawer (one drawer at a time: it and Thread settings close each other)
  from `GET …/subagents`, reloaded as a run starts, works or ends: a facts
  line ("3 subagents · 1 working · 38k tokens"), then a row per run, those
  working or asking first and otherwise newest first. A row is the link to
  the subagent's thread (beside, from 1180 px up) and closes the drawer: its role
  and title ("Coder – Fix the pool scripts", from the run's `title`), its state as a dot and a word (Working,
  Asking, Done, Failed, Stopped, Interrupted), its task on one line (unless the title is only its start) when
  its `delegate` card is loaded (`delegateTasks` in `src/Messages.tsx`),
  then the model's short name, start time and tokens in mono.
- **Memory** (`src/Memory.tsx`, `src/MemoryProjects.tsx`, `src/memory.ts`).
  **General** and **Private** cover the selected pool outside projects.
  The header shows counts (`GET memory?pool=&project=`) and the memory
  actions menu offers Export… and Import….
  **Projects** (`#/u/<user>/memory/projects`) lists the visible projects
  from `GET memory/projects`. The first result opens beside the list
  on desktop. On a phone the reader replaces the list. Choosing a project
  opens `#/u/<user>/memory/<pool>?project=<id>`, its main page and
  links to its other pages. Saving the first edit on an empty project
  uses `POST memory/:pool/pages` with its main page slug. Page and line
  addresses still determine their own scope.
  Search projects filters metadata immediately and requests word matches
  in lines after 250 ms. The magnifying glass opens the search for an
  individual project. Both it and the pool browser call `GET memory/find`
  after typing stops. The results group matching lines and threads and
  highlight the search words. A warning appears when only word search
  is available.
  General and Private also have a Pages / WAKE / Journal control. Journal
  previews one entry and links to the full history. Pages offers Last
  changed and Title sorting and groups the list under Always read and
  Pages (`MemoryHit.always`).
  Page details include the character count against `caps.page` or
  `caps.about`. Project pages show these details in Edit.
  Each `LineRow` shows text with citations as titles and hover previews
  (`linkCitations`, words from `MemoryDetail.links`, mention tokens
  rendered by `readableLinks`), source marks that open the thread at the
  message (the `JUMP_KEY` jump), “yours” (in the Line actions menu as
  “Written by you” on project pages), History <n> (`revisions`) opening
  the line's versions with `wordDiff` and Restore, and the Line actions ⋯.
  Edit and Add line share `LineBox` (count against `caps.line`, the
  store's refusal shown under it). A line address opens its page focused
  on it. WAKE and a journal entry are text with Edit and a History preview;
  `…/history/memory/<pool>/<id>` lists all versions. The list, counts and
  open page read again after their own changes and on
  `ShellContext.changed`, so a page deleted here, in another tab or by the
  agent leaves the list at once; an open one reads "Deleted.". Export
  is a download of `GET memory/export/lyrica`, a Lyrica file of pages
  only, kept nowhere by the browser; Import (`ImportMemory` in
  `src/Transfer.tsx`, also opened by the thread list's Import… for a file
  whose header has `kind: "memory"`) reads the file's first line for its
  facts and sends the file as it is.
  `…/t/<pool>/<thread>/panel/memory/<pool>/<id>` is the same page in the
  panel beside a conversation. The thread's **Recalled** and **Remembered**
  markers (`src/Messages.tsx`) read their IDs through
  `GET memory/:pool/marked`; Undo deletes the line. Nothing of a memory's
  text is kept in the browser's storage.
- **Sleep** (`src/Sleep.tsx`; [sleep.md](sleep.md) "Sleep in the UI";
  docs/ux.md §6 "Sleep runs and items"): `#/u/<user>/sleep`, from the
  sidebar's Sleep link, whose badge counts new sleep items (`GET …/sleep`,
  reread on user-stream events, on focus and after each action; while the page is open
  `GET …/sleep/events` reloads it as a run is asked for, starts, changes phase or ends;
  sleep never opens a thread). Items first,
  newest first, with **Start a chat** (`POST …/items/<id>/chat`, then the
  new thread) and **Dismiss** (`DELETE`). Then **History**, with **Show all**
  right-aligned beside the eyebrow, has a card per shown pool (`.sleep-pool`)
  holding that pool's newest run, read at once for its summary line, or
  "No sleep yet."; under it the pool's foot: **Sleep now**
  (`POST …/sleep/<pool>`, greyed while that pool sleeps), a **Fallback**
  checkbox saved at once and the schedule ("Nightly at 04:00" or "Only when
  you ask") with **Change…**, a dialog ("<Pool> sleep") with a **Schedule**
  select (Nightly, Only on request) and, when nightly, a **Time** field, saved
  by its **Save** (`PATCH …/sleep/<pool>`). `…/history/sleep` lists all runs newest first and reads a run
  when its row opens
  (`GET …/runs/<id>`). A row shows Pages, Questions,
  Thoughts, the Dream and the WAKE, each linking to the Memory page at that
  memory (`…/memory/<pool>/<id>`; a `t:` or `e:` source links to its thread);
  a skipped run is one line and does not open, unless its renamed-files step
  respelled memories first (it began before it ended; docs/sleep.md step 0),
  when it opens to them. The newest run of a pool ends with **Undo this night…** when its
  detail has `undo`: greyed (`aria-disabled`) with `blocked` as its tooltip
  and in the box a tap shows (`Greyed`),
  otherwise a dialog ("Undo this night?") whose **Undo** posts
  `…/runs/<id>/undo`; the row then reads "Undone" from the detail it returns.
  Between the items and History, **Focus** has a form per shown pool (the
  pool word after it when both show): a text field of at most 300 characters,
  **Save** (`PUT …/sleep/<pool>/focus`) and, while a line is set, **Clear**.
  A **Sleep now** answered with `confirm` becomes a dialog whose
  **Sleep now** resends with `confirm: true`; a 409 is shown as a toast in
  `lyricad`'s words. Text arrives in stored form and is shown with the users of
  the runs already read; an unknown mention reads "someone". The old
  `…/settings/sleep` address opens this page. A pool hidden in
  the Sort menu is left out: its items, runs and card, with the
  same "<Pool> is hidden. Turn on <Pool> in the Sort menu to see it." line as
  Memory, and the sidebar badge counts only the pools shown.
- **Models** (`src/Models.tsx`, its frame and what the tabs share in
  `src/ModelsFrame.tsx`; [models.md](models.md); docs/ux.md §6
  "Models, hosts, downloads, clean-up"): `#/u/<user>/models[/<tab>]`, from
  **Models** in the sidebar's user menu, whose badge (also on the user
  button) counts Clean up's items
  (`GET …/models/cleanup`, reread with `…/models/page` in the shell's tick,
  every 30 s and on focus). Tabs down the left (a scrolling row
  on a phone): **Overview**, **Tasks**, **Text models**, **Image models**,
  **Hosts and endpoints**, **Downloads**, **Clean up** and **Recent calls**.
  The shell reads `GET …/models/page` app-wide (on load, every
  30 s, 10 s while a host updates or moves its models folder, and on focus) so the sidebar's status panel shows everywhere; Models
  and Home read it from the shell rather than fetching their own. It probes
  each endpoint (3 s each, one seen down in the last 30 s not asked again, unless it is a host that is updating). Overview: a banner for a paused host or a stale
  endpoint; tiles Endpoints (n of m up, then a dot and "All reachable" or
  the first one down, "+N" for more), Backend (the first `chat` model of
  the General and Private columns, following their presets and Same as,
  each with its pool and preset beneath; links to Tasks) and Clean up (the count, the tile's
  tooltip "To decide" or "Nothing to clean up"); then the hosts and
  endpoints summary (a host with its combined VRAM bar, Pause or Resume,
  and Dashboard as a link; a plain endpoint with its model count) and the ten newest visible
  calls under **History**, with **Show all** beside the eyebrow. Hosts and endpoints: **Add endpoint** (a drawer: Name, Kind, Base
  URL, API key, Shared for administrators; a plain-HTTP warning for a local URL off
  loopback and the tailnet. Kind also offers ChatGPT plan, with **Sign in with
  ChatGPT**, which opens OpenAI's page in a new tab, then **Redirect URL**
  and **Finish** in place of the URL and key; Codex plan, the same with **Sign
  in with Codex** (its Redirect URL starts `http://localhost:1455`); Grok plan, with **Sign in with Grok**, which opens
  xAI's page, then its **Code** and **Finish**; and Claude plan (suggested name Claude), with **Sign in with
  Claude**, which starts Claude Code's own sign-in on the server (`POST …/plans/sign-in`) and opens
  Anthropic's page, then **Sign-in page** (the link), **Code** (pasted from that page) and **Finish** in the drawer's foot,
  with **Waiting for Claude Code** until it confirms. A refused code (400) shows Claude Code's own line
  under Code, keeps the code disabled and starts again from Sign in with Claude; a sign-in left 10
  minutes (or a 404) shows "Sign-in ended. Start again."; a locked home workspace (409) shows
  "The home workspace is not mounted."; where `GET …/plans/claude` says Claude Code isn't installed,
  **Not installed** stands in for the button. Closing the drawer cancels
  the sign-in) and **Add model host** (the one primary; a page
  at `…/models/hosts/add-host`: Name, Addresses, Pairing code, Shared,
  **Pair**, then the fingerprint in mono, and for a host whose engines are still
  to be chosen, the **Engines** step (`EnginePicker`); with `?host=<id>`, **Pair again…**
  for that host: "Pair <host> again", only the Pairing code, `POST …/pair`). A
  host card: name (its ID as the tooltip), state (Online, Paused, Pausing,
  Restarting, Unreachable with the duration, Moving, Updating, Unpaired
  when the host has revoked this server, or List not read in place of
  Online when its model list couldn't be read again after a change, the
  error in its tooltip, from `EndpointInfo.listError`), an "update available" pill while
  it runs a different commit from the daemon, then Pause or Resume
  (administrators on a shared host; disabled with "Nothing is loaded"), or
  **Pair again…** in its place while Unpaired, **Edit** and the ⋯ (Update
  while an update is available, `POST …/update`; Read its models; Pair
  again…; the endpoint actions). One facts line: the first address and "+n",
  "version" and the version, for its managers "models folder", its path and
  free space, shared or only you, "API access" and the served model's
  short name while the host's `status.apiAccess` is set, "N models" opening its model list (a
  search box above it past twelve models; for its managers an **Enabled**
  checkbox per model, `PATCH …/endpoints/:id/models` with that one
  `offeringId`, an unticked model muted there and seen nowhere else, others
  seeing an "off" pill; above the models, for its managers while two or
  more are shown, an **All** checkbox (**All matches** during a search,
  indeterminate while mixed, "<n> of <m> enabled" beside it) sending the
  same `PATCH` with no `offeringIds`, or with the matches that change; a
  speaking model's **Settings** there, and for its managers a missing or
  gone model's **Remove**, `DELETE …/offerings/:id` after a confirm dialog), for its
  managers "N engines" opening the **Engines** drawer (`Engines.tsx`,
  `POST …/engines` after a confirm dialog, from `status.engineChoice`; the
  card says what is being installed while the host serves on, and why a
  change failed) and **Dashboard** (a link, `GET
  …/dashboard`, a new tab). **Edit** opens the host's drawer: Name (`PATCH
  …/endpoints/:id`), Addresses (`PUT …/addresses`) and Models folder (`POST
  …/models-folder` after a confirm dialog, enabled only when the host's
  updater can move it) and, on a host that reports `systemRam`, **System
  RAM** (GB "of <most>", empty is off, clamped; `PUT /host/v1/memory`
  through …/manage), one Save. The state Updating while
  it updates, with Pause disabled, a warn line after a failed update, per GPU its card and PCI ID (`10de:1df4`), used/total in mono,
  a bar of pinned, loaded-on-demand and vLLM-share segments, the loaded
  models and the queue when nonzero; `CpuBlock`, on a host that reports
  `machine`: "CPU · <name>" and "<c> cores · <t> threads · <n> GB RAM",
  no bar; then, while the host has an
  allowance, `RamBlock`: System RAM, used/allowance in mono, a bar of
  in-system-RAM segments, each spilled model with its GB, and a foot
  "llama.cpp · Edit" (the legend gains In system
  RAM). A plain endpoint row: name, kind,
  ChatGPT plan, Codex plan, Grok plan, Claude plan, Claude Console or API key, and cloud Text, Vision and Image
  pills (only when a marked image model has a callable provider and the
  required key). Capability pills wrap under the name on a phone. Facts:
  a plan's kind, only you and explicit account label in mono if supplied,
  hiding its placeholder URL; a keyed endpoint's URL, masked key suffix in
  mono, shared or only you and ID. Short keys show the mask alone. Local rows
  keep unencrypted and stale pills. State (List not read in place of Up,
  as on a host card, while `listError` is set), "N models", **Edit** (the same
  drawer; API key "leave blank to keep",
  Remove key; a plan's drawer has Name only, under its facts line, and a Claude plan's adds the
  **Plain prompt** switch, saved with Name as `plainPrompt`). Add endpoint suggests ChatGPT
  for that plan and OpenAI for api.openai.com without replacing a name the
  user typed. Kind **Claude Console** suggests `Claude-Console`, takes a
  workspace API key instead of OpenAI-compatible URL or Local and Cloud, and keeps the
  drawer open with the server's refusal if discovery fails. Edit has Name
  and the existing key controls, without OpenAI-compatible URL. Names preserve capitals. A plan whose sign-in lapsed
  reads **Signed out**; a Claude plan on a server without Claude Code reads **Not installed** (amber). Each row's ⋯: Clear limit (a limited plan), Sign out (a signed-in plan; confirmed in the row,
  `POST …/endpoints/:id/sign-out`, and a refusal shows under the confirm) or Sign in again (a signed-out plan), Read its models, Add a model by hand,
  Remove missing models… (while a model is missing or gone; one confirm,
  then `DELETE …/offerings/:id` for each), Pair
  again… (hosts), Reset IDs…, Merge duplicate host… (Merge duplicate… on other endpoints; same kind and sharing), Remove,
  the last three confirmed by a dialog. Clean up: a row per item with a
  stale, gone or empty pill, "Unreachable for N days." / "Missing for N
  days." / "No members left.", where it is used (a project's New threads
  model as "the new threads of <project>") or "Nothing uses it.",
  **Replace with <model · endpoint>** when the server suggests one and
  **Remove**; the notice lines (models replaced or removed, a project's
  New threads model that is switched off) as a dashed note with Dismiss. The
  thresholds are the pills' tooltips (stale: unreachable 14 days or more;
  gone: missing 30 days or more), and Replace with… carries the redirect
  sentence as its tooltip. Recent calls opens **Call history**, using shared search and numbered paging, and has a **Project** select in its
  header: **All projects**, then title-sorted projects grouped General and
  Private, hidden pools omitted. Its hash address retains `?project=&pool=&q=&page=`
  and `GET …/models/calls/history` applies both filters. The project list comes from
  `threads?all=1`, with display visibility applied here, so the sidebar
  project filter does not remove choices. Recent calls: Time (mono), Thread (a link; private
  kind mark; "a forgotten thread" when gone), Task, Answered by ("model ·
  endpoint"), Note (the fallback or note, warn text); hidden pools left
  out; the table stacks on a phone. Tasks (`GET …/presets`) has two columns, **Private threads** and
  **General threads**, with a **Preset** menu in each head, and the
  header's **Free models only** switch (`PresetsChange.freeOnly`). Local is private;
  Cloud is general; named presets follow their scope. The menu holds Search
  presets, the available presets with Edit beside user presets, Save to and
  Save as preset… while Custom, then New preset…. Picking a preset sends
  `PUT …/columns/:column`; editing a task copies its lists to Custom without
  changing the preset. Preset creation and renaming use the drawer, and
  Delete preset… confirms in a dialog.
  Rows group Conversation, Memory, Sleep, Images and Speech. A cell shows
  the first model's state, +N fallbacks or no fallback, or = Conversation for a
  shared task. General Dictation with no list shows the Private column's
  model and "= Private". The drawer names the
  column and preset, with **Its own list** or **Same as**, **Task to share
  with**, ordered models with Move up, Move down and Remove, and **Add…**.
  A row also drags to a new place (`useReorder` in `src/ui.tsx`, pointer
  events: a mouse or pen from anywhere but a control, a finger after a
  250 ms hold so a swipe still scrolls); the others slide aside, and the drop
  saves the whole order as the arrows do.
  General lists mark where fallback crosses local/cloud; Private offers
  local models only. Changes send `PUT …/columns/:column/:task` at once.
  The model picker, Tasks entries, Text models copies and Image models show
  a muted endpoint name after each model, truncating the endpoint first.
  `ModelLabel.tsx` shares that display. A model shows by `shortModel`: a
  local model's ID is often its file's path, so the file's name without its
  folders, extension or shard suffix, dashes as spaces, then its
  quantisation ("Qwen3.8 27B · UD-Q4_K_M"), with the whole ID as the
  tooltip; `shortLabel` does the same for a `[shared.]<endpoint>/<model>`
  label and adds the endpoint. The thread header's chip, a reply's header
  line, the Backend card, the Tokens popover, Clean up, an endpoint's model
  list, Text models copies and the thread drawer's selects (the select's
  tooltip holds the chosen model's whole ID) all use it.
  `…/settings/profiles` remains a redirect to Tasks.
  Text models (`src/TextModels.tsx`, its pure parts in `src/library.ts`)
  reads the whole library (`GET …/library/text`, 200 a request) and filters
  in the page, so the facts line ("<n> models · <c> copies on <e> endpoints
  · <s> starred"), the search (name, raw name or label) and the
  chips (Any endpoint or one; Local, Cloud, Vision, Starred) see every
  model; 40 rows at a time with Show more. A row: **Star** or
  **Unstar** (`PUT …/star` on every copy), the name, a gone pill when
  needed and "<kind> · <n> copies · <endpoints>". Expand a row to see
  its copies and any link to a base model or fine-tune. A Copy cell: raw model name with its endpoint muted
  after it, kind and status pills,
  "downloaded by Lyrica" or "shared folder", tok/s, the price and retirement
  day where the endpoint says (`Price` and `Retires` in src/ModelsFrame.tsx;
  the picker's facts line shows them too) and **Settings**; Context and Vision
  cells tinted where the copies differ. The copy’s ⋯ menu offers
  **Rename…** (`PUT …/display-name`, clear to restore the original),
  **Not this model** (`PUT
  …/separate`; the new row reads "Separated from <name> · Undo", the name
  known for the visit, else "Separated") and, on a model host, **Delete from host…**, for any copy, downloaded or not (a dialog
  from a first `delete-copy` without confirm, which also lists the host's
  files for the model (`files`): the one file, or the count and paths, and
  what they free; a sentence when Lyrica didn't download them,
  unloaded first when loaded, the lists that skip it, a shared host's
  sentence; a file the host kept goes to a toast). After confirmation
  the dialog becomes **Deleting <name> from <host>** with the spinner line
  **Removing files** and **Close** (`DeletingDialog`, the thread delete's
  look); Close only hides it, the delete going on until the host
  answers; recipes and translation do the same. The page refreshes the endpoint and Clean up lists when deletion
  ends. Under the table: the
  lineage line. A copy's
    **Settings** opens a drawer: **Sampling** (`GET|PUT …/settings`; **Yours**
  | **Everyone's** for an administrator on a shared endpoint, read from
  `shared`, so a value of their own doesn't hide it; a row per key
  with its source word; an empty field's placeholder is what applies instead:
  the shared value ("shared"), else the model's own (`defaults`, "model's"),
  else for Maximum reply length the cap; a dropped key
  disabled with "not sent", Maximum reply length "of <cap> tokens" (`replyCap`
  of the context in effect, the endpoint's kind and the offering's `maxOutput`; clamped on leaving the
  field and on save, and a saved value above it shown clamped), Reset; on a
  plain endpoint **Context window**, its placeholder the window planned by,
  marked "loaded" (LM Studio) or "unknown" when nothing says (no
  placeholder then),
  `PATCH …/offerings/:id`) and, on a model host, **Serving** (`GET|PUT
  …/serving`, Maya or Strata when `engine` names it, otherwise llama.cpp for
  `.gguf` and vLLM for folders): Placement (Auto or Choose GPUs, Split ratio or Parallelism,
  Memory share, Pinned through the host's pin route (ticked and fixed, with
  "API access serves this model." under it, while the host's
  `status.apiAccess.model` is this model), the KV cache estimate,
  and "<n> GB stays in system RAM, so it runs slower." from `ramBytes`),
  Memory (Context length "of <max>", Stretch, Original context, KV cache,
  **System RAM** (a checkbox and "up to <GB> of <allowance> GB", the
  setting `systemRam` in bytes, shown while the host has an allowance or
  the model has a limit), **Embedding table** (Disk, RAM or GPU, the setting
  `layerTable`, shown when the host reports `layerTableBytes`, RAM only with
  an allowance; the system RAM estimate leaves a table kept there out),
  Flash attention (on by default, required with Q8_0 or Q4_0),
  **Projector** (the setting `mmproj`, picked
  from the host's `projectors`), **LoRAs** (`LorasRow`: the setting `loras`,
  `[{ file, strength }]`, Add… picking from the host's `adapters` for the
  model's architecture, each Strength 0 to 2 clamped when the field is left,
  Remove, and "Missing on this host" for a saved file the host no longer
  lists), Vision, MTP (**DFlash** when the draft is one, vLLM models too); **Look up**, `POST …/lookup`,
  with a **Repository** popover on `need_repo`), **Missing files**
  (`MissingCompanions`: for a model with an `origin` that lacks a projector
  or draft file (MTP or DFlash), `GET …/hosts/:id/hub/files` for its repository, the missing
  companions with the one the host would pair first, and **Download**,
  `POST …/hosts/:id/downloads`; the drawer stays open with its edits),
  Throughput and Template (a custom
  file read in the browser). Maya models use the same **Context length**
  field as other engines. Clearing it restores automatic sizing on the
  next load (256K to 1M on the starters). Maya also offers Placement,
  Parallel (up to 8), Vision, MTP drafting or DSpark drafter
  and its last calibration when the host reports those features. Strata
  models show Placement, Context length, KV cache (Q4_1 in place of
  Q4_0), Projector, Vision and DFlash. The
  expanded copy has **Refusal ablation by default** when `ablate` is
  present. It writes only that user's offering settings. **Thread
  settings** can override it for one conversation. The foot: Cancel, **Save and reload** (`POST
  …/reload`) when the model is loaded and the serving draft changed, **Save
  anyway** after `above_recommended` (it repeats the refused save, reload
  included), and Save; a toast after. A speaking model's Settings opens its
  Voice drawer. The header's **Download model**, the tab's one primary,
  opens Download text model.
  Image models (`src/ImageModels.tsx`, its pure parts in `src/images.ts`)
  reads each model host's library (`GET …/hosts/:id/images`: recipes, and
  parts by role) and the plain endpoints' image models from the Models page.
  Cloud model rows and the Cloud group's collapsed **Other cloud models**
  (a keyed endpoint's other models) share `CloudImageControls.tsx`:
  **Generate** and **Edit** checkboxes, and Use for (Fast | Quality | Both)
  while Generate is on. Hosts and endpoints has no image switches; its
  Image pill links to Image models.
  Each change PATCHes the offering's capabilities and reloads the Models
  page; controls are disabled for a shared endpoint's non-administrator.
  A model switched off in its endpoint's list is in neither (`plainModels`
  and `moreCloud` in `src/images.ts`): the daemon has no model by that ID
  to change.
  These use ux §3's controls, §4's names and §6's model blocks.
  The facts line counts models, parts and hosts,
  then links "<n> to review" when a host the user manages proposed
  anything. **Models** | **Parts** and a search (name or file) filter in the
  page; for Models, **Role** in the header (All, Generate, Edit, Upscale) and
  **Where** (All, Local, Cloud), for Parts the architecture and type chips.
  Models groups every image model by architecture (the first copy's), then
  Other (local plain endpoints) and Cloud; each architecture's group ends
  with a collapsed "Parts for <architecture>" from every host's library.
  Recipes are a row per recipe name across the hosts, confirmed copies
  first; a name only proposed or ignored is left out. A row opens to a
  block per host (template and defaults, a row per part with precision, "downloaded by Lyrica" or "shared folder",
  the other recipes using it, its size and an underlined **Change** or
  **Remove** at the right, then **Add part**, a segmented **Use for**
  (**Fast** | **Quality** | **Both**, default Both), **Steps** for a
  confirmed recipe whose defaults have steps, and **Delete model…**).
  A ChatGPT plan's one row is ChatGPT Images, its kind's tooltip saying it
  runs on the plan's image tool. Part filenames and facts wrap
  within their column on a phone. Every change is a recipe action
  (`POST …/hosts/:id/recipes/:recipeId`, models.md "Image models"):
  **Use for** saves at once (`change { op: "useFor", useFor }`), disabled
  while saving or when the user cannot manage the host. **Steps** is a
  number "of 150", clamped to a whole number from 1 to 150 when left or on
  Enter, and saves `change { op: "defaults", defaults: { steps } }` when it
  changed; disabled likewise. When the host reports `editMegapixels` on an
  edit recipe, **Edit resolution limit** beside **CFG** saves the same way.
  It caps unmasked edits on that copy at 1 to 4 MP (default 4). Older
  hosts and fixed-size workflows omit it. The row's facts say
  "fast", "quality" or "fast and quality", combining the copies' tiers. This follows principles 1 and 8 and ux §3's segmented
  control, §4's names and §6's recipe block; no caption or new widget.
  **Negative prompt** opens above the settings for recipes that accept it.
  The value is read-only for proposals and viewers. Managers can replace it
  or choose Clear, then Save. Cancel restores the saved text.
  **Change** for a text encoder or VAE (`swap`, or Download another… to the
  download page), **Remove** for an added part or LoRA, **Use this recipe**
  (`confirm`), **Download the missing parts** (`download-parts`),
  **Ignore**, the **Add part** side drawer and the delete dialog.
  **Reset to starter settings…** (a confirmed recipe made from a starter,
  `recipe.starter`) asks in a `ConfirmDialog` and sends `change { op:
  "starterDefaults" }`. A LoRA's
  row has **Strength** (-4 to 4, "of 4", clamped when left), saved with
  `setLora` when it changed. **Add part**
  lists the host's files of the part's kind and architecture (for a LoRA,
  the recipe's `takesLoras` when the host lists it), with what
  uses each, and adds a VAE or text encoder to a checkpoint
  (`addPart`) or a LoRA with its strength (`addLora`), by default into a
  copy named "<name> + <LoRA>" (`copy` first) so the recipe stays as it is.
  Its Strength is a number from -4 to 4, clamped when the field is left.
  **Delete model…** (shown for every recipe on a host the user manages) works
  out from the parts' `usedBy` what goes (any part no other recipe uses,
  downloaded or not) and what stays
  (an ignored recipe keeps nothing, as on the host), names the lists that skip it from a first `delete-copy` without confirm on
  its offering (`recipe/<id>`), then sends `delete`; a file the host kept
  goes to a toast. A recipe copied from another links to it. Parts lists
  every file of the chosen type (or Unused files) with its host, facts and
  the recipes using it, each a link to its row or to To review. **To
  review** (`…/models/images/review`) lists the proposals on hosts the user
  manages, by host, 50 at a time, with Use, Download parts and a ⋯ (Select,
  Details, Ignore); it selects as Files does (`useSelection` and
  `useLongPress` in `src/ui.tsx`, which Files uses too), and the bar sends
  the action to each selected recipe in turn. **Download image model**
  (`…/models/images/download`) starts on **Starter recipes**: the host's
  starters (`GET …/starters`) as radios in a collapsed group per `family`,
  with a search box, a Does filter and chips (All, On this host, Added);
  a model's variants (`variantOf`) are one row with a Variant switch once
  picked. Each says what it does, its parts and the size left to download
  or "every part is on this host", "added" once the host made a recipe
  from it, and "not enough space" (disabled) past the host's free space. A
  foot that stays in view names the picked starter. One whose engine the host
  lacks (`missing`) says "needs ComfyUI engine", and the button is **Install
  engine and add…**: `EngineDialog` asks once, then the starter is installed
  and the engine requested (`addEngine` in `Engines.tsx`). Download text
  model's starters work the same way. A copy whose engine is missing, in Text models, a
  recipe's block and Translation, shows "needs <engine>" and **Install
  <engine>…** (`NeedsEngine`). **Add model** makes it (`POST
  …/starters/:id/install`), first asking in a dialog, "Download the missing
  parts?", which names each missing file and its size, when anything is
  missing; nothing downloads before Download there. It then opens Downloads,
  or Image models when nothing was missing. The Does filter's **Translate**
  holds the `translate` starters: Headless Koharu (family Translation),
  whose install downloads its pinned files and makes no recipe.
  **Translation** (`Translation` in `ImageModels.tsx`) comes after the
  architecture groups while Role is All or Translate (Translate shows it
  alone and open) and Where isn't Cloud: it
  reads each host's starters and, where any of Headless Koharu's parts is
  present, shows one row that opens to a block per host listing its parts
  (role, file, size, "Missing on this host"), **Download the missing
  parts** (the starter's install) and **Delete model…** (a
  `ConfirmDialog`, then `DELETE /host/v1/starters/headless-koharu` through
  the manage route, which deletes only the files the host downloaded).
  Once every part is present, the block's foot has **Style detection**
  (`KoharuStyles`), a checkbox that reads the host model's serving
  settings (`GET …/offerings/<id>/serving`, the host's offering with
  `translates`) and saves them whole with `styles` changed (`PUT`), at
  once; it is disabled for a user who can't manage the host.
  The Image translation pickers (Tasks' `translate` row in `Models.tsx`,
  the thread drawer's `fits` in `Settings.tsx`) list only offerings with
  `translates`; `isChatModel` and `isTextModel` (`ModelLabel.tsx`) leave
  them out of the text and vision lists. The page shares the text page's
  host field, lookup, token handling and link fields: a Hugging Face repository's files as
  checkboxes (`POST …/downloads` with `files`), a link, or **Scan now**,
  which asks the host to read its models folder (`POST …/manage` with
  `/host/v1/scan`) and shows what it proposed as To review's rows. Its
  Cancel goes back as the text page's does. A row on Image models has
  **Star** or **Unstar** at its left, as on Text models (`PUT …/star` on
  each copy's offering; `GET …/models/page` marks a starred offering
  `starred`), and starred rows come first in their group (`starredFirst`
  in `src/images.ts`).
  Downloads (`src/Downloads.tsx`, its wording in `src/downloads.ts`) lists
  the downloads of every host the user may manage (`GET
  …/hosts/:id/downloads?preview=1`; a shared host's need an administrator),
  active downloads and the 20 newest finished entries per host, read again 2 s
  after each answer while
  anything runs (a host that can't be read shows why and keeps its last
  list), and once more whenever a host's status changes what it runs, comes
  back or drops out; that count is the Downloads link's, which elsewhere in the
  area is the hosts' own `downloads.active`. A running download has its
  bar and **Cancel** (`DELETE …/downloads/:id`); with a size and two or more
  answers at rising bytes, `speeds` gives its smoothed speed and `secondsLeft`
  the time left from the bytes still missing at that speed, shown by `timeLeft`
  as "about <n> s left", "about <n> min left", "about <n> h left" or "about <n> days left" with the
  tooltip "Estimated from the current speed; it updates as the download
  progresses.", refreshed with each answer; no estimate appears before the
  second answer, without a size, while paused, when nothing remains or when
  the displayed speed is 0 MB/s (below 0.5 MB/s, which rounds to that). A
  finished one has its ending; **Clear finished**
  collects finished IDs in one walk over the pages, then deletes each once,
  past any that fails. **History** shows the 20
  newest finished downloads, with **Show all** beside its eyebrow while there
  are more, opening
  `…/models/downloads/history`: server-side search and numbered pages,
  retaining the existing ending. A host that doesn't answer is named above the
  list, and the others' downloads still show. The header has **Download text model** and
  **Download image model**. **Download text model**
  (`…/models/downloads/text`) looks the repository up on the chosen host
  (`GET …/hub/files`; owner/name or the page's link), offers each GGUF file
  (a split one as one choice) or, with no GGUF in it, the whole repository,
  names the big files the host refuses with its reason, and starts the
  download (`POST …/downloads`), then shows the queue. lyricad sends a hub
  only a saved token, so one typed for a gated repository is saved first
  and removed again after the start when Save token is off; if
  that removal fails, the download still counts as started and the token
  stays under Accounts. The page's Cancel goes back to the Models address
  it was opened from, else to Downloads. The chosen host stays chosen while
  a status check misses it (`useDownloadHost`), on the image page too, with
  the page's button disabled until it answers. Its **Upload**, and the image
  page's, starts each picked file's upload (`POST …/uploads`) and opens
  Downloads; `src/uploads.ts` sends the pieces (`PUT
  …/uploads/:id?offset=`, 32 MiB each) outside any page, so moving around
  the app doesn't stop them, three on their way at once (the next starts as
  one lands; the host writes each in its turn), each read from the file
  before it is sent so a read failure says so. After a failure it lets the
  others land, then retries five times in a row after a connection or host
  failure, re-reads where the host stands after a `409`, and asks the
  browser to warn before the tab closes while anything is being sent.
  Downloads marks an upload this tab isn't sending as Paused, with why it
  stopped when this tab knows, and doesn't poll for it alone; its Resume…
  asks for the file again and, if the name and size match, calls the same
  `upload`, which carries on from what arrived. Cancel stops the sending
  first. **Accounts** (`GET|PUT|DELETE …/hub-tokens`) shows per hub
  the token a download uses, the user's own before a shared one, as its
  last four characters; Remove is there only where the user may remove it
  (a shared token needs an administrator).
- **Notifications** (`src/Notifications.tsx`; docs/ux.md §6 "Anything
  waiting for the user"): a page of its own (`#/u/<user>/notifications`), one list from
  `GET …/notifications`. Chips filter by type (All with the count, Needs a
  decision, then the types that exist now); Sort offers Newest first,
  Oldest first, By type and By pool (the last two group the rows under eyebrows); Where
  narrows to a pool. Each row has its kind, pool and time, Open thread or
  Open where the item leads, and its actions as buttons (an action that
  answers with a thread goes there); acting on a row also reloads the sleep
  overview, since a From sleep row is the same item as on the From sleep card
  and the Sleep page. A **From sleep** row carries its item's whole text
  (`GET …/notifications` no longer shortens these titles) and shows three lines;
  **Show more** under the text opens the rest in place and reads **Show less**, so
  reading one needs no chat. The welcome card's rows do the same, since they are the
  same row. Checkboxes select rows for the bulk bar; a row's checkbox is named
  "Select <its first words>" (`firstWords(title, 80)` in `src/memory.ts`), so
  announcing it does not read out a whole sleep item before the listener can
  move on, and the row keeps its full text either way. The bulk bar has a
  button for each action every selected row shares, with the count
  (Add to Private 2, Decline 2), and none when they share none. Twenty rows at a time, with
  Show more. The welcome page shows the first four decisions in a card
  with All N.
- **Set up Lyrica** (`src/Setup.tsx`; docs/ux.md §6 "Setting up Lyrica"): while
  `GET /api/state` says `setup`, this page stands where the unlock page
  would. One card, steps as sections with eyebrows: Code and passphrase
  (the code from `lyrica admin setup-code`, the passphrase
  twice, **Start unlocked** when `State.credentials` allows it, else the
  reason), the agent's name, Administrator (login, password, name, pronouns);
  **Create** posts `/api/setup` and the page continues signed in as that
  administrator: Tailnet (the state, an Auth key with Hostname and Advanced →
  Control server, **Connect**, then a **Web access over the tailnet** switch
  applied on Continue; or Skip), Models (a Kind segment: Model host, paired with Name, Addresses and
  Pairing code through `POST …/hosts`, or a Local or Cloud endpoint with
  Name, OpenAI-compatible URL and API key; each shared, as a line with the
  threads its first chat model answers, then Continue or Add another; the
  first local chat model goes to the General and Private columns' Conversation
  task, a cloud one to General, and a later local one only to a column no
  line holds yet, its line reading Not in use otherwise; or Skip), Done (the addresses to open the web UI
  at with the fingerprint, the administrator's login, the tailnet, and a
  sentence when the daemon starts locked, or when the passphrase couldn't be saved), **Start a chat**. The current step's
  button is the one primary; a done step's turns secondary; the fields of a
  done step stay editable until Create. A wrong code says so at Create and
  counts on the unlock limiter; too many say to wait, longer after each
  wrong code, up to 15 minutes.
- **Settings** (`src/Panel.tsx`): a page with its sections listed at the
  left (a scrolling row on a phone): Profile (name, pronouns, **Time zone**,
  accent colour, monogram), Appearance (theme; the **Checklists** switch, which saves
  `Display.checklists` at once and reloads the thread list: off, the API
  sends no steps, so no card or header shows one; then Read aloud while
  agent writes under Speech), **Push** (`src/Push.tsx`: URL, optional masked Token,
  Include a link and Save; saved host/masked path and token presence only,
  with fresh credentials required to replace settings; Send a test shows Sent
  or receiver status and reason inline, refreshes the last failure, and Turn
  off clears the destination; the heading tooltip and hidden description
  explain what leaves the server), Unlock and lock (saved credentials, stay
  unlocked after logout, and `lyricad`'s warning when the two contradict),
  Password, Your personas (linking a separate persona needs both passwords),
  Persona suggestions (edit, send on to the administrators, or drop; one
  from Private reads "· Private" after its date and shows only where the
  display shows Private)
  (model presets moved to Models → Tasks and endpoints to Hosts and
  endpoints, so `…/settings/profiles` and `…/settings/endpoints` go there; each
  pool's sleep schedule and fallback are on the Sleep page's cards, so
  `…/settings/sleep` goes there), **Permissions** (New threads: the default
  mode and Allow bypass, saved at once; then the user's own Command rules,
  `src/CommandRules.tsx` as Project settings → Code uses it, with one Save),
  Network (network defaults per pool; Fallback's default is in Models →
  Tasks' header), and **Machines**
  (`src/Machines.tsx`, docs/ux.md section 6): a row per machine with its
  name, a facts line in mono (address, pool, "SSH · key" or "Proxmox API ·
  token", "up to Accept edits") and at most one state as a dot and a word
  (Online, Unreachable with the duration in mono, Key changed, Off
  network; none if never probed; a machine whose host key was never
  confirmed shows Key changed). The row, or **Edit** in its ⋯, opens a
  drawer: address (host and port; the account under it, read-only), folder,
  pool and **Mode limit** as the message box's three-item mode list, with
  one Save. The row's ⋯ has Edit, Replace key, **Use anyway** (only on a private
  machine that becomes inaccessible because it went Off network, its state
  `offNetwork`: the same dialog as Add machine's, then
  `confirm-off-network`, after which the row still says Off network and
  the item is gone) and Remove, Remove in a dialog with its one
  sentence. **Add machine** is a link to its own card in the section
  (`#/u/<user>/settings/machines/new`): a kind segment (SSH | Proxmox), then
  steps as sections with eyebrows. Name and address (name, address as the
  host and port, account, for SSH user and folder, pool; an address typed
  as `account@host` moves its account into User); leaving the address or
  pressing Enter asks `lyricad` for the SSH key and setup commands. An
  answer for fields changed since is dropped. Key, or Token for Proxmox (the commands in a code block that
  wraps its long lines, with **Copy** in its head, `SetupBlock`, and the
  token field; for the agent's own SSH account, under them, the optional **Sudo,
  exact commands** block, a box per command with **Add command** and each
  box checked as typed, `ExactSudo`, **Sudo, everything** and **Sudo, with
  password**, each with its own Copy, `SudoBlocks`). Test (**Test** probes again
  and says Logged in or the problem). Fingerprint (the host key or
  certificate fingerprint in mono, **Confirm**). The current step's button
  is the one primary; a done step's turns secondary; nothing is saved before
  Confirm. A private machine that resolves off network gets a dialog (**Add
  anyway** or Cancel) before Confirm saves it. Replace key
  (`#/u/<user>/settings/machines/<name>/key`) opens the same card at the
  Fingerprint step, with a Replace token field for Proxmox.
  **Git accounts** (`src/Git.tsx`): a row per account, its name, a facts
  line in mono (host, pool, kind, account) and one state (Signed in, Token
  rejected, Unreachable with how long, Off network). A row opens the drawer
  (Name, Kind, Host, Account, Pool; a GitHub account's Pool is the fact
  General, with the reason as its tooltip), with Replace token, Use anyway
  (a private account whose token is held back because its host went Off
  network, its state `offNetwork`) and Remove behind ⋯; Replace token is off
  while other edits aren't saved, and locks the other fields; Remove names what
  leaves in its dialog (**Keep** / **Remove**). **Add account** opens the
  same drawer with a Token field; Add account checks the token against the
  host as it saves (`POST …/git-accounts`), and a
  private account off network asks first. The token is never sent back.
  **MCP servers** (`src/Mcp.tsx`), after Git accounts: a row per server,
  its name, a facts line in mono (host, or "this machine" for a local
  server; pool; tool count; today's calls against a daily limit) and one
  state (Online, Token rejected, Unreachable with how long, Off network).
  A row opens the drawer (Name, URL or Command, Pool, Calls per day and
  Calls per minute, empty for no limit), with Replace token (a URL) or Replace
  environment (a command) and Use anyway, both as for a Git account, and Remove behind ⋯; Remove says it
  leaves every project and thread at once (**Keep** / **Remove**). **Add
  server** opens the same drawer with an optional Token field for a URL,
  or an Environment textarea (`KEY=value` lines) once a command is typed,
  and checks the server first (`POST …/mcp-servers`, which runs the
  check); a private server off network asks first (**Add anyway**, or
  **Save anyway** for a changed URL).
  **Codex**, after MCP servers (`src/Codex.tsx`, `GET …/codex`): **Sign in** (`POST …/codex/sign-in`)
  shows the Sign-in page link and Code with Waiting for Codex, polling
  every 3 seconds until Signed in, then **Sign out** (`DELETE …/codex`),
  confirmed in place; Not installed when the server lacks Codex.
  **Routines** (`src/Routines.tsx`), after Codex: every routine of
  the user across both pools (`GET …/routines`), sorted by pool and thread, its
  title and purpose tooltip as in the popover, source thread linked,
  schedule from `describe()`, next time in mono or Paused,
  **Pause** or **Resume** (`PATCH …/threads/:pool/:threadId/routines/:id`
  with `paused`) and the Remove icon (`DELETE` at the same path).
  Listings contain no notes. Empty: "No routines."
  **Skills** (`src/Skills.tsx`, `GET …/skills`, the pools the display
  shows), after Routines, its explanation the heading's tooltip
  (`Section`'s `hint`): each active or waiting skill with its name in mono,
  Waiting as a state, Yours or the agent's name, **Universal** or **Project ·
  <title>** and Private when it is, its description and its steps folded under
  **Steps** (a button with the chevron turning down while open, `--tap` tall
  on touch). A waiting skill from a project thread has plain **Save project
  skill**, **Save universal skill** and **Decline**; one outside a project has
  plain **Approve** and **Decline** (`POST …/skills/:pool/:name/approve|decline`,
  the scopes carrying `scope`, all carrying the shown draft's `call`: when the
  agent has changed the draft since, the answer is an error line and the list
  is read again). A declined one leaves the list (`Skills.declined`
  keeps only its call, for its card); the others have **Remove**, confirmed in
  place (`DELETE`). **Add skill** opens Name, When to use it and Steps with Save
  and Cancel (`POST …/skills`); its ⋯ holds **Export all** (`POST …/skills/export`,
  the file made in the browser from the response) and **Import…** (Choose files…,
  Pool, Import and Cancel; `POST …/skills/import/check` first, and when it drops
  project skills whose project isn't in their target pool, a **ConfirmDialog** "Project
  skills won't be imported?" names them before `POST …/skills/import`, then a
  status line and Done). Empty: "No skills yet." In the conversation, the
  `save_skill` call is a card (`SkillCard`): **New skill**, the name in mono, the
  description and the folded steps; a project thread's draft shows **Project ·
  <title>**, plain **Save project skill** and **Save universal skill** and
  **Decline** while it waits, while one outside a project has Approve primary and
  Decline, and afterwards its outcome as a dot and words (**Saved to skills** or
  **Saved to project skills**, **Declined**, **Replaced or removed**).
- **Administration**, for administrators: Status (`StatusSection` in
  `Panel.tsx`, four cards: Status, Model hosts, Model calls, Memory use, in two
  `.status-col` columns inside `.status-grid` (side by side once each can be 560 px,
  else stacked; each card is a `status-card` size container, so its charts and table
  take the phone layout by the card's own width); "Updated" time
  and a refresh icon button in the Status card's head, and the page re-reads
  Status, the sleep runs, memory counts, Memory use and the Models page every minute
  while visible and on focus; stale Debian systemd units with the
  action to run `install.sh`, the server's network self-test, sleep time,
  last sleep per shown pool from `GET …/sleep`, memory pages and lines from
  `GET …/memory`, start unlocked; **Model hosts** from the shell's Models page,
  each host's state word and Models' `GpuBlock`s, `CpuBlock` and `RamBlock`; then **Model calls · last 24
  hours**: `ModelCallFacts.tsx` draws from GET Status's `modelFacts` a facts
  line, one legend, four Vega-Lite charts (calls and output tokens per hour,
  6 hours or day by the window's length (`bucketSize`, `buckets`), speed per
  call, calls by task; drawn live by `charts.ts`'s `drawChart` with
  a hover tip, times on the user's own clock). Its window is `StatusSection`'s
  state: **24 h | 7 d | 30 d** asks GET with `factsQuery` (nothing for 24 h),
  and a drag or two clicks on a bar chart (`Chart`'s pointer handlers, reading
  the drawn view's x scale) ask for that span until **Clear** and a row per offering ID with
  calls, output, median generation and prompt tok/s (an image or video
  model's median seconds per image in the Speed cell instead, with steps,
  megapixels and it/s in its tooltip, and the images or clips it made in
  the Output cell in place of zero tokens; a speech model's seconds of audio
  heard or spoken there instead, as s, min or h) and recorded fallbacks.
  Each head is a button that sorts the rows client-side (`sortedModels`): the
  model by its name, the numbers by the figure each cell shows (Output grouped by
  its unit, tokens then images or clips then seconds of audio, and sorted
  within each), a value the column
  can't measure last either way and ties by name; the sort is card state
  (`aria-sort` on the sorted head, an arrow beside its word) and survives
  the live refreshes, going back to the served order on a page load. On a phone, or in a card under 600 px, the heads are hidden and their controls with
  them; the rows start in the served order and keep whatever sort was chosen while the card was wide.
  Series take the chart colours by `colourSlots`: each copy keeps the colour
  this browser gave it (`localStorage`, `lyrica.status.modelColours`), and a
  new one takes a free colour no remembered copy has, so a window that adds or
  drops a model repaints none; past twelve copies the least used are Other, in
  grey, named in its legend tooltip and their rows' tooltips. The legend is `Legend`: each name a toggle, and `useHidden` keeps the
  names taken off in `localStorage` (`lyrica.status.hiddenModels`); their calls
  leave all four charts, the facts line counts the rest "of" the whole, and
  their table rows stay, muted. Colours come from every series, so they don't
  move. Changing shown pools drops the old aggregate and loads Status again.
  The scope line names the displayed pools and the 31-day retention. No
  measured speed reads — with a "Not measured" tooltip; empty reads No
  retained calls in the last 24 hours (or 7 or 30 days). Last, **Memory use**
  (`MemoryUse.tsx`, from `GET …/admin/memory-use`, its own **7 d | 30 d**
  window, 30 by default): a facts line, a legend of Recalled, Searched and
  Opened (the same `Legend` toggles, kept as `lyrica.status.hiddenUses`; the
  specs drop what's off), two charts with `ModelCallFacts.tsx`'s `Chart` (uses per day on the
  user's clock, `perDaySpec`; the ten most used, `topSpec`), then **Most
  used** rows, each memory a link into the memory browser
  (`recalledHref`).
  Tooltips explain scope, pace and fallback markers; no errors or retries are
  inferred), **Agent name** (Name, 1–40 characters
  on one line, one Save disabled when invalid or unchanged; `PUT …/admin/name`,
  then the agent's displayed name updates and the page re-reads `/api/state`), Users with the administrator flag,
  **Change password…** (the new password and the administrator's own, in
  the row; the user's data stays, they are logged out and told at their
  next visit), **Delete user…** on every row but your own (`src/DeleteUser.tsx`:
  Wipe memory's dialog, titled "Delete <name>?", on `POST`/`GET
  …/admin/users/:targetId/delete`, its stopping state "Stopping <name>'s
  work"; done, the row goes and the section says "<name> was deleted.") and
  their allowed folders, Sleep (**Sleep time**, `type="time"`, one Save;
  `GET`/`PUT …/admin/sleep`), Start unlocked (saving the `self.db`
  passphrase, and **Change passphrase…**: Current passphrase, New passphrase and
  New passphrase again stacked in place, hiding Passphrase and Save meanwhile, `POST …/admin/passphrase/change`; a 403 says "That
  isn't the current passphrase.", a 429 "Too many tries. Try again in <n> min."
  with the button disabled; the fields clear after a success or Cancel), **Tailnet**, Web access, **Web search** (`src/WebSearch.tsx`:
  **SearXNG address** in mono, without its password (a basic-auth password
  is kept when the user@host is unchanged), then Reachable or Unreachable as a
  dot and a word, what failed as its tooltip; then **Kiwix address** in mono
  (the offline copy of Wikipedia) and its own state word, whose
  Reachable tooltip lists the books kiwix-serve has; one Save for both,
  enabled once either changed; then the **Try bot checks** switch, saved
  when toggled; then **Mullvad**: a Server row, Not set up with Set up…, or
  the server in mono with the tunnel's state word (Connected with the city,
  Connecting, Not connected with the reason on a line under it), Replace… and Remove… (a
  confirm dialog); Set up… and Replace… open a drawer with the WireGuard
  configuration field and Save; then the **SearXNG through Mullvad**
  switch; saving either updates `Me.mullvad`;
  `GET`/`PUT …/admin/web-search`),
  **Persona**: the persona changes that users sent on, the
  file now and the proposed text side by side, rendered as Markdown
  (who sent them, whether they edited them, and a confirmation when the file
  changed since), and **Reset** (`src/Wipe.tsx`): **Wipe memory…** opens a
  dialog with its sentence (project skills go with their projects), **Keep universal skills** (ticked; `keepSkills`, tooltip "Project skills go with their projects."), an unticked "I understand this can't be undone",
  **Your password**, Cancel and **Wipe memory**, enabled once both are given
  (`POST …/admin/wipe`; a 401 says "Wrong password."). When
  something was running the same dialog becomes **Stopping everything**: a
  spinner beside its sentence and "<n> running" as a disclosure listing each
  (Reply, Subagent or Sleep · user · pool), polling `GET …/admin/wipe` until
  nothing runs, when it says **Everything has stopped** and **Wipe memory**
  enables again. Done, the section says "Memory wiped.", and says so when some thread files couldn't be deleted (`filesLeft`). **Updates** comes last. Settings ends with
  its own **Reset**: **Wipe my memory…** opens the same dialog, "Wipe your
  memory?", with **Keep universal skills**, on `POST`/`GET …/me/wipe`, which wipes and lists only the user's
  own; its stopping state is titled **Stopping your work**. The web UI uses
  the configured agent name (`agentName()` in `src/name.ts`) wherever it names
  the agent, including in the tab title. **Tailnet** (`src/Tailnet.tsx`; docs/ux.md §6 "The tailnet"): a
  facts line in mono (tailnet, address, MagicDNS name, control server) and
  one state (Connected, Disconnected, Not installed with the reason, Not
  joined); **Connect** and **Disconnect**; Leave and Connect to another
  tailnet behind ⋯, each asked in a dialog; joining in a drawer (Auth key,
  Hostname, Advanced → Control server; `PUT …/admin/tailnet`). A `409`
  from leaving over the tailnet itself is shown as its sentence. **Updates**
  (`src/Updates.tsx`; docs/ux.md §6 "Updates"): the running version in mono,
  **Check**, the newest update note (its tag in mono, its text in a block),
  **Update** as the one primary (disabled while an update runs or when what
  it installs already runs), the **Latest merge** checkbox beside it (ticked:
  `latest` in the note's place, Check run when there is none yet, and
  Update asks in a dialog that says it is less tested, then posts
  `{ commit }`), a state
  line beneath (Fetching, Draining with the count of busy threads when
  there are any and the user's own linked, Building, Testing, Switching, Probation,
  Failed with the error; while one shows, the section reloads every 2
  seconds, so a Check or Update follows through to its result). An
  update shows a box in the state line's place instead (`Progress`): its
  tag ("the latest merge" for tag `main`) and state word, then its `steps` as a checklist (Download, Build,
  Smoke test, Finishing turns, Restart, Probation; ✓ with how long it
  took, ✱ with how long so far, ticking each second, ✕ where it failed, ○
  to come), "Waiting for the updater to start." before the updater takes
  the request and a warn line after a minute, and after a failure the
  reason and `output` in a code block opened at its end, with Copy, its
  Output head folding the lines away and back. Load
  errors don't show while an update runs, since lyricad restarts. Then the last
  rollback as a sentence, and the kept releases as rows (commit in mono,
  date, the first line of its update note when it has one, Running) with **Roll back** in the row's ⋯, asked in a dialog that
  names the commit and says when messages since the snapshot are lost.
  While an update drains, the page polls every 2 s; sending a message that
  gets `409 {updating:true}` keeps the text in the box and says Updating.
  Where no updater is installed (a development run) the section says so.
  A failed probation also shows in Notifications as "Update <commit> rolled
  back" for a week. **Web access** has:
  - the mode: only this machine, **Direct** (HTTPS served by `lyricad` on the
    machine's LAN and Tailscale addresses, port 7340, with the fingerprint of
    its own certificate shown), **Tailnet** (HTTPS at the deployment's
    tailnet name through `tailscale serve`; needs a joined tailnet), the built-in Caddy,
    or a proxy elsewhere;
  - the hostname (Caddy and proxy modes), with a hint saying where its DNS
    record goes: one of the addresses under Serve on, or the deployment's tailnet address
    (Caddy), or the proxy (proxy mode);
  - for the built-in Caddy: the Tailscale and LAN addresses to serve on, the
    DNS provider with its credential fields and its token-scoping hint, an
    email for certificate warnings, and, under Advanced, testing with
    untrusted certificates (the status warns while it is on);
  - for a proxy: the address and ports to listen on, the proxy addresses,
    the certificate to pin, and a Caddyfile snippet;
  - the status of Caddy, the certificate with the address it was read at, the
    DNS record the hostname points at and whether that is one of the addresses
    served, or the deployment's tailnet address (reached through loopback),
    and the last certificate error; for Direct the addresses listening and
    the fingerprint, for Tailnet the name and whether it answers.

  Applying waits as long as `lyricad` needs (a new hostname can take about 90 s)
  and shows the time so far.

## Home

The header's heading is a greeting by the hour with the user's name ("Good
evening, Ada."). Beneath it are the date, the time, then the version and build
in mono, titled "Version 1.2, build abc1234"; the agent's name is not repeated here —
the sidebar's link carries it. Its shared composer row has
the **+** menu (Attach a file, Web search, Internet for commands and Images),
the mic, and **General / Private**; no Mode or Thinking controls. On home the
menu opens downward, since the box sits near the top. The menu reads
new-thread defaults from `GET …/thread-defaults?pool=general|private`; switch
changes and attached File objects stay in component memory per pool. Only Send
creates the thread, then PATCHes its changed settings, uploads its files and
sends the first message with their paths. Dictation uses `POST …/transcribe?pool=`
without creating a thread. Leaving home discards the unsent text and files,
except text typed while a new thread opens (**Opening a new thread**, below).
A message still being sent when home is left goes on: the thread it starts
doesn't open by itself, and if the send fails, its text waits in that thread's
message box (or on home, when no thread was started) and a toast that stays
says so.

The content is one column in a centred block at most 960 px wide.
Beneath the box the cards sit side by side (auto-fit, each at least 240 px) and
stack when they don't fit. Each card has a plain h2 with its link on the right:
**From sleep** with Sleep and shows new visible-pool items, each clamped to
three lines with **Show more** under it opening the rest in place (as a
Notifications row does; `ClampedText` in `src/ui.tsx` is the one place that
measures), with Start a chat and Dismiss and private locks. With no new items
it says "Last slept <time>." with the time in mono (`wakeTime`), or "Nothing to raise."
if no run is visible. **Notifications** has All <n> and "Nothing waiting." when
empty. **Backend** has Models and lists each pool's first chat model, host,
local/cloud chip and preset, then each model host's state as a dot and word.

## Chat

- Agent messages are prose, rendered with `react-markdown` and `remark-gfm`
  (`Prose` in `ui.tsx`): tables, task lists, strikethrough, footnotes and bare
  links. A table a model wrote on one line is put back on its rows first
  (`unfoldTables` in `markdown.ts`; a code block is left as written). Raw HTML is
  skipped and links open in a new tab. `RichBlock.tsx` draws a ```` ```mermaid ````
  block (Mermaid, `securityLevel: "strict"`, SVG labels), a ```` ```vega-lite ````
  block (`chartSvg` in `charts.ts`, which Status's charts share: Vega-Lite
  compiled to Vega, expressions interpreted by `vega-interpreter`, a loader that
  refuses every URL, and a spec naming a URL refused before it runs) and math (`remark-math` without single-dollar math;
  `mathMarks` turns `\( \)` and `\[ \]` into `$$`; KaTeX). Each library is its
  own chunk, loaded only when a message holds such a block, and the SVG is
  sanitized with DOMPurify before it is shown. The page's theme (`useTheme` in
  `ui.tsx`) colours them, redrawn when it changes. A path under `/workspace`,
  `/shared` or another thread's folder in the family (`/thread-workspaces/<id>`), in the agent's or the user's message, is a link to `…/files/<encoded path>`,
  which opens the Files panel with the file in the viewer (`paths.tsx`; a code block is left
  as written). So is a markdown link whose target is a file, not a URL or an
  anchor: an absolute path or `file://` URL as written, a relative one against
  `/workspace`, each name's escapes decoded except one that would make a `/`,
  since a thread's folder name holds `%2F` (`fileTarget`); the panel refuses
  what the agent can't reach. In a
  project chat, whose `/shared` is its own `shared/`, a `/shared` path opens
  there. An image the agent writes from a file it can reach shows in the
  message by its thumbnail (`…/files/thumb`, or the image itself where the
  server makes none) and opens large, from `…/files/content`, in the
  shared Lightbox dialog; the conversation holds which image is open, so the
  stored copy replacing a live message doesn't close it (an SVG stays a link, since `…/files/content` serves it as text, never as a page); a remote image (`RemotePicture`) is
  asked for only through lyricad's `…/web/picture`, which serves the offline
  copy of Wikipedia's pictures and nothing else: until it loads, and for any
  other image, it shows as a link with its alt text, and once loaded it shows
  and opens large like a file's (`largeUrl`); one that loaded once in the page
  shows at once when it mounts again (the stored copy replacing the live one).
  The browser never asks the image's own host. `Prose` keeps its Markdown
  components the same across renders (the latest `skipImages` and `onLarge`
  are read through a ref), since new components would remount every image and
  link on each streamed piece or scroll, reloading the pictures and jumping the
  page. An image the `image` tool already shows in the same turn (an
  image part before the agent's text, up to the next user message) is rendered as
  its path link, not a second thumbnail (`conversationNodes` tracks the
  paths shown; `Prose skipImages`). A paragraph or list item whose links
  name images the agent can reach (a markdown link to a file, or a bare path, which
  `rehypePaths` marks with `data-path`) keeps the links and ends with those
  images' thumbnails, each once (`linkedImages`, `.linked-images`), so an
  image a command made shows like one the image tool made when the agent
  names it by path; a link already shown this turn, a link wrapping a picture, a
  code block and a nested list's items are left to themselves. In the person's message an image path
  on its own line, as an upload puts it, shows as the same thumbnail
  (`PathText large`, `paths.tsx`). A fenced code block has a strip along its top edge with the
  fence's language and **Copy**, which writes the block's text to the
  clipboard (`navigator.clipboard`, `CodeBlock.tsx`) and reads **Copied**, or
  **Copy failed** where the browser refuses, for 2 s; inline code, tool
  results, the permission card, the Files viewer and the Machines page's
  setup block have none.
- An image part, stored or delivered on `tool_end`, shows each path as a
  thumbnail up to 320 px tall with an 8 px radius and the filename as its
  accessible name. The facts line reads "Made with <model>" (the model's
  label without a shared endpoint's `shared.`) and, when given,
  "· fast" or "· quality". Its ⋯ holds Download, Copy path, Show in Files,
  Edit… and Delete…. Edit… fills the composer with "Edit <path>: " and enables
  Images. Delete… asks in a dialog ("Delete <name>?", Cancel and Delete),
  then deletes the file (`POST …/files/delete`); its place, and that of an
  image that fails to load and whose file the server then answers 404 for
  (a failed load alone, offline say, leaves it as it is), reads "No longer
  in Files", without the facts line. Full images use the thread's authenticated `…/file?path=` route;
  thumbnails use the existing thumbnail route and fall back to that file.
  An image part with two or more paths (`MessageImages`, `.image-grid`) lays
  them out as a grid of separate thumbnails whose columns fill the width
  (`auto-fill`, at least 150 px or half the width), each whole at its own
  shape with its own ⋯ over its top-right corner, and the facts line once
  under the grid; placeholders for two or more (`Making.tsx`) take the same
  grid.
  A video part (a clip the agent made) shows its poster (`…/files/thumb`) at the
  clip's shape, at most 320 px tall and 420 px wide, with a round Play
  button in its middle ("Play <name>"); Play swaps it for the browser's own
  `<video>` player on `…/file?path=`, playing. Without a poster the player
  shows at once. Its facts line reads "Made with <model> · <seconds> s",
  and "· sound" when it has audio; its ⋯ holds Download, Copy path, Show in
  Files and Delete…, which asks as for an image; a deleted clip reads "No
  longer in Files". While an image call makes something, the stream's
  `making` (and `hello`'s) puts its placeholder (Making.tsx) under the
  marker until `made`: a card per image at the asked shape, a dot field in
  the accent lit from the top-right by the host's progress, and a pill with
  the percent (with Decoding, Upscaling or Encoding beside it once the host
  says sampling is past), Waiting, or the time since it started (docs/ux.md).
  A clip's markers read Making a clip, Animating an image, Copying a
  clip's moves, Extending a clip and Upscaling a clip; a clip made in the background marks its call **started**, and the clip
  shows as a message from the agent when a `notice` event brings its `video` (or the
  thread reloads), under the call's marker again, done, from the event's `call`; a failed one is a notice headed Clip with a down dot and
  "failed", then the reason.
  The shared Lightbox has a filename header with the image's own pixels and
  format beside it once the image has loaded (read from the image itself,
  absent while unknown, as the file viewer's facts line), then Actual size
  (for an image larger than it; on, it takes the window and scrolls),
  Download, Copy path and Close as icon buttons. Image tool markers read Making an image with its tier,
  Editing an image, Upscaling an image, Rejecting an image (or <n> images),
  Picking an image or Deleting rejected images, then the word running, done
  or failed; expanding a failed marker shows the result's reason. The agent's
  rejected attempts (`src/rejects.ts`, from the tool's successful reject,
  pick and clear_rejected calls, matched by file name) leave their parts and
  fold into one closed "<n> rejected" marker per turn, where the turn's first
  reject was, opening to 160 px thumbnails at their `rejected/` paths with
  the usual facts and ⋯; a picked part takes the facts of the part that
  first showed it, and an image shown twice in a turn shows only the last
  time. After clear_rejected the marker reads "<n> rejected · deleted". The API currently sends no
  image step progress, so there is no step count or progress bar.
- A thread Lyrica mentions (`[t:<id>]`, `[e:<id>#<n>]`) shows as its current
  title, linked to the thread in the same tab; "a forgotten thread" once it's
  gone. Titles are fetched per thread and kept for 30 seconds, so a rename
  shows on the next look. This covers the agent's prose, the notice cards, the task
  or message on a delegate or threads card, what a parent thread sent its
  child, and a subagent's task. Where a link can't go (the pinned list, a
  failed tool call's message) the title shows as plain text.
  The user's sit in a tinted block.
- Thinking, recalls, saved lines and tool calls are one-line markers that
  expand when tapped. Thinking's reads Show reasoning, and Hide reasoning
  while open. An expanded tool call or reasoning stays open when the turn
  ends and the stored copy replaces the live one: a call by its ID in
  the conversation; open live reasoning holds its text so far
  (`openThoughts`), and the stored copy with that text opens and takes
  it, so later reasoning in the same words stays closed. A root step's or
  secret's field, Keep for, a subagent's opened work and the text and caret in
  its message box pass to the stored copy the same way (`Env.kept`, `useKept`
  in `ui.tsx`), in the page's memory only; a card that closes drops its secret. A reply made only of markers
  (`isMarker` on every part: thinking, recall, remember, and tools other
  than delegate, propose_plan, image and a threads card other than steps
  or a poll) renders bare, with no header line or action row
  (`.turn.quiet`); consecutive ones are grouped, and three or more markers,
  or any run with a sleep or refused read in it (`waits`), fold into one
  **<n> tool calls** marker (`ToolRun`, "steps" when none is a tool call) that opens to
  its calls (`.run-body`), each its own marker, in the conversation's own
  scroll rather than a box of its own, `CallStats` at its end; the
  conversation's `useStickyScroll` follows them while the turn streams.
  Closed and streaming, it shows `CallStats` under its button
  (`.run-call`) only while `callLine` has something to say. A live reply
  with no parts yet joins a pending run, so its request's counts stay
  there. Its open state is keyed by
  the first call's ID, so it survives the stored copy replacing the live
  one. A poll (`isPoll`) is a call that only waits: a bash `sleep N`,
  optionally followed by `echo` of plain words, whose output is empty or
  only that echo (running counts); a `threads read`; or the turn guard's
  refusal of a read made again. The guard's refusal doesn't mark the run
  failed, and its card shows the done dot with the sentence muted. The calls themselves stay allowed: polling is a wake's backup.
- An expanded `read` call of a text file (`readText`) shows its result as
  `ReadText`: the code block's strip with the file's name (a Files link
  when its path resolves under the thread's folders and the call isn't on a
  machine) and Copy, then the text in a `pre` that keeps its whitespace and
  scrolls sideways (`white-space: pre`), wrapped for `.txt`, `.log`, `.csv`
  and `.tsv`, or rendered with `Prose` for Markdown; at most 320 px tall.
  Pi's trailing "[Showing lines …]" or "[… more lines in file …]" note is
  taken off and shown as a caption without its "Use offset" advice.
- An expanded tool call shows its arguments as `ToolArgs` (`ToolArgs.tsx`),
  not as JSON: a `write` as the file's text under the same strip as a read
  (Markdown rendered, code coloured), an `edit` as one diff per edit
  (`lineDiff` from `diff.ts`, "Edit n of m" over each when there are
  several), a `bash` command as Bash with its timeout and background as a
  muted facts line, and anything else (MCP tools included) as `ArgList`, a
  `dl` of names and values: one-line text, numbers and booleans inline, a
  list of words joined with commas, a dash for nothing, and a value of
  several lines or a nested one as a full-width block whose kind `kindOf`
  picks (`highlight.tsx`: the path's extension, else a `#!` line, JSON that
  parses, Markdown's marks, else wrapped text). `machine` is left out, as
  the marker names it. While the call is streaming (`drafting`), its current field (the last one) shows uncoloured and its box follows its
  end unless scrolled up; an edit not yet whole shows as plain text. A
  successful write's or edit's result becomes "Wrote <n> bytes" or "Edited
  <n> places" (`resultFacts`). The permission card shows a write's or
  edit's arguments the same way, a command coloured as Bash, and anything
  that isn't a single line as `ArgList`; the MCP approval card uses
  `ArgList` too. On those cards (`source`) Markdown shows as its source, wrapped,
  never rendered, and a list or an empty value as its JSON, so what is
  approved is its exact characters.
- Code is coloured by `Highlighted` (`highlight.tsx`): `lowlight` over
  highlight.js's common grammars plus Nix and Dockerfile (`grammars.ts`, a
  chunk of its own loaded the first time code shows), its tree rendered as
  React spans, no HTML strings. The language comes from a fence's name
  (`langOfFence`), a file's extension (`langOfPath`) or a `#!` line. In a
  shell script each heredoc's body (`heredocs`) is coloured as the program
  that reads it (`python3 - <<'PY'`, `cat > x.json <<EOF`) and set off
  as a `.heredoc` block. Six theme tokens (`--hl-kw`, `--hl-str`,
  `--hl-com`, `--hl-num`, `--hl-fn`, `--hl-attr`) colour the classes, each
  at least 4.5:1 on the code background in both themes. Past 256 KB, or for
  a language with no grammar, text stays uncoloured. A read's code, a tool
  call's code and fenced code blocks in agent messages (`RichCode`) all use it.
- An expanded `read` call whose result says it read an image (`readImage`:
  "Read image file …", not on a machine, a path that resolves under the
  thread's folders) shows that image under the result as a thumbnail at
  most 160 px tall (`ReadImage`, `.read-image`), served by `…/files/thumb`
  and `…/files/content` as any file in Files is, so a path the panel
  refuses shows nothing. A tap opens the Lightbox. A 404 shows the muted
  "No longer in Files"; any other failure drops the thumbnail and leaves
  the result line.
- In a project chat, a look at its threads (a message with `from.kind ===
  "watching"`) is the marker **Checked the other threads**, with "· told 2"
  (the count in mono) when it messaged threads. A look made by one model
  call carries `from.told` (each thread told, `threadId`, and the line sent,
  `text`), and the count comes from that; the following turn is generated by the agent. Its
  text is `In [t:<id>]: …` lines, then `Told` lines and maybe `Raised: "…"`.
  It expands to the threads looked at, any approval summaries, each thread
  told with the line sent, and, when it raised something, "Raised: …"; the
  `Told` and `Raised` lines are not shown as text. An older look, stored
  before looks were one call, has no `told`: the count is the `threads
  message` calls of the agent's next turn, which fold into the marker instead of
  showing as cards. Live, a look is a `notice` event with `status:
  "watching"` and `told`, or `received` when it raised something (its
  `Told` lines are read from the text); both draw the same marker until the
  stored copy replaces them (`src/looks.ts`). It is never the user's
  bubble, and nothing shows when the setting is off, since no look is sent.
- A `delegate` call is a card for its subagents (the tool part's
  `threads`), headed by their role (coder, scout, worker, or a role the
  user added) and, when they share one, the short name of the model they
  ran on, with the full label in its tooltip. Until they start it shows the
  role the call asked for, else "Subagent". Under the head is what the run
  was asked: its task, its steps numbered, a loop's task, a council's
  question or a workflow. With several subagents, each one's toggle names
  its role and number. The other actions say what they are: "Message to the
  <role>" with the message, Subagent status, Subagent wait, Subagent run
  stopped, Subagent models; status and models show the result's first
  lines. A failed call shows its error. Each expands to its work: the stored transcript, read-only,
  where each message says who sent it (Lyrica, the user by name, or the
  subagent's own work), reloaded as the subagent works; its waiting
  approvals; and a message box that writes to it as the user (Lyrica is
  told), where Enter sends as in the composer. What a run delivers later (a result, a question, a note, or what
  someone wrote to a subagent), as a `notice` event and stored as a
  `notice` message, shows as a card headed by what it is, linking to the
  subagent.
- A browser handover shows **Open browser** and **Cancel**. The drawer
  (`BrowserHandover.tsx`) paints the latest frame into a canvas and maps
  pointer positions to browser coordinates. A narrow drawer requests a
  matching viewport on connection. **Keyboard** opens the phone
  keyboard. A word that the keyboard or an input method is still making
  is sent once, when it is finished or a button is pressed. **Close** hides the drawer and stops polling. **Resume** drains
  queued input before returning the tab. The caller sees the site origin
  above the page and confirms document submissions in the drawer. The
  answer goes with the next request, and only to the form it was pressed
  for. Until it goes, a second press replaces the first. While the answer
  is in transit, both buttons are disabled and the drawer shows the
  decision. If the connection fails, reopen the browser to check the page.
- Permission requests appear inline with Allow and Deny and the time left.
  Answers use the existing permission route with `{ allow }`, including for subagents.
  The `models` tool's proposal is worded as its question ("Serve
  Qwen3.8-27B on Blackwell with 1,010,000 tokens of context for every thread? It reloads,
  and its KV cache grows to 17 GB."; an LM Studio model's ends "It reloads
  now, and replies in progress on it stop."), the numbers in mono.
  A call on a machine (`machine` on the request) leads with the machine's
  name in mono, says the folder the command runs in, and shows the command,
  path or Proxmox action and VM in mono; a suspect command (`suspect`,
  `warning`) adds its warning sentence above the command and a third,
  secondary **Allow in this thread**, which answers with `allowInThread`.
  The thread's first call on a machine (`firstUse`) adds the muted line
  "<machine> isn't allowed in this thread yet. Allow covers this reply only." (the name in mono) under the title and the
  same **Allow in this thread** (tooltip "Uses <machine> in this thread from
  now on without this question. Its Mode limit still applies.").
  An MCP call (`server`, `serverTool`) leads with the server's name and
  the tool in mono, shows the arguments as JSON, and has Allow, **Allow in
  this thread** and Deny. Its tool marker names the server, then the tool.
  A `web_fetch` marker whose result came from the offline copy adds
  "from Offline <copy>" after the URL (`offlineCopyOf`), and a
  `web_search` marker the copy answered alone adds it after the query.
  A tool marker for a call on a machine names the machine first. A
  subagent's request shows in its parent's thread (in its card, when that
  is open) and on its own page, naming the subagent, and stays past the
  parent's turn; the first answer wins and the other view updates.
- Errors from the stream (a refused model, an endpoint that's down) are shown
  as sent, in plain words. When no model can be reached, one line says so
  ("No model reachable. Sent when one is back."), with
  the models tried in its tooltip; the message shows as waiting, not as
  sent, until a turn starts. The line goes once a model starts answering,
  as a retry that got through does.
- When the turn's model has no known context window, the waiting message
  has the context window question under it (`ContextQuestion.tsx`, live
  state `contextAsk`, kept across a reconnect by `hello`). Save posts the
  clamped number to `…/context`; the answered card ("✓ 262,144 tokens")
  shows under the message as it goes, until the turn is stored. Not now
  posts the dismissal: the question stays (`ask.dismissed`) as one muted
  line, "Not sent: <model>'s context window is unknown." with **Set it**,
  which opens the card again in this view. Without `canSet` the card is the error,
  with no buttons.
- A stored compaction shows as a one-line marker, **Compacted · 41k → 6k**,
  that opens to the summary stored with it. A `threads` compact call by the agent
  is a **Compaction** card whose head opens to the summary in its arguments.
  Both read what the session already holds; nothing else is written.
- Sends go to `lyricad` one at a time, after any thread setting just
  changed, so two sent in quick succession arrive in the order sent.
- A message sent during a turn waits as a follow-up and shows as waiting.
  Stop aborts the turn; `lyricad` drops the follow-ups still waiting and answers
  them, so their text goes back into the composer it was pressed in, above anything typed there, as a failed send's does; a Stop that fails leaves them waiting. While a turn runs, a waiting message has **Steer now** in its header.
  That sends it into the turn after the current
  step; the `queue` event marked `steered` takes it out of the waiting list
  without showing it as sent, until `received` shows where it landed. A
  waiting one has **Edit** too: the editor a stored message's Edit opens, in
  the row's place, open until its save is taken; its save keeps the message where it waits and how it goes
  (`PUT …/queue/:i`, carrying the message's id, so an identical text that
  took its place is never edited instead), the `queue` event carries the new
  list, and a refused save (it already went, or the queue moved) shows its
  reason in the error line above the message box. **Delete** is only on a
  waiting row with no daemon-generated text. It removes only that row
  (`DELETE …/queue/:itemId`); the `queue` event marked
  `deleted` doesn't show the removed text as sent. If it left the queue
  first, the error line says that nothing was deleted. A message from
  another thread or a look never waits there: it shows where it reached the
  turn (`received`).
- The message that starts a turn comes on the stream too (`received`), so
  every view of the thread shows it at once, the one it was sent from included.
- `src/live.ts` turns stream events into the in-progress turn. When a turn
  ends, the stored messages are reloaded and the live copy is dropped. The
  reload takes the newest page and pages back until it meets the last message
  shown, so a long turn leaves no gap, and a shown message that range no
  longer holds goes (removed on another device while this view was away). A sent
  user message already in the stored page is shown only there, even before
  turn end. Copies match by
  text in send order, after the last stored message number the view had when
  the message came (`src/stream.ts`), so an earlier identical message does not
  hide a new one. When a reload replaces the ended turn's copies, those left
  move past the stored messages these matched, so the same words sent twice
  each show. A message can be stored before the reload the last turn's
  end started lands: a follow-up taken from the queue, say.
  `src/stream.ts` listens for every `ThreadEvent` type by name, from a
  record keyed by the type, so a new type fails the typecheck until it's
  listed.
  `EventSource` reconnects with `Last-Event-ID`. If it gives up, a new one
  can't send that header, so the UI starts again from the stored messages,
  and one request checks whether the login still holds. A `reset` reloads
  the stored messages, and so does every `hello` that finds the thread idle:
  a turn may have ended between fetching the messages and opening the stream,
  such as a child thread opened as its first turn ends. The first `hello` of a
  view, or after a `reset`, that finds a turn running reloads them too, for a
  step stored in that gap. `reset` also forgets the title, checklist, offline
  line and errors the stream gave: the summary and `hello` say them as they
  are now. A `settings` event
  (a question opening or closing) reloads them only between turns: mid-turn
  the page would hold the agent's message while its live copy still shows, and the
  turn's end reloads them anyway. A view that opens mid-turn (the first send
  from New thread) can still load a message the stream then shows too, so a
  stored message that shares a tool call with a live one is hidden until the
  turn's end replaces the live copy (`storedLiveCopies` in `src/live.ts`).
  Coming back to a thread mid-message, the stream first sends the message
  so far (docs/daemon.md, The event stream), so the reply and its reasoning
  show from their start.
  A `live_call` event (and `hello`'s `liveCall`) keeps the model request
  the turn waits on, with when it went out by the browser's clock
  (`Live.liveCall`); `src/CallStats.tsx` shows it in place of the writing
  dots and the "is thinking…" line (`callLine` words it), ticking its
  seconds while the server says nothing, and falls back to the dots while
  nothing is known or the reply waits for the GPU.
  An `error` marked `reply` is the error of the reply that just ended, and
  shows under that reply as its stored copy does, so a retry Pi makes goes
  on below it; the turn's other errors show after the live turn until the
  next turn starts.
- **Sources** (docs/ux.md, Pages read for a reply): `conversationNodes`
  collects agent parts since the last user message or the agent's last words.
  The next agent message with words shows the pages its `web_fetch` calls
  read (`sourcesOf`: successful calls, http and https only, once each, with
  the `# ` title line that follows the outside-content marker), and the
  pages its `browse` calls showed (by the address and title each answered
  with; a failed action or a screenshot adds none) as links
  under its text, before the reaction chips. A read from the offline copy
  (`core/src/kiwix.ts`), a wikipedia.org page included, shows
  "Offline <copy>" in place of the host and a picture from it its file name as the title.
  Every chip read from the offline copy is a button: a picture opens in the
  Lightbox through `FileLinks.picture` (`/web/picture`), an article in
  `OfflinePage` (`src/OfflinePage.tsx`, a `dialog.viewer` reading
  `…/web/page`, its Markdown in `Prose` with the thread's `FileLinks`, so its
  pictures show through lyricad and open large). Any other
  loopback chip is a plain chip rather than a link unless the app itself
  is open on a loopback address, its tooltip ending "Only the server can
  open this address."
- **Each message has an action row** under it (`MessageActions` in
  `src/Rewind.tsx`, after the reaction chips; docs/ux.md §6, A message's
  actions): quiet icon buttons, Copy (the message's text; Copied or Copy
  failed for two seconds), on agent replies Regenerate (`rewind` with
  `action: "regenerate"`), on the user's Edit, which turns the message into
  a box (Save, Cancel; Enter makes a new line) whose text is sent in its
  place, then Branch, Read
  aloud (agent replies), React and the ⋯ (More actions, `MessageMenu`): Pin or
  Unpin;
  Start a thread in a project chat; on agent replies Regenerate with… (the
  thread's chat models, `isChatModel` in `ModelLabel.tsx`, the same filter
  lyricad uses, so image, speech, embedding and reranker offerings stay out; the
  model that wrote the reply first, matched by its model ID, then the rest
  in the thread's order, under a search field, `matchesModel`, whose Enter
  picks the first match); Delete
  on the messages of the last turn, and Delete from here on earlier ones,
  both in danger text. A marker's ⋯ (a look, a received message, a routine)
  has Branch from here instead of a row. The row is right-aligned under the
  user's message and its menus open leftwards. `MessageMenu` measures the
  visible conversation area and opens upward when the menu would run below it;
  expanded model lists scroll within the available height. On a pointer device it
  appears on hover or focus (`.msg-actions`), on touch it is always shown
  with 44 px buttons. Removing turns hides them at
  once and waits five seconds with an Undo toast (`.undo-slot`, just above the
  message box, so Send stays free) before the request goes
  (leaving the thread or closing the page sends it at once, and sending a message or /compact sends it first;
  if it is refused, the message or command stays in the box; it carries the last message shown when it was
  asked for, and lyricad refuses it when the thread has gone on since): Delete, and Regenerate or Edit
  before the last turn. On the last turn, Regenerate and Edit go at once.
  Turns that did things are confirmed first: the rewind is previewed, and if
  it would undo files or branches, list commands, reach child threads, or
  take pins or subagent threads, a confirmation box (fixed above the
  composer) asks "Remove 2 messages? 1 is pinned." and lists, under Undone,
  Kept and Not undone, the undos with a checkbox each (child threads as
  "Delete thread <title>" or "Take back what <name> told <title>"; a rewind
  that changed any reloads the thread list and a project's Threads), kept files with a badge saying why, and the
  commands behind "N commands ▾"; Remove goes on with what's ticked, Cancel
  leaves everything. An edit's text is kept until lyricad takes it
  (`Rewinder.edits`): after Cancel, Undo or a refusal its box is open with it. A `rewound`
  event drops the removed messages from every open view; when it carries
  `resend`, each shows that message as sent again, its live copy given `afterN` from
  the rewind point (`live.ts`), so the stored copy replaces it instead of
  showing beside it. A new branch opens,
  under "Branched from" its parent, and its settings can be changed within
  its parent's.
- **A message's header line** (`.who.sent` in `Messages.tsx`) reads the
  sender's name, the model for agent messages, then the time it was sent, then the
  "pinned" badge; the actions are the row under the message. The name, model
  and time sit together in `.who-head`, without the line's gap, joined by
  dots (`Sep`) with the same air on both sides. The time is a
  `<time>` in mono, muted like the model: `wakeTime`'s HH:MM today and the
  date before it otherwise, in the reader's locale order ("11 Oct 14:32",
  "Oct 11 14:32" in en-US), with `fullTime`'s weekday, date and 24-hour
  time in the reader's locale as its tooltip ("Monday, October 12, 2026 at
  14:32" in en-US; `ui.tsx`). Every time of day in the app is 24-hour
  HH:MM through `clock` (lists, sidebar, Sleep, Updates, the welcome page),
  whatever the locale. Every time and day the app shows is in the user's
  own time zone (`Me.timeZone`), not the browser's: the shell sets it with
  `setTimeZone` before rendering, and `clock`, `dateText`, `dayNumber` (the
  sidebar's Today and Yesterday), `hourOf` (the greeting), `wakeTime` and
  `fullTime` read it. A user without one is given the browser's zone once,
  by `PATCH …/me/profile` (`useZone` in `Shell.tsx`). It comes from the stored message's
  `createdAt`, so a reply that is still streaming (or a message waiting to
  go) has none until its stored copy replaces it. Markers keep their own
  lines and show no time; there are no day dividers. The line never wraps:
  the name and model are the one part that shrinks (`min-width: 0`, an
  ellipsis, the model whole in its `title`), while the time keeps its size,
  so on a phone a long model name loses its tail.
- **Reactions** (`src/Reactions.tsx`; the picker styles its shadow root
  inline, so lyricad's CSP allows inline styles, scripts stay `'self'`): a React button (a face with a plus)
  in each message's action row, before its ⋯, opens a quick row (🙏 👍 ❤️ 🎉 👀 🚀, tooltips
  "React with tada") whose last button, More emoji, opens the full picker
  with search and categories (`emoji-picker-element`, loaded only then; its
  data is served with the UI, never from a CDN, and kept by the browser).
  Reactions show as chips under the message, each emoji with its count; the
  user's own are outlined in the accent and pressing one takes it off. The agent's reactions
  arrive by the `reactions` event, as do the user's from another tab.
- **Pinned messages** carry a "pinned" badge after the sender's name. The
  header's "N pinned ▾" badge (the number in mono) opens a popover listing
  them by sender and first line; choosing one scrolls to it and outlines it
  for a second. When the pins are over their budget the badge adds "shortened", with
  a tooltip saying only the first line of the oldest pins reaches the agent.
- A `threads` call is a card headed by what it did: "Child thread: <title>"
  for a start, "Update to the parent thread" or "Message to <title>" for a
  message and "Read <title>" for a read (the thread's current title, on one
  line with an ellipsis and in full as the head's tooltip; "a thread" until
  it runs, and "a forgotten thread", with no Open, once that thread is
  gone), and "Thread read" before a read runs, "Thread stopped", "Thread resolved",
  "Threads" (list) and the like for the rest (`THREADS_HEADS`); a failed
  `ask` is "Question not asked" with its error, never a question card; it links
  to the thread — one **Open** link in its head, or when the run made
  more than one thread a **Threads <n>** button with the count in mono and a
  chevron (`aria-expanded`, turning down while open; `src/Messages.tsx`) that
  opens a dialog of them: each row the title cut to one line and its state as a
  dot and a word, a 44 px tap on coarse pointers, full width in flow at 390 px.
  Each opens the panel from 1180 px up and the page below. While the child has a checklist (its
  `ThreadSummary.steps` in the thread list), the start card shows its
  count and current step as a project's card does. A child's update shows
  in the parent as a card headed "Child thread", linking to it, in a project
  chat too; a long one is clamped to its first lines with **Show more**. **In a
  project chat** there is no card per start: each of the project's threads gets one card
  under the first displayed message at or after its anchor entry (some
  entries aren't displayed); threads whose anchor was removed sit under
  the last message. Cards stay there as later messages arrive, updated in
  place from the overview:
  title, state as a dot and word (Working blue, Waiting amber, Resolved
  green, Idle plain), its checklist's count while it has one
  (`ThreadSummary.steps`: "2 of 5" with its numbers in mono, a link named
  "Checklist, 2 of 5 steps done" that opens the header's popover; on a
  phone it opens in flow under the card's head, the card's width, with no
  shadow), then its pull request and subagent chips as in the threads list's
  rows (the pull request's a link to it on its forge, opening a new tab; on
  a phone the chips take their own line under the title), "wakes" and its next
  wake-up's time in mono while one waits (`ThreadSummary.wakeAt`);
  beneath, the step under way (or the first to do) with its mark, on one
  line with an ellipsis, left off once all are done or the thread is
  resolved; then the first line of its last update; while it is idle with
  something that will wake it (`ThreadSummary.waitsOn`), a muted "Waiting on
  <what>." line, the same sentence as the state word's tooltip there and in
  the sidebar (`stateTitle`); **View thread** at its foot
  (`a.sm`) opens the thread — the panel from 1180 px up, the page below — as does a double-click on the card that lands on none of its links or buttons and, on its text, leaves nothing selected. Open, Stop,
  Pin or Unpin (`…/pin`, as the thread menu's, with its toast; a pinned
  thread sits first among the project's threads in the sidebar, never in
  the Pinned group), Resolve or Reopen behind ⋯. The sidebar rows show no
  checklist. A card waiting on the user carries
  `data-pending`, so the pending bar reads "Thread waiting for your answer".
  A `threads suggest` call is the **Suggested threads** card, like the plan
  card: each proposed thread with Start, one primary Start all; a suggestion
  that carries the person's request shows it above the brief, quoted as they
  wrote it, and a card shows only once the suggestion's call ran clean; started ones
  show Open (`GET …/overview` says which, by call and index). **Start a
  thread** in a message's menu (project chats only) starts one from that
  message (`POST …/messages/:n/thread`). What a parent sent its child, or
  a project's thread sent a sibling (`from.kind` "parent" or "thread"), is
  one line, "Message received from <thread title>" with a chevron, until
  tapped (the text is shown once, not repeated in the chat); open,
  it is a tinted block headed "Lyrica · from <title>" with the message menu
  (Branch, Delete; not Edit), and one taller than twelve lines shows
  **Show more**. A forward of the person's words (`forwardedParts`,
  `core/src/forwarded.ts`) reads "Forwarded from <thread title>" and, open,
  shows the words as a quote block headed by the person's name, then the
  chat's note. Deleting a thread with child threads asks
  whether to delete them too, ticked, in the thread menu's `ConfirmDialog`.
- When a wake-up fires (from `threads later`), the wake-up note arrives as a message
  with `from.kind === "wakeup"` (live, text starting `[Wake-up, set …]`). It
  is one line, **Woke up · set <time>**, with "· due <time>" when it fired
  late (the user was locked), the times in mono, and a chevron; tapped, the
  note opens as a tinted block under the agent's name with the message menu, as
  Message received does.
- A routine's note is the same expandable marker, **Routine ran** with
  the schedule's `describe()` text. Stored messages carry
  `from.kind === "routine"`; live messages start `[Routine, <schedule>]`.
  Opening the marker shows the wake-up note as a tinted block, with
  its message menu.
- Files attach from the "+" menu, by dragging onto the composer, or by
  pasting. Each shows its progress, and its path in the thread goes into the
  draft on a line of its own. An image path in the draft shows as a
  thumbnail above the box (`.attachments`, the thumbnail route) with an ✕,
  Remove <name>, a 24 px circle whose hit area is 44 px on touch, that takes
  its line out, or its path where a sentence names it (with the "Edit
  <path>: " that Edit… wrote); the server names an uploaded
  image at random (docs/workspace.md), so the person's message shows the
  picture, not a telling filename.
- **The message box** (`src/Composer.tsx`, `src/Modes.tsx`): one boundary
  around the text and the controls below it. At bottom right is Send, an
  up-arrow with an accent fill when enabled, or Stop as a square while
  the agent works and the box is empty. The lower row starts with
  the "+" icon, whose menu attaches a file and, after a separator, has the
  Web search, Internet for commands and Images switches (Web search's
  tooltip says "Search needs a SearXNG or Kiwix address in Administration" while the
  server has none, `ThreadSettings.searchProvider`), then the mic. Just before Send is the
  mode, a link with a chevron that opens a menu of the four modes (a check on
  the current one, its line, its number key; a mode above a granted
  machine's limit reads "Asks on <machine>" in its line). Enter in the box sends, and
  Shift+Enter makes a new line; on a touch keyboard, or while an input
  method is composing, Enter makes a new line and Send is the button. Every
  box that sends a message (the home box, a subagent's message box) shares
  this rule through `sendsOnEnter` in `src/ui.tsx`.
- **Commands** (`src/Commands.tsx`, in a thread's message box; not the home
  box or a subagent's): "/" as the box's first character opens a listbox
  above it (`.command-menu`, the memory editor's `[[` popover), each row
  the command in mono with what may follow it muted, the label of the
  control it works and that control's value, the command's explanation as
  its tooltip. Typing narrows it; Up and Down move, Enter picks (/model and
  /new run; /compact, /thinking and /mode write "/name " for what follows,
  so "/" and Enter never compact), Tab writes "/name ", Escape closes it; the textarea carries
  `aria-autocomplete`, `aria-expanded`, `aria-controls` and
  `aria-activedescendant`. A command with choices (/thinking, /mode, /model
  by name) lists them, headed by its label, with a check on the current one.
  Sending a line that names a command runs it instead of sending it (Send on
  a phone, where Enter is a new line); a line that names none, such as a
  path, is sent as a message. A command that works says so to a screen
  reader (a polite live region), and one that can't puts why in the
  conversation's error line, its text back in the box, above what was typed meanwhile. The nine commands
  (ten with the terminal's /sleep, within the budget of twelve, PRINCIPLES.md 8):
  /compact [what to keep] (`POST …/compact`), /context (opens the header's
  Context, once there is one), /model [name] (opens the header's picker, or
  picks the first model that matches), /thinking, /mode, /web,
  /images (the thread's settings, as the drawer, the mode menu and "+" set
  them; the switches take on, off or nothing to flip), /rename <title>, and
  /new (a thread in the same pool, opened; not in a project, whose threads
  the agent starts). `ModelBadge` and `ContextFact` take an `opener` count that
  opens them. While a compaction runs (`Live.compacting`, from the `compacting`
  event and `hello`) the conversation ends with a **Compacting** marker, running; one
  between turns reloads the messages so its Compacted marker shows at once.
  Shift+Tab in the box cycles
  Ask, Accept edits, Plan, Auto, shown at once. Changes are saved one at a
  time in the order pressed, and a message sent meanwhile waits for them; a
  settings refresh that a change overtakes is dropped. A `settings` event (an approved plan)
  refreshes them. The unsent text is kept on lyricad as the thread's draft
  (`…/draft`), encrypted with the thread's store: loaded when the thread
  opens (above what was typed by then), saved a second after typing stops, on blur
  and on leaving, and cleared by a send, unless another device has saved other text since; nothing is kept in the browser's storage.
  The page holds one copy per thread (`src/drafts.ts`), shared by every
  message box that shows the thread (its page, and the one beside a file).
  Nothing is saved before the stored draft has loaded; a load or save that
  fails is tried again, with the reason in the error line meanwhile. A send
  or upload that fails after the thread was left puts its text back in the
  draft and says so in a toast that stays. A
  draft over 64 KiB shows "The draft is too long to keep." in the error line.
  The + menu's Images switch has the tooltip "Image creation and editing in
  this thread."
- **Opening a new thread** (`src/new-thread.ts`; New thread, New project and
  `/new`): the page being left stays usable until the server answers. Text
  typed meanwhile in a message box that was empty, the home box too, moves to
  the new thread's box with the caret, and Enter doesn't send it from the old
  one. A box that already held unsent text keeps it all, and text typed in a
  private thread never moves to a general one. If the thread can't be
  started, the text stays where it is.
- **Dictation** (`src/Voice.tsx`, DESIGN.md "Voice"): the mic in the row
  under the box records 16 kHz mono PCM through an AudioWorklet
  (`public/dictation-worklet.js`). While it records the icon is accent and
  pulses, the box's placeholder reads "Listening…" and the time runs beside
  the icon in mono. Pressing it again, or Enter in the box, stops and sends
  the clip as WAV to `…/transcribe`; the icon pulses in muted meanwhile, and
  the text goes in at the caret. Escape throws the clip away, and so does
  leaving the thread, also while the browser still asks for the microphone;
  a second press meanwhile does nothing. A clip stops itself at ten minutes and is cut there
  before it is sent, so a late timer can't make lyricad refuse it whole.
  Where the browser won't connect the microphone to a 16 kHz context
  (Firefox), the recorder uses the device's rate and resamples. The browser's own
  speech features are never used, and nothing is kept in browser storage.
  With no Dictation model usable here (`ThreadSettings.speech.transcribe`:
  none set, or every one down), the mic
  is disabled and its tooltip is lyricad's reason. "Allow the microphone in
  your browser" shows in the conversation's error line above the box, never
  as a toast or in the placeholder. A clip that couldn't be transcribed
  stays in memory: the reason shows in the box above the text, with
  **Transcribe again**, which sends the same clip, and **Discard**. A new
  recording, leaving the thread or changing Home's pool deletes it.
- **Read aloud** is the speaker icon in the agent message's action row,
  before React and ⋯, that plays lyricad's PCM stream for that message
  (`…/messages/:n/speech`) through Web Audio as it arrives; the AudioContext
  is made in the press, which iPhone requires. While it plays the button is
  **Stop reading**, a square in accent. Only one thing plays at a time: Stop
  reading, the mic, sending, another Read aloud or leaving the thread stops
  it. Disabled with the reason as its tooltip when no Read aloud model can be
  used here. The streaming reply has no button unless
  **Read aloud while agent writes** is on (`ThreadSettings.speech.readAloudLive`):
  then its actions hold one too, playing `…/messages/live/speech`, which
  follows the reply to the end; when the stored copy replaces it, the last
  message's button owns that reading (Stop reading until it ends). In a
  split view each pane's buttons are its own, and still only one plays.
- **Fallback** is a switch in the thread settings drawer's Models section,
  after Thinking. **Restore defaults → Fallback** resumes following the
  user's default. The tooltip reads "Off: only the first model in each list
  answers; if it can't, the message waits."
- **Dictation** and **Read aloud** are selects in the thread settings
  drawer's Models section, under Images and speech, offering only models that
  transcribe or speak; "Preset (…)" names what applies without a pick
  (for Dictation with no General list, the Private column's). A cloud pick
  is the consent; no dialog asks.
  **Read aloud while agent writes** (`Presets.readAloudLive`) is a switch
  under Speech in Settings, Appearance. Models → Tasks has a Read aloud
  row and a Dictation row in both columns, and
  a speaking model
  in an endpoint's model list (Models → Hosts and endpoints, "N models") has
  a Settings link opening its drawer: a voice per
  language (English, Mandarin) and the speed (a number, of 4, clamped when
  the field is left), each with its source word (shared or yours) and a
  Reset link. The thread drawer's Read aloud select has the same
  **Settings** link after it, opening that drawer over the thread drawer
  for the model the select shows (the thread's pick, else the column's),
  when it speaks and the thread may use it; Escape closes the voice
  drawer first, and focus goes back to the link. Under them `VoicePick`
  (src/Settings.tsx) picks the voice in place: one **Voice** select when
  every voice of the model speaks all its languages (Qwen3-TTS), listing
  the voices of every such model the thread may use, grouped by model; a
  voice on another model is saved on that model and switches the thread's
  Read aloud to it. Otherwise a select per language. It reads the
  model's settings again when the voice drawer closes.
- **Question cards** (`src/Question.tsx`, principles 1 and 6; ux §6): a
  `threads ask` call shows its question, optional muted context and each
  option's label and consequence. Only the recommended option is primary,
  marked **Recommended**; on phones options stack full width at `--tap`
  height. A tap posts `{ option }` to `…/questions/:n/answer`; while it
  saves every option is disabled. The closed card keeps the question and a
  check with the chosen label, **Answered in words.**, or **Withdrawn.**
  `MessagePage.questions` supplies state, joined by the call's entry number;
  a card still in the running turn takes its state from its tool's
  `tool_end` (`question` on the live part), so it can be answered while the agent's
  words after it still stream. The settings event reloads the page only
  between turns, and an answer given mid-turn doesn't reload the thread (a
  reload would drop the reply being written): the card closes by itself and
  the turn's end reloads. The answer's live copy drops its
  `[Answer to q:<n>]` mark and shows as the person's message. An open
  card participates in the pending bar; the sidebar shows Waiting on you.
  A project's thread card reads the question from that thread's messages
  (paging back to the call if needed) and offers the same answers without
  leaving the project chat. Question changes refresh the thread list and
  Notifications. Notifications' **Question** rows count under Needs a
  decision, with what the card says as detail (the ask's own words when it
  has them, else the recommended option's label with its consequence),
  **Open thread** as
  a link closing the facts line, and the answers as one row of equal
  one-line buttons under the text (side by side on phones too, wrapping to
  a grid), recommended first: only it is primary, each with its
  consequence as a tooltip. Private questions follow the Private
  filter. A selection containing a question offers no bulk action.
  A root step's and a secret's card (`run_as_root`, `run_with_secret`) show
  the call's `why`, then `SecretField`: the label (the secret's name, or
  **Password** on a root step) with the lock icon carrying the tooltip, a
  masked input (a textarea masked with `-webkit-text-security` for
  `lines`) with **Show**, and on a root step **Keep for**, a text box of
  digits clamped to 0 to 60 on blur with "min, of 60" (no spinner), or,
  when `QuestionState.kept` says one is kept, "Kept · <n> min left" with
  **Forget** (`DELETE …/questions/:n/run`). Run comes first and
  recommended, disabled until something is typed or a password is kept; it
  posts the field's text as a `Blob` (raw bytes) to `…/questions/:n/run`
  with `?keep=`, then clears the field. The consequences name the agent with
  `agentName()` and use no pronouns.
- **The plan card:** a `propose_plan` request shows "Plan", its step count
  when it has numbered or bulleted steps, the plan as prose, a primary
  "Go ahead in…" whose menu offers Ask, Accept edits or Auto, Keep planning,
  and the time left. Its tool marker stays hidden until it is answered.
- **Waiting for an answer:** when the latest card waiting for the agent's answer (a
  plan, an approval or a question) has scrolled out of view, a thin accent bar across the
  top of the conversation says "Plan waiting for your answer" (or
  "Approval…") and scrolls to it. It follows the cards themselves (a
  MutationObserver on `data-pending`), so a card that goes away, answered or
  dismissed, takes the bar with it.
- **Opening at the latest:** a thread opens at its newest message and follows
  the bottom while anything grows (new text, a picture or diagram loading, the
  header filling in and shrinking the conversation's box), until the person
  scrolls up more than 80 px. Only scrolling changes that (theirs, Jump to latest,
  a jump to a message), never a change of size (`useStickyScroll` in
  `src/Thread.tsx`, with a ResizeObserver on the box and its children). For a
  second after the person presses a control in the conversation (a marker, a
  run, Show more), that control holds its place instead, so what it opens
  stays in view, and whether they still follow the bottom is measured afresh.
- **Jump to latest:** when new messages or streamed text land while the person
  has scrolled up, a small secondary **Jump to latest** button at the foot of the
  conversation offers to take them back down to the latest text
  (`useStickyScroll` in `src/Thread.tsx`; docs/ux.md §6). Clicking it scrolls to the
  bottom, and it is gone once the person is at the bottom again by any means.

A content refusal's image marker says "The model declined this image." (never
the code) and the small text
links Edit message, Resend and Try <model> (ux §5's agreed action exception
and §6's image row). The server computes choices from the current task list. Edit message appears only for the last user message
and puts it in the composer, above any unsent text, through an in-memory event; Resend repeats
the image call, Try selects the next eligible endpoint. Resend shows at once;
the other two join it when the options arrive. Busy calls hide the links. Both retries save results in the conversation and recheck consent.

After a partial refusal the marker gives the number of images left.
Resend and Try request that number. A clarification from Codex has no
refusal marker.

## History

`src/History.tsx` supplies the heading link and shared history list for sleep
runs, journal entries, memory versions (including WAKE and journal versions),
model calls and finished downloads.
Each preview shows its newest entries, as many as its section names (Downloads
shows 20). **Show all** is a plain link in the History eyebrow's row, at its
right edge, hidden once the preview shows every entry. The page has a **Search**
field and numbered secondary **Page** buttons with “Page n of m” in mono;
large page counts show the ends and nearby numbers. Search resets to page 1
and requests after 300 ms; the APIs filter, page and return totals. Rows keep
their existing appearance and actions. Older memory versions show their
position as N of M (page offset plus row index, of the filtered total),
while the current version says current. No new widgets, icons or captions.
`…/history/journal[/<pool>]` lists journal entries and links each to its
memory page. Kept releases are bounded, and current routines and runs in a
thread describe active work.

## Look

`src/app.css` holds the design tokens as custom properties and follows
[docs/ux.md](ux.md): IBM Plex Sans and IBM Plex Mono, self-hosted from the
`@fontsource` packages (their licence ships as `OFL.txt`); type sizes 22,
15, 14, 13, 12 and 11; three button looks (primary, secondary, link) plus
icon buttons; one 16 px line icon set in `src/icons.tsx`, never a text
glyph; labels are nouns and hints are tooltips. A primary action uses a solid
accent. Secondary actions have no border, with a subtle fill on hover
or press. The current row keeps its tint and keyboard focus gets an
outline. Text fields and the message box have a 3:1 boundary (`--edge`).
Drawer selects keep their arrow. Separators and cards use `--line`. Text colours meet 4.5:1 in both themes. The accent is the user's
(`--user-accent`), lightened in dark mode; cloud, local and private keep
fixed colours. The theme follows the device unless the user overrides it.

Drawers use `DrawerClose` in the header and, for forms with an explicit
submit, `DrawerForm` in `src/ui.tsx`. The fields scroll while the header and
actions stay visible. The primary is last. Thread settings apply at once,
including inside disclosures. The header names the thread and its pool.
From 1100 px an open drawer takes its width from a single conversation.
With the panel open or on narrower screens it overlays its column.
From 760 px up the sidebar's right edge drags it from 200 to 440 px (248
to start), the same `Divider` as the panel's, the width kept in
`localStorage` (`lyrica.sidebar-width`); the grid holds it to 40 % of the
window (never under 248 px) and, beside the panel, to what leaves the
conversation 48ch. Below 760 px the sidebar and drawer become overlays, and the model picker
spans the screen. Touch screens get 44 px tap targets. The app is sized to the visual
viewport (`--vvh`, for iOS) and the page asks for
`interactive-widget=resizes-content` (for Android), so the composer stays
above the keyboard, and the login and unlock card scrolls. `public/manifest.webmanifest` makes it installable. Reduced motion
turns animations off.

## Checks

- `npm run typecheck` covers `web/` (`tsc -p web`), and `npm run build` builds
  it.
- `web/test/` has the unit tests (45 files; these are examples): the stream reducer (`live.test.ts`), memory
  links and word diffs, mentions, which paths become links, which code
  blocks get Copy and what it copies (`codeblock.test.ts`), a checklist's
  count and current step (`checklist.test.ts`), question card states and
  notification options (`question.test.ts`), the welcome cards' empty states,
  hidden sleep pools and backend presets (`cards.test.ts`), routine facts and paused
  schedules (`routines.test.ts`), the recorder's context
  fallback and clip limit (`voice.test.ts`), and flyout placement and hover intent (`flyout.test.ts`).
- `npm run e2e -w @lyrica/web` runs Playwright (after a build). The upload
  test needs `gocryptfs`, as `lyricad` does. The specs are
  `web/e2e/web-chat.spec.ts` (a thread's replies and their counts,
  routines, the sidebar, skills, images and clips, dictation and Read aloud),
  `web-messages.spec.ts` (a message's menu, pins and reactions, runs of
  tool calls, removing turns, child threads, models and modes, scrolling),
  `web-workspace.spec.ts` (the composer and header, search, memory,
  settings, accounts, machines and users, project threads, sources),
  `web-projects.spec.ts` (the home page, the sidebar, projects, the split
  view, sharing and sleep), `web-files.spec.ts` (project files, the Files
  panel, the file viewer, export and import), `web-models.spec.ts` (Models,
  model hosts and cloud providers) and `web-admin.spec.ts` (Administration,
  question and run cards, push, users, Reset, Status and updates), sharing
  `web/e2e/helpers.ts`, plus `setup.spec.ts`. Each runs its tests in
  order. Each project in `playwright.config.ts` (every `web-*` spec at phone
  390×844 with touch and at desktop 1280×800, and a desktop one for
  first-run setup, on ports 17341 to 17350, 17441 to 17450 and 17391, clear of `lyricad`'s own
  ports, which a sandbox can't reach even on its loopback) gets its own real `lyricad` from
  `web/e2e/serve.ts`, on a temporary runtime with a fake model server, which
  also serves a fake speech endpoint (whisper and kokoro, under `/speech/v1`,
  and `/speech/down` to make it fail). Its nightly sleep time is set half a
  day from its start, so no run reaches it. Chromium runs with a fake microphone.
  `E2E_PROJECTS=phone-chat,desktop-chat` runs only those projects and starts
  only their `lyricad`s; CI runs each spec as a job of its own this way.
- Push e2e checks cover Save, masked saved credentials across reload, Send a
  test, inline receiver failure and recovery, and Turn off at both widths.
  Browser API interception supplies the Push contract and forwards test
  POSTs only to a local fake receiver; daemon tests separately cover the real
  routes, validation, encrypted storage and sender. Phone targets and
  horizontal overflow are checked. `SCREENSHOTS=<dir>` saves
  `push-settings-1280.png` and `push-settings-390.png` with the failure line.
- Question-card e2e checks use the fake model's `ask:`, `ask twice:` and
  `start ask:` commands with the real daemon. At both widths they cover
  option taps, persisted collapsed cards, answers in words, Notifications,
  project-card answers and withdrawal on replacement and Resolve. They
  check phone target sizes and horizontal overflow. `SCREENSHOTS=<dir>`
  saves open, answered, Notifications and project-card views in that folder.
- For development, `npx tsx web/e2e/serve.ts 7340 7350` starts the same
  throwaway `lyricad` (passphrase `correct horse`, login `ada` / `pw`), and
  `npm run dev -w @lyrica/web` serves the UI with `/api` passed to it.
- `npx tsx web/e2e/shot.ts [page]...` (after a build) saves screenshots of
  ada's pages from that same throwaway `lyricad`, at both widths, light and
  dark (see docs/workspace.md for the harness repository). `--routines` seeds synthetic
  display labels; `routine-popover`, `routine-purpose`, `routine-settings`
  and `routine-settings-purpose` capture both routine surfaces and their
  open purpose tooltips, including long, paused and legacy rows.

A project sandbox command card offers secondary **Always allow `<prefix>`**
between Allow and Deny, only when lyricad supplied `alwaysAllow`. It answers
with `alwaysAllow: true`; the prefix is never sent back. Commands uses the
existing segment and Remove icon (UX rules 2–3), its home in rule 6 and one
Save with validation in rule 7; rows wrap at phone width (rule 8).

Empty project chats show the welcome card (principle 1): Set up from recent
work, Add repository using the existing popover, and Make a plan (`POST …/plan`, one call) opening a
Plan thread (whose Suggested threads card reads the project's overview for what it has started), under a plain "First steps" line. Recent work uses the existing dialog, full screen on a phone,
with ten eligible same-pool threads ticked initially. Only the selection is
sent with the short setup message; lyricad adds the directions to that turn's context. Closing the dialog refocuses its button, and with no recent work it offers only Close. Fold in calls render suggestion rows, each loaded on its own (an unreadable thread drops its row, and once the rows load the heading and Fold in all count only the rows left, with no card when none are); applied
rows disappear, and access losses appear under their titles. Fold in and Fold in all open a
confirm dialog (threads and their child threads, the losses with a "Give <project> access to these" checkbox that widens the project through its settings route before folding), which stays open when the agent's reply ends and the stored copy replaces the card (the conversation holds which rows it asks about, by call ID); the card's Cancel dismisses it in this browser, kept in local storage by call ID (the newest 100), so it stays gone after a reload.
Continue as project (C), beside Make project… with their distinct tooltips,
asks in a dialog, then opens the new project's settings. Drafted Instructions populate their
field without applying it; Save applies edits and Discard draft clears
the draft. Model settings use the current preset API.

A project thread card shows a muted “No worktree: <reason>” line when a code
thread could not isolate a granted host folder (docs/ux.md §6, existing thread
card). A thread with repositories and no writable host folder shows none,
since it works in its own clones. This adds no control.
