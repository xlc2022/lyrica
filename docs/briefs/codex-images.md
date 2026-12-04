# Brief: ChatGPT Images through Codex

**Status:** Merged as #328, #330 and #335.

**Thread:** Image settings and recipes. **Branch:** `claude/image-settings-recipes-bpk70s`.
**Model:** Opus. **Depends on:** image settings (`image-settings.md`, #318).

**Read first:** AGENTS.md, PRINCIPLES.md (1, 2 and 8), docs/models.md
("Image canvases"), docs/workspace.md ("Claude Code"), the
subscription-logins brief.

## Goal

ChatGPT Images sent the plan's "Sign in with ChatGPT" token to
`api.openai.com/v1/responses` with the image tool, and OpenAI answers
Forbidden: that sign-in doesn't allow images. Reusing Codex's own OAuth
client inside Lyrica isn't something OpenAI says it allows. So the owner
chose (2026-10-18) to wrap Codex: the daemon runs the unmodified `codex`
program, signed in with the user's own Codex login, as ordinary Codex use.

1. **Image calls.** An image call that resolves to ChatGPT Images runs
   `codex exec` on the daemon's machine, in Lyrica's sandbox with only its
   home and the internet, with image generation on and Codex's other tools
   off, no approvals, no saved session, an attached input for
   an edit, and reads back the PNG it saved. Masked edits and upscales still
   skip it. A restricted thread never reaches it, as before.
2. **Nothing in plaintext.** Codex's home (its sign-in, any file it writes,
   the input image) is `codex/` in the user's encrypted home workspace, and
   each call's files are removed after it. No prompt text is logged.
3. **Sign-in.** Settings gains a **Codex** section, as Claude Code has one:
   whether Codex is installed, **Sign in**, which runs Codex's own device
   sign-in and shows its link and code, then signed in with **Sign out**.
4. **Installed** with Lyrica: nixpkgs' `codex` in the sandbox's tools on
   NixOS, and a pinned `@openai/codex` in `/usr/local` from `install.sh`.
5. **Old path removed.** The HTTP plan image call, its token resolver and
   the driver-model choice go.

Defaults picked: ChatGPT Images still appears on a signed-in ChatGPT plan,
which is where its lists and checkboxes already are; Codex picks its own
model; a call without a Codex sign-in fails with a fixed line naming
Settings → Codex (Settings → Claude Code and Codex until 2026-12-04).

Later (owner, 2026-10-18): the Codex sign-in shares one Settings section
with Claude Code, **Claude Code and Codex**; the disabled tools are those
the installed Codex lists, since NixOS's isn't 0.171.0. From 2026-12-04 the section is **Codex** alone, since the Claude plan
signs in under Models (docs/briefs/claude-plan-model.md).

## Out of scope

ChatGPT Images without a ChatGPT plan endpoint; Codex for anything but
images; the 400 and 413 image tool errors (with the coordinator).

## Handoff

Done: the build (#328, #330, #335), and one generation and one edit on
lunasa with the owner's yes (one image each, folders clean after). A later
test with a small chat model found Codex declining with a reply in words,
reported as a sign-in problem, and the model rewording and retrying twice
more; now a declining Codex is an `image_refusal` that quotes its reply,
no more image calls run in that turn, and Codex's memories, goals and
databases don't outlast a call.
Next: nothing planned. Do not spend quota without the owner's yes.
