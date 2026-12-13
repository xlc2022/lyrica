# Lyrica: design principles

**Status: accepted (2026-10-09).** The design built on these principles is in
[DESIGN.md](DESIGN.md).

## Thesis

The purpose of the harness is continuity: a new conversation continues from
earlier conversations and does not start with nothing. The harness supplies
the memory that makes continuity possible. Lyrica is the default agentic
persona of the harness. The persona has its own voice and point of view,
and these can develop with experience.

A feature belongs in the harness if it strengthens that continuity or lets
Lyrica help where the user's life actually happens. Anything else is out of
scope until real use shows otherwise.

From Monika we take the thesis (narrative continuity as the main engineering
constraint) and the shape of its context system (persona, topics, recall,
sleep). We don't take its service topology, which grew out of a long-running
multi-interface deployment that Lyrica doesn't have yet.

## Principles

The order matters. When two principles conflict, the earlier one wins.

### 1. Experience before infrastructure

Build what makes the next conversation better. Build infrastructure only after
real use has run into a real wall.

- Ask every proposal one question: what will the user notice in a conversation this
  month? If the answer is "nothing, but it closes a gap," the proposal waits.
- Pick the next piece of work from the continuity evals and the friction log
  (see [Evaluation](#evaluation-does-lyrica-remember)), not from a list of things
  that could go wrong.

### 2. One operator, one server, simple boundaries

The harness runs on a server the owner administers. The owner and anyone
the owner lets in have one or more separate **users**, with their own
credentials and encrypted databases. The server's operator is trusted; users are
protected from each other. An administrator can set a user's password, and
so read their data (decided 2026-10-11).

- A boundary is enforced by the structure of the system (separate databases,
  separate keys, no cloud model offered in a private pool), never by
  instructions to the model.
- Accounts stay minimal: local users, passwords and a login cookie. No roles,
  identity providers or sharing ACLs until a real need appears.
- Sensitive work is handled by where the model runs and which pool the memory
  lives in, nothing more elaborate.

### 3. Lean on Pi

Pi already owns the agent loop, session JSONL, model providers, tools,
compaction and the TUI. Lyrica's character lives in the persona files, and
one Pi extension connects the persona, memory and tools to Pi.

- If a goal requires wrapping, fencing or pre-empting Pi (admission
  controllers, session leases), first ask whether we need the goal at all.
  Usually we don't.
- Use an existing Pi package before writing our own (web search, browser,
  subagents).

### 4. Few stores, each easy to explain

The harness keeps state in one encrypted SQLite database per space, plus
one shared database:

- Threads: what was said.
- Persona: Lyrica's character.
- Notes, pages, WAKE and journal: what the agent has made of it.

- Every table has a one-line reason to exist. If the schema can't be explained
  on one screen, it is too complicated.
- Anything derived (search indexes, citation links) can be rebuilt from the
  text with one command.
- The answer to "what did sleep change last night?" is always one query away.

### 5. Memory is reconstruction: invest in the curator, not the ledger

Continuity comes from what gets surfaced and how well it is written (WAKE,
recall, sleep). Bookkeeping doesn't add to it.

- Lineage is citations: each layer cites the layer below it by ID, written
  inline in the text. "Consolidated into" is computed from those citations,
  never stored separately.
- A correction is an edit, and the previous text is kept as a revision.
  Tombstones hold no text and exist only so a deleted fact isn't extracted
  again. No receipts or relation graphs.
- Spend the effort on recall quality and sleep quality, and check both with
  evals.

### 6. Trust the agent's judgment; make review easy

Lyrica's persona calls for initiative and independent judgment. The harness
shouldn't then treat the agent as an adversary.

- Lyrica writes memories without asking each time. The user reviews
  afterwards in the memory browser.
- Confirmation is required only for changes to the core persona files (SOUL,
  STYLE, REGISTER) and for irreversible actions that leave the server (sending
  messages, deleting remote data, spending money).

### 7. State guarantees in one sentence, not in a subsystem

Say plainly, once, what the system does and doesn't guarantee.

- Example: "Forgetting a session deletes its file, its index rows, and the notes
  that cite it. Git history, backups, and anything already sent to a model
  provider are not covered."
- Don't build machinery whose only job is to make a disclaimer more precise.

### 8. Small surface, held to a budget

A project that several models work on needs a brake, and budgets are that
brake.

| Thing | Budget |
|---|---|
| Model-facing tools | 50 or fewer |
| Slash commands | 12 or fewer |
| Long-running processes | 1 daemon, plus Pi's TUI when in use |
| Docs | README, AGENTS, PRINCIPLES, DESIGN, the contracts, briefs, at most one page per component, and the operator guides in docs/guides/ |

MCP servers' tools are reached through one `tool_search` tool and count
as one, whatever the servers offer.

Going over a budget takes an agreed change to DESIGN.md, or removing
something else.

### 9. The persona is about the agent, not the harness

Persona files hold Lyrica's values, voice, tastes, opinions and history.
The harness handles session policies, storage tiers and tool behavior
independently of the persona, including the agent's name and pronouns.

- The persona develops through proposals from Lyrica's dream journal and
  reflection. An administrator approves each one in conversation, and each
  is kept as a persona revision.
- Lyrica can be curious about memory without its implementation defining the
  persona.
- The persona is where the thesis lives, so it deserves the most care. A
  specific opinion is worth more than another listed virtue.

### 10. Interfaces are separate rooms; memory is what connects them

Each interface owns its own threads. Lyrica is continuous across
interfaces because memory connects the threads, not because threads are mirrored.

- Interfaces are built one at a time: web chat first. The next one starts only
  once the previous one works well.
- Moving a thread to another interface is an explicit export, never a sync.

## How we work (several models, one project)

The previous attempt drifted because every review added guards and caveats and
nothing ever removed them. These rules work against that:

1. **The owner owns decisions.** Models propose and the owner decides. Settled decisions are
   written into [DESIGN.md](DESIGN.md) as current design, not as a log.
   Reversals are noted in its History section. A new model session reads
   PRINCIPLES.md and DESIGN.md first, and doesn't reopen a settled point
   without new evidence.
2. **Every change names the principle it serves.** "Closes a theoretical gap"
   isn't a principle.
3. **Ask reviewers the right question.** Don't ask for "all problems", because
   a model can always find more. Ask what will hurt within a month of real use,
   and what can be deleted.
4. **Deleting code counts as progress.** Ask a model for a removal pass
   regularly.
5. **Docs describe what exists or has been agreed, and never drift.** Every
   model starts from them, so a change updates every doc it makes stale in
   the same PR, and drift found anywhere is fixed or reported at once. Work
   in progress lives in briefs or issues, not in architecture documents that
   keep growing. No doc should say "staged, not yet validated."
6. **Tests protect what the user would notice:** context assembly, memory round trips
   and sleep output. Don't add a test for every hypothetical guard.
7. **Choose what models know best.** Models write almost all of the code and
   the owner rarely edits it by hand, so prefer mainstream languages and libraries
   that models are fluent in, and that a type checker can verify.

## Evaluation: does Lyrica remember?

We keep a small continuity check, written by hand and grown from real use, as
scenarios in `evals/`. Each scenario has an expected behavior and can be run by
hand or scripted against a model:

- After a conversation about X, does a fresh session know X (from WAKE or
  recall) when it matters?
- Does Lyrica avoid bringing up facts that were corrected or have gone stale?
- Does the reply sound like Lyrica rather than a generic assistant?

Next to the evals, keep a **[friction log](evals/friction.md)**: one line every
time the agent forgot something, got something wrong, or couldn't do what the
user asked. The evals and the
friction log are what decide the next piece of work.
