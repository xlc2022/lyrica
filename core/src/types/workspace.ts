// The workspace: permission modes, network and folder grants, machines, root
// steps and command output.

/**
 * `bypass` (Bypass permissions) asks nothing; only a user who turned on Allow bypass can choose it. `auto` works freely
 * inside the grants; `acceptEdits` asks before bash; `ask` before bash, write and edit; `plan` only reads.
 */
export type PermissionMode = "bypass" | "auto" | "acceptEdits" | "ask" | "plan";
/** The modes an approved plan can go ahead in. */
export const GO_AHEAD = ["ask", "acceptEdits", "auto"] as const satisfies readonly PermissionMode[];
export type GoAhead = (typeof GO_AHEAD)[number];
/** The loosest mode the agent may use on a machine. */
export type MachineLimit = Exclude<PermissionMode, "plan" | "bypass">;

/** A folder a thread may touch. It is mounted at the same path inside the sandbox. */
export interface Grant {
  path: string;
  writable: boolean;
}

/** What a thread's tools may reach on the network. */
export interface Network {
  /** Anything off this machine. */
  internet: boolean;
  /** This machine's loopback services. */
  services: boolean;
  /** Hosts reachable even with internet off: IPs, CIDR ranges or hostnames, each with an optional port. */
  hosts: string[];
  /**
   * With internet on, whether it may send as well as read. False: the internet is reached only through the run's
   * relay, which passes GET, HEAD and OPTIONS (and a git fetch), so nothing can be uploaded. Left out, it may.
   */
  uploads?: boolean;
  /**
   * Whether web_fetch hands the page to the thread's Cheap subagents model, which answers the agent's question about it, so
   * the agent gets only its answer (docs/workspace.md, "Page reader"). Left out, it doesn't.
   */
  pageReader?: boolean;
  /**
   * Whether the internet goes through Mullvad (docs/workspace.md, "Mullvad"): reached only through the run's relay,
   * which connects through the one Mullvad tunnel lyricad runs, and refused while that is down. Left out, it doesn't.
   */
  mullvad?: boolean;
}

/** What a change to a network switch can take away. For `mullvad`, what goes is reaching the internet without it. */
export type NetworkAccess = "internet" | "uploads" | "mullvad" | "services" | "hosts";

/** A sandbox command running now, in the background (`j<n>`) or in a turn (`c<n>`). `name`: the agent's for it, if it gave one. */
export interface RunningCommand { threadId: string; id: string; name?: string; command: string; startedAt: string }

/** What a Git account's host runs: its API and command-line client follow (`gh` for GitHub, `tea` for Gitea and Forgejo, plain git for Other). */
export type GitKind = "github" | "forgejo" | "gitea" | "other";

/** A command rule: commands starting with `prefix` are allowed, asked about or forbidden. */
export interface CommandRule { prefix: string; decision: "allow" | "ask" | "forbid" }

/**
 * A top of the Files panel's tree: the thread's folder (`/workspace`), the family's /shared where it is a root of its own,
 * each granted folder, and in a project chat
 * each of its threads' folders (`member`, read-only, at /thread-workspaces/<id>, with that thread's id).
 */
export interface FileRoot { path: string; writable: boolean; kind: "thread" | "shared" | "grant" | "member"; threadId?: string }

/**
 * A piece of a running command's output, for the open views (docs/workspace.md, "Command output"): its id, the tool
 * call, and the piece. `at` and `to` are the bytes of the command's output before and after `data`; a gap before
 * `at` was skipped.
 */
export interface OutputEvent { id: string; call?: string; job?: true; at: number; to: number; data: string }

/** What adding a machine needs before it is saved: the key the agent will use and what the machine showed. */
export interface MachineProbe {
  /** SSH: refers to the key pair kept in memory for this machine until it is added. */
  draft?: string;
  /** SSH: for the machine's keys file, `restrict`, from any address. */
  keyLine?: string;
  /** The setup steps to paste on the machine as a user with sudo (for Proxmox, as root on the node). */
  setup: string;
  /** NixOS: the rebuild that applies `setup`, a module for the configuration, then the fingerprint. */
  rebuild?: string;
  /** SSH on the agent's own account: sudo for everything, and sudo with a password, each a command to paste on its own (`machineSudo`). */
  sudo?: { everything: string; password: string };
  /** The host key the machine showed, or for Proxmox its certificate's, when it answered. */
  fingerprint?: string;
  /** Whether the agent's key was accepted. Always false for Proxmox: the token is tried only at Confirm, against the confirmed certificate. */
  login: boolean;
  /** Why the test failed, in plain words. */
  problem?: string;
  /** The address resolves outside the operator's LAN, loopback and tailnet. */
  offNetwork: boolean;
}

/** One line a root step offers for sudoers, with a warning when it gives more than it seems. */
export interface SudoersLine { line: string; warning?: string }

/** What the card shows, from the tool's own reading of the script: never the agent's words, except `why`. */
export interface RootStep {
  machine: string;
  path: string;
  sha256: string;
  /** What the user runs: the hash is checked first, so a script changed after the card was made doesn't run. */
  command: string;
  script: string;
  why: string;
  sudoers?: SudoersLine[];
  /** With `sudoers`: what the user runs to add the lines, checked by visudo before they reach sudo (`sudoersCommand`). */
  sudoersCommand?: string;
  /** With `sudoers` on a NixOS machine, in place of `sudoersCommand`: the `security.sudo.extraRules` lines and the rebuild (`nixosSudoers`), since NixOS's sudo reads no sudoers.d. */
  sudoersNixos?: string;
  /** A `run_with_secret` card: the secret's name, as the field's label ("Tailscale auth key"). Its `command` runs as the agent's account, without sudo. */
  secret?: string;
  /** With `secret`: a box of several lines (a private key) in place of one line. */
  lines?: boolean;
}
