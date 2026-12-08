# Brief: Web UI 2 (the Models page, Sleep and images)

**Status:** All parts merged, from #80 to #318 (see the Handoff notes). The "remaining parts" designs below are history.

**Removed 2026-12-07:** the portrait photos (`photos-of-me/`, its cloud setting, daily card, marks and Settings page) described below are gone; photos of the user are ordinary images (DESIGN, "Photos of the user").

**Thread:** Web UI. **Branch:** `feature/web`. Each part is its own PR,
started when its API lands:

| Part | Needs |
|---|---|
| Models page | Models 2's API |
| Sleep section | Sleep's API |
| Images and portrait photos | Images' API |

**Read first:** docs/briefs/web.md and docs/web.md, DESIGN.md ("How the web UI
looks", "Models and endpoints", "Sleep" and "Images"), and the API in
`daemon/src/api.ts`.

**Read first, every time:** docs/ux.md. A PR that touches the interface
follows its checklist.

## Goal

The web UI shows what the new back ends do, in the agreed look, and works on a
phone (principle 1).

## In scope

0. **The look and the shell**, from the app mockup
   (https://claude.ai/artifact/96BoPXPoxL2LDBg8eLxjHx) and DESIGN's "How the
   web UI looks" and "Where things are":
   - IBM Plex Sans and Mono, self-hosted in the web build (OFL licence file
     included), with system fallbacks; the five sizes; the three action
     looks; badges for state only; no explanatory captions.
   - The sidebar as described, with thread sorting (by date, last activity,
     start date, title) and the user's own groups (made and filled from a
     thread's header or a right-click / long-press menu), saved per user (a small
     API and a `thread_groups` table in `user.db`; a thread's group is a
     per-user setting, never in the pool). One Sort menu holds the sort
     choices and the General / Private / Hidden checkboxes.
   - The thread menu (right-click or long press, letter shortcuts): Pin,
     Mark as unread, Rename, Share with ›, Move to group ›, Hide, Delete.
     Pin uses the per-user thread pins that Projects (back end) builds.
     **Share with** sends a copy to another user on the server: a
     notification for them with Add to General, Add to Private and Decline;
     accepting copies the entries into a new thread in their pool, as an
     export does, and indexes it there. Nothing of the sender's memory goes
     with it. Tests: a declined share leaves nothing in the recipient's
     pools; a shared private thread lands only where the recipient chooses;
     the sender's later messages never reach the copy.
   - The header shows "Lyrica (ver. …, build …)" inline, with the date
     beneath; the daemon reports its version (package.json) and build (the
     git commit, set at build time).
   - Notifications with its count in the sidebar's top links, under Search; the user's
     button and its menu (Administration only for administrators; the
     control panel's "Server" section is renamed), Settings and Administration as
     pages with a section list (the control panel's cards move into them),
     and the Notifications page with its API: one list over what waits for
     the user, sortable, filterable, paged, with each item's actions.
   - **The thread's Files and Images panel**, as in DESIGN, with its API in
     `daemon/src/api.ts`. Everything goes through `Workspace` in a sandbox,
     so paths and symlinks can't leave the thread's folder and its grants:
     - list one folder at a time (grants can be large), search names (capped);
     - serve a file (the Images route), and a thumbnail made by the daemon
       and cached in the thread's folder under `.lyrica/thumbs/`, which the
       panel doesn't list;
     - upload to a folder, make a folder, rename, delete several, and
       download several as a zip streamed straight to the response, never
       written to disk;
     - read-only grants refuse every change;
     - a names-only note of files added or removed since her last turn,
       placed in her next turn.
     Tests: `..` and symlinks can't escape for upload, rename or delete; a
     read-only grant refuses changes; the zip leaves no temp file; a panel
     upload reaches her next turn as names only; another user's thread files
     are refused.
   - The thread view's message actions, mode picker, "+" switches, thinking
     control, pins and the removal confirmation come with the back-end briefs
     that add them (Modes, Child threads, Models 2).
1. **The Models page**, built from the revised mockup
   (https://claude.ai/artifact/U3xANiSAFje8cuinWpHo7V): Overview, Tasks
   (Private and General), Text models, Image models, Hosts and endpoints,
   Downloads, Clean up and Recent calls. It replaces the control panel's
   Endpoints and Model profiles sections.
   - Hosts and plain endpoints with live status: per-GPU VRAM bars, models,
     pause and resume, a dashboard link, and editable addresses.
   - **Add endpoint**, with the plain-HTTP warning.
   - **Add model host**: addresses, pairing code, then the paired
     fingerprint.
   - Tasks: a table of tasks against Private and General threads; each cell
     shows what answers now and opens a side panel with its ordered list
     (drag or arrows to reorder, add, remove) or **Same as** another task.
     Pickers offer only suitable models.
   - **Image models**, a tab of its own: recipes, and parts by type
     (checkpoints, diffusion models, text encoders, VAEs, LoRAs, unused
     files), filtered by architecture; each recipe opens to its copies and
     their parts, with Change within a slot (and Download another), Add a
     part (a LoRA with strength, or a VAE or encoder for a checkpoint),
     removing parts, a To review page for proposals (bulk Use, Download parts and Ignore, grouped by host, paged), missing
     parts to download, and Delete that says what it keeps; Download model
     with Starter recipes, Hugging Face, Link and Scan folder.
   - **Downloads**, a tab of its own with a count while anything runs:
     Download text model, Download image model, Accounts (hub tokens),
     progress with Cancel, finished downloads and deletions, Clear finished.
   - **Text models**: one row per model, opening to its copies with their raw
     names, where groups are made, reordered and undone; finetunes in rows of
     their own, linked to their base; flagged copies and **Not this model**;
     search, filters and stars; each copy's **Settings**: how it answers
     (with each value's source and a per-user override) and, on a model
     host, how it's served, with its placement and Reload now;
     **Download model** (host, source, repository lookup with file choice,
     the saved token for gated repositories, progress); **Delete** with a
     confirmation that lists where the copy is used; **Accounts** for hub
     tokens.
   - Clean up, as in the mockup.
   - Recent calls, with fallback notes.
   - A mode picker beside the message box (Ask, Accept edits, Auto, Plan;
     Shift+Tab cycles) and a "+" menu of switches (Web search, Internet for
     commands, Images), once the Modes brief lands.
   - A thinking control in the message box (Off, Low, Medium, High; only
     the current model's levels; hidden when it has none), and a note beside
     the model badge when a fallback couldn't think.
   - The thread's model badge shows which model actually answered, and when
     a fallback was used.
2. **The Sleep section** in the sidebar, as docs/sleep.md describes:
   - her **items** at the top: what she'd like to raise after a night, each
     with **Start a chat** and **Dismiss**, and a badge on the section while
     any are new;
   - for each run, per pool: its status (or why it was skipped), notes added,
     pages changed with a diff, questions, the dream and the WAKE, each
     linking into the memory browser;
   - **Sleep now**;
   - the per-user scheduled or manual setting, and the administrator's sleep
     time.
3. **Images.**
   - Inline images in messages, with a full-size view, and progress while
     one is made.
   - A **Portrait photos** page: upload, view and delete the photos, plus the
     Never, Ask once a day and Always setting, explained in plain words.
   - The ask-once-a-day prompt uses the existing permission prompt, worded
     for photos.
4. **Phones.** Every part is checked at 390×844 with Playwright, like the rest.

## Out of scope

- The back ends.
- The host's own dashboard (Model host thread).
- Voice (dictation, voice conversation, Read aloud): the mockup's buttons
  are placeholders, not built here.

## Done when

For each part:
- typecheck, tests, build and Playwright pass in CI;
- docs/web.md describes what exists;
- the PR shows a screenshot at desktop and at phone size.

## Designs for the remaining parts (all built)

Written 2026-10-12 so an Opus thread can build each part without a design
pass. Each is one PR, in this order, after the pre-deployment batch. Every
part follows docs/ux.md; the strings below are the ones to use. Playwright
hooks follow the Models area's pattern (`data-*` on rows and cells).

### Text models (PR C)

The tab `models/text`, from the Models mockup's Text models view and the
API `GET …/library/text` (`TextLibrary`, `LibraryEntry`), `PUT
…/offerings/:id/star`, `PUT …/offerings/:id/separate`, `POST
…/offerings/:id/delete-copy`, the groups routes, `GET|PUT
…/offerings/:id/settings` (`OfferingSettings`) and `GET|PUT
…/offerings/:id/serving` (`ServingSettings`, #157).

- Header: facts "<n> models · <c> copies on <e> endpoints · <g> groups ·
  <s> starred" (numbers in `.num`); one action **Download model** (the
  one primary of the tab) that goes to the Downloads tab's Download text
  model page (PR D) with the tab as the way back.
- A banner (the Models area's banner, `info` dot) when the library reports
  the same file on several hosts: "The same file is on several hosts for
  <name links>. Group them?" with the names as links that open the row.
- Filters row: a search box (label "Search models", placeholder "Search by
  name or file"), chips Any endpoint / per endpoint, chips Local, Cloud,
  Vision, Starred (aria-pressed). The list: "New and starred first, then by
  name"; **Show <n> more of <m>** in a more-row at the foot (40 a page).
  Empty: "No models match."
- A **row** per `LibraryEntry`: a star button (☆ / ★, aria-label "Star
  <name>" / "Unstar <name>", `PUT …/star`), the name with at most two pills
  (`New`, `gone`, `parts missing` never here; `finetune` when `base` is
  set), a facts line "<kind words> · group of <n> | <n> copies · built on
  <base> · <endpoint names>", and a chevron; the row opens in place
  (aria-expanded) to its detail.
- Detail: a `stack-table` with columns Order (only in a group), Copy,
  Quantisation, Context (`.num`), Vision and actions. The Copy cell: the
  endpoint name with its kind mark, pills New / gone / same file, the raw
  name in `code.raw`, then a cap line "downloaded by Lyrica" or "shared
  folder" · a **Settings** link (opens the drawer below) · the warn text
  "the file records no finetune, but its name suggests one" when
  `flagged`. A cell whose value differs between copies gets class `diff`
  (a light background). Actions: in a group, **Move up**, **Move down**
  (icon buttons ↑ ↓) and **Remove from the group** (×, disabled on the
  last member); outside one, **Add to group** when the row has a group;
  a ⋯ menu with **Not this model** (`PUT …/separate`; the copy becomes a
  row of its own with "Separated from <name> · Undo") and **Delete from
  host…** when `downloaded`. Under the table, one warn line per group
  mismatch, exactly: "Mixes local and cloud: a private preset or the Private
  column uses only the local copies, a general preset or a Custom column
  uses all of them.", "Quantisations
  differ: answers can vary a little between copies.", "Context windows
  differ: long conversations skip the smaller copies.", "Only some copies
  can see images: calls with images skip the others." Then the group
  suggestion note ("Same file on each host · checksum <8 chars>…" or
  "Same name only"; **Group** and **Not the same model**), the lineage
  line ("Finetune of <link>." or "Finetunes: <links>."), and for a group
  the line "Group · shared with every user | only you" with **Rename** and
  **Ungroup**. Speeds from `copies[].speed` go in the Copy cell's cap
  line as "<n> tok/s" when present, never a column.
- **Delete from host…** is a dialog: h2 "Delete <name> <quant> from
  <endpoint>?", "<code>raw</code> is deleted from the host, which frees
  <GB>. It's loaded now, so it's unloaded first." (second sentence when
  loaded), "Used in <lists>. Those lists skip it from now on, and the
  group keeps its other copies." or the muted "Nothing of yours uses
  it.", and on a shared host "This host is shared, so other people's lists
  skip it too." Buttons Cancel and the danger primary **Delete**. The
  first call to `delete-copy` without `confirm` gives `usedIn` for the
  dialog; the second, with `confirm: true`, deletes.
- The copy **Settings drawer** (`aside.drawer`, aria-label "Settings for
  <name>"): h2 "<name> <quant>", cap "<endpoint> <kind mark> · <code>raw
  name</code>", a Close button. On a model host and a text model, a
  segmented control **Sampling** | **Serving** (tooltips "Temperature and
  the other sampling settings, sent with every call" / "Placement,
  context and memory on the host"); elsewhere Sampling only, without the
  control.
  - **Sampling**: on a shared endpoint a segmented **Yours** | **Everyone's**
    (administrators only see Everyone's; `scope` mine|shared). Eyebrow
    Sampling, one `.srow` per `AnswerSettings` key in this order and with
    these labels: Temperature, Top-p, Top-k, Min-p, Repeat penalty,
    Presence penalty, Frequency penalty, Maximum reply length, Seed, Stop
    strings (text). The placeholder is the inherited value (shared, else
    the endpoint's); the small source word after the label is "yours",
    "shared" or "everyone" from `sources`; a key in `dropped` is shown
    disabled with the word "not sent". One **Reset** link at the group's
    foot (tooltip "Back to the shared values" or "Back to the endpoint's
    defaults"). On a plain endpoint a second group, eyebrow Context, with
    **Context window** (tokens, placeholder the discovered value, the word
    "set by hand" when `contextWindow.source` is hand).
  - **Serving** (`ServingSettings.settings` is the host's object; keys as
    host/API.md names them): eyebrow "Placement · <server>" with a
    segmented **Auto** | **Choose GPUs**, then the GPU checkboxes "GPU <n>
    · <card> · <GB>" (disabled with "· doesn't run <server>"), the row
    **Split ratio** (llama.cpp, placeholder "even") or **Parallelism**
    (vLLM: Tensor parallel | Pipeline parallel) when more than one GPU is
    chosen, **Memory share** (vLLM, %, 5–95), the check **Pinned**, and
    an estimate line (role status) from the host's answer when the API
    gives one, else none. Eyebrow Memory: **Context length** (tokens, unit
    "of <max>" in the row's format, e.g. "of 1,048k"), then #157's rows
    **Stretch** (number, unit "×", maximum from the host, tooltip "YaRN.
    Applies to every request, so publishers suggest it only for long
    contexts.") and **Original context** (tokens, placeholder the trained
    length); a recommended value is the placeholder with the small word
    **recommended** after the label while the field is empty, "yours"
    once typed; a **Look up** link beside Reset in the eyebrow line fills
    them (`POST …/lookup`; on `need_repo` a popover with one field
    **Repository** and a Look up button). llama.cpp also has **KV cache**
    (F16 | Q8_0 | Q4_0), **GPU layers** (unit "of <n>") and the check
    **Flash attention**. Eyebrow Throughput: **Parallel**, then **Batch
    size** (llama.cpp, tokens) or **Max sequences** and **Data type**
    (vLLM: Auto | BF16 | FP16). Eyebrow Template: **Template** (From the
    model | Custom file…). Foot: Cancel, **Save and reload** (only when
    the model is loaded and the serving draft changed; tooltip "Reload the
    model with these settings now"), the primary **Save** (tooltip "Sent
    with every call to this copy" on Sampling, "Applies at the next load"
    on Serving). A refused save shows the host's reason as the drawer's
    error line; `above_recommended` shows it with a **Save anyway** button
    beside Save. A toast "Saved." or "Saved. Reloading <name> with the new
    settings." after.
- The speaking model's drawer (VoiceDrawer, in ModelsFrame.tsx) stays
  where it is; a speak-capable copy's Settings opens it.
- Phone: the table stacks (`data-h` labels), the drawer is full width, the
  segmented controls wrap.
- docs/ux.md: §4 names Text models, Download model, Star, Unstar, Group,
  Ungroup, Rename, Not the same model, Not this model, Delete from host…,
  Add to group, Remove from the group, Separated from, Undo, Yours,
  Everyone's, Sampling, Serving, Save and reload, Stretch, Original
  context, Look up, Repository, recommended; a §6 row "A text model's
  copies, groups and settings".
- Tests: the e2e Models test gains the Text models tab (the fake endpoints
  give two text models; star one, open its detail, open Settings, change
  Temperature and save, see "yours"); the Serving tab needs a host and is
  checked by hand on the owner's host; a vitest for the group warn lines.

### Image models and Downloads (PR D)

From the mockup's Image models, To review, Download image model, Downloads
and Accounts views, and the API `GET …/hosts/:id/images`, `POST
…/hosts/:id/recipes/:recipeId` (`RecipeAction`), `POST|GET|DELETE
…/hosts/:id/downloads` (`DownloadInput`), `GET …/hosts/:id/hub/files`,
`GET|PUT|DELETE …/hub-tokens` (`HubTokenInfo`).

- **Image models** (`models/images`): header facts "<n> models (recipes) ·
  <p> parts on <h> hosts · <g> groups", and when proposals exist a link
  in accent text at the end of the facts, "<n> to review" with the count
  in mono; the header action **Download model**
  (to the Download image model page). A segmented **Models** | **Parts**,
  the search box (label "Search image models", placeholder "Search by
  name or file") and architecture chips (**Any architecture** then one per
  architecture the hosts report).
  - Models: a row per recipe as Text models' rows (star, name, pills "to
    confirm" / "parts missing" (warn) and New, facts "<architecture or
    cloud> · <capability words> · group of n | n copies · built on <base>
    · <hosts>"), opening to one **copy block** per host: head "<host>",
    cap "template <t> · <defaults>", actions **Add a part** and, when Lyrica
    downloaded it, the danger **Delete**; for a proposal instead the
    primary "Download the missing parts (<GB>)" or **Use this recipe**,
    and **Ignore**, with the meta line "Lyrica found the diffusion model in
    the shared folder. It needs these parts before it can run." or "Lyrica
    found these files in the shared folder and matched them. Nothing runs
    until you confirm." Then a `partrow` per part: role (Checkpoint,
    Diffusion model, Text encoder, VAE, LoRA; a slot or "strength 0.8" in
    small), `code.raw` file, cap "<precision> · downloaded by Lyrica |
    shared folder · also used by <names> · used instead of the checkpoint's
    own <role>", the size, and **Change** (encoders and VAEs; becomes a
    select of the host's matching parts with a last option "Download
    another…") and **Remove** (LoRAs and added parts). A missing part is a
    row with "Missing on this host" in warn text. A cloud image model's
    detail is one line: "Runs on <endpoint>: there are no parts to manage.
    Portrait photos go to it only as your setting allows." Lineage:
    "<base link> with a LoRA built in. Its results differ, so it's a model
    of its own, linked to its base."
  - Parts: chips Checkpoints, Diffusion models, Text encoders, VAEs, LoRAs,
    Unused files, each with its count in `.num`; a row per file (mono
    name, "<host> · <architectures> · <precision> · <GB> · downloaded by
    Lyrica | shared folder · trigger “<word>”", cap "Used by <recipe
    links>" or "Not used by any recipe"), the danger **Delete** only for a
    file Lyrica downloaded that nothing uses. Empty: "Nothing here."
  - **Add a part** is a dialog: h2 "Add a part to <name>", a segmented
    control of the roles the recipe can take (LoRA always; VAE and Text
    encoder for a checkpoint without one), a radio list of matching files
    on that host (raw name, trigger word, size) or "No <role> for <arch>
    on <host> yet.", the line "Need another? Download one from the Image
    models page." with Download one a link, for a LoRA a **Strength**
    range 0–1.5 step 0.05 with its value in `.num` and the check "Save as
    a new model, keeping <name> as it is"; Cancel and the primary **Add**.
  - **Delete** (a recipe) is a dialog: "Delete <name> from <host>?",
    "Deletes <files>, which frees <GB>." then "Keeps <files> (<recipes>
    use it | not Lyrica's)." and the uses line as Text models; Cancel and
    the danger primary **Delete** (`RecipeAction` delete).
  - **To review** (`models/images/review`): facts "Image models (link) ·
    <n> found on your hosts"; search, chips **All <n>** / **Ready** /
    **Parts missing**, the architecture chips; rows grouped by host with
    an eyebrow "<host> · <n>", each with the name and the pill "ready" or
    "<n> parts missing · <GB>", facts "<arch> · <capability> · <main
    file> with <other files>", the action **Use** or **Download parts**
    and a ⋯ menu with **Select**, **Details** and **Ignore**; 50 a page
    with **Show <n> more of <m>**. Empty: "Nothing to review." Selection
    follows docs/ux.md's home for bulk selection, as Memory and Files do:
    Ctrl- or Cmd-click and Shift-click select rows, Select in a row's ⋯
    (or its long-press menu on a phone) starts selecting, and a bar at the
    foot names "<n> selected" with **Select all** ("Select all <n> shown"
    when paged), **Use <n> ready** (primary), **Download parts (<GB>)**
    and **Ignore**. No checkboxes.
  - **Download image model** is a page (`models/images/download`, Back to
    where it came from): **Download to** (a select of hosts, "<host> ·
    <GB> free"), a segmented **Starter recipes** | **Hugging Face** |
    **Link** | **Scan folder**. Starter recipes: cards per starter the
    host offers with its parts and total size, parts already on the host
    marked "already here" and not counted; Hugging Face: Repository +
    **Look up**, then the file list as the text page (checkboxes here are
    file picks); Link: "Link to the file" and "SHA-256, if the page lists
    one"; Scan folder: **Scan now**, then what it found as To review rows.
    The primary **Download**, Cancel.
- **Downloads** (`models/downloads`, with a count on the subnav link while
  anything runs): header facts "<n> running | Nothing running · <m>
  finished", actions **Download text model** and **Download image model**,
  both secondary (the queue is the page, so it has no primary).
  Section Queue with **Clear finished** (a link) when anything finished;
  eyebrows In progress and Finished; an item: "<label>" bold, "from <source>
  to <host>", a progress bar (role progressbar) with "<phase> · <GB> of
  <GB>" in `.num` and **Cancel**; finished: a status as a dot and a word
  (docs/ux.md §5), **Verified** (green dot) or **Unverified** (amber dot)
  with "no checksum given" muted after it, then <GB> · **Ready** (green
  dot) · "in the group “<g>”" or the link "Add to the group “<g>”";
  cancelled: **Cancelled** (grey dot) alone; a
  deletion: "deleted from <host>", "<GB> freed. Lists that named it skip
  it." Empty: "No downloads yet. Start one from a
  library's Download model button, or here." The list is `aria-live`
  polite and polls `GET …/downloads` every 2 s while anything runs.
- **Download text model** is a page (`models/downloads/text`): **Download
  to** (hosts with free space; "This host is paused. Downloading doesn't
  use the GPU, so it still runs." when paused), a segmented **Hugging
  Face** | **ModelScope** | **Link**; Repository (placeholder
  "unsloth/Qwen3.8-27B-GGUF, or the page's link") + **Look up** (`GET
  …/hub/files`), then a radio list **File to download** (label, note such
  as "the usual choice", pills "already on this host" / "not enough
  space", size), the gated banner ("Gated on Hugging Face. Using your saved
  token (••••<last4>). Accept the model's licence on Hugging Face first."
  or the token field "Access token" with "Save it for next time"), the
  refused line from the host; Link: "Link to the file", "SHA-256, if the
  page lists one". Errors as the mockup words them ("That isn't a
  repository. Use owner/name, or paste the page's link.", "Look up the
  repository first.", "Choose a file.", "This repository needs a token.",
  "Not enough space on <host>.", "Use an https link to one .gguf or
  .safetensors file."). Primary **Download**, Cancel; a started download
  goes to the Downloads tab.
- **Accounts**, a section at the foot of Downloads: a row per hub (Hugging
  Face, ModelScope): "Token saved · ••••<last4> · every user | only you" or
  "No token", with **Replace** and the danger **Remove**, or **Add token**;
  editing is inline: "Access token (read-only is enough)", a segmented
  **Only you** | **Every user** (administrators), Save and Cancel.
- Phone: rows stack; the toolbar wraps; pages are full width.
- docs/ux.md: §4 names for the controls above; §6 rows "Image models,
  recipes and parts", "Downloads and hub accounts". The README line for
  image model management moves.
- Tests: the e2e has no host, so Image models and Downloads are checked
  with a fake host answer in `web/e2e/serve.ts` (one recipe, one proposal,
  one download in progress) and by hand on the owner's host; vitest for the
  download item wording.

### Copy on code blocks (pre-deployment batch)

Messages render with react-markdown; fenced code is a `pre > code` the app
mockup doesn't draw (its only Copy is the message-level one). Design:

- A fenced block gets a header strip inside the block's top edge: the
  language name on the left as a cap in mono when the fence names one
  (nothing when it doesn't), and **Copy** on the right as a small
  secondary button (ux.md §3: nothing pressable is plain grey text),
  always visible, 44 px touch target on coarse pointers. Copying puts the
  block's text on the clipboard and swaps the label to **Copied** for
  2 s, no toast. `aria-label` "Copy code" and "Copied". (Built in PR 19.)
- The block itself: 12 px/1.5 mono, the tool background, 8 px radius,
  `white-space: pre`, horizontal scroll inside the block only; the header
  strip stays put while the code scrolls.
- Tool-call results and the permission card's `pre` keep no Copy (a
  result is read, not reused); the Files viewer gets none either.
- docs/ux.md: §4 names Copy code, Copied; §6 row "Code in a message"; a
  §2 note that Copied is the one button whose label changes to show a
  result (like Stop reading), not a caption.
- Test: a vitest on the renderer (a fenced block with a language renders
  the strip; one without renders no language) and an e2e step in the
  message actions test (the fake model echoes a message with a fence; Copy
  code → clipboard permission granted in Playwright → the textarea gets
  the pasted text, or read `navigator.clipboard.readText()`).

### Message-text search (pre-deployment batch)

Before this was built, the sidebar's Search (placeholder "Titles")
searched titles in the browser only; it is now "Search titles and
messages" (Shell.tsx). The mockup's stub says "Search titles and messages"
with radios All threads / Pinned messages / Hidden threads. Design:

- API: `GET …/search?q=&pool=&limit=&before=` → `{ hits: SearchHit[] }`,
  `SearchHit { threadId, pool, title, n, who: "you" | "agent" | <display
  name>, snippet, marks: [start, end][], at }`, from the FTS index
  recall already keeps, over the user's own pools only. The server reads
  the user's saved display setting itself (`display(d, user.id)` in
  routes.ts): a pool switched off (`showGeneral`, `showPrivate`) is left
  out, and hidden threads are left out unless `showHidden` is on, as every
  page and count does; a `pool` parameter only narrows further, never
  widens. Unlogged threads are never indexed, so search can't find them.
  The snippet is the matched sentence, never more than 160 characters,
  and `marks` gives the matches as character offsets into it, so the
  browser marks them without guessing and no message text is logged.
  50 hits a page, newest first. Contract change in
  docs/contracts.md (the search route and the index it reads).
- UI: the search box keeps its place; placeholder "Search titles and
  messages". While the query is empty the list is the thread list as
  today. With a query of 2+ characters: titles match at once (as now) and
  after 300 ms the server's hits arrive; the list becomes result groups,
  one per thread in hit order: the thread row as the sidebar draws it
  (pool mark, title, time), then under it up to three hits of up to two
  lines: the who in mono small, the snippet with `<mark>`, the time in
  mono as a message shows it (HH:MM today, "11 Oct 14:32" otherwise);
  a fourth line "<n> more in this thread" opens the rest in place.
  A hit row opens the thread at that message (the existing jump, the
  message briefly highlighted). Empty: "Nothing matches." The Sort menu's
  Hidden entry gets the tooltip "Hidden threads are left out of the list
  and of search." Escape clears
  the query. The radios from the mockup are not built: pinned messages
  have the header popover, hidden pools follow the Sort menu.
- Phone: same, in the slide-over sidebar.
- docs/ux.md: §4 names Nothing matches, more in this thread; the §6 row
  "Finding a thread or a message" (replace the titles-only wording).
  README's "message search" line moves.
- Tests: a daemon test for the route (own pools only, a pool switched off
  in the display setting left out, a hidden thread left out until
  `showHidden` is on, an unlogged thread never found, snippet cap and
  offsets, no match text in logs) and an e2e
  step: send a message with a rare word, search it, the hit row opens the
  thread at that message.

### Images (after the Images back end; built in #236)

DESIGN.md "Images" and the app mockup's Files and Images panel. The back
end merged in #219: the `image` tool, the image part, the thread file route,
photos-of-me and its cloud setting. Build against docs/contracts.md as it
stands; change the contract only where the UI needs it, in the same PR.

- **Inline images**: the message's `ImagePart` (`{ type: "image", paths,
  model, tier? }`, also on `tool_end`) renders each path through the thread
  file route as a thumbnail up to 320 px tall, 8 px radius, the file name as
  its accessible name, and a cap line under it "Made with <model> · fast"
  or "· quality" (facts, not a caption) with a ⋯ menu Download, Copy path,
  Show in Files, Edit… (opens the composer with "Edit <path>: " filled, the
  Images switch on). A tap opens the existing Lightbox (filename header,
  Download and Copy path as icon buttons, ✕; no prev/next).
- **Progress while one is made**: the tool-call marker for `image` reads
  "Making an image · fast" (or quality; "Editing an image", "Upscaling an
  image" for the other actions) with the running dot; "step <n> of <m>" in
  mono after it only if the host reports steps. No progress bar. When it
  fails, the marker's error text is the reason.
- **Portrait photos** (Settings → Portrait photos, last in the list, as the
  mockup): a card with the pill "<n> photos", a grid of square thumbs
  (minmax 132 px, 12 px gap, filename cap in mono) with a ⋯ per photo
  (Download, Delete…, confirmed by a dialog "Delete <name>?") and the
  secondary **Add photos** (file picker, PNG/JPEG/WebP, several at once, at
  most 20 MB each); the select **Sending them to a cloud image model** with
  Ask once a day (default), Never, Always, saved at once; its tooltip:
  "The first time a day one would go to a cloud model, she asks first. A
  yes lasts until the end of that day." Empty: "No photos yet." API:
  `GET|POST …/photos-of-me`, `DELETE …/photos-of-me/:name`,
  `GET|PUT …/photo-cloud`.
- **The ask**: the existing permission card for `tool: "image"` (no
  thread-wide Allow), worded "Send your portrait photos to <model> (cloud)
  for this image? A yes lasts until the end of the day." with **Send
  today** primary and **Not today**.
- **The Images switch** in the composer's "+" menu gains the tooltip "Lets
  the agent make and edit images in this thread."
- **The recipe's fast/quality tag** (DESIGN.md "Images", decided
  2026-10-12): stored per recipe as `fast`, `quality` or
  both (default both); the router's tier takes the first model in the
  task's list whose tag matches and falls back down the same list; cloud
  models serve both. Its home: the Image models tab, in a recipe's block
  per host, a segmented **Use for** with **Fast** | **Quality** | **Both**,
  saved at once, and the tag in the recipe row's facts line ("fast",
  "quality" or "fast and quality"). Changing it is part of
  `POST …/recipes/:recipeId`.
- docs/ux.md: §4 names Add photos, Send today, Not today, Edit…, Making an
  image, Use for; §6 rows "An image the agent made" and "Portrait photos",
  and "Image models, recipes and parts" gains Use for.
- Tests: e2e with a fake `image` tool result: the inline image, the
  lightbox, the Edit… prefill; the photos page with an upload, a delete and
  the setting; a router test that each tier skips recipes tagged only for
  the other; a daemon test that a photo never reaches a cloud call when
  the setting is Never.

### Pin in the remaining places (built, PR 26)

Built: the thread menu's Pin/Unpin (sidebar), the Pinned group at the top
of the list, the message Pin/Unpin in the message menu, the pinned badge,
the header's "<n> pinned ▾" popover. Then built (#204):

- The thread header's ⋯ menu (and the panel's breadcrumbs menu) gets
  Pin/Unpin for the thread itself, the same `PATCH …/threads/:pool/:id`
  `{ pinned }` as the sidebar menu, with the toasts "Pinned to the top" /
  "Unpinned".
- The project chat's thread cards get Pin/Unpin in their ⋯ menu (a child
  pinned there sits first among the project's threads in the sidebar, and
  the Pinned group at the top is for top-level threads only, as today).
- The Search results (above) show pinned messages with their badge.
- No ux.md change beyond the §6 row's list of places.

### The speech drawer in the remaining places (built, PR 26)

The speaking model's Settings drawer (VoiceDrawer in ModelsFrame.tsx: a
voice per language, speed, source words, Reset) opens from an endpoint's
model list and from Text models' copy rows for a speak-capable copy (PR C
above). Remaining: the same drawer from the thread drawer's Read aloud
select (a small Settings link after the select, opening the drawer for the
chosen model, or the preset's when none is chosen). No new strings;
docs/ux.md §6 "Dictation and Read aloud models" lists the third place.

## Handoff notes

(The thread fills this in if it stops before it's done.)

- 2026-10-11, PR 1 (look and shell): done: fonts, icon set, sidebar with
  Sort menu (sorts, groups, pool checkboxes), thread menu, Settings and
  Administration pages with section lists, header with version and build,
  home message box; back end for groups, unread, sort, version. Next, each
  as its own PR: Files & Images panel (needs the Workspace API for
  listing), Notifications page and Share with, Pin (after the Projects back
  end's pins), the speech Settings drawer into the Models area, the Models
  page, the Sleep section. Open: the mockup's Sleep and Models sidebar links
  come with their parts.
- 2026-10-11, PR 2 (Projects web part 1): the project chat, its cards and
  the Project settings page, per docs/briefs/projects-web.md. Next: the
  split-view panel settled with UI review (third column from 1180 px, 360 to
  520 px, 420 to start, dragged divider, width kept per browser; anything
  looked at without leaving a conversation opens in it: the project's
  Overview, Threads, Settings and Files, a thread from a card, a mention or
  the Threads popover; breadcrumbs, Expand and Close; Esc closes; below
  1180 px the same address is the full page), then the Files panel, the
  Watching threads switch and markers once #97 lands, Notifications, Pin
  in the remaining places, the Models page and the Sleep section.
- 2026-10-11, PR 3 (the panel): done as settled: the third column, the
  divider, breadcrumbs, Open as a page and Close panel, the address carrying the panel,
  the page on its own below 1180 px (docs/web.md "The panel"). The Files
  panel becomes this column when it comes; a project's Overview and Threads
  as pages wait for a design.
- 2026-10-11, PR 4 (Watching threads): the switch on Project settings and
  the "Checked the other threads" marker, after #97 and #110.
- 2026-10-11, PR 5 (the owner's ask): messages from other threads collapse to one
  line, "Message received from <thread>", and expand on a tap; the rule is
  in docs/ux.md §6.
- 2026-10-11, PR 6 (Files panel, back end): `Workspace.files(t)` and the
  `…/files` routes (docs/daemon.md "Files"): listing one folder at a time
  with the roots, search, images, content with a no-run CSP, upload, folder,
  rename, delete, zip streamed from the sandbox, and the one-line note to her
  about what the panel changed. No thumbnails yet (the panel shows the image
  itself; a thumbnail route waits for an image library). Next: the panel
  itself.
- 2026-10-11, PR 7 (Files panel, the UI): `web/src/Files.tsx` and the
  `files` route and panel kind (docs/web.md "The Files panel", docs/ux.md
  §6; Show in thread finds the first message naming the path, on the owner's ask).
  Not built: thumbnails.
- 2026-10-11, PR 8 (files in the conversation, the owner's ask): `web/src/paths.tsx`;
  a `/workspace` path in a message links to `…/files/<encoded path>`, which
  shows the file; her images from the thread folder show in the message and
  open large (docs/web.md "Chat", docs/ux.md §6); her prompt says so.
- 2026-10-11, PR 9 (thumbnails, the owner's pick): `ThreadFiles.thumb` runs
  ImageMagick inside the sandbox and keeps the copy under `.lyrica/thumbs`,
  gone with the image on delete or rename (the owner's rule); `GET …/files/thumb`
  (docs/daemon.md "Files"); the Images grid and inline images use it and
  fall back to the image itself; `imagemagick` joins the NixOS sandbox tools
  and the Debian install. Not done: a grant-less sandbox for the thumbnail
  run (PR review's suggestion; `ThreadFiles` gets the thread's box) and a
  replaced-by-older image, which `-nt` misses. Next: Notifications, Pin in the remaining places,
  the Models page (carry the Fallback default), the Sleep section; Web:
  bootstrap on the owner's go.
- 2026-10-11, PR 10 (the owner's asks): the user menu says Lock and Log out;
  Administration → Users gets Change password…, backed by a recovery copy
  of each user's key in `self.db` (DESIGN.md "Users" and "Storage",
  contracts core/users; the owner chose this over a reset that loses data). Nothing
  for sleep or the pools changes; the privacy boundary note is in DESIGN.
- 2026-10-12, PR 26 (pin and the speech drawer): the thread header's
  ⋯ (Thread actions) opens the sidebar's own thread menu under it
  (`ThreadMenu`, which gains `end` and `onGone`), so Pin and Unpin come
  with the rest; a project's thread card gets Pin or Unpin behind its ⋯,
  and the sidebar lists a project's pinned threads first. Both say
  "Pinned to the top" or "Unpinned" in a toast, now one in the shell
  (`ctx.toast`; `Toast` moved to `src/ui.tsx`, App's notice uses it).
  The thread drawer's Read aloud select gets a **Settings** link opening
  Models' VoiceDrawer over it for the model the select shows (the
  thread's pick, else the profile's), found in `ThreadSettings.allowed`,
  so nothing more is loaded; Escape closes it first. The header's
  checklist follows Checklists, a streamed list too. The e2e covers the
  header's Pin and Unpin, a card's, and which model's settings the link
  reads; the ⋯ joins the phone's 44 px targets. Judgement calls: the
  header's ⋯ is the whole thread menu, not Pin alone (ux.md §3 puts a
  row's other actions behind ⋯, and a menu of one item isn't a menu);
  the mockup's header has no ⋯, and there is no breadcrumbs menu, so a
  thread in the panel uses its own header's ⋯, whose Delete closes the
  panel; the brief's `PATCH { pinned }` is the `PUT|DELETE …/pin` the
  sidebar already used; the sidebar menu still pins top-level threads
  only, so a project's thread is pinned from its card; the link is left
  out when the model shown isn't one the thread may use, or none
  answers; the toast goes after 4 s. Not built: the pinned badge in
  Search results, since `SearchHit` doesn't say whether a message is
  pinned and the back end is unchanged.
- 2026-10-12, PR 25 (image models): the Image models tab, To review and
  the Download image model page in `src/ImageModels.tsx`, their pure parts
  in `src/images.ts` (tested in `web/test/images.test.ts`); Downloads'
  header gets **Download image model**. Shared now in `src/ui.tsx`:
  `Dialog` (ConfirmDialog, Text models' delete and both new dialogs use
  it), `useSelection` and `useLongPress`, which Files moved onto, and
  `UsedIn` in `ModelsFrame.tsx`; RowMenu can be opened from outside (a
  right click or long press on a review row). Judgement calls: Models is a
  row per recipe name across the hosts, and a name only proposed waits in
  To review; **Delete** shows only when Lyrica downloaded the main file;
  the delete dialog works out what goes from the parts' `downloaded` and
  `usedBy`, and "Deletes nothing." when nothing would; a LoRA goes into a
  copy named "<name> + <LoRA>" unless the box is cleared; **Change** is
  offered on a proposal's present parts too; while selecting in To review
  a plain click or tap adds a row, and Escape clears; Details opens the
  copy block without its actions; Upscalers' chip shows only when there
  are any, and an unknown file's role reads "Unknown"; the mockup's
  captions are left out (ux.md §4), so after UI review the LoRA line is
  "Built on <base> with a LoRA.", a plain endpoint's is "Runs on
  <endpoint>." and Add a part links **Download another…**. Not built, as
  the API gives nothing for them: the New pill, trigger words, deleting a
  single part and a deletion's row in the queue. Found while
  building it: core read the host's `{ recipes }` and `{ parts }` answers
  as bare lists, so a real host's library failed; fixed apart, in core's
  `listIn`. The e2e answers for a made-up host's library in the browser
  (`fakeImages`). Starter recipes came later (image-settings.md, #318), and so did Star on an image model's row. Known
  gap: **Delete** needs the main file to be Lyrica's, so a LoRA Lyrica
  downloaded into a recipe whose main file is in the shared folder can't
  be freed from here.
- 2026-10-12, PR 24 (downloads): the Downloads tab, the Download text model
  page and Accounts in `src/Downloads.tsx`, their wording in
  `src/downloads.ts` (tested in `web/test/downloads.test.ts`); Text
  models' **Download model** opens the page. Judgement calls: a page's way
  back is the Models address it was opened from (`cameFrom` in
  `route.ts`, kept from the last `hashchange`), else Downloads; a split
  GGUF is one choice, and a repository without GGUF files is one,
  **Whole repository**, since a safetensors model is its folder; the
  refused lines name only files of 10 MB or more, so a README isn't one;
  a failed download reads **Failed** (red dot) with the host's reason,
  which the design didn't name; **Add to the group** offers a group holding
  a copy the strong suggestions pair the new copy with; Remove on a token
  asks nothing, as in the mockup; only the hosts the user may manage are
  listed, since a shared host's queue needs an administrator. Strings the
  design didn't give: "Nothing in it can be downloaded.", "No model host to
  download to." and "A SHA-256 is 64 hex characters." lyricad sends a hub
  only a saved token, so a typed one is saved before the download starts
  and removed after it when Save it for next time is off. Not built, as
  the API gives nothing for them: a deletion's row in the queue ("deleted
  from <host>", what it freed) and a file's note such as "the usual
  choice". The e2e answers for a made-up host in the browser (`fakeHost` in
  `web/e2e/web.spec.ts`). Next: Image models and Download image model
  (PR 25).
- 2026-10-12, PR 23 (thread checklist): `src/Checklist.tsx`, as UI review
  settled it after #185: **Checklist** and its count in the facts line after
  Context, read from `live.steps` once a `steps` event came, else the
  summary; the one popover, also from "2 of 5" after a project card's state
  word, with the current step as the card's first line; the **Checklists**
  switch under Theme. `ChildInfo` never reaches the web, so a plain parent's
  "child's card" is the child's start card (`threads start`), fed from the
  thread list's `ThreadSummary.steps`. Her `threads steps` call is a tool
  marker, not the "Message to a child thread" card the other actions get.
  The fake model's "steps: done <a>; doing <b>; todo <c>" sets a list. The
  stream hadn't listened for `steps`, `wakeups`, `context`, `offline` or
  `compacted`, so the wake-ups fact, the context meter and "No model can be
  reached" never heard from it; its list is now a record keyed by
  `ThreadEvent`'s types. Open: `later` and the other non-start actions still
  show that card.
- 2026-10-12, PR 22 (text models): the Text models tab,
  `src/TextModels.tsx`, its pure parts in `src/library.ts` (the group warn
  lines, tested in `web/test/library.test.ts`); `Frame`, the area's
  context and words, the small helpers and VoiceDrawer moved to
  `src/ModelsFrame.tsx`, so `TextModels.tsx` never imports `Models.tsx`.
  The tab reads the whole library at once, 200 a request, and filters in
  the page, since the facts line and the Starred chip need every entry; a
  star stars or unstars every copy. `HttpError.code` carries the host's
  `need_repo` and `above_recommended`. Not built, as the API gives nothing
  for them: the Quantisation column and its warn line, the New pill, Not
  the same model, a GPU's "doesn't run <server>", GPU layers' "of <n>",
  Stretch's maximum from the host (8, from host/API.md), the server's name
  (read from the raw name) and an estimate beyond the KV cache line.
  "Separated from <name>" knows the name only for the visit. Ungroup asks
  first (ux.md's consequence rule); Parallel is llama.cpp's only, as
  host/API.md has it. The e2e Text models test runs after Tasks and leaves
  nothing starred or set. Left: **Download model** in the header waits
  for PR D's page; Serving is checked by hand on a real host.
- 2026-10-12, PR 21 (message times): a stored message's header line
  (`.who.sent` in `src/Messages.tsx`) shows its time after the name, and
  after the model for hers, in mono: `wakeTime`'s HH:MM or "11 Oct 14:32",
  the full date as the tooltip (`fullTime` in `src/ui.tsx`); a streaming
  reply has none until it is stored, markers keep their lines, no day
  dividers. The name and model are the one flex item that shrinks (ellipsis,
  the model in its `title`), so the time and the actions stay on the line
  at 390 px. After UI review, the name, model and time share `.who-head`
  (no flex gap between them) and each dot is a `Sep` with even air; the
  date follows the reader's locale order, as wake-ups do. The fake model server gets `/long/v1`, one model with a long
  id, for the narrow shots; `/local/v1` and `/cloud/v1` are unchanged. The
  e2e test checks today's and another day's time with `page.clock`, not a
  long model, so no endpoint is added to the shared lyricad.
- 2026-10-12, PR 20 (message search): `GET …/search` (`daemon/src/search.ts`)
  reads the FTS index recall keeps, through the owner view
  (`PoolStore.searchMessages`; no schema change), over what the thread list
  shows; `src/Search.tsx` turns the sidebar's list into result groups, and a
  hit opens its thread at the message (`loadUntil` in `stream.ts`, the
  request kept as Show in thread keeps its own). Every word must match, as a
  word or a word's start, over what the list shows, the Sort menu's
  projects choice included. Not built: the mockup's radios. Hits are up to
  two lines, their time as a message shows it (UI review). **Show more**
  under a full page of 50 is an addition the brief didn't name.
- 2026-10-12, PR 18 (context meter): `src/ContextMeter.tsx`, the facts
  line's **Context <n>% ▾** after Group with its popover of parts, Reserve
  and Free, Measured and Last turn; `live.ts` keeps the streamed reading
  and drops it on a rewind. The fake model's window is 32,768, so the
  warn (80 %) and danger (95 %) colours were never seen in e2e. Left in
  the batch: Copy on code blocks, message-text search.
- 2026-10-12, PR 16 (drafts): the composer's unsent text is a draft on
  lyricad per thread (`GET|PUT …/threads/:pool/:id/draft`, pool schema
  step 3, cleared by a successful send), never in browser storage (the owner's
  pick, principle "No plaintext memory"). Next in the pre-deploy batch:
  context meter, Copy on code blocks, message-text search in Search.
- 2026-10-12, PR 15 (Tasks): the Tasks tab in `src/Models.tsx` (kept
  there to avoid a circular import with `Frame`), Settings → Model profiles
  removed and Settings → Sleep added for the mode select and Sleep
  fallback; `settings/profiles` redirects to `models/tasks`. The e2e Tasks
  test adds a manual `cloud-mini` model on `router` through the API and
  runs last, so the Models test's model count holds. Next: Text models
  with the copy Settings drawer and Serving rows, Image models, Downloads.
- 2026-10-12, PR 14 (Models area, part one): `src/Models.tsx` with the
  area's shell and tabs Overview, Hosts and endpoints, Clean up, Recent
  calls; Settings → Endpoints removed (its address lands on the hosts tab;
  the speaking model's Settings link lives in an endpoint's model list).
  Not yet: Tasks (replaces Model profiles; carry `watching` from #156),
  Text models with the copy Settings drawer and the Serving rows of
  docs/briefs/context-stretch.md item 8 (#157 is on main), Image models,
  Downloads. The badge reads `models/cleanup` so no tab probes endpoints
  on a timer; `models/page` is read while Models or the welcome page is open. No model
  host was available in e2e, so the host card and Add model host are
  checked by hand on a real host.
- 2026-10-12, PR 13 (the Sleep section): `src/Sleep.tsx`, the sidebar link
  with its badge, the Sleep mode select (then in Settings → Model profiles, now Settings → Sleep), the
  administrator's Sleep section moved into the same file (docs/web.md, ux
  row "What she did at night"). Memory links open the Memory page, not the
  panel: the panel exists only beside a thread. Next: the Models page (carry
  the Fallback default), Pin in the remaining places, the speech drawer.
- 2026-10-12, PR 12 (the rest of the queue in one PR, the owner's ask): the
  password follow-up (the administrator's own password, the user logged
  out); reactions on messages, hers too (DESIGN.md "Reactions",
  docs/daemon.md, docs/web.md, ux row "Reacting to a message"; pool schema
  step 2 adds `entries.reactions`); the setup page, her name and the Tailnet
  section (web-bootstrap.md); the Updates section (web-updates.md); Direct
  and Tailnet as Web access modes. Next: the Models page (carry the
  Fallback default), the Sleep section, Pin in the remaining places, the
  speech drawer.
- 2026-10-12, PR 11 (Notifications and Share with): `thread_shares` in
  `self.db` holds a sent copy until the recipient adds or declines it;
  `GET …/notifications` lists what waits (docs/daemon.md "Share with and
  Notifications"); the sidebar count, the welcome card and Settings →
  Notifications (docs/web.md). Not in the list yet: downloads, clean-up,
  image models to review, host problems, which come with the Models page.
  Next: Pin in the remaining places, the Models page (carry the Fallback
  default), the Sleep section; Web: bootstrap once the daemon API is pushed;
  the Updates page after releases.

- 2026-10-12, Images (parts 1 to 3): the Images section is built. Inline
  image parts and lightbox actions, image tool markers, the Images tooltip,
  Settings → Portrait photos and the daily permission card are present.
  **Use for** saves Fast, Quality or Both per host recipe and shows the tag
  in the row's facts. The optional `useFor` field lives in the host's
  `recipes.json`; absent means both, so no database migration. Create routing
  skips recipes for the other tier and falls back down the same list; cloud
  models serve both. Router, route persistence and older JSON tests cover it;
  the Image models e2e exercises all three choices and reload. The docs for
  all three parts are current. Open: the API sends no image step progress,
  so the marker has no step count; real GPU image jobs remain unexercised.
  Validation: typecheck passes and `npm test` adds no failures over main's
  baseline on the build machine. The new e2e steps (inline image, lightbox,
  Edit…, Portrait photos, Use for) have not run yet: the build machine has
  no Playwright browser, so CI is their first run.
