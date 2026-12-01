# Settings backup and import

**Status: built.** The controls are in [ux.md](../ux.md) §6, "Backing up
settings"; the routes and the file in
[daemon.md](../daemon.md#settings-backup).

## Goal

A user can take their own settings out as one file and bring them back,
here or on another Lyrica, and an administrator can do the same for the
server's, so that moving or rebuilding a server doesn't mean typing every
key and pairing every host again.

Principles served: 2 (users are protected from each other: a user's file
holds only what their own key opens, and an import writes only the
importing user's settings, or the server's for an administrator) and the
hard rule that nothing sensitive reaches the server's disk or logs in
plaintext.

## Decisions (the owner, 2026-12-01)

- **Two backups**: Settings → Backup for a user, Administration → Backup
  for the server. One file for a whole server would need every user's key.
- **Secrets travel, sealed.** With Secrets ticked the file is encrypted
  under a passphrase typed at export (Argon2id and AES-256-GCM, as the
  keyring uses). Unticked, keys, tokens, sign-ins and private keys are left
  out and the file is plaintext.
- **The server's identity travels** in a sealed server file and is restored
  only when the administrator ticks Server identity, for a server that
  takes the old one's place.
- **An import adds and replaces by name and never deletes**, part by part.
- **Plan and Codex sign-ins survive a move.** They are for a move, not a
  copy: providers renew them for one holder at a time.
- **The file** is a Lyrica file of kind `settings`, sharing the thread
  export's extension, first line and last line.

## What stays behind

Users, passwords, data keys and the server passphrase; threads, projects
and memories (their own exports); portrait photos and files; history
(calls, usage, sleep runs); per-thread and per-project settings; consent
switches that are each server's own (photos to the cloud, Allow bypass).

Three things from the approved design are not in the file, each because of
where it lives:

- **Routines** belong to a thread, so they can't come back without it.
- **Command rules** exist only per project, and travel in a project's
  Lyrica file already.
- **The tailnet's hostname and control server** are held by her tailscaled,
  not by lyricad, and a new server joins with a fresh auth key anyway.

## Handoff

Done: `core/src/backup.ts` (the parts, `gatherSettings`, `applySettings`,
the seal), `daemon/src/backup.ts` (the file, the extras, the routes' work),
`web/src/Backup.tsx` (the section). Tests: `daemon/test/backup.test.ts`,
and "Backup: …" in `web/e2e/web-admin.spec.ts`.

Next: nothing planned.

Open questions: none. Possible later work, not agreed: subagent roles and
workflows as a part; telling which sign-ins a sealed file holds before its
passphrase is typed.
