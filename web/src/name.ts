// The agent's name for this deployment (docs/daemon.md, "The agent's name"): from GET /api/state, in every state, default Lyrica.
// One helper in place of literals; App sets it before anything that says the name renders, and a rename
// (Administration → Agent name) refreshes the state and remounts the shell, so every label follows.
let name = "Lyrica";

/** The agent's name, as the interface says it. */
export const agentName = (): string => name;

export function setAgentName(n: string): void {
  name = n.trim() || "Lyrica";
  document.title = name;
}

/** Mirrors core/src/persona.ts checkName: trim, count code points, and reject control or line separators. */
export function checkName(name: unknown): string {
  const n = String(name ?? "").trim();
  if (!n || [...n].length > 40) throw new Error("Agent name is 1 to 40 characters.");
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(n)) throw new Error("Agent name is one line of text.");
  return n;
}
