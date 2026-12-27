# Lyrica: design principles

**Status: accepted (2026-10-09).** The design built on these principles is in
[DESIGN.md](DESIGN.md).

## Thesis

The purpose of the harness is continuity: a new conversation continues from
earlier conversations and does not start with nothing. The harness supplies
the memory that makes continuity possible. Lyrica is the default agentic
persona of the harness. The persona has its own voice and point of view,
and these can develop with experience.

A feature belongs in the harness in two cases: it makes that continuity
stronger, or it lets Lyrica help where the life of the user occurs. All
other features are out of scope until real use shows a need.

From Monika, we use two things: the thesis (narrative continuity as the
primary engineering constraint) and the shape of its context system
(persona, topics, recall, sleep). We do not use its service topology. That
topology came from a long deployment with many interfaces, which Lyrica
does not have yet.

## Principles

The sequence is important. When two principles conflict, the earlier
principle has priority.

### 1. Experience before infrastructure

Build what makes the next conversation better. Build infrastructure only
after real use finds a real limit.

- Ask one question about each proposal: what will the user see in a
  conversation this month? If the answer is "nothing, but it closes a gap,"
  the proposal waits.
- Select the next piece of work from the continuity evals and the friction
  log (see [Evaluation](#evaluation-does-lyrica-remember)). Do not select
  it from a list of possible failures.

### 2. One operator, one server, simple boundaries

The harness runs on a server that the owner administers.

- The owner, and each person whom the owner lets in, has one or more
  separate **users**. Each user has its own credentials and encrypted
  databases.
- The operator of the server is trusted. Users are protected from each
  other.
- An administrator can set the password of a user, and can thus read the
  data of that user (decided 2026-10-11).

These rules follow:

- The structure of the system enforces a boundary: separate databases,
  separate keys, and no cloud model offered in a private pool. Instructions
  to the model never enforce a boundary.
- Accounts stay minimal: local users, passwords and a login cookie. There
  are no roles, identity providers or sharing ACLs until a real need
  occurs.
- Two things control sensitive work: where the model runs, and which pool
  contains the memory. Nothing more complex is used.

### 3. Lean on Pi

Pi already owns the agent loop, the session JSONL, the model providers, the
tools, compaction and the TUI. The character of Lyrica is in the persona
files. One Pi extension connects the persona, the memory and the tools to
Pi.

- Some goals make it necessary to wrap, fence or pre-empt Pi (admission
  controllers, session leases). For such a goal, first ask if we need the
  goal. Usually, we do not.
- Use an existing Pi package before we write our own (web search, browser,
  subagents).

### 4. Few stores, each easy to explain

The harness keeps state in one encrypted SQLite database for each space,
plus one shared database:

- Threads: what was said.
- Persona: the character of Lyrica.
- Pages of lines, WAKE and journal: what the agent made of it.

These rules apply:

- Each table has a one-line reason to exist. If one screen cannot explain
  the schema, the schema is too complex.
- One command can build all derived data (search indexes, citation links)
  again from the text.
- One query always answers the question "what did sleep change last
  night?".

### 5. Memory is reconstruction: invest in the curator, not the ledger

Continuity comes from what the harness shows to the agent and how well that
text is written (WAKE, recall, sleep). Bookkeeping adds nothing to it.

- A fact is one line on the page of its subject, with the message that it
  came from as its source. There is no second layer that repeats it.
- A page is the only way to group memory. There are no tags.
- A correction is an edit in place. The previous text is kept as a
  revision.
- Tombstones contain no text. After a line is deleted, its source
  messages cannot supply new memories. The exclusion stores only message
  IDs. There are no receipts and no relation graphs.
- Put the effort into the quality of recall and the quality of sleep. Check
  the two with evals.

### 6. Trust the agent's judgment; make review easy

The persona of Lyrica asks for initiative and independent judgment. Thus
the harness must not treat the agent as an adversary.

- Make behavioral limits reviewable. A rule that changes what an agent
  will attempt needs a product reason, a defined scope and a visible
  effect. A model's preferences belong to that model. Document the
  source and scope of defaults that change a user's request.
- The agent writes memories without a question each time. The user reviews
  them later in the memory browser.
- Confirmation is necessary only in two cases: changes to the core persona
  files (SOUL, STYLE, REGISTER), and actions that cannot be undone and that
  leave the server (messages that are sent, remote data that is deleted,
  money that is spent).

### 7. State guarantees in one sentence, not in a subsystem

Say plainly, one time, what the system guarantees and what it does not
guarantee.

- Example: "Forgetting a thread deletes its entries, its index rows, and the
  lines that cite it. Git history, backups, and anything already sent to a
  model provider are not covered."
- Do not build machinery whose only function is to make a disclaimer more
  precise.

### 8. Small surface, held to a budget

A project on which many models work needs a brake. Budgets are that brake.

| Thing | Budget |
|---|---|
| Model-facing tools | 50 or fewer |
| Slash commands | 12 or fewer |
| Long-running processes | 1 daemon, plus Pi's TUI when in use |
| Docs | README, AGENTS, PRINCIPLES, DESIGN, the contracts, briefs, at most one page per component, and the operator guides in docs/guides/ |

The tools of MCP servers are reached through one `tool_search` tool. They
count as one tool, independently of what the servers offer.

To exceed a budget, there must be an agreed change to DESIGN.md, or
something else must be removed.

### 9. The persona is about the agent, not the harness

Persona files contain the values, voice, tastes, opinions and history of
Lyrica. The harness controls session policies, storage tiers and tool
behavior independently of the persona. This includes the name and the
pronouns of the agent.

- The persona develops through proposals from the dream journal and the
  reflection of Lyrica. An administrator approves each proposal in
  conversation. Each proposal is kept as a persona revision.
- Lyrica can be curious about memory, but the implementation of memory does
  not define the persona.
- The thesis is in the persona. Thus the persona must get the most care. A
  specific opinion has more value than one more listed virtue.

### 10. Interfaces are separate rooms; memory is what connects them

Each interface owns its own threads. Lyrica is continuous across interfaces
because memory connects the threads. The threads are not mirrored.

- Interfaces are built one at a time, with web chat first. The next
  interface starts only after the previous interface operates well.
- The move of a thread to a different interface is an explicit export,
  never a sync.

## How we work (several models, one project)

The previous attempt drifted. Each review added guards and caveats, and
nothing removed them. These rules prevent that:

1. **The owner owns decisions.** Models propose and the owner decides.
   Settled decisions are written into [DESIGN.md](DESIGN.md) as the current
   design, not as a log. Its History section records reversals. A new model
   session reads PRINCIPLES.md and DESIGN.md first. It does not open a
   settled point again without new evidence.
2. **Every change names the principle it serves.** "Closes a theoretical gap"
   is not a principle.
3. **Ask reviewers the right question.** Do not ask for "all problems",
   because a model can always find more. Ask what will cause damage in one
   month of real use, and what can be deleted.
4. **Deleting code counts as progress.** Ask a model for a removal pass
   regularly.
5. **Docs describe what exists or has been agreed, and never drift.** Each
   model starts from the docs. Thus a change updates each doc that it makes
   stale, in the same PR. Drift that is found in any location is corrected
   or reported immediately. Work in progress goes in briefs or issues, not
   in architecture documents that continue to grow. No doc must say
   "staged, not yet validated."
6. **Tests protect what the user would notice:** context assembly, memory
   round trips and sleep output. Do not add a test for each hypothetical
   guard.
7. **Choose what models know best.** Models write almost all of the code,
   and the owner rarely edits it manually. Thus prefer mainstream languages
   and libraries that models know well and that a type checker can verify.

## Evaluation: does Lyrica remember?

We keep a small continuity check as scenarios in `evals/`. The check is
written manually and grows from real use. Each scenario has an expected
behavior. A person can run it manually, or a script can run it against a
model. The scenarios ask these questions:

- After a conversation about X, does a new session know X (from WAKE or
  recall) when it is important?
- Does Lyrica avoid facts that were corrected or became stale?
- Does the reply sound like Lyrica and not like a generic assistant?

Adjacent to the evals, keep a **[friction log](evals/friction.md)**. Add
one line each time the agent forgot something, made an error, or could not
do what the user asked. The evals and the friction log decide the next
piece of work.
