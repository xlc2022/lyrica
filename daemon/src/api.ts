// lyricad's HTTP and SSE API. Every request, response and event type is here;
// the web UI imports these types only. Routes are listed beside their types.
//
// Conventions:
// - JSON in and out, except uploads (raw bytes) and the event stream (SSE).
// - Errors are `ApiError` with a status: 400 refused (with the reason), 401 not
//   logged in, 403 not allowed, 404 not found, 409 conflict, 413 too large,
//   429 slowed down, 503 locked.
// - Every state-changing request (POST, PUT, PATCH, DELETE) needs the session
//   cookie and an `Origin` header matching the host. Unlock and login need only
//   the Origin.
// - A browser session can hold several users (a person's personas). Everything a user
//   owns is under `/api/u/:userId/…`, and that user must be logged in on this
//   browser session.
// - Path segments are URI-encoded: thread IDs contain "/" (`web/3f7a2c`), so
//   `/threads/general/web%2F3f7a2c`.

// --- Shared vocabulary (mirrors @lyrica/core, kept here so the UI needs no core import) ---

export type Pool = "general" | "private";
export type Interface = "web" | "cli" | "matrix" | "forum" | "sleep";
/** What a model preset may hold: private is local models only; general mixes freely. */
export type PresetScope = "private" | "general";
/** The Models page's two columns. */
export type Column = "private" | "general";
export type Task =
  | "chat" | "subagent.cheap" | "subagent.strong" | "compaction"
  | "title" | "watching" | "embedding" | "rerank" | "sleep.tidy" | "sleep.dream" | "sleep.wake"
  | "vision" | "image.fast" | "image.create" | "image.edit" | "image.translate" | "image.upscale" | "video" | "speech.transcribe" | "speech.speak";
/** The tasks a thread can choose models for. Compaction isn't one: Pi compacts with the thread's chat model. */
export const THREAD_TASKS = ["chat", "subagent.cheap", "subagent.strong", "title", "watching", "image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak"] as const satisfies readonly Task[];
export type ThreadTask = (typeof THREAD_TASKS)[number];

/** One model on one endpoint, by its permanent offering ID. */
export type ModelRef = { offeringId: string };
export type ThinkingLevel = "off" | "low" | "medium" | "high";
/** A preset's entry for a task: an ordered list, or another task's list (Same as). */
export type Entry = ModelRef[] | { same: Task };
export interface Pronouns { subj: string; obj: string; poss: string; possPro: string; refl: string }
export type Theme = "device" | "light" | "dark";
/**
 * "bypass" asks nothing in the sandbox (only with Allow bypass on); "auto" works freely inside the grants;
 * "acceptEdits" asks before bash; "ask" before bash, write and edit; "plan" only reads.
 */
export type PermissionMode = "bypass" | "auto" | "acceptEdits" | "ask" | "plan";
/** The modes an approved plan can go ahead in. */
export type GoAhead = "ask" | "acceptEdits" | "auto";
/**
 * `uploads` false: with internet on, commands, fetches and the browser can only read from it (docs/workspace.md, "Uploads").
 * `pageReader` true: web_fetch answers a question about the page through the Cheap subagents model ("Page reader").
 * `mullvad` true: with internet on, commands, fetches and the browser reach it only through the server's Mullvad tunnel ("Mullvad").
 */
export interface Network { internet: boolean; services: boolean; hosts: string[]; uploads?: boolean; pageReader?: boolean; mullvad?: boolean }
export interface Grant { path: string; writable: boolean }

export interface ApiError { error: string }
export interface Ok { ok: true }

// --- State, unlock and login ---

/** A user as the persona switcher shows them. */
export interface UserCard {
  id: string;
  login: string;
  displayName: string;
  pronouns: Pronouns;
  accent?: string;
  monogram?: string;
  admin: boolean;
}

/** GET /api/state. Answers while locked and while setting up. */
export interface State {
  locked: boolean;
  /** Setting up: there is no self.db yet, and only this and POST /api/setup answer. `locked` is true too. */
  setup?: boolean;
  /** The agent's name for this deployment (default Lyrica), in every state. */
  name: string;
  /** Setting up: whether this machine can save the passphrase (Start unlocked), and why not. */
  credentials?: { available: boolean; reason?: string };
  /** Users logged in on this browser session. Empty while locked. */
  users: UserCard[];
  /** lyricad's version (from git: the update tag's name, main-<commit> or `git describe`; daemon/src/build.ts) and build (the git commit it was built from, or "dev"). Shown in the header; absent while locked. */
  version?: string;
  build?: string;
}

/** POST /api/unlock → State. Only while locked. */
export interface UnlockRequest { passphrase: string }

/**
 * POST /api/setup → LoginResponse. Only while setting up: creates self.db, the persona, the agent's name and the
 * first administrator, unlocks, and logs that administrator in. `code` is the one-time setup code
 * (`lyrica admin setup-code`); a wrong one is 403 and counts like a wrong passphrase. `saveCredentials`
 * saves the passphrase so lyricad starts unlocked ("Start unlocked").
 */
export interface SetupRequest {
  code: string;
  passphrase: string;
  saveCredentials?: boolean;
  /** The agent's name, default Lyrica. */
  name?: string;
  admin: { login: string; password: string; displayName: string; pronouns?: Pronouns };
}

/**
 * POST /api/login → LoginResponse. Adds the user to this browser session (creating it if needed).
 * One browser, one person: if the session holds users this one isn't linked to, it ends first and a new one starts.
 */
export interface LoginRequest { login: string; password: string }
export interface LoginResponse {
  user: UserCard;
  /** This browser held users not linked to this one; they were logged out of it (they aren't named). */
  replaced: boolean;
}

/**
 * POST /api/logout → LogoutResponse. Ends the cookie session, or with `userId` removes only that user from it
 * (a session left empty ends).
 * A user's key stays in memory unless they turned "stay unlocked" off and no other browser session holds them.
 */
export interface LogoutRequest { userId?: string }
/** POST /api/logout → LogoutResponse */
export interface LogoutResponse {
  ok: true;
  /** Users who left but stay unlocked, because another browser session still holds them. */
  stillUnlocked: string[];
}

/** POST /api/u/:userId/lock → Ok. Drops the user's key and every session of theirs, in every browser. */

// --- The signed-in user: /api/u/:userId/me ---

/** How the sidebar orders threads: by date (grouped Today, Yesterday, …), last activity, start date or title. The user's own groups show under every sort. */
export type ThreadSort = "date" | "activity" | "started" | "title";

export interface Display {
  theme: Theme;
  showGeneral: boolean;
  showPrivate: boolean;
  showHidden: boolean;
  sort: ThreadSort;
  /** The user's thread groups folded shut in the sidebar, by id. */
  folded: string[];
  /** The thread list's third part: every thread, only projects (with their threads), or none of them. */
  projects: "all" | "only" | "none";
  /** Threads keep a checklist the cards show (`threads steps`). Off, the agent isn't offered it and cards show none. */
  checklists: boolean;
}

/** GET /api/u/:userId/me */
export interface Me {
  user: UserCard;
  previousNames: { name: string; until: string }[];
  display: Display;
  /** Whether this user's key is saved with systemd credentials, so it's unlocked at startup. */
  savedCredentials: boolean;
  /** Whether logging out keeps the key in memory, so sleep can run. On by default; Lock always drops it. */
  stayUnlocked: boolean;
  /** The user's own time zone (IANA), when set: every time the agent shows or is told is in it. The web sets the browser's when there is none. */
  timeZone?: string;
  /** The server's zone, which applies while the user has none. */
  serverTimeZone: string;
  /** Whether an administrator has set up Mullvad, so a thread's Mullvad switch can do more than shut its internet. */
  mullvad: boolean;
  /** Something the user should know, in plain words: saved credentials with stay-unlocked off; an administrator set their password. */
  warning?: string;
}

/** PUT /api/u/:userId/me/stay-unlocked → Me */
export interface StayUnlockedChange { stayUnlocked: boolean }

/**
 * Linked users belong to the same person: one browser may hold them together.
 * GET /api/u/:userId/links → UserCard[]
 * POST /api/u/:userId/links → UserCard[]. Needs both passwords: this user's and the other's.
 * DELETE /api/u/:userId/links/:otherId → UserCard[]. Sessions holding both keep only this user.
 */
export interface LinkRequest { password: string; login: string; otherPassword: string }

/**
 * A persona proposal from this user's conversations or dreams, kept in their own
 * encrypted user.db until they send it on. Administrators never see drafts.
 * GET /api/u/:userId/proposals → ProposalDraft[]
 * PATCH /api/u/:userId/proposals/:id (ProposalDraftChange) → ProposalDraft
 * DELETE /api/u/:userId/proposals/:id → Ok
 * POST /api/u/:userId/proposals/:id/send → Ok: copied to the administrators' list, and the draft goes.
 */
/** `private`: it came from Private; it shows only where the display shows Private. */
export interface ProposalDraft { id: number; path: string; text: string; reason: string; author: string; createdAt: string; private: boolean }
export interface ProposalDraftChange { text?: string; reason?: string }

/** PATCH /api/u/:userId/me/profile → Me. Accent is "#rrggbb"; the monogram is one or two letters; the time zone an IANA name (the user's own route only). */
export interface ProfileChange {
  displayName?: string;
  pronouns?: Pronouns;
  accent?: string | null;
  monogram?: string | null;
  timeZone?: string | null;
}

/** PATCH /api/u/:userId/me/display → Me */
export type DisplayChange = Partial<Display>;

/** POST /api/u/:userId/me/password → Ok */
export interface PasswordChange { oldPassword: string; newPassword: string }

/** PUT /api/u/:userId/me/credentials → Me. Saves or forgets this user's key in systemd credentials. */
export interface CredentialsChange { save: boolean }

// --- Endpoints and model presets ---

/** What a model can do: discovered where the endpoint says, else set by hand. */
export interface Capabilities {
  useFor?: "fast" | "quality" | "both";
  contextWindow?: number; tools?: boolean; vision?: boolean; embedding?: boolean; rerank?: boolean; image?: boolean; edit?: boolean; upscale?: boolean; video?: boolean; animate?: boolean; motion?: boolean; videoEdit?: boolean;
  /** The thinking levels it offers, besides off. */
  reasoning?: ("low" | "medium" | "high")[];
  /** Speech to text (Dictation). */
  transcribe?: boolean;
  /** Reads a picture's text and letters a translation back in (a model host's Headless Koharu): a translation pipeline. */
  translates?: boolean;
  /** Text to speech (Read aloud): its voices, each with the language it speaks ("en", "zh"); `instruct` when each request may ask for a tone. */
  speak?: { voices: Voice[]; instruct?: true };
}
/** One of a speech model's voices, with the language it speaks: a primary tag such as "en" or "zh". */
export interface Voice { id: string; language: string }

/** One model an endpoint offers. */
export interface OfferingInfo extends Capabilities {
  /** A shared label. Requests always use modelId. */
  displayName?: string;
  /** Permanent. */
  id: string;
  /** The endpoint's own model ID. */
  modelId: string;
  /** `<endpoint>/<model>`, with `shared.` before a shared endpoint's name; a host recipe by its name. */
  label: string;
  manual: boolean;
  /** missing: the endpoint stopped listing it; gone: missing for 30 days, so fallbacks skip it. */
  status: "listed" | "missing" | "gone";
  missingSince?: string;
  /** The file's checksum, from a host: the strong group suggestion. */
  digest?: string;
  /** What the model is, from a host's GGUF metadata or the hub's model card. */
  identity?: {
    basename?: string | null; sizeLabel?: string | null; finetune?: string | null;
    baseModels?: { name?: string; organization?: string; repoUrl?: string }[] | null;
    card?: { baseModel?: string[]; baseModelRelation?: string | null } | null;
  };
  /** The host downloaded it itself, so it can be deleted. */
  downloaded?: boolean;
  /** Bytes, from a host. */
  size?: number;
  /** An image model on a host: the confirmed recipe's name. */
  recipe?: string;
  /** Moved to a library entry of its own (Not this model). */
  separate?: boolean;
  /** Can't turn thinking off, so it thinks at medium (or the nearest level) when asked for off. */
  alwaysThinks?: boolean;
  /** US dollars per million tokens, from OpenRouter. `free` when input and output cost nothing. */
  price?: { input: number; output: number; reasoning?: number; cacheRead?: number; cacheWrite?: number; free: boolean };
  /** The day the endpoint stops offering it, from OpenRouter. */
  retiresAt?: string;
  /** The longest reply it gives, in tokens, from OpenRouter. */
  maxOutput?: number;
  /** This user starred it (PUT …/offerings/:id/star). Set on the Models page's endpoints only: the Image models tab sorts by it. */
  starred?: boolean;
  /** Switched off in its endpoint's model list (PATCH …/endpoints/:id/models): only that list shows it; no task list, picker, library or fallback does. */
  disabled?: true;
}

export interface EndpointInfo {
  /** Permanent. Editing the endpoint never changes it. */
  id: string;
  /** A label that can change. */
  name: string;
  kind: "cloud" | "local";
  /** A plain OpenAI-compatible server, a paired model host (always local), or a ChatGPT, Codex, Grok or Claude plan (always cloud, never shared). */
  api: "openai-compatible" | "claude-console" | "host" | "chatgpt" | "codex" | "grok" | "claude";
  /** Query values named like a credential, and a user name and password, show as •••; sent back unchanged in a PATCH, they keep the stored value. Another user of a shared endpoint gets only its origin. */
  baseUrl: string;
  /** A host's addresses, tried in order. */
  addresses?: string[];
  /** A host's pinned key fingerprint. */
  fingerprint?: string;
  /** Full API keys are never sent back. */
  hasApiKey: boolean;
  /** Masked display only: the last four characters, omitted for short keys and plans. */
  keyLast4?: string;
  /** Explicit account label returned by plan sign-in, if supplied; never a token. */
  planAccount?: string;
  /** Cloud row pills; Image includes adapter support and an API key where required. */
  cloudCapabilities?: ("Text" | "Vision" | "Image")[];
  shared: boolean;
  /** A local endpoint over plain HTTP outside this machine and the tailnet. */
  unencrypted: boolean;
  /** Unreachable for 14 days. Fallbacks skip it. */
  stale: boolean;
  downSince?: string;
  /** Why its model list couldn't be read again after a change (an install, copy, rename or saved settings), until a read succeeds; editors only. */
  listError?: string;
  /** A plan whose sign-in lapsed: Sign in again. Fallbacks skip it. */
  signedOut?: boolean;
  /** A plan that reached its usage limit: when it resets. Fallbacks skip it until then. */
  limitedUntil?: string;
  /** When a plain endpoint or plan was paused by hand. Fallbacks skip it until it is resumed. */
  pausedAt?: string;
  /** A Claude plan on a server where Claude Code doesn't run: Claude can't answer until it is installed. */
  notInstalled?: true;
  /** A Claude plan that sends none of the agent's own prompt: no persona, memory or tool guidance, only the time with each turn (docs/models.md). */
  plainPrompt?: true;
  models: OfferingInfo[];
}

/** GET /api/u/:userId/endpoints → EndpointInfo[] (own, then shared) */
/** POST /api/u/:userId/endpoints → EndpointInfo. `shared` needs an administrator. */
export type EndpointInput = { name: string; shared?: boolean } & (
  | { api?: "openai-compatible"; kind: "cloud" | "local"; baseUrl: string; apiKey?: string }
  | { api: "claude-console"; apiKey: string; kind?: never; baseUrl?: never }
);
/** PATCH /api/u/:userId/endpoints/:endpointId → EndpointInfo. Keeps every ID. `apiKey: null` removes the key. */
/** `paused` pauses or resumes a plain endpoint or plan: fallbacks skip it while paused. A host pauses itself (…/hosts/:endpointId/pause). */
/** `plainPrompt` turns a Claude plan's plain prompt on or off; other endpoints ignore it. */
export interface EndpointChange { name?: string; baseUrl?: string; apiKey?: string | null; paused?: boolean; plainPrompt?: boolean }
/**
 * DELETE /api/u/:userId/endpoints/:endpointId → RemovedEndpoint. Its models leave tombstones.
 * A model host's last endpoint also unpairs this server on the host (host/PAIRING.md);
 * `stillPaired` when the host couldn't be reached for that, so it's revoked on its dashboard instead.
 */
export interface RemovedEndpoint { ok: true; stillPaired?: true }
/** POST /api/u/:userId/endpoints/:endpointId/sign-out → EndpointInfo. Signs a plan out (Claude: `claude auth logout` in the user's folder); it stays, signed out, with its models. 409 while the home workspace is locked. */
/** POST /api/u/:userId/endpoints/:endpointId/discover → EndpointInfo. Re-reads /v1/models; models no longer listed are marked missing. */
/** POST /api/u/:userId/endpoints/:endpointId/models → OfferingInfo. Adds a model by hand. */
export interface ModelInput extends Capabilities { modelId: string }
/** GET /api/u/:userId/endpoints/:endpointId/probe → Probe */
/**
 * POST /api/u/:userId/plans/sign-in → PlanSignInStarted. Starts a plan's sign-in for a new plan
 * (`plan` and `name`) or one that is signed out (`endpointId`). One at a time per user, for 10 minutes.
 * `url` is the provider's page to open; Grok's `code` is the code that page asks for.
 * Claude's runs `claude auth login` in the user's own folder (409 while the home workspace is locked); `url` is the
 * claude.ai page it prints, and Claude Code keeps the credential: lyricad never sees it.
 */
export interface PlanSignInStart { plan?: "chatgpt" | "codex" | "grok" | "claude"; name?: string; endpointId?: string }
export interface PlanSignInStarted { id: string; url: string; code?: string }
/** GET /api/u/:userId/plans/claude → ClaudePlanStatus: whether Claude Code runs on this server, for Add endpoint's Claude plan (Not installed). */
export interface ClaudePlanStatus { installed: boolean }
/**
 * POST /api/u/:userId/plans/sign-in/:signInId → EndpointInfo, once the provider confirms. ChatGPT's and
 * Codex's `redirectUrl` is the address the browser was sent to after approving
 * (http://127.0.0.1:1455/auth/callback?… or http://localhost:1455/auth/callback?…); Grok needs none; Claude's `code` is
 * the code claude.ai shows after approving, handed to Claude Code (400 with its reason when refused). DELETE cancels it → Ok.
 */
export interface PlanSignInFinish { redirectUrl?: string; code?: string }
/**
 * POST /api/u/:userId/openrouter/sign-in → PlanSignInStarted (`id`, `url`). Starts OpenRouter's sign-in for a
 * new cloud endpoint (`name`, and `shared` for an administrator). One at a time per user, for 10 minutes.
 * POST …/:signInId (`OpenRouterSignInFinish`, the `code` its page showed) → EndpointInfo; the key it
 * returns is stored like any API key. DELETE cancels it → Ok.
 */
export interface OpenRouterSignInStart { name: string; shared?: boolean }
export interface OpenRouterSignInFinish { code: string }
export interface Probe { state: "up" | "down"; warning?: string }
/** POST /api/u/:userId/endpoints/:endpointId/reset-ids → EndpointInfo. Fresh IDs, with redirects from the old ones. */
/** POST /api/u/:userId/endpoints/:endpointId/merge → EndpointInfo (the one merged into). */
export interface MergeInput { into: string }

/**
 * POST /api/u/:userId/hosts → EndpointInfo. Pairs a model host with the code
 * its dashboard shows (host/PAIRING.md), pins its key and reads its models.
 * `shared` needs an administrator. DELETE …/endpoints/:endpointId removes and unpairs it.
 */
export interface HostInput { name: string; addresses: string[]; code: string; shared?: boolean }
/** POST /api/u/:userId/hosts/:endpointId/pair → EndpointInfo. Pairs again after the host's key changed; every ID stays. */
export interface HostRepair { code: string }
/** PUT /api/u/:userId/hosts/:endpointId/addresses → EndpointInfo. Trust stays with the key. */
export interface HostAddresses { addresses: string[] }
/** A host's status, as it reports it (host/API.md, GET /host/v1/status). */
export interface HostStatus {
  name: string; version: string; fingerprint: string;
  /** The commit the host runs, as its installer recorded it; absent when it runs from a checkout no installer recorded. */
  commit?: string;
  /** Its updater. */
  update: HostUpdate;
  state: "running" | "pausing" | "paused" | "restarting";
  /** The machine: its CPU's name (null when the kernel doesn't say), physical cores, threads, and memory in bytes. */
  machine: { cpu: string | null; cores: number; threads: number; memory: number };
  gpus: {
    index: number; name: string; vendor: string; role: "vllm" | "shared";
    /** PCI vendor:device, as `10de:1df4`; absent when the GPU's driver doesn't say. */
    pciId?: string;
    vram: { total: number; used: number };
    /** `ram`: bytes it keeps in the host's system RAM, when it didn't fit its GPUs. */
    /** `loading`, while the state is `loading`: bytes read from the models disk so far, of the bytes the load reads. */
    /** `name`: an image model's recipe name; absent for other models. */
    models: { id: string; name?: string; kind: string; state: string; calibrating?: boolean; loading?: { read: number; of: number }; pinned: boolean; busy: boolean; vram: number | null; ram?: number; lastUsed: string | null }[];
    queue: { chat: number; image: number; background: number };
  }[];
  /**
   * The system RAM allowance llama.cpp models may keep part of themselves in
   * when they don't fit the GPUs (0 is off), at most `most` of the machine's
   * `total`; absent while the host has no model runtime. Set with PUT
   * /host/v1/memory through …/manage.
   */
  systemRam?: { total: number; most: number; allowance: number; used: number; models: { id: string; name?: string; ram: number }[] };
  downloads: { active: number };
  /** The main models folder alone, from hosts before modelsFolders (host/API.md). */
  modelsFolder: { path: string; free: number };
  /**
   * Every models folder, the main one ("Main") first, as paths on the host machine (host/API.md, "Models folders").
   * `free`/`size` are null for a folder that isn't mounted (`unmounted`); folders on one file system share a `disk`
   * number. Absent from hosts before this release.
   */
  modelsFolders?: HostModelsFolder[];
  /** Paths two folders hold: the first folder's copy is used. */
  duplicates?: { path: string; folders: string[] }[];
  /** "nixos" when the host's NixOS configuration sets the extra folders: they can't be changed from Lyrica. */
  modelsFoldersSetBy?: "nixos";
  /** API access (host/API.md): the model it serves while on, which the host keeps loaded. */
  apiAccess: { model: string } | null;
}
/** GET /api/u/:userId/hosts/:endpointId/status → HostStatus */
/** POST /api/u/:userId/hosts/:endpointId/pause|resume|restart → HostStatus. A shared host needs an administrator. */
/** POST /api/u/:userId/hosts/:endpointId/update → HostStatus. Asks the host to update to the release Lyrica runs (409 when it runs none). A shared host needs an administrator. */
/** One of a host's models folders (HostStatus.modelsFolders). */
export interface HostModelsFolder { name: string; path: string; free: number | null; size: number | null; disk?: number; unmounted?: true }
/**
 * POST /api/u/:userId/hosts/:endpointId/models-folder { path, extra? } → HostStatus. Asks the host's updater to change
 * its models folders: `path` the main one, `extra` (when given) the whole list of extra ones as { name, path }, paths on
 * the host machine. The host pauses, then restarts. A shared host needs an administrator.
 */

/** A model host's updater (host/API.md, "POST /host/v1/update"). */
export interface HostUpdate {
  available: boolean;
  /** Why not, in words for the person. */
  reason?: string;
  state: "idle" | "requested" | "fetching" | "draining" | "building" | "rolling-back" | "failed";
  since?: string;
  tag?: string;
  /** The models folder asked for, while it moves the host or after that failed. */
  models?: string;
  /** The step that failed: fetch, drain, probation, not a folder, a system folder, … */
  error?: string;
  last?: { tag?: string; models?: string; commit: string; at: string; ok: boolean };
}

/** How a model answers. Unset values aren't sent, so the server's default applies. */
export interface AnswerSettings {
  temperature?: number; topP?: number; topK?: number; minP?: number; repeatPenalty?: number;
  presencePenalty?: number; frequencyPenalty?: number; maxTokens?: number; seed?: number; stop?: string[];
  /** A speech model's voice per language tag, from its `speak.voices`: { en: "af_heart", zh: "zf_xiaobei" }. Yours for one language leaves the shared one for another. */
  voices?: Record<string, string>;
  /** A speech model's speed, 0.25 to 4. */
  speed?: number;
}
/** Sampling a model reports as its own, under the settings' names. */
export interface ModelDefaults { temperature?: number; topP?: number; topK?: number; minP?: number; repeatPenalty?: number; frequencyPenalty?: number; presencePenalty?: number }
/** GET /api/u/:userId/offerings/:offeringId/settings → OfferingSettings: each value with its source. */
export interface OfferingSettings {
  ablate?: boolean;
  values: AnswerSettings;
  /** shared: the shared model's value; yours: your own, which wins for you only. Anything absent is the server's default. */
  sources: Partial<Record<keyof AnswerSettings, "shared" | "yours">>;
  /** Saved values this endpoint's API doesn't take (OpenAI's has no top-k, for one), so they aren't sent. */
  dropped: (keyof AnswerSettings)[];
  /** The sampling the model reports as its own (a host's file, OpenRouter), which applies where nothing is set. */
  defaults: ModelDefaults;
  /** The context window Lyrica plans by: what the server serves it with (a host, a loaded LM Studio model), else set by hand, else discovered, else assumed (131,072). */
  contextWindow: { value: number; source: "host" | "hand" | "discovered" | "assumed" };
}
/**
 * PUT /api/u/:userId/offerings/:offeringId/settings → OfferingSettings.
 * `shared` sets a shared model's values for everyone (administrators);
 * `mine` (the default) sets your own. null clears a value.
 */
export interface OfferingSettingsChange { scope?: "shared" | "mine"; values: { ablate?: boolean | null } & { [K in keyof AnswerSettings]?: AnswerSettings[K] | null } }

// --- The model libraries, downloads and host management ---

export type Hub = "huggingface" | "modelscope" | "civitai";
/** One model in the text library, with its copies on every endpoint. */
export interface LibraryEntry {
  key: string; name: string;
  /** Original group name while a copy supplies the title. */
  defaultName?: string;
  /** For a finetune, merge or adapter, or a copy flagged as maybe one: the model it derives from. */
  base?: { key: string; name: string };
  starred: boolean;
  copies: {
    offeringId: string; label: string;
    /** The file under the models folder, or the endpoint's model ID. */
    rawName: string;
    displayName?: string;
    endpointId: string; endpointName: string; kind: "cloud" | "local"; shared: boolean;
    status: "listed" | "missing" | "gone";
    /** Lyrica downloaded it, so it can be deleted. */
    downloaded: boolean;
    capabilities: Capabilities;
    ablate?: boolean;
    /** Why it may not be this model. */
    flagged?: string;
    size?: number;
    /** Its median speeds over the user's last twenty measured calls to it. */
    speed?: { tokPerSec?: number; promptTokPerSec?: number };
  }[];
}
/** GET /api/u/:userId/library/text?search=&kind=&endpoint=&capability=&offset=&limit= → TextLibrary. Starred first. */
export interface TextLibrary { total: number; entries: LibraryEntry[] }
/** PUT /api/u/:userId/offerings/:offeringId/star { starred } → Ok. Per user. */
/** PUT /api/u/:userId/offerings/:offeringId/separate { separate } → Ok. "Not this model"; an administrator for a shared endpoint. */
/** POST /api/u/:userId/offerings/:offeringId/delete-copy { confirm?, preview? } → DeleteCopy. Send the preview back on confirmation. */
export interface DeleteCopy {
  usedIn: ModelUse[];
  /** Scanned folder name and the host's identifier for this exact file list. Absent on older hosts. */
  folder?: string;
  preview?: string;
  /** Before confirming, a text model's files on the host (its shards or folder), downloaded or not. */
  files?: { path: string; size: number; downloaded: boolean }[];
  deleted?: string[];
  /** Shards of a split file the host wouldn't delete (say, in use), with its reason. The copy is gone from every list anyway. */
  left?: { files: string[]; reason: string };
}
/** A hub token as the API shows it: never more than its last four characters. */
export interface HubTokenInfo { hub: Hub; shared: boolean; last4: string }
/** GET /api/u/:userId/hub-tokens → HubTokenInfo[]. PUT …/hub-tokens/:hub → HubTokenInfo[]. DELETE …/hub-tokens/:hub?shared=1 → HubTokenInfo[]. */
export interface HubTokenInput { token: string; shared?: boolean }
/** GET /api/u/:userId/hosts/:endpointId/hub/files?source=&repo=&revision= → the host's answer (host/API.md). A shared host needs an administrator. */
/** POST /api/u/:userId/hosts/:endpointId/downloads → the host's answer. GET lists them (a finished one becomes an offering at once); DELETE …/downloads/:id cancels or clears. */
/** `folder`: one of the host's models folders by name (HostStatus.modelsFolders); absent, the one with the most free space. Also on UploadInput and the starters' download and install bodies. */
export type DownloadInput = ({ source: Hub; repo: string; revision?: string; files: string[] } | { source: "url"; url: string; sha256?: string }) & { folder?: string };
/**
 * POST /api/u/:userId/hosts/:endpointId/uploads → HostDownload: starts an upload of one file from the user's computer, or
 * answers the unfinished one with the same name and size, with what has arrived. A shared host needs an administrator.
 * PUT …/uploads/:uploadId?offset=<bytes>, body application/octet-stream of at most 64 MiB (the web app sends 32 MiB) → HostDownload: the
 * next piece, from `offset`, which must equal `received` (409 otherwise: ask POST again to learn where it stands).
 */
export interface UploadInput { name: string; size: number; folder?: string }
/** GET /api/u/:userId/hosts/:endpointId/images → { recipes, parts by role }, as the host reports them. */
/** POST /api/u/:userId/hosts/:endpointId/recipes/:recipeId → the host's answer. Confirmed recipes become image offerings. */
export type RecipeUseFor = "fast" | "quality" | "both";
/**
 * change { op: "useFor", useFor } saves a recipe's create tiers on the host; absent defaults to both. copy-to { host, folder? }
 * copies the model to another host the user manages (host/API.md, "Copying a model to another host") and answers the
 * target's RecipeCopyPlan with `recipe`; with `check` it only plans.
 */
export type RecipeAction = { do: "confirm" | "ignore" | "download-parts" | "delete" } | { do: "change"; change: Record<string, unknown> & { useFor?: RecipeUseFor } } | { do: "copy"; name: string } | { do: "copy-to"; host: string; check?: boolean; folder?: string };
/** Where each of a model's files comes from on the host it is copied to: there already, its hub, the other host, or neither. */
export interface RecipeCopyPlan {
  placed: { file: string; to: string; how: "here" | "download" | "copy" | "unavailable"; size: number | null; origin: { source: Hub; repo: string; path: string } | null; reason?: string }[];
  /** Why the target won't take its custom workflow; nothing copies while there are any. */
  problems?: string[];
  /** Node types its custom workflow needs that the target's ComfyUI lacks, or null before it has run. */
  missingNodes: string[] | null;
  /** The model on the target from an earlier copy: copying again fetches only what is still missing. */
  existing?: unknown;
}
/** GET /api/u/:userId/hosts/:endpointId/starters → { starters }: the host's starter recipes (host/API.md), each part `present` when it is on the host. */
export interface HostStarter {
  id: string; name: string; template: string;
  /** Its group, and for a variant the model it is one of and its label (host/API.md). */
  family: string; variantOf?: string; variant?: string;
  /** What its template does: create, edit, video, animate, motion, upscale, edit_video. */
  does: string[];
  useFor?: "fast" | "quality";
  parts: { role: string; slot?: string; source: string; repo: string; path: string; sha256: string; size?: number; present: boolean }[];
  loras: { file: string; strength: number }[];
  defaults: Record<string, string | number>;
}
// POST /api/u/:userId/hosts/:endpointId/starters/:starterId/install → { recipe, downloads }: downloads what is missing, with the user's hub token, and confirms the recipe.
/**
 * GET /api/u/:userId/hosts/:endpointId/text-starters → { starters }: the text, embedding, voice and
 * dictation starters the host lists for its servers (host/API.md "Text starters").
 */
export interface TextStarter {
  id: string; model: string; name: string;
  /** A model's sizes share `variantOf`, each with its `variant` label. */
  variantOf?: string; variant?: string;
  kind: "chat" | "embedding" | "rerank" | "speak" | "transcribe";
  server: "llamacpp" | "vllm" | "speech" | "whispercpp";
  /** Maya serves it in llama.cpp's place, on a host with Maya (host/README.md "Project Maya"). */
  engine?: "maya";
  vision: boolean; repo: string;
  /** Bytes to download, and the GPU memory it wants loaded. */
  size: number; needs: number;
  state: "here" | "downloading" | "available";
  fits: "gpu" | "ram" | "cpu" | "too_big";
}
// POST /api/u/:userId/hosts/:endpointId/text-starters/:starterId/download → { downloads }: downloads its files at the pinned revision, with the user's Hugging Face token.
/** POST /api/u/:userId/hosts/:endpointId/manage → the host's answer. Loading, pinning, GPU settings, the system RAM allowance, placements, scan, usage only. */
export interface HostManage { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body?: unknown }
/** GET /api/u/:userId/hosts/:endpointId/dashboard → { url } */
/**
 * A host model's placement and serving settings, as host/API.md defines them:
 * `settings.stretch` is { type: "yarn", factor, originalContext } when set;
 * `maxContextLength` is the trained length times the stretch (Context
 * length's "of N"); `recommended` is what the model's card says, or null.
 */
export interface ServingSettings {
  model: string;
  /** Maya serves it in llama.cpp's place, on a host with Maya (host/README.md "Project Maya"). */
  engine?: "maya";
  settings: Record<string, unknown>;
  contextLength: number;
  maxContextLength: number | null;
  /** Original context's placeholder; null when the host couldn't read it, and then nothing can be stretched. */
  trainedContextLength: number | null;
  kvBytes: number | null;
  /** What it would keep in the host's system RAM, not fitting the GPUs. */
  ramBytes: number;
  /** What `layerTable: "ram"` keeps in RAM from the allowance (a per-layer embedding table over 4 GiB and the input embeddings); absent for a model without one. */
  layerTableBytes?: number;
  recommended: { native: number | null; stretched?: number; factor?: number; originalContext?: number; source: { hub: Hub; repo: string; revision: string; at: string } } | null;
  stretchUntested: boolean;
  /** What the drawer's Vision and MTP switches can turn off: a vision projector, and an MTP file or the model's own MTP layers. */
  extras?: { vision: boolean; mtp: "file" | "built-in" | null; dspark?: boolean };
  calibration?: { state: "calibrating" | "failed" } | { state: "complete"; enabled: boolean; withDraft: number; withoutDraft: number };
  /**
   * A GGUF chat model's companions: the projector it loads (picked in its
   * settings' `mmproj`, or matched by name), the one its name matches, every
   * projector on the host to pick from (its own folders first), and the
   * repository it was downloaded from, where a missing projector or MTP file
   * can be found.
   */
  projector?: string | null;
  matchedProjector?: string | null;
  projectors?: { path: string; size: number }[];
  /** A GGUF chat model's `general.architecture`, and the LoRA adapters on the host made for it (its `loras` setting picks from them). */
  architecture?: string | null;
  adapters?: { path: string; size: number; architecture: string; alpha: number | null }[];
  origin?: { source: Hub; repo: string; revision: string | null } | null;
}
/**
 * GET /api/u/:userId/offerings/:offeringId/serving → ServingSettings. PUT { settings, anyway? } → the host's model entry; a placement that
 * can't work is refused with the host's reason, and a stretch above the card's with code "above_recommended" unless anyway is true (Save anyway).
 */
/**
 * POST /api/u/:userId/offerings/:offeringId/lookup { repo? } → ServingSettings with `recommended` read from the model's card. Code "need_repo":
 * the host doesn't know the repository, so name it (owner/name, modelscope:owner/name or a link). Administrator (shared host) or owner.
 */
/** POST /api/u/:userId/offerings/:offeringId/reload → the host's answer: applies saved settings now. A shared host needs an administrator. */
/** How many of the newest calls the Models overview lists under History. */
export const MODELS_PAGE_CALLS = 10;
/** The most child threads a project may let one request start (Project settings → Threads, Thread starts). */
export const STARTS_MAX = 32;

/** GET /api/u/:userId/models/page → ModelsPage: what the Models page shows, endpoints with live status. An endpoint seen down in the last 30 s isn't asked again, unless it is a host that is updating; a cloud endpoint whose provider takes a real probe is asked at most every 90 s (local ones stay at 30 s); each gets 3 s. */
export interface ModelsPage {
  endpoints: (EndpointInfo & Probe)[];
  /** A host that is down says why; `unpaired` when it has revoked this server, so pairing again is the fix. */
  hosts: ({ endpointId: string; status: HostStatus } | { endpointId: string; error: string; unpaired?: true })[];
  presets: Presets;
  /** The newest `MODELS_PAGE_CALLS` calls in the displayed pools, newest first; older ones come from /models/calls/history. */
  calls: CallInfo[];
  /**
   * Each endpoint's call count over `model_calls` in the pools this page shows, not over `calls`; what ranks the sidebar's status panel.
   * Endpoints with no calls aren't listed. `tokPerSec` (output tokens over generation time) and `promptTokPerSec` (prompt tokens read
   * over time to first token) are summed over its last 10 measured turns of the past 24 hours, `speedCalls` of them; absent with none.
   */
  endpointUses: { endpointId: string; calls: number; tokPerSec?: number; promptTokPerSec?: number; speedCalls?: number }[];
  notice: string[];
  /** How many items Clean up lists. */
  cleanup: number;
  /** What Lyrica runs, when it came from its updater: a tagged release, or the latest merge (no tag). A host whose commit differs can update to it. */
  release?: { tag?: string; commit: string };
}

/** PATCH /api/u/:userId/endpoints/:endpointId/models → EndpointInfo. Switches the named models (every model of the endpoint when `offeringIds` is left out) off or on in its list. A shared endpoint needs an administrator. */
export interface ModelsEnabledChange { disabled: boolean; offeringIds?: string[] }
/** PATCH /api/u/:userId/offerings/:offeringId → OfferingInfo. Sets capabilities by hand; null clears one. */
export type CapabilitiesChange = { [K in keyof Capabilities]?: Capabilities[K] | null };
/** DELETE /api/u/:userId/offerings/:offeringId → Ok. Leaves a tombstone. */
/** POST /api/u/:userId/offerings/:offeringId/replace → Ok. Leaves a redirect to the replacement, of the same kind. */
export interface ReplaceInput { with: string }
/** GET /api/u/:userId/offerings/:offeringId/same → OfferingInfo[]: the same model on other endpoints of the same kind. */

/** Where one of the user's lists names a model. */
export type ModelUse =
  | { where: "preset"; presetId: string; name: string; task: Task }
  | { where: "column"; column: Column; task: Task }
  | { where: "thread"; pool: Pool; threadId: string; task: Task }
  | { where: "workflow"; name: string };

/** A stale endpoint or a gone model (exactly one is set: it is what Remove deletes), with where it is still used. */
export interface CleanupItem {
  endpoint?: { id: string; name: string; shared: boolean; downSince?: string };
  offering?: OfferingInfo;
  label: string;
  usedIn: ModelUse[];
  /** How many other users' lists name it (shared only). */
  otherUsers: number;
  /** The same model on another endpoint, to pre-fill Replace with… */
  suggestion?: { offeringId: string; label: string };
}
/** GET /api/u/:userId/models/cleanup → CleanupItem[] */
/** GET /api/u/:userId/models/notice → ModelsNotice: lists rewritten since last dismissed. */
export interface ModelsNotice { lines: string[] }
/** DELETE /api/u/:userId/models/notice → Ok */

/** A named model preset, as the Models page lists it. */
export interface PresetInfo {
  id: string;
  name: string;
  scope: PresetScope;
  /** local or cloud for the built-ins; null for a user preset. */
  builtin: "local" | "cloud" | null;
  entries: Partial<Record<Task, Entry>>;
  updatedAt: string;
}

/** One column's state on the Models page: the preset it follows, or Custom with its own entries and the preset they came from. */
export interface ColumnState {
  column: Column;
  preset: PresetInfo | null;
  fromPreset: PresetInfo | null;
  entries: Partial<Record<Task, Entry>>;
}

/** GET /api/u/:userId/presets → Presets */
export interface Presets {
  presets: PresetInfo[];
  columns: { private: ColumnState; general: ColumnState };
  /** The thinking level threads use unless they choose. */
  thinking: ThinkingLevel;
  /** Fallback, unless a thread chooses: whether a later model in a list may answer when the first can't. On by default. */
  fallback: boolean;
  /** Read aloud while agent writes: Read aloud is offered on a reply still being written (`messages/live/speech`). Off by default. */
  readAloudLive: boolean;
  /** Free models only: every list skips a model whose price is known and isn't free. Off by default. */
  freeOnly: boolean;
  /** Read model lists daily: each of the user's endpoints (shared ones too, for an administrator) is read again once a day. On by default. */
  readDaily: boolean;
}
/**
 * PUT /api/u/:userId/columns/:column/:task → Presets. A private column takes
 * local models only, a general one both. `same` names a task of the same
 * kind that doesn't itself follow another. `model` sets a one-model list;
 * null or an empty list clears the entry.
 */
export type ColumnTaskChange = { models: ModelRef[] | null } | { same: Task } | { model: ModelRef | null };
/** PATCH /api/u/:userId/presets → Presets */
export interface PresetsChange { thinking?: ThinkingLevel; fallback?: boolean; readAloudLive?: boolean; freeOnly?: boolean; readDaily?: boolean }

/**
 * One turn's counts and times. `promptTokens` is the whole prompt of its last
 * request; `readTokens` sums every request including cached reads;
 * `processed` is the prompt tokens read (not cached); times are in ms.
 */
export interface PaceInfo {
  promptTokens: number; readTokens?: number; outputTokens: number; window: number; ttftMs: number; genMs: number; processed: number;
  tokPerSec?: number; promptTokPerSec?: number;
}

/** A thread's context: used of window, Pi's compaction reserve, what's free before it, and the parts. */
export interface ContextInfo {
  tokens: number; window: number; percent: number; reserve: number; free: number;
  /** persona, about, memory, pinned, recall, tools, conversation (estimated, scaled to the measured total), then reserve and free. */
  parts: { name: "persona" | "about" | "memory" | "pinned" | "recall" | "tools" | "conversation" | "reserve" | "free"; tokens: number }[];
  measuredAt: string;
  /** How many times the conversation has been compacted; `tokens` is what it uses now, after them. */
  compactions?: number;
  /** The last turn's speed. */
  pace?: PaceInfo;
}

/** Which model answered a call. Never any of the conversation's text. */
export interface CallInfo {
  displayName?: string;
  at: string; pool: Pool; threadId: string; task: Task; offeringId: string;
  /** Kept with the ID, so history reads correctly after the model is gone. */
  label: string; endpointName: string; kind: "cloud" | "local";
  /** Why the first model in the list didn't answer, when it didn't. */
  fallback?: string;
  /** Such as a model that couldn't think. */
  note?: string;
  /** The turn's counts, times and speeds (tok/s and prompt tok/s), once it ended. */
  pace?: PaceInfo;
  /** A speech call's seconds of audio, heard or spoken. */
  audioSeconds?: number;
  /** An image or video call's sampling on its host: how long its samplers ran, their steps, what it made and the first one's pixels. */
  sampling?: { ms: number; steps: number; images: number; pixels?: number };
  /** How many images (or clips) an image or video call made, where it recorded the count. */
  images?: number;
  /** An image upscale that took a clip, so it counts in clips. */
  clip?: true;
}
/** GET /api/u/:userId/models/calls → CallInfo[], newest first. */

// --- Workspace defaults ---

/** GET /api/u/:userId/network → NetworkDefaults */
export type NetworkDefaults = Record<Pool, Network>;
/** PATCH /api/u/:userId/network/:pool → NetworkDefaults */
export type NetworkChange = Partial<Network>;

/**
 * GET /api/u/:userId/mode → ModeDefault; PUT with any field → ModeDefault. The mode new threads start in, and
 * Allow bypass: whether "bypass" may be chosen (turning it off moves every thread in "bypass" to "auto"). Which
 * MCP servers' tools also skip the card in "bypass" is each server's own `bypass` (McpServerInfo).
 */
export interface ModeDefault { mode: PermissionMode; bypass: boolean }

/** GET /api/u/:userId/paths → AllowedPaths: the folders this user may grant, set by an administrator. */
export type AllowedPaths = Record<Pool, string[]>;

/** The loosest mode the agent may use on a machine. */
export type MachineLimit = "ask" | "acceptEdits" | "auto";

export interface MachineInfo {
  name: string;
  kind: "ssh" | "proxmox";
  /** account@host or account@host:port; for Proxmox https://host:port. */
  address: string;
  /** Always null for Proxmox. */
  root: string | null;
  pool: Pool;
  limit: MachineLimit;
  /** SSH: for the machine's keys file: `restrict`, from any address. */
  keyLine?: string;
  /** Proxmox: the token's id (user@realm!tokenid). The token itself is never shown. */
  tokenId?: string;
  /** True when it logs in as the user's own account (SSH), or its token is on the user's own Proxmox user, not one made for the agent. */
  asUser?: boolean;
  /** SSH: set up by a module in its NixOS configuration, so Replace key and Remove machine give NixOS steps. */
  nixos?: boolean;
  /**
   * The host key the user confirmed (SHA256:…), or for Proxmox the certificate's
   * fingerprint (AB:CD:…).
   */
  hostKey: string;
  /** Its address resolved outside the LAN, loopback and tailnet at the last check; on a private machine, the user accepted that. */
  offNetwork: boolean;
  lastUsed: string | null;
  /**
   * How the last connection went, for the row's state: online (the agent got in),
   * unreachable (it couldn't be reached or logged in to), keyChanged (it
   * showed a host key other than the confirmed one), or offNetwork (the agent was
   * refused: a private machine's address has left the user's network, until
   * `confirm-off-network`). `since` is when that
   * outcome began. Absent before the first connection, and after the address
   * or host key changes. A Proxmox machine's is how the agent's last API call went:
   * online on any answer but a refused token, keyChanged on another certificate.
   */
  state?: { kind: "online" | "unreachable" | "keyChanged" | "offNetwork"; since: string };
}
/** GET /api/u/:userId/machines → MachineInfo[] */
/**
 * POST /api/u/:userId/machines/probe → MachineProbe. The Test step of Add
 * machine: makes a key pair for the machine and keeps it in memory (pass
 * `draft` back to keep using it), then reads the host key and tries the
 * login. With `replace` (Replace key), an SSH machine is tried as saved,
 * with `name`'s own key, account and address, and no pair is made: the
 * address and `draft` sent are ignored. Nothing is saved.
 */
/**
 * For Proxmox (`kind: "proxmox"`, address https://host:8006) the Test step
 * reads only the certificate's fingerprint and gives the pveum setup steps;
 * the token isn't sent until Confirm.
 */
export interface MachineProbeInput {
  kind?: "ssh" | "proxmox"; name: string; address: string; draft?: string; asUser?: boolean; replace?: boolean;
  /** SSH: the machine runs NixOS, whose sshd and sudo read no drop-in folders: `setup` is then a module for its configuration and `rebuild` applies it. */
  nixos?: boolean;
  /** Proxmox with `asUser`: the user's own Proxmox user (user@realm) the setup block puts the token on. */
  user?: string;
}
export interface MachineProbe {
  /** SSH only. */
  draft?: string;
  /** SSH only. */
  keyLine?: string;
  /** The setup steps, one command chain to paste on the machine as a user with sudo (for Proxmox, as root on the node); with `asUser`, as the user's own account without sudo (for Proxmox still as root on the node, for a token on the user's own Proxmox user). */
  setup: string;
  /** NixOS: `nixos-rebuild switch`, then the fingerprint; `setup` is then the module, and `sudo` holds `security.sudo.extraRules` lines for it. */
  rebuild?: string;
  /** SSH on the agent's own account only: sudo for everything, and sudo with a password the user chooses (typed on each root step's card), each a command to paste on its own that adds its line to /etc/sudoers.d/lyrica, checked by visudo. */
  sudo?: { everything: string; password: string };
  /** The host key, or for Proxmox the certificate's SHA-256 fingerprint. */
  fingerprint?: string;
  /** Whether the agent's key was accepted. Always false for Proxmox. */
  login: boolean;
  problem?: string;
  offNetwork: boolean;
}
/**
 * POST /api/u/:userId/machines → MachineInfo. Confirm: saves the machine with
 * its probe's key and the host key the user confirmed. A private machine off network
 * needs `offNetworkConfirmed` (the Add anyway dialog). New machines start at Ask.
 */
/**
 * For Proxmox: `kind: "proxmox"`, `token` (user@realm!tokenid=secret) in place
 * of `draft`, and the certificate's fingerprint as `hostKey`. The token is
 * tried against that certificate before saving, and the Proxmox that runs
 * Lyrica's own VM is refused (400, saying why).
 */
export interface MachineInput {
  kind?: "ssh" | "proxmox";
  name: string; address: string; root?: string; pool: Pool; limit?: MachineLimit;
  draft?: string; token?: string; hostKey: string; offNetworkConfirmed?: boolean;
  /** Account: Mine. SSH: `address` is the user's own account. Proxmox: `token` is on the user's own Proxmox user, `user` (user@realm); a token on another user is refused (400). Set only when adding; the page shows its warnings first. */
  asUser?: boolean;
  user?: string;
  /** SSH: the machine runs NixOS (Add machine's System). Set only when adding. */
  nixos?: boolean;
}
/** PATCH /api/u/:userId/machines/:name → MachineInfo. A new pool takes the machine from every thread that granted it. */
export interface MachineChange { address?: string; root?: string | null; pool?: Pool; limit?: MachineLimit }
/**
 * POST /api/u/:userId/machines/:name/key → MachineInfo. Replace key: the host
 * key (or Proxmox certificate) the user confirmed after a probe. A Proxmox machine
 * may take a new `token`, tried against that certificate before saving. An SSH
 * machine may take the `draft` of a new key pair (New key pair: a probe of the
 * machine without `replace` made it, and the Test step logged in with it), which
 * replaces the agent's key for the machine.
 */
export interface MachineKey { hostKey: string; token?: string; draft?: string }
/** POST /api/u/:userId/machines/:name/confirm-off-network → MachineInfo. A private machine gone off network can be used again: its offNetwork state ends. */
/** DELETE /api/u/:userId/machines/:name → Ok. Every thread's grant of it goes too. */

/** What a Git account's host runs: GitHub, Forgejo, Gitea, or Other (plain git over HTTPS). */
export type GitKind = "github" | "forgejo" | "gitea" | "other";

/** GET /api/u/:userId/git-accounts → GitAccountInfo[]. The token is never sent back. */
export interface GitAccountInfo {
  name: string;
  kind: GitKind;
  /** host or host:port. */
  host: string;
  /** The account's name on the host. */
  account: string;
  /** A GitHub account is always general. */
  pool: Pool;
  /** Its host resolved outside the LAN, loopback and tailnet at the last check; on a private account, the user accepted that. */
  offNetwork: boolean;
  /**
   * How the last use went, and since when: signedIn (the token worked), rejected (the host refused it), unreachable, or offNetwork
   * (the token was held back: a private account's host has left the user's network, until `confirm-off-network`). Absent before the first.
   */
  state?: { kind: "signedIn" | "rejected" | "unreachable" | "offNetwork"; since: string };
  /**
   * A Forgejo/Gitea account whose host resolves into the operator's own network gets the
   * tailnet webhook (DESIGN.md, "CI wakes"): where the forge POSTs,
   * and the secret that signs it. Absent for GitHub (which is polled) and for
   * an account whose host is off the operator's network.
   */
  webhook?: { url: string; secret: string };
}
/**
 * POST /api/u/:userId/git-accounts (GitAccountInput) → GitAccountInfo. Checks
 * the token against the host (400 with why when it doesn't work), then saves it. A private account whose host resolves outside the operator's
 * network needs `offNetworkConfirmed`; a GitHub account can't be private.
 */
export interface GitAccountInput { name: string; kind: GitKind; host: string; account: string; token: string; pool: Pool; offNetworkConfirmed?: boolean }
/** PATCH /api/u/:userId/git-accounts/:name → GitAccountInfo. A new pool takes its repositories from every thread; a new name follows into them. */
export interface GitAccountChange { name?: string; host?: string; account?: string; pool?: Pool; offNetworkConfirmed?: boolean }
/**
 * POST /api/u/:userId/git-accounts/:name/token → GitAccountInfo. Replace token: checked against the host before it replaces the old
 * one. A private account whose host has left the operator's network is refused first (400), its state then `offNetwork`.
 */
export interface GitToken { token: string }
/** POST /api/u/:userId/git-accounts/:name/confirm-off-network → GitAccountInfo. A private account gone off network can be used again: its offNetwork state ends. */
/** DELETE /api/u/:userId/git-accounts/:name → Ok. Every thread's repositories that use it go too. */
/**
 * GET /api/u/:userId/git-accounts/:name/repositories?q= → GitRepository[]. What the account can see, from its forge; none for Other.
 * 400 with why when the token is rejected, the host doesn't answer, or a private account's host has left the operator's network (nothing is asked then).
 */
/** A repository a thread clones, and the Git account it uses. */
export interface GitRepository { name: string; account: string }

/** GET /api/u/:userId/mcp-servers → McpServerInfo[]. The token is never sent back. */
export interface McpServerInfo {
  name: string;
  /** Its streamable HTTP address; empty for a local server. Query values named like a credential show as •••, as in EndpointInfo.baseUrl. */
  url: string;
  /** A local server's command, one line, as it was given; empty for a remote server. */
  command: string;
  /** host or host:port, from the URL; "this machine" for a local server. */
  host: string;
  pool: Pool;
  /** Whether a token is sent with each request. */
  hasToken: boolean;
  /** Whether a local server is started with an environment of its own. */
  hasEnv: boolean;
  /** How many tools it offered at the last check. */
  tools: number;
  /** The line the agent sees it listed with: the first line of its instructions, or its title. */
  description: string | null;
  /** Its host resolved outside the LAN, loopback and tailnet at the last check; on a private server, the user accepted that. */
  offNetwork: boolean;
  /** Calls per day (UTC) and per minute the agent may send it, across the user's threads; null for no limit (the default). */
  dailyLimit: number | null;
  minuteLimit: number | null;
  /** Tool calls sent to it since midnight UTC. */
  callsToday: number;
  /** Allow bypass: in Bypass permissions, its tools that change things run without asking. Ignored while Allow bypass (ModeDefault) is off. */
  bypass: boolean;
  /**
   * How the last connection went, and since when: online, rejected (the token), unreachable, or offNetwork (it was held
   * back: a private server's host has left the user's network, until `confirm-off-network`). Absent before the first.
   */
  state?: { kind: "online" | "rejected" | "unreachable" | "offNetwork"; since: string };
}
/**
 * POST /api/u/:userId/mcp-servers (McpServerInput) → McpServerInfo. An MCP
 * `initialize` and `tools/list` first (400 with why when the server doesn't
 * answer as one), then saves it. A server
 * is a `url` (streamable HTTP, with an optional `token`) or a `command` (a
 * local server, one line: the program and its arguments, started in the
 * thread's sandbox with `env`, `KEY=value` lines), never both (DESIGN.md,
 * MCP servers). A private remote server whose host resolves outside the operator's
 * network needs `offNetworkConfirmed`.
 */
export interface McpServerInput { name: string; url?: string; token?: string; command?: string; env?: string; pool: Pool; dailyLimit?: number | null; minuteLimit?: number | null; offNetworkConfirmed?: boolean }
/** PATCH /api/u/:userId/mcp-servers/:name → McpServerInfo. A new URL or command is checked first; a new pool takes it from every thread; a new name follows into them; `bypass` sets its Allow bypass. */
export interface McpServerChange { name?: string; url?: string; command?: string; pool?: Pool; dailyLimit?: number | null; minuteLimit?: number | null; bypass?: boolean; offNetworkConfirmed?: boolean }
/**
 * POST /api/u/:userId/mcp-servers/:name/token → McpServerInfo. Replace token: the server is checked with it first; empty sends none.
 * A private server whose host has left the operator's network is refused before that (400), its state then `offNetwork`.
 */
export interface McpToken { token: string }
/** POST /api/u/:userId/mcp-servers/:name/env → McpServerInfo. Replace environment, a local server's `KEY=value` lines: it is started with them first. */
export interface McpEnv { env: string }
/** POST /api/u/:userId/mcp-servers/:name/confirm-off-network → McpServerInfo. A private server gone off network can be used again: its offNetwork state ends. */
/** DELETE /api/u/:userId/mcp-servers/:name → Ok. Every thread's grant of it goes too. */

// --- Threads ---

export interface ThreadSummary {
  /** Why a child thread with a repository could not isolate one or more host folders. */
  worktreeReason?: string;
  question?: { n: number; asked: string };
  pool: Pool;
  id: string;
  interface: Interface;
  title?: string;
  parent?: string;
  subagent: boolean;
  hidden: boolean;
  unlogged: boolean;
  createdAt: string;
  /** When its last entry was written, or its creation time. The list is ordered by it. */
  updatedAt: string;
  /** A turn is running. */
  busy: boolean;
  /** A clip is being made for it in the background, after the agent's turn ended. */
  making?: true;
  /** Started by Lyrica from its parent (`threads start`). */
  child: boolean;
  /** A child thread's state: working, waiting for an approval, or idle. */
  status?: "working" | "waiting" | "idle";
  /** A child thread's updates to its parent that the user hasn't seen: opening the child sees them. */
  unseen?: number;
  /** Child threads (Lyrica's, branches, forks, copies), nested under their parent. Subagents aren't listed. */
  children: ThreadSummary[];
  /** The user's own group for it (GET …/thread-groups), when it is in one. Per user, never in the pool. */
  group?: string;
  /** Marked unread by the user; opening the thread clears it. */
  unread?: boolean;
  /** The user pinned it: it sits at the top of the list, whatever the sort. */
  pinned: boolean;
  /** A project chat; its threads are its children. */
  project?: true;
  /** A project's instructions, in the user's words; kept on the project page apart from what sleep writes. */
  instructions?: string;
  /** A project's settings. */
  projectSettings?: ProjectSettingsInfo;
  /** A project's thread: the project chat's message it hangs off (an entry number), if that is still there. */
  anchor?: number;
  /** A project's thread: waiting covers an approval and a question for the user. */
  state?: "working" | "waiting" | "queued" | "held" | "idle" | "resolved";
  /** A project's thread held by the same-file rule (docs/workspace.md), idle until it settles: the other thread and the file. */
  held?: { thread: string; title?: string; path: string };
  /** A project's idle thread: what will wake it, in words (its running background commands, pull request checks not yet reported, a wake-up). */
  waitsOn?: string[];
  /** A project's thread is waiting on the user to decide something. */
  needsYou?: true;
  /** A project's thread waiting for an approval: what it is for, in one line (the tool and a gist of the call; daemon/src/approvals.ts). */
  approval?: string;
  /** Its next wake-up, if one is waiting (from the agent's `threads later`). */
  wakeAt?: string;
  /** The agent's checklist for it (`threads steps`), in order; absent when it has none or Checklists is off. */
  steps?: ThreadStep[];
  /** A project's thread: its open pull request as the forge watcher's last poll saw it (the first recorded, when it has several), for the chip on its card and rows. */
  pull?: OpenPull;
  /** A project's thread: how many subagents it has working or waiting on a question now; absent when none. */
  subagents?: number;
}

/** One step of a thread's checklist: done, under way, or not started. */
export interface ThreadStep { text: string; state: "done" | "doing" | "todo" }

/**
 * A command rule. GET /api/u/:userId/command-rules → CommandRule[]: the user's own list, for every thread of theirs
 * in a project or not; it starts empty. PUT with the whole list (at most 100) → the
 * list as saved. A project's own list (ProjectSettingsInfo) applies on top: each list decides, and the strictest wins.
 */
export interface CommandRule { prefix: string; decision: "allow" | "ask" | "forbid" }

export interface ProjectSettingsInfo {
  draftInstructions?: string;
  commandRules: CommandRule[];
  /** Commands run when a turn that changed something in a thread with a repository ends, at most 8 (docs/workspace.md, "Project checks"). */
  checks: string[];
  /** The command that installs a clone's dependencies in place of the lockfile's; none: the lockfile picks (docs/workspace.md, "Dependencies"). */
  setup?: string;
  /** The project's main page's memory ID, for the memory browser. The page exists once instructions are saved or a line is written on it. */
  pageId: string;
  /** Outside memory: the project's threads also read memory from outside projects, as a thread outside projects in its pool does. Off for a new project. */
  outsideMemory: boolean;
  /** Paused: its threads stop, nothing new starts, and they take no messages. */
  paused: boolean;
  /** The chat model new threads of the project start with; none: the project chat's. */
  threadsModel?: ModelRef | ModelRef[];
  threadsThinking?: ThinkingLevel;
  /** The LoRAs its New threads model loads, with the strengths its new threads start with; absent when that model loads none. */
  threadsLoras?: LoraStrength[];
  /** Fallback for new threads of the project; none: the project chat's. */
  threadsFallback?: boolean;
  /** Threads the project chat may start in one request (1 to `STARTS_MAX`); none: `startsDefault`. */
  threadsStarts?: number;
  /** What one request may start without `threadsStarts`: 3, or 6 while the chat's model runs in the cloud. */
  startsDefault: number;
  /** After the person writes in a thread, or a thread posts an update, the project chat looks and tells the threads it affects. */
  watchThreads: boolean;
  /** The project chat may wait within a turn for its working threads; off, it ends its turn and their reports wake it. */
  checkInOnThreads: boolean;
  /** Ask first: the agent's `threads instructions` leaves a draft for the user to save instead of saving. The agent may turn it on, never off. */
  askFirstInstructions: boolean;
}

/**
 * GET /api/u/:userId/threads?interface=web → ThreadSummary[]
 * One interface's threads (default `web`), most recently active first. Honours the user's
 * display filters (pools, hidden); `?all=1` ignores them. Child threads
 * appear only under their parent; subagents not at all (their delegate cards show them).
 */
/** POST /api/u/:userId/threads → ThreadSummary. `interface`: `cli` for `lyrica chat`'s threads, else `web`. A new project starts pinned. */
export interface NewThread { pool: Pool; title?: string; project?: boolean; interface?: "web" | "cli" }
/** GET /api/u/:userId/threads/:pool/:threadId → ThreadSummary */
/**
 * PATCH /api/u/:userId/threads/:pool/:threadId → ThreadSummary. Rename, hide or unhide; make a
 * top-level thread a project (`project: true`, no way back; it is pinned), and change a project's
 * instructions and settings. Pausing or hiding a project stops its working threads.
 */
export interface ThreadChange {
  /** `group` and `unread` are the user's own view of the thread, kept in user.db; `null` takes it out of its group. */
  group?: string | null; unread?: boolean;
  /** Clears unsaved welcome drafts without changing Instructions. */
  discardDraft?: boolean;
  title?: string; hidden?: boolean; project?: true; instructions?: string;
  commandRules?: CommandRule[];
  checks?: string[];
  /** A project's setup command; empty or null clears it. */
  setup?: string | null;
  paused?: boolean; threadsModel?: ModelRef | ModelRef[] | null; threadsThinking?: ThinkingLevel | null; threadsLoras?: { file: string; strength: number }[] | null; threadsFallback?: boolean | null; watchThreads?: boolean; checkInOnThreads?: boolean;
  askFirstInstructions?: boolean;
  /** A project's Outside memory (ProjectSettingsInfo). */
  outsideMemory?: boolean;
  /** Threads the project chat may start in one request, 1 to `STARTS_MAX`; null follows the default. */
  threadsStarts?: number | null;
}
/** PUT and DELETE /api/u/:userId/threads/:pool/:threadId/pin → ThreadSummary. The user's own pin, in user.db. */
/**
 * POST …/threads/:pool/:threadId/messages/:n/thread → ThreadSummary. Start a thread: in a project chat,
 * a thread of the project anchored at message n, with that message as its task. Queued past the limit.
 */
export interface StartThread { title?: string }
/**
 * POST …/threads/:pool/:projectId/plan (no body) → ThreadSummary. Starts the project's thread titled
 * "Plan", in Plan mode, with a task the server writes: a plan for the project from its instructions (asking
 * the person what it is for when they don't say), proposed with propose_plan, then the threads it needs suggested. It has no
 * anchor, so its card sits under the chat's last message. A paused or hidden project is refused (409),
 * creating nothing.
 */
export type StartPlanResult = ThreadSummary;
/** POST …/threads/:pool/:threadId/resolve and …/reopen → ThreadSummary. A project's thread only. */
/**
 * POST …/threads/:pool/:threadId/suggestions/:callId/start → ThreadSummary[]: starts one of a
 * Suggested threads card's threads (`index`), or all of them not yet started. `threadId` is the project
 * chat or the project's thread whose card it is; either way they start in the project, those from a
 * project thread with no anchor.
 */
export interface StartSuggestion { index?: number }
/** POST …/threads/:pool/:projectId/fold → ThreadSummary. Same-pool top-level work only. */
export interface FoldThread { threadId: string }
/** POST …/threads/:pool/:projectId/folds/:callId/apply → ThreadSummary[]. Index or all; idempotent. */
export interface ApplyFold { index?: number }
/**
 * POST …/threads/:pool/:threadId/continue-as-project → ThreadSummary. Source stays; children move.
 * GET …/threads/:pool/recent?top=10&project=:id → ThreadSummary[]. Logged top-level non-project work only.
 * GET …/threads/:pool/:projectId/overview → ProjectOverview
 */
export interface ProjectOverview {
  threads: ThreadSummary[];
  /** How many wait on the user: the project row's amber dot. */
  waiting: number;
  /** Tokens every call of the project chat and its threads read and wrote. */
  tokens: number;
  /** Which suggested threads were started, as `callId#index` → the thread made. */
  started: Record<string, string>;
}

/**
 * The user's own groups of threads, shown in the sidebar as folding sections under every sort and in the thread menu's Move to group.
 * GET /api/u/:userId/thread-groups → ThreadGroup[]
 * POST /api/u/:userId/thread-groups (NewThreadGroup) → ThreadGroup
 * PATCH /api/u/:userId/thread-groups/:groupId (NewThreadGroup) → ThreadGroup
 * DELETE /api/u/:userId/thread-groups/:groupId → Ok. Its threads are in no group afterwards.
 */
export interface ThreadGroup { id: string; name: string }
export interface NewThreadGroup { name: string }
/**
 * DELETE /api/u/:userId/threads/:pool/:threadId → Ok. Forgets the thread (memory.md, "Deletion"),
 * with its subagents. Its child threads (Lyrica's, branches, copies) go too with `children`,
 * and are otherwise kept as threads of their own.
 */
export interface ForgetThread { children?: boolean; keepMemories?: boolean }
/**
 * Export and import (docs/daemon.md, "Export and import"). Both ways the content only passes through lyricad: an
 * export is built in memory and streamed to the browser, an import is read from the request into the encrypted
 * stores. A subagent's thread isn't exported on its own (400).
 *
 * GET /api/u/:userId/threads/:pool/:threadId/export → ThreadExportInfo: what the Export dialog shows.
 * GET …/export/counting → ThreadExportCounting while that count runs (the dialog polls it); 404 otherwise.
 * POST …/export/markdown → ThreadMarkdown: the conversation alone, as a share sends it, for the browser to save.
 * GET …/export/lyrica?memories=<0|1>&files=<0|1>&children=<0|1> (ThreadExportOptions, each on unless 0) → the
 * Lyrica file as a download (application/gzip) the browser saves as it arrives: gzip-compressed JSON Lines, the
 * first a LyricaFileHeader, the last the count and SHA-256 of the lines before it.
 * POST /api/u/:userId/threads/import?pool=<pool>&memories=<0|1> → ThreadImported. The body is the file itself
 * (application/octet-stream), read as a stream. `pool` defaults to the file's; a private file goes only to Private
 * (409). 400 with a sentence for a file that is cut off, isn't one, or is from a newer Lyrica; 409 while another
 * import of the user's runs. A refused import leaves nothing.
 * GET /api/u/:userId/threads/import → ThreadImporting while an import of the user's runs; 404 otherwise.
 */
export interface ThreadExportInfo {
  kind: "thread" | "project";
  private: boolean;
  localOnly: boolean;
  /** Its child threads (not its subagents'): the dialog's third checkbox shows when it has any. */
  children: number;
  /** The memory that would travel: a thread's lines, or a project's pages. */
  memories: number;
  /** Its folders can be read. False while the home workspace isn't mounted: an export that asks for Files is refused (409). */
  files: boolean;
  /** Its files and artifacts, in bytes. */
  bytes: number;
}
/** How far the Export dialog's count is: threads whose files and artifacts are measured, of all it takes. */
export interface ThreadExportCounting { done: number; of: number }
export interface ThreadExportOptions { memories: boolean; files: boolean; children: boolean }
export interface ThreadMarkdown { name: string; markdown: string }
/** A Lyrica file's first line: what the Import dialog shows, read in the browser before anything is sent. */
export interface LyricaFileHeader {
  /** The format's version; a reader refuses a newer one. */
  format: number;
  /** `memory`: a pool's pages outside projects only (no threads; `root` empty, `memories` its lines, `pages` its pages). */
  kind: "thread" | "project" | "memory";
  /** The pool it came from: a private file is imported only into Private. */
  pool: Pool;
  /** The exported thread's ID, which it keeps where that is free. */
  root: string;
  title?: string;
  /** The entries are as they were stored, and its memories came along; false: the conversation alone. */
  whole: boolean;
  localOnly: boolean;
  exportedAt: string;
  /** Who exported it: the Import dialog's Memories starts ticked for the same user only. */
  user: string;
  /** The Lyrica version that wrote it. */
  version: string;
  threads: number;
  messages: number;
  memories: number;
  /** A memory file's pages. */
  pages?: number;
  artifacts: number;
  bytes: number;
}
/**
 * Settings backup (docs/daemon.md, "Settings backup"). `/api/u/:userId/settings/…` is the user's own settings;
 * `/api/u/:userId/admin/settings/…` the server's, for administrators.
 * GET …/export → SettingsExportInfo: the parts an export from here would hold.
 * POST …/export (SettingsExport) → the settings file (application/gzip), whole: a Lyrica file whose first line is
 * a SettingsFileHeader. With `secrets` (the default) it needs a passphrase of at least 12 characters and
 * everything after the first line is sealed under it; without, every key, token and sign-in is left out.
 * POST …/import (SettingsImport, at most 24 MiB) → SettingsImported. 400 with a sentence for a file that is cut
 * off, isn't one, is the other kind's, is from a newer Lyrica, or whose passphrase is wrong; 409 while another
 * import runs. A refused import saves nothing.
 */
export type SettingsScope = "user" | "server";
export interface SettingsExportInfo { parts: string[] }
export interface SettingsExport { parts: string[]; secrets?: boolean; passphrase?: string }
/** A settings file's first line, read in the browser before anything is sent. Never a name, an address or an account. */
export interface SettingsFileHeader {
  format: number;
  kind: "settings";
  scope: SettingsScope;
  exportedAt: string;
  /** The Lyrica version that wrote it. */
  version: string;
  /** Keys, tokens and sign-ins are inside. */
  secrets: boolean;
  /** The parts inside, in the page's order. */
  parts: string[];
  /** Its endpoints that aren't model hosts, and its model hosts. */
  endpoints: number;
  hosts: number;
  /** A sealed file's Argon2id salt and parameters, and its AES-256-GCM nonce. */
  sealed?: { salt: string; nonce: string; argon2: { memoryCost: number; timeCost: number; parallelism: number } };
}
export interface SettingsImport {
  /** The file, base64. */
  file: string;
  passphrase?: string;
  parts: string[];
  /** The server's file only: also take the identity model hosts know the server by. */
  identity?: boolean;
}
export interface SettingsImported {
  parts: string[];
  endpoints: number;
  hosts: number;
  /** Rows left out: a machine or account whose key the file doesn't carry, a file this server refused. */
  skipped: number;
}
export interface ThreadImporting { step: "reading" | "files" | "messages" }
export interface ThreadImported { thread: ThreadSummary; threads: number; memories: number }

/**
 * GET /api/u/:userId/threads/:pool/:threadId/deleting → ThreadDeleting, while a delete of it runs; 404 otherwise.
 * The delete dialog polls it. A second DELETE of a thread on its way out is refused (409).
 */
/**
 * POST /api/u/:userId/clean-up → CleanUpResult. Sweep orphan data in Settings → Reset: the nightly sweep for this user, at
 * once (docs/workspace.md, "The nightly sweep"). Counts only, never a path or a name. All zero while the home is locked.
 */
export interface CleanUpResult { folders: number; worktrees: number; snapshots: number; records: number }
export interface ThreadDeleting {
  /** Stopping its running work, deleting its messages and memories, then removing its files. */
  step: "stopping" | "messages" | "files";
  /** How many threads the delete takes: the thread, its subagents' threads and, with `children`, its child threads. */
  threads: number;
}

/**
 * GET /api/u/:userId/threads/:pool/:threadId/tombstone → ThreadTombstone. What a thread
 * deleted with "Keep memories" leaves: no text, not even its title, only its ID, when it
 * was deleted and the memories that cite it. 404 when the thread has no tombstone (or still exists).
 */
export interface ThreadTombstone {
  id: string;
  deletedAt: string;
  /** The notes and pages in this pool citing the thread or one of its messages. */
  memories: MemoryUse[];
  /** By each memory's ID, as in `MemoryDetail.links`. */
  links: Record<string, MemoryLink>;
  users: UserMap;
}

// --- Share with ---
// A copy of a thread sent to another user on this server (DESIGN.md, "Where things
// are"). It waits in self.db until they add it to General or Private, which copies
// the entries into a new thread of theirs, indexed there, or decline. Nothing of
// the sender's memory goes with it; the sender's later messages never reach the copy.

/** GET /api/u/:userId/people → Person[]: the other users on this server, to share with. */
export interface Person { id: string; displayName: string; /** A linked persona of this user. */ linked: boolean }
/** POST /api/u/:userId/threads/:pool/:threadId/share (ShareRequest) → Ok. Not a project chat or a subagent's thread. The copy is the conversation alone: the agent's context, memory tools and citations stay behind, and so do the thread's files. */
export interface ShareRequest { to: string }
/** POST /api/u/:userId/shares/:shareId/accept (AcceptShare) → ThreadSummary: the new thread in that pool. A private thread is added only to Private (409 otherwise); a local-only thread's copy is local-only. */
export interface AcceptShare { pool: Pool }
/** DELETE /api/u/:userId/shares/:shareId → Ok: declined; nothing of it stays. */

// --- Notifications ---
// One list over everything waiting for the user (DESIGN.md, "Where things are"):
// threads shared with them, approvals a thread waits for, child thread updates,
// the agent's items from the night, and, for administrators, persona changes to approve.
// Not yet in it: downloads, clean-up items, image models to review, host problems.

export type NotificationType = "question" | "share" | "permission" | "update" | "sleep" | "suggestion" | "approval" | "rollback" | "limit";
/** An action on an item: a request the UI sends as it is. `opens`: the answer is a ThreadSummary to go to. */
export interface NotificationAction {
  label: string; method: "POST" | "DELETE"; path: string; body?: unknown; danger?: boolean; opens?: boolean;
  /** A tooltip, for an action that changes more than its row shows. */
  title?: string;
}
export interface Notification {
  /** Unique across types: `<type>:<id>`. */
  id: string;
  type: NotificationType;
  title: string;
  detail?: string;
  /** On a question whose Run needs what the person types: what the card asks for ("Password", or the secret's name), the tooltip of the row's Show card, which opens the card in place. The card itself is `GET …/threads/:pool/:threadId/question/card`. */
  run?: string;
  /** Where it is: a pool, for now. */
  scope: Pool;
  /** The user has to decide something; a plain update isn't counted in the sidebar. */
  decision: boolean;
  /** Where it leads, if anywhere: a thread, or a section of Settings or Administration. */
  thread?: { pool: Pool; id: string };
  section?: "settings/suggestions" | "settings/skills" | "admin/persona" | "admin/updates";
  /** A plan's usage limit: the threads waiting for it, and when it resets. */
  threads?: { pool: Pool; id: string; title: string }[];
  until?: string;
  actions: NotificationAction[];
  at: string;
}
export type NotificationSort = "newest" | "oldest" | "type" | "scope";
/**
 * GET /api/u/:userId/notifications?type=&scope=&sort=newest&offset=0&limit=50 → NotificationPage.
 * `total` is the number matching the filters, `waiting` the decisions over everything (the sidebar's count), `types` which types exist now.
 * A pool the display has off, or a hidden thread while Show hidden is off, contributes nothing, not even to `waiting`.
 */
export interface NotificationPage { items: Notification[]; total: number; waiting: number; types: NotificationType[] }
/** POST /api/u/:userId/threads/:pool/:threadId/seen → Ok: a child thread's updates are seen without opening it. */

/** Where a thread's model for one task comes from. */
export interface TaskModel {
  /** The model set for the task, named even while its endpoint is down (what answers now is `speech` and the Models page's status). */
  model?: { offeringId: string };
  /** The thread's own list, when it has one. */
  list?: ModelRef[];
  /** `<endpoint>/<model>`, kept readable after the model is gone. */
  label?: string;
  modelId?: string;
  /** What to call it: a recipe's or plan image model's name, else its model ID. */
  name?: string;
  kind?: "cloud" | "local";
  endpointName?: string;
  /** "thread" when overridden here, "preset" or "column" when following one of those, "none" when nothing is set. */
  source: "thread" | "preset" | "column" | "none";
  /** How many models after `model` in its list could still answer; 0 while Fallback is off. Absent when nothing is set. */
  fallbacks?: number;
  /** Why nothing usable is set here, in plain words: the thread's own model unset, a choice made here that can't be used, or a cloud model in a private thread. Absent for any other task nobody set. */
  problem?: string;
}

export interface ThreadSettings {
  models: Record<ThreadTask, TaskModel>;
  /** Wake-ups waiting, soonest first; the user may remove each (`DELETE …/wakeups/:id`). */
  wakeups: WakeupInfo[];
  /**
   * While a turn waits for its plan's usage limit to reset: the plan, when it resets, and the model the
   * thread would use instead (`next`, absent when none is left). `POST …/endpoints/:id/fall-back` falls back until then.
   */
  planWait?: { endpointId: string; name: string; until: string; next?: string };
  /** Recurring schedules, including paused ones; never notes. */
  routines: RoutineInfo[];
  /** The preset that applies now, by name (or "Custom" for a column's own table). */
  profile: string;
  /** The preset the thread chose by id, or null when it follows its column. */
  preset: string | null;
  thinking: ThinkingLevel;
  /** Whether the thread chose `thinking`; false follows the user's default. */
  thinkingSet: boolean;
  /** Only when the conversation model has a refusal direction. null follows this copy’s personal default. */
  ablate?: { value: boolean | null; default: boolean };
  /** The levels the current chat model offers: off unless it always thinks. */
  thinkingLevels: ThinkingLevel[];
  /** What the model calls a level, where that differs from the level ("On" for a template's switch; GLM-5.3's High and Max). */
  thinkingNames: Partial<Record<ThinkingLevel, string>>;
  /**
   * The LoRAs the conversation model loads on its host, each with this thread's strength (null: the model's own)
   * and the model's; absent when it loads none. Strengths chosen for another model don't show.
   */
  loras?: LoraStrength[];
  /** The last call in this thread: which model answered, and any fallback. */
  answered?: CallInfo;
  /**
   * How full the context is. From the open session, with the breakdown; from
   * the last call record otherwise (no parts). Absent before the first measured turn.
   */
  context?: ContextInfo;
  /** Always true in a private thread. */
  localOnly: boolean;
  /** Overrides of the user's per-pool defaults; null follows the default. */
  internet: boolean | null;
  services: boolean | null;
  hosts: string[] | null;
  uploads: boolean | null;
  pageReader: boolean | null;
  mullvad: boolean | null;
  /** What applies now, defaults included. All off while the host's network self-test refuses network. */
  network: Network;
  /** The folders it may use: its own, less any an ancestor has since taken off, and read-only where an ancestor's is (`effective`). */
  grants: Grant[];
  /** The machines it may use besides the sandbox, by name: its own, less any an ancestor has since taken off (`effective`). */
  machines: string[];
  /** The repositories it clones into /workspace/repos, each with its Git account: its own, less any an ancestor has since taken off. */
  repositories: GitRepository[];
  /** The MCP servers it may use, by name: its own, less any an ancestor has since taken off (`effective`). */
  mcpServers: string[];
  mode: PermissionMode;
  /** Whether the user turned on Allow bypass, so "bypass" is offered. */
  bypassAllowed: boolean;
  /** Switches: web_search and web_fetch, and the image tool. Off removes them from the session. */
  webSearch: boolean;
  /** Whether the server has a SearXNG or kiwix-serve address: without one, the switch gives web_fetch alone. */
  searchProvider: boolean;
  images: boolean;
  /** "Do not log thread in memory". */
  unlogged: boolean;
  /** Fallback: the thread's choice, or null to follow the user's default. Off, only the first model in a list answers. */
  fallback: boolean | null;
  /** Fallback as it applies here, after the default. */
  fallbackOn: boolean;
  /** Whether Dictation and Read aloud can be used here now, and why not. */
  speech: Speech;
  /** Set for a subagent or a branch: its settings are its parent's or stricter. A subagent's UI shows them read-only. */
  parent: string | null;
  /** With a parent: the parent's mode as it applies now. The thread's own can be that one or stricter, so the mode menus leave the looser ones disabled. */
  parentMode?: PermissionMode;
  /** The endpoints and models this thread may choose from (local only when restricted). */
  allowed: EndpointInfo[];
}

/** GET /api/u/:userId/thread-defaults?pool=general|private → ThreadSettings (read-only, no thread created).
 * GET /api/u/:userId/threads/:pool/:threadId/settings → ThreadSettings */
/**
 * PATCH /api/u/:userId/threads/:pool/:threadId/settings → ThreadSettings.
 * Refused as a whole, with the reason, if the router or the workspace would
 * refuse any part: a cloud model in a private or local-only thread, a folder
 * outside the allowed paths, a subagent wider than its parent.
 */
/** `POST …/compact`: the message box's /compact. `notes` is what the summary must keep. */
export interface CompactRequest { notes?: string }
/** `queued`: a turn was running, so it compacts when the turn ends. */
export interface CompactResponse { queued: boolean }

/** A LoRA a chat model loads: its file on the host, the strength chosen here (null: the model's own), and the model's. */
export interface LoraStrength {
  file: string;
  strength: number | null;
  modelStrength: number;
}

export interface ThreadSettingsChange {
  /** A model or an ordered list; null clears the thread's choice, so the column's applies. */
  models?: Partial<Record<ThreadTask, ModelRef | ModelRef[] | null>>;
  /** The preset the thread uses by id; null follows its column. Private and local-only threads may choose only a private preset. */
  preset?: string | null;
  /** null follows the user's default. */
  thinking?: ThinkingLevel | null;
  ablate?: boolean | null;
  /** This thread's strengths for its conversation model's LoRAs, by file (0 to 2; one left out keeps the model's); null or [] clears them. */
  loras?: { file: string; strength: number }[] | null;
  localOnly?: boolean;
  internet?: boolean | null;
  services?: boolean | null;
  hosts?: string[] | null;
  uploads?: boolean | null;
  pageReader?: boolean | null;
  mullvad?: boolean | null;
  grants?: Grant[];
  /** Machines of the thread's pool; a branch takes a subset of its parent's. */
  machines?: string[];
  /** Repositories of Git accounts of the thread's pool; a child takes a subset of its parent's. */
  repositories?: GitRepository[];
  /** MCP servers of the thread's pool, by name; a child takes a subset of its parent's. */
  mcpServers?: string[];
  mode?: PermissionMode;
  webSearch?: boolean;
  images?: boolean;
  unlogged?: boolean;
  /** null follows the user's default. */
  fallback?: boolean | null;
}

// --- Speech: Dictation and Read aloud ---

/**
 * Whether a speech task can be used now: the model the router would pick,
 * or the plain reason there is none (no model set, a private thread with no
 * local one, every model down). Dictation uses the thread's own pick, else the Private column. The mic
 * or Read aloud is disabled with `problem` as its tooltip.
 */
export type SpeechState = { available: true; label: string; kind: "cloud" | "local" }
  /** reason: "none" nothing usable is set here; "down" every model set can't be reached now. */
  | { available: false; reason: "none" | "down"; problem: string };
/** `readAloudLive` is the user's Read aloud while agent writes setting (`Presets.readAloudLive`). */
export interface Speech { transcribe: SpeechState; speak: SpeechState; readAloudLive: boolean }
/** GET /api/u/:userId/speech?pool= → Speech: for the welcome page, before a thread exists (the user's defaults). */

/**
 * POST /api/u/:userId/threads/:pool/:threadId/transcribe?language= → Transcription
 * POST /api/u/:userId/transcribe?pool=&language= → Transcription (the welcome page)
 *
 * The body is the clip: `audio/wav`, 16 kHz mono 16-bit PCM, at most 10
 * minutes (413 beyond). `language` ("en", "zh") is optional; without it the
 * model detects it. Refusals, each with a plain sentence for the error line:
 * 400 CloudModelForbidden or NoModel (none set, or none allowed here), 502
 * Offline (`code: "offline"`) when every Dictation model set can't be reached now. The audio is
 * never stored; call records hold the model and the seconds only.
 */
export interface Transcription { text: string; seconds: number; model: string }

/**
 * GET /api/u/:userId/threads/:pool/:threadId/messages/:n/speech → audio
 * GET /api/u/:userId/threads/:pool/:threadId/messages/live/speech → audio (the agent's message still streaming)
 *
 * Reads one of the agent's messages aloud: lyricad reads it from the store (the
 * client never sends text), skips code, tables, links and markdown, and
 * speaks it sentence by sentence, one ahead. The body is raw PCM, signed
 * 16-bit little-endian mono at 24 kHz (`audio/pcm;rate=24000;encoding=s16le;channels=1`),
 * streamed as it is made; closing the connection stops it. `live` follows
 * the message being written to its end. Before any audio, refusals are JSON
 * as for transcribe (404 for no such message or no live message, 400 for
 * one the agent didn't write or one that has nothing to read). A model that fails midway
 * ends the stream early.
 */

// --- Messages ---

/** One part of a stored message, as the UI draws it. */
export interface ImageRefusal { code: "image_refusal"; offeringId: string; endpointId: string }
export interface ImageRetryOptions { next?: { offeringId: string; label: string }; userMessage?: { n: number; text: string }; canEdit: boolean }
/** GET …/image-calls/:toolCallId: current retry choices. POST { next?: boolean }: retry the stored call. */
/** `picked`: the agent's pick among its attempts (the image tool's pick), shown again last; `model` is then empty, the earlier part has it. */
export interface ImagePart { type: "image"; paths: string[]; model: string; tier?: "fast" | "quality"; picked?: true }
/** A clip the agent made, played from `path`; its poster is its thumbnail (`…/files/thumb`). `duration` is seconds. */
export interface VideoPart { type: "video"; path: string; model: string; width: number; height: number; duration: number; audio: boolean }

export type ArtifactKind = "html" | "svg" | "markdown" | "react";

/**
 * Artifacts (DESIGN.md, "Artifacts"): pages the agent published with `page publish` or the user imported, each kept with
 * every version. Only the pools the display shows are listed or reached (404 otherwise).
 *
 * GET /api/u/:userId/artifacts/:pool?thread=<id> → ArtifactInfo[]: that thread's, newest change first; a project
 *   chat's with its threads' too.
 * POST /api/u/:userId/artifacts/:pool?name=<file name>&thread=<id>[&title=<title>], the file's bytes as the body →
 *   ArtifactInfo: an import, version 1, by the user. The kind is the name's (.html, .htm, .svg, .md); at most 16 MiB
 *   (413), text only (415). Nothing is run or read by a model.
 * GET …/artifacts/:pool/:id → ArtifactDetail.
 * GET …/artifacts/:pool/:id/view[?v=<n>] → the version (the newest without `v`) as a page, with the headers
 *   …/files/view gives a file: HTML with a console bridge and the CSP `sandbox allow-scripts allow-popups`, or under
 *   `sandbox` alone with its thread's internet off (its pool's default when it has no thread); SVG with nothing run.
 *   415 for Markdown, which the web renders from `content`.
 * GET …/artifacts/:pool/:id/content[?v=<n>][&download=1] → the version's source as plain text, never run.
 * POST …/artifacts/:pool/:id/versions?name=<file name>, bytes as the body → ArtifactDetail: the next version, by the
 *   user; the same kind as the artifact (400 otherwise).
 * POST …/artifacts/:pool/:id/restore, ArtifactRestore → ArtifactDetail: that version again as a new version.
 * PATCH …/artifacts/:pool/:id, ArtifactRename → ArtifactInfo.
 * DELETE …/artifacts/:pool/:id → Ok: the artifact and every version.
 */
export interface ArtifactInfo {
  id: string; pool: Pool; title: string; kind: ArtifactKind;
  /** The thread it belongs to, and that thread's title; none for one imported on its own or kept after its thread was deleted. */
  thread?: string; threadTitle?: string;
  /** The file it was last published from, as its thread names it. */
  path?: string;
  /** Its newest version's number and size in bytes. */
  version: number; size: number;
  createdAt: string; updatedAt: string;
}
export interface ArtifactVersionInfo { n: number; author: "lyrica" | "user"; size: number; createdAt: string }
export interface ArtifactDetail { artifact: ArtifactInfo; versions: ArtifactVersionInfo[] }
export interface ArtifactRestore { version: number }
export interface ArtifactRename { title: string }

/** An artifact the agent published in this reply (DESIGN.md, "Artifacts"): its card names the version this call made. */
export interface ArtifactPart { type: "artifact"; id: string; title: string; kind: ArtifactKind; version: number }

export type MessagePart =
  | ImagePart
  | ArtifactPart
  | VideoPart
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  /** `root`: a run_as_root card's script, hash and command, as the tool read them on the machine. */
  | { type: "tool"; toolCallId: string; name: string; args: unknown; /** Live only: its arguments as written so far, until it runs. */ draft?: unknown; result?: string; isError?: boolean; threads?: ThreadRef[]; imageRefusal?: ImageRefusal; root?: RootStep; /** Live only: a question card's state from its tool_end, until the stored copy brings it. */ question?: QuestionState }
  /** `pages`: how many pages its lines are on, or were read whole. `words`: the search ran by words only, without the Embeddings model. */
  | { type: "recall"; ids: string[]; pages?: number; words?: true }
  /** The lines the agent saved (`l:…`). */
  | { type: "remember"; ids: string[] }
  /**
   * Something a subagent run delivered into the thread: a background run's
   * result or question, a note, or what a user wrote to one of its subagents.
   * `status` says which ("finished", "question", "note", "user_message", …;
   * "limit" for the tool limit, "checks-passed" or "checks-failed" for a project's checks,
   * "job" for a background command that ended).
   */
  | { type: "delegation"; text: string; runId?: string; status?: string; threads?: ThreadRef[]; told?: Told[] }
  /** The thread was compacted: tokens before and (estimated) after, and the summary that replaced the older messages. */
  | { type: "compacted"; before: number; after?: number; summary: string };

/** A root step's card (core RootStep): the script the agent wrote on a machine, its hash, the command that checks it and runs it, and any sudoers lines offered with the command that adds them. */
export interface RootStep {
  machine: string; path: string; sha256: string; command: string; script: string; why: string;
  sudoers?: { line: string; warning?: string }[];
  /** With `sudoers`: the command that adds the lines, checked by visudo first. */
  sudoersCommand?: string;
  /** With `sudoers` on a NixOS machine, in place of `sudoersCommand`: the security.sudo.extraRules lines and the rebuild. */
  sudoersNixos?: string;
  /** A run_with_secret card: the secret's name, the field's label; `lines` asks for a box of several lines. */
  secret?: string;
  lines?: boolean;
}

/** A `delegate` call's subagent threads, so its card can open them; a subagent's carries its role and the model it ran on. */
export interface ThreadRef { pool: Pool; id: string; role?: string; model?: string }

/** A thread a look at the project's threads told, and the line it sent. */
export interface Told { threadId: string; text: string }

export interface Message {
  /** The entry ID, `e:<thread>#<n>`. */
  id: string;
  /** Entry number in the thread, for paging. */
  n: number;
  /** "notice": something delivered into the thread, such as a background run's result. */
  role: "user" | "assistant" | "notice";
  /**
   * In a subagent's thread, who sent a "user" message: Lyrica, or a user who
   * wrote in the thread (with their current name). In a child thread, a
   * message from its parent thread.
   */
  /**
   * `thread`: another thread of the same project wrote it (Lyrica, from there).
   * `watching`: in a project chat, a look at its threads (watch.ts): the text names the threads it was
   * about (`In [t:<id>]: …` lines) and who it told; `told` is those threads with the line each was sent.
   * A look stored before looks were one model call has no `told`: the agent's next turn's messages are what it led to.
   * `routine`: the agent's recurring note, with its schedule in describe() words.
   * `wakeup`: the agent's note to itself from `threads later`, set at `setAt`; `dueAt` when it fired late (the user was locked).
   */
  from?: { kind: "routine"; schedule: string } | { kind: "lyrica" } | { kind: "watching"; told?: Told[] } | { kind: "wakeup"; setAt: string; dueAt?: string } | { kind: "user"; userId: string; name: string } | { kind: "parent"; threadId: string } | { kind: "thread"; threadId: string };
  parts: MessagePart[];
  createdAt: string;
  /** The model that wrote an assistant message. Keep the ID for Regenerate with. */
  model?: string;
  modelDisplayName?: string;
  /** A model that costs money wrote this turn because a free one earlier in the list couldn't: the line shown under its last reply. */
  paid?: string;
  error?: string;
  /** The user pinned it: it stays in the agent's context word for word. */
  pinned?: boolean;
  /** Emoji on the message, in the order they first came, by the user (`you`), the agent (`agent`) or both. */
  reactions?: Reaction[];
}

/** One emoji on a message and who put it there. Both can react with the same emoji; it is then one chip counting two. */
export interface Reaction { emoji: string; you: boolean; agent: boolean }
/**
 * PUT /api/u/:userId/threads/:pool/:threadId/messages/:n/reactions/:emoji → Reactions puts the user's reaction on
 * message n, DELETE takes it off; `emoji` is URL-encoded. Any message, including the agent's own; not in a subagent's thread.
 * The agent is told of it in its next turn, and reacts with its own `react` tool; every tab with the thread open
 * sees a `reactions` event.
 */
export interface Reactions { reactions: Reaction[] }

/** POST …/threads/:pool/:threadId/questions/:n/answer → 204; 404 unknown, 409 closed, 400 invalid option or Run (which only …/run answers). */
export interface AnswerQuestion { option: number }
/**
 * POST …/threads/:pool/:threadId/questions/:n/run?keep=<minutes> → RunFromCard: Run on an open root step's or secret's
 * card (docs/workspace.md, "Secrets for one command"). The body is the secret or sudo password as raw bytes
 * (application/octet-stream, at most 16 KB), never JSON, so lyricad can wipe it; an empty body on a root step uses
 * the password kept for that machine. `keep` (root steps, 0 to 60) keeps the typed password that many minutes. The
 * card closes with Run, and the script runs as a background command of the thread, whose end tells the agent. 400 when
 * nothing was typed and none is kept, 404 unknown, 409 closed.
 * DELETE …/questions/:n/run → 204 forgets the password kept for that card's machine (Forget).
 */
export interface RunFromCard { job: string }
/** `kept`: on an open root step's card, the minutes left on the sudo password kept for its machine. */
export interface QuestionState { n: number; asked: string; closed?: string; answer?: number | "words" | "withdrawn"; kept?: number }
/**
 * GET …/threads/:pool/:threadId/question/card → QuestionCardData: the thread's open question's card, for a
 * Notifications row to show it in place (404 when nothing is open). The words are what the card's tool call
 * stored (a root step or a secret), or the ask's own words. Run is answered only by …/questions/:n/run, which
 * takes the typed bytes; the row's own actions answer without input, as on the card.
 */
export interface QuestionCardData { name: "threads" | "run_as_root" | "run_with_secret"; args: unknown; root?: RootStep; state: QuestionState }
/**
 * GET /api/u/:userId/threads/:pool/:threadId/messages?before=<n>&limit=<k> → MessagePage
 * Newest page by default, oldest first within the page. Tool results are folded into their calls.
 */
export interface MessagePage { messages: Message[]; hasMore: boolean; questions?: QuestionState[] }

/**
 * POST /api/u/:userId/threads/:pool/:threadId/messages → SendResponse.
 * Starts a turn, or waits as a follow-up while one runs. In a subagent's
 * thread it goes to the subagent, as Lyrica's `message` does (joining its
 * work, answering its question, or continuing it), marked as the user's, and
 * a note goes to the parent thread. A subagent that can't take it is `409`.
 */
export interface SendRequest {
  text: string;
  /** Selected recent work, at most ten IDs; project chat only, read in this turn alone. */
  recentThreadIds?: string[];
  /** With text `/sleep` in manual mode: the user confirmed. */
  confirm?: boolean;
}
/** `/sleep` sleeps the thread's pool instead of starting a turn (see SleepRequest), and answers `sleep`. */
export interface SendResponse { queued: boolean; sleep?: SleepStarted }

/**
 * GET /api/u/:userId/threads/:pool/:threadId/draft → DraftInfo, and PUT (DraftChange) to keep one.
 * The composer's unsent text, one per thread, in the thread's pool database; empty text clears it,
 * and so does sending a message. At most 64 KiB, or `413`.
 */
export interface DraftInfo { text: string; updatedAt?: string }
export interface DraftChange { text: string }

/**
 * GET /api/u/:userId/search?q=&pool=&limit=&before= → SearchResults: the user's messages and the agent's
 * replies holding every word of `q` (2 characters at least), each as a word or a word's start, newest
 * first, 50 a page (`limit` lowers it; `before`, a hit's `at`, pages). Only the user's own pools, and
 * only what the thread list shows: a pool the display setting turns off is left out, hidden threads
 * too unless `showHidden` is on; `pool` narrows to one pool, never widens. Web threads, not subagents'.
 * Unlogged entries are never indexed, so never found.
 */
export interface SearchResults { hits: SearchHit[] }
export interface SearchHit {
  threadId: string;
  pool: Pool;
  /** The thread's title; none while it has none. */
  title?: string;
  /** The message's number in its thread (`Message.n`), to open the thread there. */
  n: number;
  /**
   * `you`, or `agent` for the agent's (what it sent from another thread and its wake-up notes too).
   * Another user's display name is reserved for a message another user wrote, which no
   * indexed thread holds yet.
   */
  who: "you" | "agent" | (string & {});
  /** The sentence that matched, at most 160 characters ("…" where it was cut). */
  snippet: string;
  /** Where the query's words are in `snippet`: [start, end) character offsets, in order. */
  marks: [number, number][];
  /** When the message was written. */
  at: string;
}

/**
 * POST /api/u/:userId/threads/:pool/:threadId/messages/:n/branch → ThreadSummary.
 * A child thread holding the conversation up to message `n` (and its tool
 * results), with the thread's settings; the thread itself is unchanged.
 */
export interface BranchRequest { title?: string }

/**
 * POST /api/u/:userId/threads/:pool/:threadId/messages/:n/rewind → RewindResponse.
 * Removes messages as forgetting does (memory.md, "Deletion"), while holding
 * the thread's turn: `409` while a turn runs. Notes written in them go, pages
 * citing them are flagged, and subagents started in them are stopped and
 * forgotten. Not in a subagent's thread.
 */
export interface RewindRequest {
  /**
   * "delete": message `n` and everything after it.
   * "regenerate": `n` is the agent's reply; its turn goes and its user message is sent again.
   * "edit": `n` is the user's message; it and what followed go, and `text` is sent.
   */
  action: "delete" | "regenerate" | "edit";
  text?: string;
  /** With "regenerate": the thread's chat model from now on, checked by the router first. */
  model?: ModelRef;
  /** Only say what the removal would do (`RemovalPlan`); nothing changes. */
  preview?: boolean;
  /** Plan items the user unticked: left as they are. Everything else ticked in the plan is undone. */
  skip?: string[];
}

/**
 * What removing turns would undo, from `preview`. Files the agent's write and edit
 * calls made are deleted, files they changed are put back, and either is kept
 * if something changed it since. Uploads only the removed messages mention are
 * deleted. Git branches made in those turns are deleted when they hold no
 * commits of their own (ticked) and listed otherwise. Commands are listed: what
 * they did isn't tracked.
 */
export interface RemovalPlan {
  messages: number;
  pins: number;
  subagents: number;
  files: PlanFile[];
  branches: PlanBranch[];
  /** The removed turns' commands, the first 20, each cut to 200 characters. */
  commands: string[];
  /** Child threads the removed turns started or messaged, so what they were told doesn't come back to the agent. */
  threads: PlanThread[];
}
export interface PlanFile {
  id: string;
  path: string;
  action: "delete" | "restore" | "keep";
  /** "changed since": by something else, so it's kept. "unreachable": the thread works elsewhere now, or its home is locked. */
  reason?: "changed since" | "unreachable" | "upload";
  ticked: boolean;
}
export interface PlanBranch { id: string; repo: string; branch: string; commits: boolean; ticked: boolean }
/**
 * A child thread the removed turns reached. "delete": started in them (or anchored at or after the first removed
 * message), so it is deleted. "rewind": only messaged in them, so it stops and loses the first message they sent it
 * and everything after; its files stay.
 */
export interface PlanThread { id: string; threadId: string; title: string; action: "delete" | "rewind"; ticked: boolean }
/** `pins`: how many of the removed messages were pinned; `files`, `branches` and `threads`: how many were undone. */
export interface RewindResponse { removed: number; subagents: number; pins: number; files: number; branches: number; threads: number }

// --- Changes: a thread's branch against its base ---

/** A thread's open pull request on a repository, as the forge watcher last saw it (DESIGN.md, "CI wakes"). `draft`: marked a draft there. */
/** `head`: the head commit; `branch`: its branch's name and `baseSha`: the base's commit, where the forge gives them. */
export interface OpenPull { repo: string; number: number; head: string; branch?: string; baseSha?: string; url: string; draft?: true; checks: { name: string; result: CheckResult | null }[] }
/** One checkout's changes with its pull request where the watcher knows one. `worktree`: a project thread's own checkout. */
export interface RepositoryChangesInfo extends RepositoryChanges { pull?: OpenPull; worktree?: boolean }
/**
 * GET /api/u/:userId/threads/:pool/:threadId/changes → ThreadChanges: each
 * checkout the thread works in (its cloned repositories, a project thread's
 * worktrees, and writable granted folders that are the top of a git
 * repository), its branch, base, commits since the base (newest first, at
 * most 100), whether anything is uncommitted, and every file changed since
 * the base with its line counts. A clone's open pull request whose head
 * branch the checkout isn't on is read as its head's changes (the local
 * branch, else origin's, else the head commit; the pull request's, against
 * its base; once merged, against the base commit it was opened on). Read with
 * git where the thread's tools run; nothing is stored. 409 while the
 * thread's folders can't be reached (a locked home, an SSH target).
 * GET …/changes/commit?repo=<path>&hash=<commit> → CommitChanges, one
 * commit's files. GET …/changes/file?repo=<path>&path=<file>[&old=<path>]
 * &commit=all|<hash> → FileSides, both sides as text (a side over 512 KB,
 * or a binary file, is said and not sent). GET …/changes/files?repo=<path>
 * &commit=all|<hash>&files=<JSON list of {path, oldPath?}> → FileSidesList,
 * the sides of every file in the list's order, read in one sandboxed run
 * after a shared resolution for `all`.
 * `repo` is a checkout's `path`.
 */
export interface ThreadChanges { repositories: RepositoryChangesInfo[] }
export interface CommitChanges { files: ChangedFile[] }
export interface FileSidesList { sides: FileSides[] }

/**
 * PUT /api/u/:userId/threads/:pool/:threadId/messages/:n/pin → Pin, and DELETE to unpin.
 * Only the user's messages and the agent's replies can be pinned; not in a subagent's thread.
 */
/**
 * GET /api/u/:userId/threads/:pool/:threadId/pins → Pins: the thread's pinned
 * messages, oldest first. `shortened`: over the pinned budget, so the oldest
 * reach the agent as their first line only.
 */
export interface Pins { pins: Pin[]; shortened: boolean }
export interface Pin { id: string; n: number; role: "user" | "assistant"; text: string; createdAt: string }

/** POST /api/u/:userId/threads/:pool/:threadId/stop → Ok. Aborts the running turn. */

/**
 * POST /api/u/:userId/threads/:pool/:threadId/permissions/:requestId → Ok.
 * Approving a plan (`propose_plan`) says which mode to go ahead in; refusing it keeps planning.
 */
export interface PermissionAnswer {
  alwaysAllow?: true;
  allow: boolean;
  mode?: GoAhead;
  /**
   * For a suspect command: that exact command stops asking in the thread it runs in, and nowhere else. For a
   * machine's first call (`firstUse`): that machine's first call stops asking there; its mode limit still applies.
   */
  allowInThread?: boolean;
}

/**
 * POST /api/u/:userId/threads/:pool/:threadId/uploads?name=<file name> → UploadResponse.
 * The body is the file's bytes (any content type), up to the size limit. Saved under `uploads/`; an image gets a
 * random name with its extension (docs/workspace.md), so `path` is the name to use, not the one given.
 */
export interface UploadResponse { path: string }

// --- The Files panel (DESIGN, "Files and images"): the thread's folder and its grants, through the sandbox ---

/** One row of a listing; `path` is the file's path as the agent sees it. */
/**
 * `madeBy`: the thread that last wrote the file, where one is recorded (the agent's write, edit and command calls, the
 * thread's uploads and images; a subagent's as its parent's): the file viewer shows that thread beside it.
 */
export interface FileEntry { name: string; path: string; kind: "file" | "folder" | "link" | "other"; size: number; contentsSize?: number; modified: string; madeBy?: string }
/**
 * A top of the panel's tree: the thread's folder (`/workspace`), the family's /shared where it is a root of its own,
 * each granted folder, and in a project chat each of its threads' folders (`member`, read-only, with that thread's id).
 */
export interface FileRoot { path: string; writable: boolean; kind: "thread" | "shared" | "grant" | "member"; threadId?: string }
/**
 * GET /api/u/:userId/threads/:pool/:threadId/files?dir=<path>[&sizes=1] → FileListing.
 * One folder at a time (the thread's folder without `dir`), folders first;
 * `more` when the listing stopped at its cap (2,000). The panel's own
 * `.lyrica` folder is never listed. With `sizes=1`, folder entries can include
 * `contentsSize`: the sum of regular file bytes below them, without following
 * symlinks or counting `.lyrica`. Absent if the bounded walk can't finish. A count of a folder with 10,000
 * entries or more can be up to five minutes old.
 */
export interface FileListing { roots: FileRoot[]; dir: string; entries: FileEntry[]; more: boolean }
/** GET …/files/search?root=<path>&q=<text> → FileSearch: names containing the text under that root, at most 200. */
export interface FileSearch { entries: FileEntry[]; more: boolean }
/**
 * GET …/files/images → ImageEntry[]: every image in the thread's folder; `uploaded` when it is in uploads/, else `made` by the agent.
 * GET …/files/videos → ImageEntry[]: every clip (.mp4, .webm) there, told apart the same way, with `seconds`, its
 * length, where ffprobe read it (kept beside its poster until the clip changes; at most 100 clips probed per listing).
 */
export interface ImageEntry extends FileEntry { source: "uploaded" | "made"; seconds?: number }
/**
 * POST …/files/auto-name { paths, all? } → AutoName[], one per path in order: a name for each image (PNG, JPEG, GIF,
 * WebP) or clip (MP4, WebM, by its poster) in the thread's folder from what the thread's `vision` model sees (Models →
 * Tasks, "Look at images"), any number per ask, three asked at once, each image in a call of its own. Only a name a machine made up (a camera's
 * IMG_0042, a screenshot's date, a hash, a UUID, a random token) is renamed: one a person chose comes back as it is
 * with `kept`, and no model is asked, unless `all` (the drawer's **Overwrite existing names**). Nothing is renamed: the panel shows the names and applies them with …/files/rename. A name keeps the image's
 * extension and is free in its folder and among the others suggested ("red-bicycle-2.png"); one already right comes
 * back as it is. A private or local-only thread uses local models only. An image that
 * couldn't be named carries `error` instead, as does one whose call took more than three minutes (AUTO_NAME_TIMEOUT_MS).
 */
export type AutoName = { path: string; name: string; kept?: true; error?: undefined } | { path: string; name?: undefined; kept?: undefined; error: string };
/**
 * GET …/files/content?path=<path>[&download=1] → the file's bytes, with its type
 * (images by their bytes; HTML, SVG and scripts as plain text, never run; an unknown name as plain text when its first
 * bytes are UTF-8 text) and
 * `Content-Disposition` inline, or attachment with `download`.
 * GET …/files/view?path=<path> → an HTML, SVG or PDF file as a page for the web's viewer (daemon/src/file-view.ts), at
 * most 16 MB (413 beyond, 415 for another kind or a .pdf that isn't one). HTML gets a console bridge script first and
 * the CSP `sandbox allow-scripts allow-popups` (an opaque origin: no cookies, storage or readable Lyrica responses),
 * https resources allowed; with the thread's internet off, `sandbox` alone and no bridge (nothing runs, only inline
 * resources load); SVG `image/svg+xml` with nothing run; PDF unsandboxed (browsers won't show one in a
 * sandbox). Each may be framed only by Lyrica's own pages (`frame-ancestors 'self'`).
 * GET …/files/thumb?path=<path> → a copy of an image in the thread's folder at most 320 px on a side (PNG, or JPEG
 * for a JPEG), made by ImageMagick in the sandbox (decoded as what its name says, within memory, size and time
 * limits) and kept under `.lyrica/thumbs` until the image changes or goes; 404 for a grant's file, a name that is
 * not an image's, or a server without ImageMagick, when the panel shows the file itself.
 * POST …/files/upload?dir=<path>&name=<file> with the bytes → UploadResponse: saved under a free name in that folder.
 * POST …/files/folder { path } → Ok. POST …/files/rename { from, to } → Ok (a taken `to` is refused); every thread
 * that can reach the file has its stored mentions of the old path rewritten (docs/workspace.md, "Renaming keeps
 * links"), and its open streams get `renamed`.
 * POST …/files/copy { paths, dir } → FileCopyResponse: each file or folder copied into `dir` under its own name, or
 * a free one where that is taken (`plan-2.md`); a folder can't go into itself (403). The panel's Ctrl+V.
 * POST …/files/delete { paths } → Ok, for good. POST …/files/zip { paths } → application/zip, built as it streams, with
 * its exact Content-Length and the file count in `x-zip-files`; a request closed part way stops the read.
 * A root itself can't be renamed or deleted; a read-only grant refuses every change (403); a path outside the
 * thread's folders is 403. The agent's next turn is told, by name, what the panel added or removed.
 */
export interface FileFolderInput { path: string }
export interface FileRenameInput { from: string; to: string }
export interface FilePathsInput { paths: string[] }
export interface FileCopyInput { paths: string[]; dir: string }
export interface FileCopyResponse { paths: string[] }

// --- The event stream ---

/**
 * GET /api/u/:userId/threads/:pool/:threadId/events: one SSE stream per thread.
 * Each event's `id` is `<epoch>-<n>`. Reconnecting with `Last-Event-ID` replays
 * what was missed from a small buffer; if that's no longer possible the stream
 * starts with `reset`, and the UI reloads messages. A stream that opens without a replay while a message is
 * being written gets that message so far first (its `message_start`, then its events, text and thinking each
 * joined into one delta), then `hello`. The SSE `event` field is
 * the `type` below, and `data` is the JSON of the whole event.
 */
/**
 * An image or clip being made (docs/ux.md, "An image the agent made"): from when the agent's image call starts until it
 * ends, or for a clip made in the background until it arrives. `queued`: waiting for the model host's GPU;
 * `progress`: 0 to 1, when the host reports it; `stage`: what it does once past sampling, when the host says.
 */
export interface Making { toolCallId: string; startedAt: string; queued?: true; progress?: number; stage?: "decoding" | "upscaling" | "encoding" }

/** What a reply waiting for a model host's GPU waits for: other work on it (`busyWith`, in plain words, "a chat model"), or its model loading. */
export interface GpuWait { busyWith?: string; loading?: true }
/**
 * The turn's model has no known context window, so nothing was sent: the
 * thread's waiting messages go once the person sets one (POST `/context`).
 * `canSet` is false on a shared endpoint for someone who isn't an administrator.
 */
export interface ContextAsk { offeringId: string; model: string; canSet: boolean; /** Not now: shown as a line, and Save still answers it. */ dismissed?: true }

/**
 * The model request a turn waits on, as counts and times only, never text (extension `LiveCall`): `ms` since it went out
 * when sent; `prompt` its tokens (the server's count once it says, else the context's estimate), `cached` those from the
 * server's cache, `read` the new ones read so far and `readRate` per second (llama.cpp); `output` tokens written and
 * `outputRate` per second, `counted` when Lyrica counted them from the characters; `writing` thinking or a tool call.
 */
export interface LiveCall { ms: number; prompt?: number; cached?: number; read?: number; readRate?: number; output?: number; outputRate?: number; counted?: true; writing?: "thinking" | "tool" }

/** A piece of a running command's output (docs/workspace.md, "Command output"). */
/** `at` and `to` are the bytes of the command's output before and after `data`; a gap before `at` was skipped. */
export interface OutputEvent { id: string; call?: string; job?: true; at: number; to: number; data: string }

/**
 * What a thread's commands use in memory now, in bytes, from their cgroup (GET …/memory; docs/workspace.md, "Memory
 * per thread"): `current` is what `high` holds them to, the sum of programs (`anon`), files on a tmpfs such as
 * /tmp (`shmem`), file cache (`cache`) and the kernel's own. `null` while the thread has run nothing.
 */
export interface ThreadMemory { current: number; high: number; anon: number; shmem: number; cache: number }

/** One command and what it printed, as the Jobs dropdown and a bash row read it; `output` is what is kept (GET …/outputs/:id). */
export interface CommandOutputInfo {
  /** `c<n>` for a bash call, `j<n>` for a background job. */
  id: string;
  call?: string;
  kind: "call" | "job";
  /** A job's name. */
  name?: string;
  /** "sandbox" or the machine's name. */
  place: string;
  command: string;
  cwd: string;
  startedAt: string;
  endedAt?: string;
  state: "running" | "exited" | "failed" | "timed out" | "stopped";
  exitCode?: number | null;
  reason?: string;
  /** All it printed, in bytes, and how much of that the cut in the middle left out. */
  bytes: number;
  dropped: number;
}

/** A command with its kept output. */
export interface CommandOutputText { job: CommandOutputInfo; output: string }

/**
 * One message waiting as a follow-up. `id` names it for as long as it waits:
 * Steer now, Edit and Delete carry it so identical texts aren't confused.
 */
export interface Queued { id: string; text: string; /** Includes daemon-generated text, so Delete isn't available. */ generated?: true }

export type ThreadEvent =
  /** On every connection, after any replay or message so far: the thread's state now, with what is being made. */
  | { type: "hello"; busy: boolean; queued: Queued[]; permissions: PermissionRequest[]; making: Making[]; gpuWait?: GpuWait; contextAsk?: ContextAsk; liveCall?: LiveCall }
  /** Missed events can't be replayed: reload messages. */
  | { type: "reset" }
  /** A file was renamed and stored messages that named it changed: reload every message shown. */
  | { type: "renamed" }
  | { type: "turn_start" }
  /** A new assistant message begins. */
  | { type: "message_start"; model?: string; modelDisplayName?: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /** The model has started writing a tool call: shown at once, its arguments filling in (`tool_args`) and final when it runs (`tool_start`). */
  | { type: "tool_call"; toolCallId: string; name: string }
  /** A call's arguments as written so far (partial JSON parsed), at most four times a second and once whole. Never buffered for replay. */
  | { type: "tool_args"; toolCallId: string; args: unknown }
  /**
   * A running command printed `data`, `at` bytes into its output: a bash call (`call` is its tool call) or a background
   * job (`job`). A few times a second; never buffered for replay, so a view that opens mid-run reads the output so far.
   */
  | ({ type: "output" } & OutputEvent)
  /** A background command started or ended: the Jobs list changed. Never buffered. */
  | { type: "jobs" }
  | { type: "tool_start"; toolCallId: string; name: string; args: unknown }
  /** An image or clip being made started, or got further. */
  | ({ type: "making" } & Making)
  /** It was made, failed or stopped: its placeholder goes. */
  | { type: "made"; toolCallId: string }
  /** `result` is short: the first lines of the tool's output. */
  | { type: "tool_end"; toolCallId: string; name: string; result: string; isError: boolean; threads?: ThreadRef[]; image?: ImagePart; video?: VideoPart; artifact?: ArtifactPart; imageRefusal?: ImageRefusal; root?: RootStep; /** A question card's state once its tool has opened it, so it can be answered while the turn runs. */ question?: QuestionState }
  /** Memories recalled for this turn, automatically or with recall/read_memory; `pages` they are on; `words`: by words only. */
  | { type: "recall"; ids: string[]; pages?: number; words?: true }
  /** The lines the agent saved. */
  | { type: "remember"; ids: string[] }
  | ({ type: "permission" } & PermissionRequest)
  | { type: "permission_end"; requestId: string; allowed: boolean; reason: "answered" | "timeout" | "stopped" | "withdrawn" }
  | { type: "usage"; input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
  /** Messages waiting as follow-ups. */
  | { type: "queue"; queued: Queued[]; /** One left to join the running turn: it shows when Pi takes it (`received`). */ steered?: true; /** One was removed without being sent. */ deleted?: true }
  /**
   * A message from another thread (`[From t:…]`) or a look (`[Watching
   * threads]`) that reached the running turn, or was kept in the stored
   * thread because the turn stopped or failed before taking it. Stored as a
   * user message with its mark.
   */
  | { type: "received"; text: string }
  /**
   * In plain words: a model the router refused, an endpoint that's down, a failed tool setup.
   * `reply`: the error of the reply that just ended (as stored, the reply's own `error`), so a view
   * shows it under that reply, where it stays when Pi retries and the turn goes on.
   */
  | { type: "error"; message: string; reply?: true }
  /**
   * No model for the task could be reached: every machine in its list is down,
   * paused or stale. For a chat turn the message waits in `queue` and is sent
   * when one answers again. `tried`: labels and reasons, in list order.
   */
  | { type: "offline"; task: Task; tried: { label: string; reason: string }[] }
  | { type: "title"; title: string }
  /** Message n's reactions changed: the agent's reaction, or the user's from another tab. */
  | { type: "reactions"; n: number; reactions: Reaction[] }
  /** The thread's settings changed (an approved plan switched its mode, say): fetch them again. */
  | { type: "settings" }
  /** The forge watcher's view of the thread's open pull request changed (its checks, head or draft, or it closed): fetch `…/changes` again. */
  | { type: "pull" }
  /** In a project chat: one of its threads changed state; fetch it (`GET threads/:pool/:id`) to update its card in place. */
  | { type: "child"; threadId: string }
  /** The thread's pending wake-ups changed: set, removed or fired. Soonest first. */
  | { type: "wakeups"; wakeups: WakeupInfo[] }
  /** The agent's checklist for the thread changed (`threads steps`): the whole list, empty when cleared. */
  | { type: "steps"; steps: ThreadStep[] }
  /** The turn is over; the messages are stored. */
  | { type: "turn_end"; aborted: boolean }
  /** After each turn: the context as it now stands. */
  | { type: "context"; context: ContextInfo }
  /** A reply waiting for a model host's GPU: what holds it, or its model loading; null once it no longer waits (and at `turn_end`). */
  | { type: "gpu_wait"; wait: GpuWait | null }
  /** The context window question: asked or dismissed (`ask`), answered with the window set (`answered`, in tokens), or gone (neither). */
  | { type: "context_unknown"; ask?: ContextAsk; answered?: number }
  /** The model request a turn waits on, at most every 500 ms while it changes; null once it ends (and at `turn_end`). Not replayed. */
  | { type: "live_call"; call: LiveCall | null }
  /** A compaction (the agent's, the person's /compact, or Pi's at the window's edge) started (`running`), or ended either way. */
  | { type: "compacting"; running: boolean }
  /** The thread was compacted, by the agent or by Pi at the window's edge (also stored, as a `notice` message). */
  | { type: "compacted"; before: number; after?: number; summary: string }
  /**
   * A subagent run's event. It goes to the parent thread's stream and to the
   * subagent's own thread's stream.
   */
  | { type: "delegation"; event: DelegationEvent }
  /** A background run's result or question, just delivered into this thread (also stored, as a `notice` message). */
  | { type: "notice"; text: string; runId?: string; status?: string; threads?: ThreadRef[]; told?: Told[]; /** A clip made in the background: shown as the agent's, not as a notice. */ video?: VideoPart;
    /** The image call that started that clip, shown above it as its marker. */ call?: Extract<MessagePart, { type: "tool" }> }
  /** Messages from entry `from` on were removed (a rewind): drop them, and reload. `resend`: a message is being sent in their place. */
  | { type: "rewound"; from: number; resend?: true };

/** Which run and subagent thread an event is about, and its parent thread. */
export interface RunRef { userId: string; pool: Pool; parentThreadId: string; runId: string; threadId: string }
export type DelegationEvent =
  | (RunRef & { type: "started"; role: string; model: string; title: string })
  | (RunRef & { type: "output"; delta: string })
  | (RunRef & { type: "tool_call"; toolName: string; args: unknown })
  | (RunRef & { type: "question"; question: string })
  /** `ask_parent` with `wait: false`: it keeps working. */
  | (RunRef & { type: "note"; note: string })
  | (RunRef & { type: "finished"; status: "finished" | "failed" })
  | (RunRef & { type: "stopped"; reason: "stopped" | "timeout" | "parent_changed" })
  | (RunRef & { type: "interrupted" })
  | (RunRef & { type: "usage"; inputTokens: number; outputTokens: number });

export interface PermissionRequest {
  alwaysAllow?: string;
  requestId: string;
  toolCallId: string;
  /** "propose_plan" is a plan to approve, with `args` `{ plan }`: the plan card. */
  tool: string;
  args: unknown;
  /** Short description of the call, without free-form arguments. The card still shows the exact call. */
  summary?: string;
  /** When it was asked (ISO time). */
  askedAt: string;
  /**
   * When it is denied if nobody answers (ISO time). Absent on a request that
   * waits for the person instead: past the turn's wait it is `held`.
   */
  expiresAt?: string;
  /** Nobody answered during the turn: the card stays until the person answers it, Stop or Resolve, or a later held request in its thread replaces it. */
  held?: true;
  /** Set for a call on a machine, with the folder a command runs in there. The answer covers exactly what is shown. */
  machine?: string;
  cwd?: string;
  /** A suspect command, with its warning sentence: the card offers Allow in this thread. */
  suspect?: true;
  /** The thread's first call on `machine`, which asks in every mode: the card offers Allow in this thread, for that machine. */
  firstUse?: true;
  warning?: string;
  /** Set for a call to an MCP tool its server doesn't mark read-only: the server's name and the tool's own name there. The card offers Allow in this thread. */
  server?: string;
  serverTool?: string;
  /**
   * Set for a subagent's tool call. The same request shows in the subagent's
   * thread and its parent's; either can answer it, and the first answer wins.
   */
  subagent?: { runId: string; threadId: string; parentThreadId: string; role: string };
}

// --- Subagents ---

export interface SubagentRun {
  displayName?: string;
  run: string;
  /** The subagent's thread, nested under this one. */
  thread: string;
  role: string;
  /** A few words naming its task: the title the delegate call gave it, else its task's first line. */
  title: string;
  model: string;
  background: boolean;
  status: "running" | "question" | "finished" | "failed" | "stopped" | "interrupted";
  inputTokens: number;
  outputTokens: number;
  startedAt: string;
  endedAt: string | null;
}

/** GET /api/u/:userId/threads/:pool/:threadId/subagents → Subagents: the thread's runs, newest first, and their total tokens. */
export interface Subagents { runs: SubagentRun[]; usage: { inputTokens: number; outputTokens: number } }

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export interface Role {
  name: string;
  description: string;
  prompt: string;
  tier: "cheap" | "strong";
  /** Tool names it may use. */
  tools: string[];
  readOnly: boolean;
  thinking: Thinking;
}
export interface Step { task: string; role?: string; tier?: "cheap" | "strong"; model?: string }
export type WorkflowSpec =
  | { chain: Step[] }
  | { loop: { task: string; worker?: string; reviewer?: string; rounds?: number } }
  | { council: { question: string; models?: string[] } };
export interface Workflow { name: string; description: string; spec: WorkflowSpec }

/**
 * GET /api/u/:userId/roles → RoleInfo[]: built-in roles, with the user's own and their overrides.
 * PUT /api/u/:userId/roles/:name (a Role) → RoleInfo[]. A built-in's name overrides it.
 * DELETE /api/u/:userId/roles/:name → RoleInfo[]. Removing an override brings the built-in back.
 */
export interface RoleInfo extends Role { custom: boolean }
/**
 * GET /api/u/:userId/workflows → Workflow[]
 * PUT /api/u/:userId/workflows/:name (a Workflow) → Workflow[]
 * DELETE /api/u/:userId/workflows/:name → Workflow[]
 */

// --- Memory browser (the owner view) ---

export type MemoryKind = "line" | "page" | "journal" | "wake" | "entry" | "thread";
export type Origin = "lyrica" | "sleep" | "user";

/** A user as mention tokens (`[[u:ID]]`, `[[u:ID:obj]]`…) render: current name and pronouns. */
export type UserMap = Record<string, { displayName: string; pronouns: Pronouns }>;

export interface MemoryHit {
  pool: Pool;
  id: string;
  kind: MemoryKind;
  /** Around the query's words; the first line when listing a layer. */
  snippet: string;
  score: number;
  origin?: Origin;
  /** A page's title; for a line, its page's. */
  title?: string;
  /** A line's page. */
  page?: string;
  /** The last change (a memory) or the message's time (an entry); the browse pane pages by it. */
  updatedAt?: string;
  /** When it was written, in a layer's list; the row's date when the list is ordered by it. */
  createdAt?: string;
  /** A page every prompt of its scope holds whole: the page about the user, or a project's main page. */
  always?: true;
}

/**
 * GET /api/u/:userId/memory/search?q=&pool=&kinds=line,entry&origin=user&limit=&before=&sort=&offset= → MemoryHit[]
 * Honours the display filters (Show general, Show private); `?all=1` ignores them. With `q`: lines and messages.
 * Without `q`: one layer when `kinds` names exactly one of page, wake, journal or entry, newest change
 * first (`limit` and `before`, an `updatedAt`, page it). `sort` orders it
 * otherwise: `added` (newest first), `oldest`, `used` (most reached in the last 31 days, Recall counts) or
 * `title` (pages; elsewhere it reads as `changed`), paged by `offset`. Recent (`entry`) takes `sort=oldest`
 * with `after`, a `createdAt`, to page. With `origin=user` and no single layer, the pages users wrote on.
 * `project` keeps the page layer to one scope: a project's ID, or empty (`project=`) for the pages outside projects.
 */

/**
 * GET /api/u/:userId/memory/find?q=&pool=&project= → MemoryFind. The Memory page's search, in one scope: the lines of
 * the pool's pages outside projects (no `project`) or of one project, and the messages of its threads, by words and,
 * when the pool's Embeddings model answers, by meaning. An entry hit's `title` is its thread's.
 */
export interface MemoryFind { lines: MemoryHit[]; threads: MemoryHit[]; /** No Embeddings model answered: by words only. */ wordsOnly: boolean }

/** GET /api/u/:userId/memory/projects → MemoryProject[] for logged projects in visible pools.
 * An optional q adds the first matching line per project for the project picker. */
export interface MemoryPageInfo { id: string; title: string; summary: string; lines: number; updatedAt: string }
export interface MemoryProject {
  pool: Pool;
  project: string;
  name: string;
  /** A project with no main page yet starts with its name and an empty summary. Browsing never creates it. */
  main: MemoryPageInfo & { unsaved?: true };
  pages: MemoryPageInfo[];
  lines: number;
  updatedAt: string;
  match?: { id: string; page: string; snippet: string };
}

/**
 * GET /api/u/:userId/memory?pool=&project= → MemoryOverview, over the pools the display shows. With `pool`, `pages`
 * and `lines` count one scope: that pool outside projects, or the project `project` (docs/memory.md, "Projects").
 */
export interface MemoryOverview {
  pages: number;
  lines: number;
  /** MEMORY_CAPS, in characters (docs/memory.md, "Caps"). */
  caps: { line: number; page: number; about: number; index: number };
  /** When sleep last finished, if ever. */
  slept?: string;
  /**
   * Recall by meaning, per shown pool: the model its Embeddings list resolves to now and how many of its
   * indexed items that model has been through (`done` of `total`). No `model`: no usable Embeddings model, so
   * memory search there is by words alone until one is set (docs/memory.md, "Search").
   */
  /** Per pool: items the model has been through of the total, and of those, how many it refused (left out of recall by meaning). */
  embedded: { pool: Pool; model?: string; done: number; total: number; refused?: number; reranker?: string }[];
}

export interface MemoryItem {
  pool: Pool;
  id: string;
  kind: MemoryKind;
  /** Stored form, with mention tokens. Render with `users`; send edits back with the tokens kept. A page's is its lines, one per row. */
  text: string;
  title?: string;
  summary?: string;
  /** A project's main page's instructions, in the user's words, kept apart from its lines (Project settings → Project changes them). */
  instructions?: string;
  /** A page's lines, in order; `sources` are the messages each came from. */
  lines?: { id: string; text: string; origin: Origin; author: string; user: boolean; sources: string[]; /** Saved versions, the first writing included. */ revisions: number; createdAt: string; updatedAt: string }[];
  /** A line's page. */
  page?: string;
  /** The project chat a page, or a line's page, belongs to; none outside projects. */
  project?: string;
  /** A page or line a user wrote or edited: only a user changes it. */
  user?: boolean;
  /** A page every prompt of its scope reads whole: the page about the user, or a project's main page, which keeps the project's instructions. */
  always?: true;
  origin?: Origin;
  author?: string;
  createdAt: string;
  updatedAt: string;
}

/** `body.thread`: the thread a line's version was written from. */
export interface MemoryRevision { id: number; body: Pick<MemoryItem, "text" | "title" | "summary" | "instructions"> & { thread?: string }; author: string; createdAt: string }

/**
 * What a memory's text or lineage points at, so the browser can show a title
 * instead of an ID and preview it. A thread's `title` is the thread's; a note
 * has none. Only memories from pools the display shows are here, and a general
 * memory's detail never carries a private one: the ID stays, the browser says
 * "Private is hidden" or "private note".
 */
export interface MemoryLink {
  kind: MemoryKind;
  pool: Pool;
  /** A memory's title in stored form (render with `users`); a thread's title as it is. */
  title?: string;
  /** The first line, in stored form (render with `users`), without its citations; a message's first words for an entry. */
  snippet: string;
  updatedAt: string;
  origin?: Origin;
  /** A thread deleted with its memories kept: no title, an empty snippet, `updatedAt` is when it was deleted. */
  deleted?: true;
}

/** A memory that cites this one, with the sentence that does (stored form), when its pool is shown. */
export interface MemoryUse { id: string; sentence?: string }

/** GET /api/u/:userId/memory/:pool/:id → MemoryDetail */
export interface MemoryDetail {
  item: MemoryItem;
  /** What it cites. IDs in the other pool carry it: `general/n:…`. */
  cameFrom: string[];
  /** What cites it. Private memory citing a general one shows as `private/n:…`, with no sentence. */
  usedIn: MemoryUse[];
  /** By the ID as it appears in the text, `cameFrom` or `usedIn`. */
  links: Record<string, MemoryLink>;
  /** Current and newest earlier version; all versions come from /history. */
  revisions: MemoryRevision[];
  users: UserMap;
}

/**
 * PATCH /api/u/:userId/memory/:pool/:id → MemoryDetail. Saves a revision. `{user}` placeholders are accepted too. A
 * page's `text` is its lines, one per row: an unchanged row keeps its line, a new row is the user's line, a missing
 * one is deleted. A change past a cap (docs/memory.md, "Caps") is a 409 that says what to merge or shorten.
 */
export interface MemoryEdit { text?: string; title?: string; summary?: string }
/** POST /api/u/:userId/memory/:pool/:id/restore → MemoryDetail */
export interface MemoryRestore { revision: number }
/** DELETE /api/u/:userId/memory/:pool/:id → Ok. Deletes a memory, leaving a tombstone. */
/** POST /api/u/:userId/memory/:pool/forget → Ok. Forgets a topic: deletes the reviewed matches at once. */
export interface ForgetTopic { ids: string[] }
// Forgetting a thread is DELETE on the thread.

/**
 * POST /api/u/:userId/memory/:pool/pages → MemoryDetail
 * A page the user writes: `text` is its lines, one per row. `slug` is made from the title when left out; `project`
 * (a project chat's ID) makes it that project's page. A taken slug or a cap passed is a 409.
 */
export interface NewPage { slug?: string; title: string; summary: string; text: string; project?: string }

/**
 * POST /api/u/:userId/memory/:pool/:pageId/lines → MemoryDetail (the page). A line the user adds at the end of the
 * page, citing nothing. A line or page past its cap is a 409 that says what to shorten.
 */
export interface NewLine { text: string }

/**
 * GET /api/u/:userId/memory/:pool/marked?ids=l:a,e:t#3,p:x → MemoryMarked[]: what a thread's recall and remember
 * markers show. Each memory still there: a line with its page and the page's title, a page by its
 * title, a message with its thread's title and its first line, a thread by its title. At most 50 IDs; the gone ones are left out.
 */
export interface MemoryMarked { id: string; kind: "line" | "page" | "entry" | "thread"; /** A line's page. */ page?: string; title: string; text: string }

/**
 * GET /api/u/:userId/memory/export/lyrica?pool= → a Lyrica file of pages only (`LyricaFileHeader.kind` `memory`) as a
 * download: every page of `pool` outside projects. A project's pages travel in its own Lyrica file. Only a pool the
 * display shows.
 * POST /api/u/:userId/memory/export → MemoryExport (`lyrica mem export`): the pages, whole, and lines in `items` as
 * Markdown, each line under its page's header; other kinds are counted in `skipped`. Only pools the display shows.
 */
export interface MemoryExportRequest { items: { pool: Pool; id: string }[] }
export interface MemoryExport { name: string; markdown: string; count: number; pages: number; skipped: number }
/**
 * POST /api/u/:userId/memory/import?pool= → MemoryImportResult. The body is a Lyrica file of pages only
 * (application/octet-stream), read as a stream and checked whole first; into `pool`, or the file's when left out (a
 * private file only into Private, 409). Each line is one the user added; a line a page already holds is a duplicate.
 * 400 with a sentence for a file that is cut off, isn't one, is a thread's or project's, or is from another release;
 * a cap passed refuses the whole import.
 */
export interface MemoryImportResult {
  imported: { pool: Pool; id: string }[];
  lines: number;
  duplicates: number;
  renamed: number;
  linksKept: number;
  linksWorded: number;
  skipped: number;
}

// --- Administrators: /api/u/:userId/admin/… ---

/** Retained model call records in the authenticated user's displayed pools, in [since, until]: the window asked for
 * (`from` and `to`, the last 24 hours by default, at most the last 31 days), starting later after the user's Reset.
 * Nightly cleanup keeps every record of the last 31 days, at least the latest 500 and at most 20,000 per user. */
export interface ModelCallFacts {
  /** The window's start as asked for and clamped; `since` is later only when a Reset falls inside it. */
  from: string;
  since: string; until: string; pools: Pool[];
  models: {
    offeringId: string; label: string; displayName?: string; endpointName: string; kind: "cloud" | "local"; calls: number;
    /** Median of recorded pace.tokPerSec; absent when speedSamples is zero. */
    medianTokPerSec?: number; speedSamples: number;
    /** Median of recorded pace.promptTokPerSec; absent when promptSamples is zero. */
    medianPromptTokPerSec?: number; promptSamples: number;
    /**
     * An image or video model's speed, from calls whose host measured their sampling: median seconds per image (or
     * clip), median steps per image and steps per second, the median pixels of one, and the sample count. Absent when
     * nothing was measured.
     */
    sampling?: { secondsPer: number; steps: number; stepsPerSec: number; pixels?: number; samples: number; unit: "image" | "clip" };
    /**
     * An image or video model's output: the images (or clips) its calls made, each image or video call counting what
     * it recorded, or one where it recorded no count (a call is recorded only once it made something). Absent for
     * a model with no image or video calls.
     */
    made?: { count: number; unit: "image" | "clip" };
    /**
     * A speech model's output: the seconds of audio its calls heard (Dictation) or spoke (Read aloud), to a tenth,
     * a call with no recorded seconds counting none. Absent for a model with no speech calls.
     */
    audioSeconds?: number;
    /** Recorded output tokens, over the records that have a pace. */
    outputTokens: number;
    /** Records with a nonempty fallback marker (skipped candidates, not errors/retries). */
    fallbacks: number;
  }[];
  /** Each record in the window, newest first, for Status's charts: numbers and names only, never text or thread. */
  calls: { at: string; offeringId: string; task: Task; outputTokens?: number; tokPerSec?: number; fallback?: true }[];
}

/** POST /api/u/:userId/admin/status/reset → AdminStatusReset: Model calls counts only calls from `since` on. Records are kept. */
export interface AdminStatusReset { since: string }

/** GET /api/u/:userId/admin/status[?from=<ISO>&to=<ISO>] → AdminStatus. `from` and `to` pick Model calls' window: by default
 * the last 24 hours ending now; `to` is never after now, and `from` never before 31 days ago nor at or after `to`. */
export interface AdminStatus {
  /** Present on GET only; all retained rows are considered, without a preview limit. */
  modelFacts?: ModelCallFacts;
  /** Installed Debian units that differ from the last update release. */
  unitsStale?: string[];
  /** Why tools have no network on this host, if the self-test refused it. */
  networkRefused?: string;
  /** Whether the self.db passphrase is saved, so lyricad starts unlocked. */
  savedPassphrase: boolean;
  /** Where saved credentials go, and whether this host can save them. */
  credentials: { available: boolean; reason?: string };
}

/**
 * GET /api/u/:userId/admin/memory-use[?days=7|30] → AdminMemoryUse (docs/memory.md, "Recall counts"): how often the agent
 * reached the administrator's own notes and pages in the pools their display shows, over the last 7 or 30 days
 * (default 30). Never another user's memory.
 */
export interface AdminMemoryUse {
  /** The window: its first hour (ISO) and the shown pools it counted. */
  since: string;
  days: 7 | 30;
  pools: Pool[];
  /** Counts per hour across every memory, oldest first, for the per-day chart. `hour` is ISO (`2026-11-11T06:00:00.000Z`). */
  hours: { hour: string; recalled: number; searched: number; opened: number }[];
  /** How many memories the agent reached at least once in the window. */
  memories: number;
  /** The ten the agent reached most in the window, most first. */
  top: MemoryUseRow[];
}

/** A line or page on the Memory use card: its own user's memory, so its title or first line is shown. */
export interface MemoryUseRow {
  pool: Pool;
  /** The bare ID in its pool (`l:…`, `p:slug`). */
  id: string;
  kind: "line" | "page";
  /** A page's title, or a line's first words, at most 120 characters. */
  label: string;
  recalled: number;
  searched: number;
  opened: number;
}

/** PUT /api/u/:userId/admin/passphrase → AdminStatus. Saves (with the passphrase) or forgets the self.db passphrase. A wrong passphrase is 401 and counts on the per-address limiter, as a change's does. */
export interface PassphraseChange { save: boolean; passphrase?: string }

/** POST /api/u/:userId/admin/passphrase/change → AdminStatus, plus `note` when a saved passphrase could not be re-saved and was removed. Rekeys self.db with `next`; a wrong `current` is 403, counted on the limiter. */
export interface PassphraseRotate { current: string; next: string }

/** GET /api/u/:userId/admin/users → UserCard[] */
/** POST /api/u/:userId/admin/users → UserCard */
export interface NewUser { login: string; password: string; displayName: string; pronouns: Pronouns; admin: boolean }
/** PUT /api/u/:userId/admin/users/:targetId/admin → UserCard. The last administrator can't be demoted. */
/** PUT /api/u/:userId/admin/users/:targetId/password (AdminPassword) → Ok. The user's data stays (DESIGN.md, "Users"); they are logged out everywhere, and `Me.warning` tells them until they change it. 401 when `yourPassword` is wrong. */
export interface AdminPassword { password: string; /** The administrator's own password, asked again. */ yourPassword: string }
export interface AdminFlag { admin: boolean }
/** POST /api/u/:userId/admin/wipe → WipeResult. The administrator's own password, and the ticked box. */
export interface WipeRequest { password: string; understood: boolean; /** Keep every user's active universal skills; project skills go with their projects (DESIGN.md, "Skills"). */ keepSkills?: boolean }
/** Something running that a wipe waits for: whose, what kind and in which pool. No thread titles: they may be another user's. */
export interface WipeBusy { kind: BusyItem["kind"]; user: string; pool?: Pool }
/**
 * wiped false: something was running and was sent a stop; `busy` is what was
 * running, and the wipe is asked for again once GET /admin/wipe lists nothing.
 */
export interface WipeResult { wiped: boolean; busy: WipeBusy[] }
/**
 * POST /api/u/:userId/admin/users/:targetId/delete (DeleteUserRequest) → DeleteUserResult
 * (DESIGN.md, "Deleting a user"). The administrator's own password, and the
 * ticked box. 403 for themself or the last administrator; 401 for a wrong
 * password. GET on the same path → DeleteUserResult with `deleted` false and
 * the target's running work, for the dialog to wait on.
 */
export interface DeleteUserRequest { password: string; understood: boolean }
/** deleted false: the user's work was running and was sent a stop; the delete is asked for again once GET lists nothing. */
export interface DeleteUserResult { deleted: boolean; busy: WipeBusy[] }
/** PATCH /api/u/:userId/admin/users/:targetId/profile → UserCard */

/** GET /api/u/:userId/admin/users/:targetId/paths → AllowedPaths */
/** POST /api/u/:userId/admin/users/:targetId/paths → AllowedPaths */
/** DELETE /api/u/:userId/admin/users/:targetId/paths → AllowedPaths (the same body) */
export interface PathChange { pool: Pool; path: string }

// --- Web access (administrators) ---

/**
 * "off": reachable only on this machine. "direct": lyricad's own HTTPS on this machine's addresses (the mode
 * lyricad starts in). "tailnet": the harness's tailscaled and its `tailscale serve`. "builtin": the built-in Caddy. "external": a proxy elsewhere.
 */
export type WebMode = "off" | "direct" | "tailnet" | "builtin" | "external";

/** One of this machine's addresses that can serve Lyrica. */
export interface HostAddress { address: string; kind: "tailscale" | "lan"; interface: string }

export interface DnsProvider {
  id: string;
  name: string;
  fields: { name: string; label: string; secret: boolean; optional?: boolean }[];
  /** How to make a token limited to one zone. */
  hint: string;
}

/** GET /api/u/:userId/admin/web-access → WebAccess */
export interface WebAccess {
  mode: WebMode;
  /** Lyrica's name, e.g. lyrica.example.net. */
  name: string;
  builtin: {
    addresses: string[];
    provider: string;
    /** Secret fields say only whether they're set; other fields also carry their value. */
    credentials: Record<string, { set: boolean; value?: string }>;
    email?: string;
    staging: boolean;
  } | null;
  external: {
    /** The address and port lyricad listens on for the proxy. */
    address: string;
    port: number;
    /** The only addresses allowed to connect, and whose X-Forwarded-For is trusted. */
    proxies: string[];
    /** The proxy's own HTTPS port, which sandboxes never reach on its addresses. */
    proxyPort: number;
    /** On a LAN address lyricad serves HTTPS with its own certificate (naming only the address); on a Tailscale address, plain HTTP. */
    https: boolean;
    /** For the proxy to pin. */
    fingerprint?: string;
    pem?: string;
  } | null;
  /** Direct: lyricad's own HTTPS on these addresses and port, with a certificate naming them. */
  direct: { addresses: string[]; port: number; fingerprint: string; pem: string } | null;
  /** Tailnet, or Tailnet beside Built-in: the server's name on the tailnet, and whether its HTTPS certificate came. */
  tailnet: { dnsName: string; certificates: boolean } | null;
  /** This machine's Tailscale and LAN addresses. */
  addresses: HostAddress[];
  providers: DnsProvider[];
}

/**
 * PUT /api/u/:userId/admin/web-access → WebAccess.
 * Applied and checked before it's saved: if it fails, the previous setup keeps running and the reason comes back.
 * Built-in: a new name keeps the old one served until its certificate verifies (up to 90 s), so this can take a while.
 * Credentials left out keep their saved values (for the same provider).
 */
export interface WebAccessChange {
  mode: WebMode;
  name?: string;
  builtin?: { addresses: string[]; provider: string; credentials?: Record<string, string>; email?: string; staging?: boolean };
  external?: { address: string; port: number; proxies: string[]; proxyPort?: number };
  /**
   * Built-in: Tailnet stays on beside Caddy, so the server's ts.net name works as well
   * as the hostname. Left out, it stays as it was (on when switching from Tailnet).
   */
  tailnet?: boolean;
}

/** GET /api/u/:userId/admin/web-access/status → WebAccessStatus */
export interface WebAccessStatus {
  mode: WebMode;
  name: string;
  /**
   * Built-in mode: whether Caddy answers on its admin socket, has a site at all
   * (false: its saved config couldn't load at start and was set aside), and runs
   * the config lyricad gave it.
   */
  caddy?: { answers: boolean; configured: boolean; applied: boolean };
  /** Built-in mode: the certificate served for the name, read by connecting to the name at one of the addresses it serves on (`address`). */
  certificate?: { address: string; issuer: string; subject: string; notAfter: string } | { address: string; error: string };
  /**
   * Built-in mode: where the hostname's DNS record points, as this machine's
   * resolver answers (not always what a browser sees: split DNS and a CDN in
   * front both differ), and whether Caddy listens on any of those addresses
   * (`served`). False is a fact, not a failure: a proxy in front of this
   * machine reaches the name another way. `tailnet`: the name points at the server's
   * own tailnet address, which its tailscaled hands to Caddy on 127.0.0.1.
   */
  dns?: { addresses: string[]; served: boolean; tailnet?: "forwarded" } | { error: string };
  /** Caddy's newest TLS error since the last change, credentials hidden. */
  lastAcmeError?: { at: string; message: string };
  external?: { listening: boolean; address: string; port: number };
  /** Direct: the addresses it listens on now. */
  direct?: { listening: string[]; port: number; fingerprint: string };
  /** Tailnet, or Tailnet beside Built-in: the server's name, and whether it answers over HTTPS now (checked from this machine), else why not. */
  tailnet?: { dnsName: string; answers: boolean; error?: string };
}

/** GET /api/u/:userId/admin/web-access/snippet → WebAccessSnippet: the external proxy's site, as a Caddyfile. */
export interface WebAccessSnippet { caddyfile: string }

/** GET /api/u/:userId/admin/name → NameSetting; PUT the same → NameSetting. The agent's name, 1 to 40 characters. Administrators. */
export interface NameSetting { name: string }

// --- The tailnet (administrators): the harness's own tailscaled ---

/**
 * GET /api/u/:userId/admin/tailnet → Tailnet, read from the harness's tailscaled each time.
 * "notInstalled": no tailscale binary, or the harness's tailscaled isn't running (`reason` says which).
 */
export interface Tailnet {
  state: "connected" | "disconnected" | "notJoined" | "notInstalled";
  /** The tailnet's name, e.g. example.ts.net. */
  tailnet?: string;
  /** The server's own Tailscale address. */
  address?: string;
  /** The server's MagicDNS name, e.g. lyrica.example.ts.net. */
  dnsName?: string;
  hostname?: string;
  /** A Headscale server. Not filled yet: `tailscale status --json` doesn't carry it. */
  controlServer?: string;
  version?: string;
  reason?: string;
}

/**
 * PUT /api/u/:userId/admin/tailnet → Tailnet. Joins with an auth key, which is spent and never stored.
 * `hostname` is set only when given. Joined to another tailnet: 409 unless `leave`, which logs out first.
 * POST …/tailnet/disconnect and …/tailnet/connect → Tailnet; DELETE …/tailnet → Tailnet (leaves, turning
 * the Tailnet web mode off first). Disconnect, leave and a join that leaves are 409 when asked over the server's own
 * tailnet address: they would cut the request off.
 */
export interface TailnetJoin { authKey: string; hostname?: string; controlServer?: string; leave?: boolean }

/** GET /api/u/:userId/admin/sleep → SleepTime; PUT the same → SleepTime */
export interface SleepTime { time: string }

/**
 * GET /api/u/:userId/web/page?url=<address> → OfflinePage: an article of the offline copy of Wikipedia
 * (`kiwixArticle`), for a source under the agent's reply to open in the app. `url` is a wikipedia.org page a book
 * copies, or a page on the server's kiwix-serve; `text` is its Markdown, its pictures as Markdown images at
 * the end; `copy` names the copy ("the offline copy of Wikipedia (2026-08)"). A picture, a page no book has,
 * any other URL, or no kiwix-serve set: 404; nothing is fetched online. Any signed-in user.
 */
export interface OfflinePage { copy: string; text: string }

/**
 * GET /api/u/:userId/admin/web-search → WebSearch; PUT `{ searxng?, kiwix?, botChecks?, mullvad?, searxngMullvad? }` →
 * WebSearch (null or "" clears an address or the Mullvad configuration, a field left out keeps it). `mullvad` in a PUT
 * is a WireGuard configuration as Mullvad's site gives it; it is never sent back, only `mullvadServer`.
 * The server's SearXNG, for every thread's web_search; the state is a test search made on each call.
 * `reason` says why it is unreachable. A password in the address (basic auth) is never sent back:
 * `searxng` comes without it and `auth` says one is stored; a PUT with the same user@host and no
 * password keeps it, and one with a password replaces it. Administrators.
 */
export interface WebSearch {
  searxng: string | null;
  auth: boolean;
  state: "reachable" | "unreachable" | "unset";
  reason?: string;
  /** The kiwix-serve with the offline copy of Wikipedia, and whether its catalog answers, with the books it has. */
  kiwix: string | null;
  kiwixState: "reachable" | "unreachable" | "unset";
  kiwixReason?: string;
  books: { name: string; title: string; language: string; date: string }[];
  /** Whether browse may tick a simple "I'm not a robot" check box it meets; off unless an administrator turns it on. */
  botChecks: boolean;
  /** Whether a Mullvad WireGuard configuration is set, and the server it names (its Endpoint). */
  mullvad: boolean;
  mullvadServer?: string;
  /** The tunnel: where Mullvad's own check sees it leave, or why it isn't up. */
  mullvadState: "off" | "connecting" | "connected" | "failed";
  mullvadCity?: string;
  mullvadCountry?: string;
  mullvadIp?: string;
  mullvadReason?: string;
  /** Whether SearXNG's searches go through Mullvad; off while it isn't set up. */
  searxngMullvad: boolean;
}

export interface PersonaProposal {
  id: number;
  path: string;
  text: string;
  /** The user who sent it on (`user:<id>`), and whether they changed its text: then the words are theirs. */
  sentBy: string;
  edited: boolean;
  /** The file has changed since it was proposed: approving would replace those changes, so it needs `overwrite`. */
  stale: boolean;
  base: number;
  /** What it replaces: the current text of the file, or empty for a new topic. */
  current: string;
  reason: string;
  author: string;
  createdAt: string;
}
/** GET /api/u/:userId/admin/proposals → PersonaProposal[]: open ones that users have sent on. */
/** POST /api/u/:userId/admin/proposals/:id → Ok. Approve applies the change; reject drops it. */
export interface ProposalDecision { approve: boolean; overwrite?: boolean }

// --- Sleep ---
// What sleep did each night, per pool, and what the agent would like to raise. Text is in
// stored form, with mention tokens: render it with `users`, as in the memory browser.

export type SleepMode = "scheduled" | "manual";
export type SleepPhase = "tidy" | "dream" | "wake";
/** `undone`: a person took the night back. */
export type SkipReason = "no-key" | "endpoint-down" | "no-activity" | "plan-limit" | "undone";

export interface SleepRunInfo {
  pool: Pool;
  id: string;
  reason: "scheduled" | "manual";
  status: "running" | "complete" | "partial" | "skipped";
  skipReason?: SkipReason;
  /** Entries written before this are what the run covers. */
  until: string;
  /** Each phase's thread (interface `sleep`) and whether it finished. */
  /** limit: the limit a phase stopped at (turns, tokens or time). */
  phases: Partial<Record<SleepPhase, { thread: string; done: boolean; limit?: "turns" | "tokens" | "time" }>>;
  startedAt: string;
  finishedAt?: string;
}

export interface SleepItemInfo {
  pool: Pool;
  id: string;
  run: string;
  kind: "thought" | "question" | "persona";
  text: string;
  /** What it came from: a memory ID, or `draft:<id>` / `proposal:<id>` for a persona suggestion. */
  source?: string;
  /** The chat started from it. */
  thread?: string;
  /** Neither started nor dismissed: the Sleep section shows a badge while any are new. */
  new: boolean;
  createdAt: string;
}

/**
 * GET /api/u/:userId/sleep → SleepOverview: each pool's schedule and fallback, the sleep time, open items, the newest
 * run of each pool, newest first, each pool's line for tonight's dream, where the person left one, and the pools whose
 * run was asked for and waits behind another (runs go one at a time, across pools and users).
 */
export interface SleepOverview { pools: Record<Pool, SleepPoolSettings>; time: string; items: SleepItemInfo[]; runs: SleepRunInfo[]; focus: Partial<Record<Pool, string>>; waiting: Pool[] }
/**
 * A pool's own sleep: nightly or only when asked; its nightly time (`HH:MM` in the user's zone: its own, or the
 * server's sleep time when it has none); and fallback for its phases (on by default; off, a phase whose first model is
 * away waits for the next night). A pool not set yet follows the user's one earlier setting of mode and fallback.
 */
export interface SleepPoolSettings { mode: SleepMode; time: string; fallback: boolean }
/** PUT /api/u/:userId/sleep/:pool/focus → SleepOverview. Empty text clears the line; at most 300 characters. */
export interface SleepFocusChange { text: string }
/** PATCH /api/u/:userId/sleep/:pool → SleepOverview. A `time` equal to the server's sleep time (or null) follows it again. */
export interface SleepPoolChange { mode?: SleepMode; time?: string | null; fallback?: boolean }

/** GET /api/u/:userId/sleep/:pool/runs/:runId → SleepRunDetail */
export interface SleepRunDetail extends SleepRunInfo {
  /** Lines Tidy added (`added`) or changed (corrected, merged, moved), each with its page. */
  lines: { id: string; page: string; text: string; added: boolean }[];
  /** Pages made or changed. */
  pages: { id: string; title: string }[];
  questions: SleepItemInfo[];
  /** Everything else the agent would like to raise from this run. */
  items: SleepItemInfo[];
  dream: { id: string; text: string }[];
  wake?: string;
  users: UserMap;
  /**
   * Present on the pool's newest run that wasn't skipped, once it ended: it can be undone, unless `blocked` says why not.
   * POST /api/u/:userId/sleep/:pool/runs/:runId/undo → SleepRunDetail (the run, now skipped as `undone`); a refusal is a 409.
   */
  undo?: { blocked?: string };
}

/**
 * POST /api/u/:userId/sleep/:pool → SleepStarted. Sleeps the pool now (`/sleep`).
 * In manual mode it answers `confirm` unless `confirm: true` is sent. It never
 * creates a thread. Anything that stops it at once (no key, endpoint down,
 * nothing new) is a 409 in plain words. A pool already sleeping, or waiting its turn, answers `started` and adds no run.
 */
export interface SleepRequest { confirm?: boolean }
export type SleepStarted = { started: true } | { confirm: string };

/** POST /api/u/:userId/sleep/:pool/items/:itemId/chat → ThreadSummary: a new web thread that opens with the item. */
/** DELETE /api/u/:userId/sleep/:pool/items/:itemId → Ok: dismissed. */

/** GET /api/u/:userId/sleep/events: SSE of SleepEvent, for this user's runs. */
export type SleepEvent =
  | { type: "queued"; pool: Pool; runId: ""; reason: "scheduled" | "manual" }
  | { type: "started"; pool: Pool; runId: string; reason: "scheduled" | "manual" }
  | { type: "phase"; pool: Pool; runId: string; phase: SleepPhase; state: "started" | "done" | "stopped" }
  | { type: "finished"; pool: Pool; runId: string; status: SleepRunInfo["status"]; skipReason?: SkipReason };

// --- Updates (docs/daemon.md "Updates"). The updater runs as root, outside lyricad. ---

/**
 * `<runtime>/update.sock`, for root's updater only (mode 0600, no login):
 * GET /health → Health, POST /drain → Drain, POST /undrain → Ok.
 * Names and IDs only, never text.
 */
export interface Health {
  commit: string;
  locked: boolean;
  checks: { name: string; ok: boolean; error?: string }[];
}
/** Work a drain waits for: a turn (or a message waiting for a model), a subagent run, a sleep run. */
export interface BusyItem { kind: "turn" | "subagent" | "sleep"; userId: string; pool?: Pool; threadId?: string }
/** POST /drain: new turns are refused (409 `{ updating: true }`) until /undrain or a restart. Empty `busy` means idle. */
export interface Drain { busy: BusyItem[] }

export type UpdaterState = "idle" | "fetching" | "building" | "testing" | "draining" | "switching" | "probation" | "failed";
/** An update note: an annotated `update/*` tag on a commit on main. */
export interface UpdateNote { tag: string; commit: string; message: string }
/** main's head at the updater's last fetch: `at` its commit time, `title` its pull request's title (`#795 …`) or subject. */
export interface LatestMerge { commit: string; at: string; title: string }
export interface KeptRelease {
  commit: string;
  builtAt: string;
  /** Its update tag, or `main` for a latest merge. */
  tag?: string;
  /** The first line of its update note (a latest merge's title); absent for a build with no note. */
  summary?: string;
  running: boolean;
  previous: boolean;
  /**
   * Whether it can be rolled back to. `restores`: going back restores the
   * snapshot taken then, and messages since are lost. `oldest`: when it
   * can't, the oldest kept release that can.
   */
  rollback: { possible: boolean; restores?: string; oldest?: string };
}
/** The last rollback, automatic (a failed probation) or asked for. */
export interface RollbackInfo { from: string; to: string; automatic: boolean; check?: string; at: string; restoredFrom?: string }
/**
 * GET /api/u/:userId/admin/updates → Updates. Administrators only.
 * `available` is false where no updater is installed (a development run).
 */
/**
 * One step of an update, as the updater went through it: `step` is the state
 * it was in, `ended` absent while it runs, `failed` on the step the update
 * stopped in (or the probation that rolled back).
 */
export interface UpdateStep { step: Exclude<UpdaterState, "idle" | "failed">; started: string; ended?: string; failed?: boolean }
export interface Updates {
  available: boolean;
  running: { version: string; build: string };
  note: UpdateNote | null;
  /** The latest merge, offered as less tested than a note; null before the first fetch. */
  latest: LatestMerge | null;
  /**
   * `steps`: an update's steps so far (absent for a check, a rollback, or a
   * request the updater hasn't taken yet). `output`: the last lines of the
   * build's or a check's output when the update failed there.
   */
  state: { state: UpdaterState; since: string; tag?: string; commit?: string; busy?: BusyItem[]; error?: string; steps?: UpdateStep[]; output?: string };
  releases: KeptRelease[];
  lastRollback: RollbackInfo | null;
}
/** POST …/admin/updates → Updates: installs the tag's commit, once it is on main; or `commit`, the whole commit of the latest merge, once it is on main. */
export type UpdateRequest = { tag: string } | { commit: string };
/** POST …/admin/updates/rollback → Updates: goes back to a kept release. */
export interface RollbackRequest { commit: string }
/** POST …/admin/updates/check → Updates: fetches, so the newest update note shows. */

/**
 * A thread's wake-up, waiting: the agent's note to itself stays in the pool, so only its time and ID are shown.
 * `planLimit`: the resume of a turn a plan's usage limit cut off.
 */
export interface WakeupInfo { id: number; dueAt: string; planLimit?: true }

/**
 * Settings → Codex: Codex, which makes ChatGPT Images: whether `codex` is installed,
 * whether the user's Codex is signed in, and a sign-in under way (Codex's own
 * device sign-in: open `url`, enter `code`). GET and DELETE (sign out)
 * /api/u/:userId/codex; POST …/codex/sign-in starts one.
 */
export interface CodexStatus { installed: boolean; signedIn: boolean; signIn?: { url: string; code: string } }
// --- Image files ---
/** GET /api/u/:userId/threads/:pool/:threadId/file?path=… → sniffed file bytes, no-store; thread folder only. */
/**
 * A skill in the user's library (DESIGN.md, "Skills"): the person's ("user") or the agent's ("lyrica"). The agent's always
 * waits for approval; `call` is the agent's save_skill call, whose card in `thread` shows its state. `project` is the
 * project chat the skill belongs to, or that a waiting draft came from; absent means universal. `projectTitle` is its
 * title, for the screens that show it.
 */
export interface SkillInfo {
  pool: Pool;
  name: string;
  state: "active" | "waiting";
  description: string;
  body: string;
  author: "user" | "lyrica";
  project?: string;
  projectTitle?: string;
  thread?: string;
  call?: string;
  at: string;
}
/**
 * GET /api/u/:userId/skills → Skills: the active and waiting skills. A declined draft isn't listed; `declined` holds
 * only the save_skill calls of declined drafts, so their cards can say Declined.
 */
export interface Skills { skills: SkillInfo[]; declined: string[] }
/** POST /api/u/:userId/skills: the person's own universal skill, active at once (400 with the reason when it doesn't fit) → SkillInfo. */
export interface SkillChange { name: string; description: string; body: string; pool?: Pool }
/** POST /api/u/:userId/skills/export → SkillsExport: the active skills of the pools the display shows, as one Markdown file. */
export interface SkillsExport { name: string; markdown: string; count: number }
/**
 * POST /api/u/:userId/skills/import/check → SkillsImportCheck: the project skills in the files whose project chat isn't in
 * the pool they would go to, for the warning before Import.
 */
export interface SkillsImportCheck { dropped: { name: string }[] }
/**
 * POST /api/u/:userId/skills/import → SkillsImportResult. Files as read in the browser (1 MiB in all), into `pool`,
 * or each skill's exported pool when left out (private when the file doesn't say). Each is the person's and active;
 * a project skill keeps its project chat when that project is in the chosen pool, and is skipped otherwise. Nothing is
 * replaced: the same name with other steps in that scope takes `name-2`.
 */
export interface SkillsImport { files: { name?: string; text: string }[]; pool?: Pool }
export interface SkillsImportResult { imported: { pool: Pool; name: string; project?: string }[]; duplicates: number; renamed: number; skipped: number }
/** POST /api/u/:userId/skills/:pool/:name/approve: `project` saves the draft for the project its thread was in, `universal`
 * for every thread. A draft from a project thread must name one; outside a project the scope is absent. → Skills. */
export interface SkillApprove { scope?: "project" | "universal" }
// POST /api/u/:userId/skills/:pool/:name/decline (404 when none waits) → Skills;
// DELETE /api/u/:userId/skills/:pool/:name removes every version of it in every scope → Skills.

/** Routine metadata only; notes stay in the thread. */
export interface RoutineInfo { id: number; pool: Pool; threadId: string; threadTitle: string; title?: string; description?: string; newThread: boolean; schedule: string; nextAt: string; paused: boolean }

/** GET history endpoints: newest first, filtered total before limit/offset. */
export interface HistoryPage<T> { entries: T[]; total: number }
/** GET …/memory/:pool/:id/history; detail has the current item and display-safe links. */
export interface MemoryHistory extends HistoryPage<MemoryRevision> { detail: MemoryDetail }

/** A download as the host reports it (host/API.md, "POST /host/v1/downloads"). */
export interface HostDownload {
  id: string;
  /** `upload`: a file sent from the user's computer, piece by piece (UploadInput). */
  source: Hub | "url" | "upload";
  repo: string | null;
  url: string | null;
  /** Where it goes in the host's models folder: `lyrica/<source>/<repo>/<file>`, `lyrica/url/<hostname>/<file>` or `lyrica/upload/<file>`. */
  path: string;
  size: number | null;
  received: number;
  /** `uploading`: an upload waiting for, or receiving, its next piece. */
  state: "queued" | "downloading" | "uploading" | "verifying" | "done" | "failed" | "cancelled";
  /** true: the checksum matched; false: none was given (always, for an upload); null until done. */
  verified: boolean | null;
  error: string | null;
  startedAt: string;
  /** The extra models folder it goes into, by name (HostStatus.modelsFolders); absent for the main folder. */
  folder?: string;
  /** An upload lyricad carries from another host, when a model is copied there (RecipeAction copy-to): that host's name. */
  copyFrom?: string;
  /** Why lyricad stopped carrying it; copying the model again carries on. */
  copyStopped?: string;
}


/** Finished downloads, newest first across manageable hosts. */
export interface DownloadHistory extends HistoryPage<{ endpointId: string; download: HostDownload }> {}
/**
 * GET …/threads/:pool/:id/usage: counted turns and subagents. Tokens are `input` (every request read, cached reads included)
 * plus `output`; totals folded before user step 17 count in `tokens` alone. `cacheHit` is the share (0 to 1) of input the
 * server read from its cache, over the kept call records that measured it; absent where none did.
 */
export interface ThreadUsage {
  tokens: number;
  input: number;
  output: number;
  gpuMs?: number;
  cacheHit?: number;
  models: { label: string; kind?: "local" | "cloud"; tokens: number; input: number; output: number; gpuMs?: number; cacheHit?: number }[];
  threads?: { threadId: string; tokens: number; input: number; output: number; gpuMs?: number; cacheHit?: number }[];
}

/** GET/PUT/DELETE /api/u/:userId/push; POST …/push/test → 204 or 502 { status, reason }. */
export interface PushInfo {
  host: string; path: string; set: boolean; token: boolean; link: boolean;
  lastFailure?: { at: string; status: number };
}
export type { PushSettings } from "@lyrica/core";
export type { ChangedFile, ChangeCommit, CheckResult, FileSides, RepositoryChanges } from "@lyrica/core";
import type { ChangedFile, CheckResult, FileSides, RepositoryChanges } from "@lyrica/core";

/** GET /api/u/:userId/events: text-free list invalidation; hello on every connection. */
export type UserEvent = { type: "hello" } | { type: "changed" };
