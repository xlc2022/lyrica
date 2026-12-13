# Thread and project export and import

**Status: built.** The controls are in [ux.md](../ux.md) §6, "Exporting a
thread or project" and "Importing a thread or project"; the routes in
[daemon.md](../daemon.md#export-and-import-of-threads-and-projects); what
happens to memories in [memory.md](../memory.md#export-and-import).

## Goal

A user can take a thread out as Markdown to read anywhere, and take a thread
or a whole project out as one file that brings it back as it was, here or on
another Lyrica.

Principles served: 2 (users are protected from each other: an import goes
only into the importing user's own pools, through their owner view) and the
hard rules (nothing plaintext on the server's disk; private memory stays
private; a local-only thread stays off the cloud).

## Decisions (the owner, 2026-12-01)

- **Two formats.** Markdown is one way: the conversation alone, as Share
  with sends it. The Lyrica file (`.lyrica`) is gzip-compressed JSON Lines
  and round-trips.
- **Not encrypted**, like the Memory export: the user chose to take it out.
  Both are built in memory, streamed to the browser, and never written or
  logged on the server. An import is read from the request straight into
  the encrypted stores.
- **Memories travel by default**, behind a **Memories** checkbox: the notes
  that cite the exported threads and, for a project, its page. They keep
  who made them (the user, or her), unlike a Memory import. Unticked, on
  either side, the file is the conversation alone.
- **Import** is in the thread list's own menu, and a file dropped on the
  sidebar. For another user the Memories checkbox starts unticked.
- **Left out:** wake-ups, watches, routines, open questions, tones, drafts,
  undo snapshots and call records; model choices, folder and machine
  grants, repositories and MCP servers (they name things of this server);
  Bypass permissions (an imported thread asks again).

## Rules the code keeps

- A private file is imported only into Private (409 otherwise).
- Local-only is set before the first entry is stored, and a project's
  threads share one switch: one local-only thread in a file keeps its whole
  project local-only, and a local-only thread exported alone doesn't join a
  project here that isn't; it comes in as a thread of its own.
- Each message's Do not log flag survives, and an unlogged entry is not
  indexed again.
- A thread keeps its ID where no thread in either pool has it (folders and
  settings are named by the ID alone), else it gets a new one and its
  memories' links follow. A second import is a second copy.
- A file that is cut off, changed or from a newer Lyrica is refused and
  leaves nothing: the records are held in memory until the last line's
  SHA-256 matches, stored in one transaction, and folders unpacked on the
  way are removed on any failure.
- Files are unpacked by `tar` inside the sandbox, into the new thread's own
  folder only.

## Handoff

Done: `core/src/store/bundle.ts` (`exportBundle`, `importBundle`),
`PoolStore.importThread` / `wholeEntries` / `notesFrom`,
`ArtifactLibrary.bundled` / `importArtifact`, `Workspace.bundleFiles` /
`unbundleFiles`, `daemon/src/transfer.ts` (the file, the routes' work,
Markdown, the Export dialog's count and its progress), `web/src/Transfer.tsx`
(the dialogs). Tests:
`core/test/bundle.test.ts`, `daemon/test/transfer.test.ts`, and "a thread
exports as Markdown…" and "the Export dialog shows how far its count is…" in
`web/e2e/web-projects.spec.ts`.

Next: nothing planned.

Open questions: none. Possible later work, not agreed: an encrypted file, a
progress count while a large file's folders unpack.
