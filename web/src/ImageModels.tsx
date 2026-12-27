import SHARED_UI from "./shared.json";
import { ModelLabel, modelName } from "./ModelLabel.tsx";
import { CloudImageControls } from "./CloudImageControls.tsx";
// The Models area's Image models tab (docs/ux.md §6, "Image models, recipes and parts"): every image model, local and
// cloud, in a group per architecture, each group ending with the parts that fit it. A recipe's row opens to its copy on
// each host as a block of parts; a plain endpoint's model opens to its switches. Parts, every image model file by type;
// To review, the recipes the hosts proposed; and Download image model. Each host's library is GET
// …/hosts/:id/images, and every change a RecipeAction (POST …/hosts/:id/recipes/:recipeId), which on a shared host is
// for administrators. The pure parts are in src/images.ts.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { get, post, put, u, type DeleteCopy, type HostEngine, type HostStatus, type HostStarter, type Hub, type HubTokenInfo, type ModelsPage, type ModelUse, type OfferingInfo, type RecipeAction, type RecipeCopyPlan, type ServingSettings } from "./api.ts";
import { fileChoices, HUB_WORD, size } from "./downloads.ts";
import { foldersOf, freeFor, totalFree } from "./folders.ts";
import { FolderField, GatedNote, HostField, LinkFields, pickedFolder, linkName, linkProblem, PickedSize, RepoField, Size, startDownload, starterEngine, startUploads, started, tokenFor, UploadFields, uploadProblem, useDownloadHost, useLookup, useUnfinishedUploads, wayBack } from "./Downloads.tsx";
import { addEngine, EngineDialog, lackingEngine, NeedsEngine } from "./Engines.tsx";
import { Icon } from "./icons.tsx";
import {
  addableRoles, archWord, defaultsWords, deletePlan, fileName, missingOf, moreCloud, plainModels, precisionWord, recipeFiles, recipeRows, ROLE_WORD, roleWord, slotWord, starredFirst, withLora,
  type HostLibrary, type HostPart, type HostRecipe, type ImageRow, type RecipeCopy, type Role,
} from "./images.ts";
import { RowMenu } from "./Machines.tsx";
import { canEdit, DeletingDialog, Frame, hostOf, plural, UsedIn, type MCtx } from "./ModelsFrame.tsx";
import { agentName } from "./name.ts";
import { go, href } from "./route.ts";
import { ConfirmDialog, Dialog, DrawerClose, DrawerForm, ErrorText, useAction, useLoad, useLongPress, useSelection } from "./ui.tsx";
import { WorkflowImport } from "./Workflows.tsx";

type Endpoint = ModelsPage["endpoints"][number];
/** One host's library with its endpoint, or why it couldn't be read. */
interface Read { ep: Endpoint; lib: HostLibrary; error?: string }

const PAGE = 50;
const DOWNLOAD_ANOTHER = "\u0000download";

async function readLibrary(userId: string, ep: Endpoint): Promise<HostLibrary> {
  const l = await get<{ recipes: unknown[]; parts: Record<string, unknown[]> }>(u(userId, "hosts", ep.id, "images"));
  return { hostId: ep.id, host: ep.name, recipes: l.recipes as HostRecipe[], parts: Object.values(l.parts).flat() as HostPart[] };
}

/** Every host's image library, read together once the Models page has said which hosts there are; `only` narrows them. */
function useLibraries(ctx: MCtx, only?: (ep: Endpoint) => boolean) {
  const userId = ctx.user.id;
  const p = ctx.models.page;
  const hosts = (p?.endpoints ?? []).filter((ep) => ep.api === "host" && (!only || only(ep)));
  const key = hosts.map((ep) => `${ep.id}:${ep.name}`).join(" ");
  return useLoad(() => (!p ? new Promise<Read[]>(() => {}) : Promise.all(hosts.map(async (ep): Promise<Read> => {
    try { return { ep, lib: await readLibrary(userId, ep) }; }
    catch (e) { return { ep, lib: { hostId: ep.id, host: ep.name, recipes: [], parts: [] }, error: `${ep.name}: ${(e as Error).message}` }; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }))), [userId, key, !!p]);
}

/** The recipes the hosts proposed, by host and name. */
const proposalsOf = (libs: HostLibrary[]): RecipeCopy[] => libs.flatMap((l) => l.recipes.filter((r) => r.state === "proposed")
  .sort((a, b) => a.name.localeCompare(b.name)).map((recipe) => ({ hostId: l.hostId, host: l.host, recipe })));

type Does = "create" | "edit" | "upscale";
const ROLES: ["all" | Does | "translate", string][] = [["all", "All"], ["create", "Generate"], ["edit", "Edit"], ["upscale", "Upscale"], ["translate", "Translate"]];
const WHERE: ["all" | "local" | "cloud", string][] = [["all", "All"], ["local", "Local"], ["cloud", "Cloud"]];
/** A plain model's group: cloud models by themselves, since their architecture isn't known; a local one's under Other. */
const CLOUD = "\u0000cloud", OTHER = "\u0000other";
const groupWord = (a: string) => (a === CLOUD ? "Cloud" : a === OTHER ? "Other" : archWord(a));
/** A recipe's `does` as its facts line says it. */
const doesWord = (d: HostRecipe["does"][number]) => (d === "create" ? "generate" : d === "upscale_video" ? "upscale clips" : d === "edit_video" ? "edit clips" : d);
const plainDoes = (m: OfferingInfo, d: Does) => (d === "create" ? !!m.image : d === "edit" ? !!m.edit : !!m.upscale);

/** The architectures the hosts report, for the chips. */
const archesOf = (libs: HostLibrary[]) => [...new Set(libs.flatMap((l) => [...l.recipes.filter((r) => r.state !== "ignored").map((r) => r.arch), ...l.parts.flatMap((p) => (p.arch ? [p.arch] : []))]))]
  .sort((a, b) => archWord(a).localeCompare(archWord(b)));

/** What a copy block needs from its page. */
interface Lib {
  ctx: MCtx;
  busy: boolean;
  libOf: (hostId: string) => HostLibrary | undefined;
  editable: (hostId: string) => boolean;
  act: (c: RecipeCopy, a: RecipeAction) => void;
  onAddPart?: (c: RecipeCopy) => void;
  onDelete?: (c: RecipeCopy) => void;
  /** The other hosts this user manages that a model can be copied to, with their free space. */
  copyTargets?: (c: RecipeCopy) => CopyTarget[];
  onCopyTo?: (c: RecipeCopy) => void;
  onReset?: (c: RecipeCopy) => void;
}
const recipeOf = (L: Lib, hostId: string, id: string) => L.libOf(hostId)?.recipes.find((r) => r.id === id);
const nameOf = (L: Lib, hostId: string, id: string) => recipeOf(L, hostId, id)?.name;

const chip = (label: React.ReactNode, on: boolean, onClick: () => void) => <button type="button" className="chip" aria-pressed={on} onClick={onClick}>{label}</button>;

/** Any architecture, then one chip per architecture. */
function ArchChips({ arches, arch, setArch }: { arches: string[]; arch: string; setArch: (a: string) => void }) {
  if (!arches.length) return null;
  return (
    <div className="chip-row" role="group" aria-label="Architecture">
      {chip("Any architecture", !arch, () => setArch(""))}
      {arches.map((a) => <Fragment key={a}>{chip(archWord(a), arch === a, () => setArch(arch === a ? "" : a))}</Fragment>)}
    </div>
  );
}

type PartType = Role | "unused";
const TYPES: [PartType, string][] = [
  ["checkpoint", "Checkpoints"], ["diffusion", "Diffusion models"], ["text_encoder", "Text encoders"], ["vae", "VAEs"], ["lora", "LoRAs"], ["upscaler", "Upscalers"], ["unused", "Unused files"],
];

export function ImageModels({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const p = ctx.models.page;
  const libs = useLibraries(ctx);
  const [view, setView] = useState<"models" | "parts">("models");
  const [q, setQ] = useState("");
  const [arch, setArch] = useState("");
  const [does, setDoes] = useState<"all" | Does | "translate">("all");
  const [where, setWhere] = useState<"all" | "local" | "cloud">("all");
  const [type, setType] = useState<PartType>();
  const [open, setOpen] = useState<string>();
  const [scrollTo, setScrollTo] = useState<string>();
  const [adding, setAdding] = useState<RecipeCopy>();
  const [deleting, setDeleting] = useState<{ c: RecipeCopy; usedIn: ModelUse[]; working?: boolean }>();
  const [copying, setCopying] = useState<RecipeCopy>();
  const [resetting, setResetting] = useState<RecipeCopy>();
  const [toast, setToast] = useState("");
  // Which groups the user opened or closed, kept in this browser; a group not set is open while it holds a starred model.
  const [folds, setFolds] = useState<Record<string, boolean>>(() => readFolds(userId));
  const [run, busy, error] = useAction();
  const reads = useMemo(() => libs.data ?? [], [libs.data]);
  const all = useMemo(() => reads.map((r) => r.lib), [reads]);
  const rows = useMemo(() => recipeRows(all), [all]);
  const plain = useMemo(() => plainModels(p), [p]);
  const arches = useMemo(() => archesOf(all), [all]);
  const editable = useCallback((hostId: string) => { const ep = reads.find((r) => r.ep.id === hostId)?.ep; return !!ep && canEdit(ctx, ep); }, [reads, ctx]);
  /** A confirmed recipe's offering: what lists and stars name. */
  const offeringOf = (c: RecipeCopy): OfferingInfo | undefined => p?.endpoints.find((ep) => ep.id === c.hostId)?.models.find((m) => m.modelId === `recipe/${c.recipe.id}`);
  const { reload: reloadLibs } = libs, { reload: reloadModels } = ctx.models;
  const refresh = useCallback(() => { reloadLibs(); reloadModels(); }, [reloadLibs, reloadModels]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (!scrollTo) return;
    document.querySelector(`[data-entry="${CSS.escape(scrollTo)}"]`)?.scrollIntoView({ block: "nearest" });
    setScrollTo(undefined);
  }, [scrollTo]);

  const needle = q.trim().toLowerCase();
  // Recipes run on hosts, so they are local.
  const shownRows = rows.filter((r) => where !== "cloud" && (does === "all" || (does !== "translate" && r.copies.some((c) => c.recipe.does.includes(does))))
    && (!needle || `${r.name} ${r.copies.flatMap((c) => recipeFiles(c.recipe)).join(" ")}`.toLowerCase().includes(needle)));
  const shownPlain = plain.filter(({ ep, m }) => (where === "all" || ep.kind === where) && (does === "all" || (does !== "translate" && plainDoes(m, does)))
    && (!needle || `${modelName(m)} ${m.modelId}`.toLowerCase().includes(needle)));
  // A group per architecture, by name; then Other and Cloud.
  const byArch = new Map<string, { rows: ImageRow[]; plain: typeof plain }>();
  const into = (a: string) => byArch.get(a) ?? byArch.set(a, { rows: [], plain: [] }).get(a)!;
  for (const r of shownRows) into(r.copies[0]!.recipe.arch).rows.push(r);
  for (const x of shownPlain) into(x.ep.kind === "cloud" ? CLOUD : OTHER).plain.push(x);
  // Keyed endpoints' other models can be switched on from the Cloud group, so it shows while there are some.
  const more = moreCloud(p);
  if (more.length && where !== "local" && does === "all" && !needle) into(CLOUD);
  const rank = (a: string) => (a === CLOUD ? 2 : a === OTHER ? 1 : 0);
  const archGroups = [...byArch].sort(([a], [b]) => rank(a) - rank(b) || groupWord(a).localeCompare(groupWord(b)));
  const filtering = !!needle || where !== "all" || does !== "all";
  /** Opens a row from a link elsewhere on the tab, clearing the filters if they hide it. */
  const reveal = (key: string) => {
    setView("models");
    if (!shownRows.some((r) => r.key === key)) { setQ(""); setDoes("all"); setWhere("all"); }
    setOpen(key);
    setScrollTo(key);
  };
  /** A recipe row's offerings, one per confirmed copy: what its star stars. */
  const idsOf = (r: ImageRow) => r.copies.map((c) => offeringOf(c)?.id).filter((id): id is string => !!id);
  const rowStarred = (r: ImageRow) => r.copies.some((c) => offeringOf(c)?.starred);
  /** Stars or unstars every copy, as Text models does. */
  const star = (ids: string[], on: boolean) => void run(async () => {
    await Promise.all(ids.map((id) => put(u(userId, "offerings", id, "star"), { starred: on })));
    reloadModels();
  });
  const L: Lib = {
    ctx, busy, editable,
    libOf: (hostId) => all.find((l) => l.hostId === hostId),
    act: (c, a) => void run(async () => { await post(u(userId, "hosts", c.hostId, "recipes", c.recipe.id), a); refresh(); }),
    onAddPart: setAdding,
    copyTargets: (c) => reads.filter((r) => r.ep.id !== c.hostId && !r.error && canEdit(ctx, r.ep))
      .map((r) => ({ id: r.ep.id, name: r.ep.name, free: freeOn(p, r.ep.id), status: statusOn(p, r.ep.id) })),
    onCopyTo: setCopying,
    onReset: setResetting,
    // The first call only says where the model is used, for the dialog; Delete deletes.
    onDelete: (c) => void run(async () => {
      const o = offeringOf(c);
      setDeleting({ c, usedIn: o ? (await post<DeleteCopy>(u(userId, "offerings", o.id, "delete-copy"), {})).usedIn : [] });
    }),
  };
  // The dialog stays, showing the work, until the host answers.
  const remove = () => {
    const { c } = deleting!;
    const plan = deletePlan(c.recipe, L.libOf(c.hostId)?.parts ?? [], (id) => recipeOf(L, c.hostId, id));
    setDeleting({ ...deleting!, working: true });
    void run(async () => {
      try {
        const done = await post<{ kept?: { file: string; reason: string }[] }>(u(userId, "hosts", c.hostId, "recipes", c.recipe.id), { do: "delete" });
        // A file the dialog said would go but the host kept (in use, or refused).
        const kept = (done?.kept ?? []).filter((k) => plan.goes.some((g) => g.file === k.file));
        if (kept.length) setToast(kept.map((k) => `${fileName(k.file)} was kept. ${k.reason}`).join(" "));
      } finally {
        setDeleting(undefined);
        ctx.models.reload();
        reloadLibs();
      }
    });
  };
  const copyTo = (c: RecipeCopy, to: CopyTarget, folder?: string) => {
    setCopying(undefined);
    void run(async () => {
      await post(u(userId, "hosts", c.hostId, "recipes", c.recipe.id), { do: "copy-to", host: to.id, ...(folder ? { folder } : {}) });
      setToast(`Copying ${c.recipe.name} to ${to.name}. Progress in Downloads.`);
      refresh();
    });
  };
  const addPart = (c: RecipeCopy, a: { role: Role; file: string; slot: string | null; strength: number; asNew: boolean }) => {
    setAdding(undefined);
    const path = (id: string) => u(userId, "hosts", c.hostId, "recipes", id);
    void run(async () => {
      if (a.role !== "lora") await post(path(c.recipe.id), { do: "change", change: { op: "addPart", role: a.role, file: a.file, ...(a.slot ? { slot: a.slot } : {}) } });
      else {
        // A LoRA changes what the model draws, so by default it goes into a copy: a model of its own, linked to this one.
        const target = a.asNew ? await post<HostRecipe>(path(c.recipe.id), { do: "copy", name: withLora(c.recipe.name, a.file) }) : c.recipe;
        await post(path(target.id), { do: "change", change: { op: "addLora", file: a.file, strength: a.strength } });
        if (a.asNew) { setOpen(target.name.trim().toLowerCase()); setScrollTo(target.name.trim().toLowerCase()); }
      }
      refresh();
    });
  };

  // Every host this user manages reads its models folder again; what they propose shows in To review.
  const scanAll = () => void run(async () => {
    const done = await Promise.allSettled(reads.filter((r) => canEdit(ctx, r.ep)).map((r) => post(u(userId, "hosts", r.ep.id, "manage"), { method: "POST", path: "/host/v1/scan" })));
    // One host that is off doesn't hide what the others found.
    refresh();
    const failed = done.find((d) => d.status === "rejected");
    if (failed) throw failed.reason;
  });

  // The header's facts, over every host.
  const partCount = all.reduce((n, l) => n + l.parts.length, 0);
  const toReview = proposalsOf(reads.filter((r) => canEdit(ctx, r.ep)).map((r) => r.lib)).length;
  const facts = libs.data && <>
    {plural(rows.length + plain.length, "model (recipe)", "models (recipes)")} · {plural(partCount, "part", "parts")} on {plural(reads.filter((r) => !r.error).length, "host", "hosts")}
    {toReview > 0 && <> · <a className="nowrap" href={href({ page: "models", userId, tab: "images", add: "review" })}><span className="num">{toReview}</span> to review</a></>}
  </>;
  const counts = new Map(TYPES.map(([t]) => [t, all.reduce((n, l) => n + l.parts.filter((x) => (t === "unused" ? !x.usedBy.length : x.role === t)).length, 0)]));
  const types = TYPES.filter(([t]) => t !== "upscaler" || counts.get(t));
  const t = type ?? types.find(([x]) => counts.get(x))?.[0] ?? "checkpoint";
  return (
    <Frame ctx={ctx} tab="images" title="Image models" facts={facts}
      actions={<>
        {view === "models" && (
          <div className="seg" role="group" aria-label="Role">
            {ROLES.map(([x, label]) => <button key={x} type="button" aria-pressed={does === x} onClick={() => setDoes(x)}>{label}</button>)}
          </div>
        )}
        <button type="button" disabled={busy || !libs.data} title="Reads each host's models folder again." onClick={scanAll}>Scan</button>
        <button type="button" className="primary" onClick={() => go({ page: "models", userId, tab: "images", add: "image" })}>Download model</button>
      </>}>
      <ErrorText error={ctx.models.error || libs.error || error} />
      {reads.map((r) => r.error && <ErrorText key={r.ep.id} error={r.error} />)}
      {libs.data && <>
        <div className="lib-filters">
          <div className="img-filters">
            <div className="seg" role="group" aria-label="Show">
              <button type="button" aria-pressed={view === "models"} onClick={() => setView("models")}>Models</button>
              <button type="button" aria-pressed={view === "parts"} onClick={() => setView("parts")}>Parts</button>
            </div>
            <input type="search" aria-label="Search image models" placeholder="Search by name or file" value={q} onChange={(e) => setQ(e.target.value)} />
            {view === "models" && (
              <div className="seg" role="group" aria-label="Where">
                {WHERE.map(([x, label]) => <button key={x} type="button" aria-pressed={where === x} onClick={() => setWhere(x)}>{label}</button>)}
              </div>
            )}
          </div>
          {view === "parts" && <>
            <ArchChips arches={arches} arch={arch} setArch={setArch} />
            <div className="chip-row" role="group" aria-label="Type">
              {types.map(([x, label]) => <Fragment key={x}>{chip(<>{label} <span className="num">{counts.get(x)}</span></>, t === x, () => setType(x))}</Fragment>)}
            </div>
          </>}
        </div>
        {view === "models" ? (
          <div className="arch-groups">
            {archGroups.map(([a, g], i) => {
              const nStarred = g.rows.filter(rowStarred).length + g.plain.filter(({ m }) => m.starred).length;
              // A search or filter opens every group with matches, and a row opened from a link elsewhere opens its group.
              const isOpen = filtering || g.rows.some((r) => r.key === open) || g.plain.some(({ m }) => m.id === open) || (folds[a] ?? nStarred > 0);
              const doesIn = [...new Set(g.rows.flatMap((r) => r.copies.flatMap((c) => c.recipe.does.map(doesWord))))].join(" · ");
              const toggle = () => { const next = { ...folds, [a]: !isOpen }; setFolds(next); saveFolds(userId, next); };
              return (
              <section key={a} className="arch-group" aria-labelledby={`arch-${i}`}>
                <h3 className="arch-head">
                  <button type="button" aria-expanded={isOpen} onClick={toggle}>
                    <Icon name="right" />
                    <span className="arch-name"><span id={`arch-${i}`}>{groupWord(a)}</span>{doesIn && <span className="cap">{doesIn}</span>}</span>
                    <span className="cap">{plural(g.rows.length + g.plain.length, "model", "models")}{nStarred > 0 && <> · <span className="num">{nStarred}</span> starred</>}</span>
                  </button>
                </h3>
                {isOpen && <>
                <ul className="list library" aria-label={`${groupWord(a)} models`}>
                  {starredFirst([
                    ...g.rows.map((r) => ({ starred: rowStarred(r), el: (
                      <RecipeRow key={r.key} L={L} row={r} open={open === r.key} reveal={reveal}
                        starred={rowStarred(r)} onStar={idsOf(r).length ? () => star(idsOf(r), !rowStarred(r)) : undefined}
                        onToggle={() => setOpen(open === r.key ? undefined : r.key)} />
                    ) })),
                    ...g.plain.map(({ ep, m }) => ({ starred: !!m.starred, el: (
                      <PlainRow ctx={ctx} key={m.id} ep={ep} m={m} busy={busy} onStar={() => star([m.id], !m.starred)}
                        open={open === m.id} onToggle={() => setOpen(open === m.id ? undefined : m.id)} />
                    ) })),
                  ], (x) => x.starred).map((x) => x.el)}
                </ul>
                {a !== CLOUD && a !== OTHER && <ArchParts arch={a} libs={all} />}
                {a === CLOUD && more.length > 0 && <MoreCloud ctx={ctx} models={more} />}
                </>}
              </section>
              );
            })}
            {!archGroups.length && (does !== "translate" || where === "cloud" || (!!needle && !"headless koharu translation".includes(needle))) && <p className="empty">{rows.length + plain.length ? "No image models match." : "No image models yet."}</p>}
            {(does === "all" || does === "translate") && where !== "cloud" && (!needle || "headless koharu translation".includes(needle)) && <Translation ctx={ctx} hosts={reads.map((r) => r.ep)} filtered={does === "translate"} />}
          </div>
        ) : (
          <Parts libs={all} type={t} arch={arch} needle={needle} reviewHref={href({ page: "models", userId, tab: "images", add: "review" })} reveal={reveal} />
        )}
      </>}
      {adding && <AddPart L={L} c={adding} onAdd={(a) => addPart(adding, a)} onCancel={() => setAdding(undefined)} />}
      {copying && <CopyToHost L={L} c={copying} targets={L.copyTargets!(copying)} onCopy={(to, folder) => copyTo(copying, to, folder)} onCancel={() => setCopying(undefined)} />}
      {resetting && <ConfirmDialog title={`Reset ${resetting.recipe.name} to its starter's settings?`}
        sentence={`Its steps, CFG, sampler, size and other settings on ${resetting.host} go back to the starter's. Its files and LoRAs stay as they are.`}
        confirm="Reset" onCancel={() => setResetting(undefined)}
        onConfirm={() => { const c = resetting; setResetting(undefined); L.act(c, { do: "change", change: { op: "starterDefaults" } }); }} />}
      {deleting && <DeleteRecipe L={L} c={deleting.c} usedIn={deleting.usedIn} working={!!deleting.working} onConfirm={remove} onCancel={() => setDeleting(undefined)} />}
      {toast && (
        <div className="toast" role="status">
          <span>{toast}</span>
          <button type="button" className="icon sm" aria-label="Dismiss" onClick={() => setToast("")}><Icon name="close" /></button>
        </div>
      )}
    </Frame>
  );
}

/** The star at a row's left, as on Text models; none to press before the recipe has a model (it is still to confirm). */
function StarButton({ name, starred, busy, onStar }: { name: string; starred: boolean; busy: boolean; onStar?: () => void }) {
  return (
    <button type="button" className="icon sm star" aria-pressed={starred} aria-label={`${starred ? "Unstar" : "Star"} ${name}`} disabled={busy || !onStar} onClick={onStar}>
      <Icon name="star" />
    </button>
  );
}

/** One recipe name: its star, its facts, opening to its copy on each host and what it was copied from. */
function RecipeRow({ L, row, open, reveal, starred, onStar, onToggle }: {
  L: Lib; row: ImageRow; open: boolean; reveal: (key: string) => void;
  starred: boolean; onStar?: () => void; onToggle: () => void;
}) {
  const base = row.copies.map((c) => c.recipe.base && nameOf(L, c.hostId, c.recipe.base)).find(Boolean);
  const tiers = new Set(row.copies.filter((c) => c.recipe.does.includes("create")).map((c) => c.recipe.useFor));
  const facts = [
    archWord(row.copies[0]!.recipe.arch),
    ...new Set(row.copies.flatMap((c) => c.recipe.does.map(doesWord))),
    tiers.size === 0 ? null : tiers.size === 1 && !tiers.has("both") ? [...tiers][0] : "fast and quality",
    plural(row.copies.length, "copy", "copies"),
    base ? `built on ${base}` : null,
    [...new Set(row.copies.map((c) => c.host))].join(", "),
  ].filter(Boolean);
  return (
    <li className={`lrow img-row${open ? " open" : ""}`} data-entry={row.key}>
      <StarButton name={row.name} starred={starred} busy={L.busy} onStar={onStar} />
      <button type="button" className="lrow-main" aria-expanded={open} onClick={onToggle}>
        <span className="name">{row.name}{row.pill && <span className="pill warn">{row.pill}</span>}</span>
        <span className="meta">{facts.map((x, i) => <Fragment key={i}>{i > 0 && " · "}{x}</Fragment>)}</span>
        <Icon name="right" className="lchev" />
      </button>
      {open && (
        <div className="ldetail">
          {base && (
            <p className="meta">
              Built on <button type="button" className="link" onClick={() => reveal(base.trim().toLowerCase())}>{base}</button> with a LoRA.
            </p>
          )}
          {row.copies.map((c) => <CopyBlock key={c.hostId} L={L} c={c} />)}
        </div>
      )}
    </li>
  );
}

const PLAN_NOTE = "Runs through Codex (Settings → Codex), within the ChatGPT plan's limits. Masked edits go to the next model in the list.";

/** An image model on a plain endpoint or a plan: its star, and no parts, so its switches. */
function PlainRow({ ctx, ep, m, busy, onStar, open, onToggle }: { ctx: MCtx; ep: Endpoint; m: OfferingInfo; busy: boolean; onStar: () => void; open: boolean; onToggle: () => void }) {
  const plan = ep.api === "chatgpt";
  return (
    <li className={`lrow img-row${open ? " open" : ""}`} data-entry={m.id}>
      <StarButton name={modelName(m)} starred={!!m.starred} busy={busy} onStar={onStar} />
      <button type="button" className="lrow-main" aria-expanded={open} onClick={onToggle}>
        <span className="name">
          <ModelLabel model={modelName(m)} endpoint={ep.name} />
          <span className={`kind ${ep.kind}`} title={plan ? PLAN_NOTE : undefined}>{ep.kind}</span>
          {plan && <span className="sr-only"> {PLAN_NOTE}</span>}
        </span>
        <span className="meta">{[plan ? "ChatGPT plan" : "", m.image ? "generate" : "", m.edit ? (plan ? "edit without masks" : "edit") : "", m.upscale ? "upscale" : ""].filter(Boolean).join(" · ")}</span>
        <Icon name="right" className="lchev" />
      </button>
      {open && (
        <div className="ldetail">
          {ep.kind === "cloud" ? <CloudImageControls ctx={ctx} ep={ep} m={m} /> : <p className="meta">Runs on {ep.name}.</p>}
        </div>
      )}
    </li>
  );
}

/** The Cloud group's last line: the keyed endpoints' other models, collapsed, each with Generate and Edit. */
function MoreCloud({ ctx, models }: { ctx: MCtx; models: { ep: Endpoint; m: OfferingInfo }[] }) {
  return (
    <details className="arch-parts">
      <summary>Other cloud models · <span className="num">{models.length}</span></summary>
      <ul className="arch-partlist more-cloud">
        {models.map(({ ep, m }) => (
          <li key={m.id} data-entry={m.id}>
            <ModelLabel model={modelName(m)} endpoint={ep.name} />
            <CloudImageControls ctx={ctx} ep={ep} m={m} />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Which Image models groups the user opened (true) or closed (false), per user, in this browser only. */
const foldsKey = (userId: string) => `lyrica.imageGroups.${userId}`;
function readFolds(userId: string): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(foldsKey(userId)) ?? "{}") as unknown;
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, b]) => typeof b === "boolean")) as Record<string, boolean> : {};
  } catch { return {}; }
}
function saveFolds(userId: string, folds: Record<string, boolean>) { try { localStorage.setItem(foldsKey(userId), JSON.stringify(folds)); } catch { /* not kept */ } }

/** The parts that fit an architecture, on every host, collapsed under its models: one line per file. */
function ArchParts({ arch, libs }: { arch: string; libs: HostLibrary[] }) {
  const seen = new Map<string, HostPart>();
  for (const l of libs) for (const x of l.parts) if (x.arch === arch && x.role !== "checkpoint" && x.role !== "diffusion") seen.set(`${x.role} ${fileName(x.file)}`, x);
  const list = [...seen.values()].sort((a, b) => ROLE_WORD[a.role].localeCompare(ROLE_WORD[b.role]) || fileName(a.file).localeCompare(fileName(b.file)));
  if (!list.length) return null;
  return (
    <details className="arch-parts">
      <summary>Parts for {archWord(arch)} · <span className="num">{list.length}</span></summary>
      <ul className="arch-partlist">
        {list.map((x) => <li key={`${x.role} ${x.file}`}><span className="role">{ROLE_WORD[x.role]}</span><code className="raw">{fileName(x.file)}</code></li>)}
      </ul>
    </details>
  );
}

/**
 * A recipe on one host: its template and defaults, a row per part with Change or Remove at its right, then a foot with
 * Use for and Steps at its left and Add part, Edit workflow and Delete model… at its right; a proposal has Use this
 * recipe or Download the missing parts, and Ignore, instead.
 * `details` leaves the actions out.
 */
/**
 * A number saved to the host when it changes: typed, clamped to min to max when left (rounded with a whole `step`),
 * the max shown. A recipe's default steps (1 to 150), or a LoRA's strength (-4 to 4).
 */
function NumberField({ label, value, min, max, step, disabled, onSave, name, unit, title }: {
  label: string; value: number; min: number; max: number; step: number; disabled: boolean; onSave: (n: number) => void;
  /** The input's own name, where several fields share a label (each LoRA's Strength). */
  name?: string; unit?: string; title?: string;
}) {
  const [text, setText] = useState(String(value));
  // Whether the person is typing: a value read back after a save (the recipe refreshes once the host answers)
  // shows only while they aren't, so it never overwrites what they type. A refused save leaves `value` as it was,
  // so leaving the field again sends the number again.
  const typing = useRef(false);
  useEffect(() => { if (!typing.current) setText(String(value)); }, [value]);
  const leave = () => {
    typing.current = false;
    const n = Number(text);
    if (!text.trim() || !Number.isFinite(n)) { setText(String(value)); return; }
    const v = Math.min(max, Math.max(min, Number.isInteger(step) ? Math.round(n) : Math.round(n * 100) / 100));
    setText(String(v));
    if (v !== value) onSave(v);
  };
  return (
    <label className="field steps" title={title}><span>{label}</span>
      <span className="steps-in">
        <input type="number" min={min} max={max} step={step} value={text} disabled={disabled} aria-label={name}
          onChange={(e) => { typing.current = true; setText(e.target.value); }} onBlur={leave} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); leave(); } }} />
        <span className="muted">of <span className="num">{max}</span>{unit && ` ${unit}`}</span>
      </span>
    </label>
  );
}

/** A LoRA's strength runs from -4 to this, as the host takes (host/API.md, "Recipes"). */
const LORA_MAX = 4;

/** The engine a host lacks for one of its image models, beside the model. */
function Lacking({ ctx, hostId, host, modelId, manages }: { ctx: MCtx; hostId: string; host: string; modelId: string; manages: boolean }) {
  const found = ctx.models.page && hostOf(ctx.models.page, hostId);
  const status = found && "status" in found ? found.status : undefined;
  const engine = lackingEngine(status, modelId);
  return engine ? <NeedsEngine ctx={ctx} endpointId={hostId} host={host} status={status!} engine={engine} manages={manages} /> : null;
}

function NegativePrompt({ setting, editable, busy, save }: {
  setting: NonNullable<HostRecipe["negativePrompt"]>; editable: boolean; busy: boolean; save: (value: string) => void;
}) {
  const { value, source } = setting;
  const [draft, setDraft] = useState(value);
  const words = SHARED_UI.negativePrompt;
  return <details className="recipe-negative">
    <summary>{words.label} <span className="muted">{value ? words[source] : words.none}</span></summary>
    {editable ? <>
      <textarea aria-label={words.label} rows={3} maxLength={4096} placeholder={words.none} value={draft} disabled={busy}
        onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          setDraft(value);
          const section = e.currentTarget.closest("details")!;
          section.open = false;
          section.querySelector("summary")?.focus();
        }} />
      <div className="actions">
        {draft && <button type="button" className="sm" disabled={busy} onClick={() => setDraft("")}>Clear</button>}
        {draft !== value && <>
          <button type="button" className="sm" disabled={busy} onClick={() => setDraft(value)}>Cancel</button>
          <button type="button" className="sm primary" disabled={busy} onClick={() => save(draft)}>Save</button>
        </>}
      </div>
    </> : <p>{value || words.none}</p>}
  </details>;
}

function CopyBlock({ L, c, details }: { L: Lib; c: RecipeCopy; details?: boolean }) {
  const r = c.recipe;
  const [changing, setChanging] = useState<number>();
  const editable = !details && L.editable(c.hostId);
  const proposed = r.state === "proposed";
  const miss = missingOf(r);
  const parts = L.libOf(c.hostId)?.parts ?? [];
  const partOf = (file: string) => parts.find((x) => x.file === file);
  const main = r.parts[0];
  const mainPart = main?.file ? partOf(main.file) : undefined;
  const change = (op: Record<string, unknown>) => L.act(c, { do: "change", change: op });
  const facts = (file: string, instead?: Role) => {
    const x = partOf(file);
    // Named by the recipe but not here: downloading, being copied from another host, or to be put there.
    if (!x) return "Not on this host yet";
    const others = (x?.usedBy ?? []).filter((id) => id !== r.id).map((id) => nameOf(L, c.hostId, id)).filter(Boolean);
    return [
      precisionWord(x?.precision ?? null), x ? (x.downloaded ? `downloaded by ${agentName()}` : "shared folder") : "",
      others.length ? `also used by ${others.join(", ")}` : "", instead ? `used instead of the checkpoint's own ${roleWord(instead)}` : "",
    ].filter(Boolean).join(" · ");
  };
  const actions = !editable || !proposed ? null : <>
    {miss.count
      ? <button type="button" className="sm primary" disabled={L.busy || !miss.known} onClick={() => L.act(c, { do: "download-parts" })}><span>Download the missing parts (<Size text={size(miss.bytes)} />)</span></button>
      : <button type="button" className="sm primary" disabled={L.busy} onClick={() => L.act(c, { do: "confirm" })}>Use this recipe</button>}
    <button type="button" className="sm" disabled={L.busy} onClick={() => L.act(c, { do: "ignore" })}>Ignore</button>
  </>;
  const useFor = !details && r.does.includes("create") && (
    <div className="field">
      <span>Use for</span>
      <div className="seg" role="group" aria-label="Use for">
        {(["fast", "quality", "both"] as const).map((t) => <button key={t} type="button" aria-pressed={r.useFor === t}
          disabled={!editable || L.busy} onClick={() => { if (t !== r.useFor) change({ op: "useFor", useFor: t }); }}>
          {t === "fast" ? "Fast" : t === "quality" ? "Quality" : "Both"}
        </button>)}
      </div>
    </div>
  );
  const steps = !details && !proposed && typeof r.defaults.steps === "number" && !r.unbound?.includes("steps") && (
    <NumberField key={r.id} label="Steps" value={r.defaults.steps} min={1} max={150} step={1} disabled={!editable || L.busy} onSave={(n) => change({ op: "defaults", defaults: { steps: n } })} />
  );
  const cfg = !details && !proposed && typeof r.defaults.cfg === "number" && !r.unbound?.includes("cfg") && (
    <NumberField key={`${r.id}-cfg`} label="CFG" value={r.defaults.cfg} min={0} max={30} step={0.1} disabled={!editable || L.busy} onSave={(n) => change({ op: "defaults", defaults: { cfg: n } })} />
  );
  const editLimit = !details && !proposed && r.does.includes("edit") && typeof r.editMegapixels === "number" && (
    <NumberField key={`${r.id}-edit`} label="Edit resolution limit" unit="MP" title="Lower values speed up edits without a mask. Higher values keep more detail."
      value={r.editMegapixels} min={1} max={4} step={1} disabled={!editable || L.busy} onSave={(n) => change({ op: "defaults", defaults: { editMegapixels: n } })} />
  );
  const settings = useFor || steps || cfg || editLimit;
  const where = mainPart?.downloaded ? `${agentName()}'s downloads` : "the shared folder";
  return (
    <section className="copyblock" aria-label={`${r.name} on ${c.host}`} data-recipe={r.id}>
      <div className="copyhead">
        <b>{c.host}</b>
        {!proposed && !details && <Lacking ctx={L.ctx} hostId={c.hostId} host={c.host} modelId={`recipe:${r.id}`} manages={editable} />}
        <span className="cap">{[r.custom ? (r.workflowBase ? `template ${r.workflowBase} · edited` : "custom workflow") : `template ${r.template}`, defaultsWords(r.defaults, r.unbound)].filter(Boolean).join(" · ")}</span>
        {actions && <div className="actions">{actions}</div>}
      </div>
      {proposed && !details && (
        <p className="meta copy-note">{miss.count
          ? `Found the ${roleWord(main?.role ?? "diffusion")} in ${where}. Needs these parts before it can run.`
          : `Files found in ${where} and matched. Nothing runs until confirmed.`}</p>
      )}
      <ul className="partrows" aria-label={`Parts of ${r.name}`}>
        {r.parts.map((x, i) => x.file ? (
          <PartRow key={i} role={x.role} small={x.slot ? slotWord(x.slot) : undefined} file={x.file} cap={facts(x.file, x.added ? x.role : undefined)} bytes={partOf(x.file)?.size}>
            {editable && (x.role === "text_encoder" || x.role === "vae") && (changing === i ? (
              <select autoFocus aria-label={`Choose the ${roleWord(x.role)}`} value={x.file} onBlur={() => setChanging(undefined)}
                onChange={(e) => {
                  const v = e.target.value;
                  setChanging(undefined);
                  if (v === DOWNLOAD_ANOTHER) go({ page: "models", userId: L.ctx.user.id, tab: "images", add: "image" });
                  else if (v !== x.file) change({ op: "swap", role: x.role, slot: x.slot, file: v });
                }}>
                {[...new Set([x.file, ...parts.filter((o) => o.role === x.role && o.slot === x.slot && o.arch === r.arch).map((o) => o.file)])].map((f) => {
                  const o = partOf(f);
                  return <option key={f} value={f}>{fileName(f)}{o?.precision ? ` · ${precisionWord(o.precision)}` : ""}{o && !o.downloaded ? " · shared folder" : ""}</option>;
                })}
                <option value={DOWNLOAD_ANOTHER}>Download another…</option>
              </select>
            ) : (
              <button type="button" className="link" aria-label={`Change the ${roleWord(x.role)}`} disabled={L.busy} onClick={() => setChanging(i)}>Change</button>
            ))}
            {editable && x.added && (
              <button type="button" className="link" aria-label={`Remove the ${roleWord(x.role)}`} disabled={L.busy} onClick={() => change({ op: "removePart", role: x.role, slot: x.slot })}>Remove</button>
            )}
          </PartRow>
        ) : (
          <PartRow key={i} missing role={x.role} small={x.slot ? slotWord(x.slot) : undefined} file={x.missing?.path} cap="Missing on this host" bytes={x.missing?.size} />
        ))}
        {r.loras.map((l) => (
          <PartRow key={l.file} role="lora" field={editable} small={editable ? undefined : `strength ${l.strength}`} file={l.file} cap={facts(l.file)} bytes={partOf(l.file)?.size}>
            {editable && <NumberField key={l.file} label="Strength" name={`Strength of ${fileName(l.file)}`} value={l.strength} min={-LORA_MAX} max={LORA_MAX} step={0.05}
              disabled={L.busy} onSave={(n) => change({ op: "setLora", file: l.file, strength: n })} />}
            {editable && <button type="button" className="link" aria-label={`Remove the LoRA ${fileName(l.file)}`} disabled={L.busy} onClick={() => change({ op: "removeLora", file: l.file })}>Remove</button>}
          </PartRow>
        ))}
      </ul>
      {r.negativePrompt && <NegativePrompt key={r.id + r.negativePrompt.value} setting={r.negativePrompt}
        editable={editable && !proposed} busy={L.busy} save={negativePrompt => change({ op: "defaults", defaults: { negativePrompt } })} />}
      {!details && (editable && !proposed || settings) && (
        <div className="copyfoot">
          {settings && <div className="copyfoot-settings">{useFor}{steps}{cfg}{editLimit}</div>}
          {editable && !proposed && (
            <div className="copyfoot-actions">
              <button type="button" className="sm" disabled={L.busy} onClick={() => L.onAddPart?.(c)}>Add part</button>
              {(r.custom || r.does.some((d) => d === "create" || d === "edit" || d === "video" || d === "animate")) && (
                <a className="sm" href={href({ page: "models", userId: L.ctx.user.id, tab: "images", add: "workflow", host: c.hostId, recipe: r.id })}>Edit workflow</a>
              )}
              {!!L.copyTargets?.(c).length && <button type="button" className="sm" disabled={L.busy} onClick={() => L.onCopyTo?.(c)}>Copy to host…</button>}
              {r.starter && <button type="button" className="sm" disabled={L.busy} onClick={() => L.onReset?.(c)}>Reset to starter settings…</button>}
              {mainPart && <button type="button" className="sm danger" disabled={L.busy} onClick={() => L.onDelete?.(c)}>Delete model…</button>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** `field`: its actions hold a field (a LoRA's Strength), which on a phone takes a line of its own. */
function PartRow({ role, small, file, cap, bytes, missing, field, children }: {
  role: Role; small?: string; file?: string; cap: string; bytes?: number; missing?: boolean; field?: boolean; children?: React.ReactNode;
}) {
  return (
    <li className={`partrow${missing ? " missing" : ""}${field ? " with-field" : ""}`}>
      <span className="role">{ROLE_WORD[role]}{small && <small>{small}</small>}</span>
      <span className="pfile">{file && <code className="raw">{file}</code>}{cap && <span className={missing ? "cap warn-text" : "cap"}>{cap}</span>}</span>
      <span className="size">{bytes ? <Size text={size(bytes)} /> : null}</span>
      <span className="actions">{children}</span>
    </li>
  );
}

/** Parts: every image model file on the hosts, of one type, with the recipes that use it. */
function Parts({ libs, type, arch, needle, reviewHref, reveal }: {
  libs: HostLibrary[]; type: PartType; arch: string; needle: string; reviewHref: string; reveal: (key: string) => void;
}) {
  const list = libs.flatMap((l) => l.parts.map((part) => ({ l, part })))
    .filter(({ part }) => (type === "unused" ? !part.usedBy.length : part.role === type) && (!arch || part.arch === arch) && (!needle || part.file.toLowerCase().includes(needle)))
    .sort((a, b) => a.l.host.localeCompare(b.l.host) || fileName(a.part.file).localeCompare(fileName(b.part.file)));
  return (
    <ul className="list parts" aria-label="Parts">
      {list.map(({ l, part }) => {
        const users = part.usedBy.flatMap((id) => l.recipes.filter((r) => r.id === id));
        return (
          <li key={`${l.hostId} ${part.file}`} className="prow">
            <span className="mono pname">{fileName(part.file)}</span>
            <span className="meta">
              {[l.host, type === "unused" ? ROLE_WORD[part.role] : "", part.arch ? archWord(part.arch) : "", precisionWord(part.precision)].filter(Boolean).join(" · ")}
              {" · "}<Size text={size(part.size)} />{" · "}{part.downloaded ? `downloaded by ${agentName()}` : "shared folder"}
            </span>
            <span className="cap">{users.length ? <>Used by {users.map((r, i) => (
              <Fragment key={r.id}>{i > 0 && ", "}{r.state === "confirmed"
                ? <button type="button" className="link" onClick={() => reveal(r.name.trim().toLowerCase())}>{r.name}</button>
                : r.state === "proposed" ? <><a href={reviewHref}>{r.name}</a> (to confirm)</> : `${r.name} (ignored)`}</Fragment>
            ))}</> : "Not used by any recipe"}</span>
          </li>
        );
      })}
      {!list.length && <li className="empty">Nothing here.</li>}
    </ul>
  );
}

/**
 * Add part, a side drawer: a LoRA (with its strength, into a new model by default), or a VAE or text encoder for a
 * checkpoint, from the files on its host that fit its architecture.
 */
function AddPart({ L, c, onAdd, onCancel }: {
  L: Lib; c: RecipeCopy; onAdd: (a: { role: Role; file: string; slot: string | null; strength: number; asNew: boolean }) => void; onCancel: () => void;
}) {
  const r = c.recipe;
  const roles = addableRoles(r);
  const [role, setRole] = useState<Role>(roles[0]!);
  const [file, setFile] = useState<string>();
  const [strength, setStrength] = useState("1");
  const [asNew, setAsNew] = useState(true);
  const ref = useRef<HTMLElement>(null);
  // Focus moves in once, when the drawer opens; Escape closes it.
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    ref.current?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && cancel.current();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  const used = new Set([...r.parts.map((x) => x.file), ...r.loras.map((l) => l.file)]);
  // A LoRA the host says this recipe takes (Wan 2.1 LoRAs fit Wan 2.2 14B); else a file of its architecture.
  const takes = role === "lora" ? new Set(r.takesLoras) : null;
  const files = (L.libOf(c.hostId)?.parts ?? []).filter((x) => x.role === role && (takes ? takes.has(x.file) : x.arch === r.arch) && !used.has(x.file));
  const chosen = files.find((x) => x.file === file) ?? files[0];
  const lora = role === "lora";
  // The field clamps to -4 to 4 when it is left, as the host takes.
  const clamp = (t: string) => { const n = Number(t); return Number.isFinite(n) && t.trim() ? Math.min(LORA_MAX, Math.max(-LORA_MAX, n)) : 1; };
  const usedBy = (x: HostPart) => {
    const names = x.usedBy.map((id) => nameOf(L, c.hostId, id)).filter(Boolean);
    return names.length ? `Used by ${names.join(", ")}` : "Not used by any model";
  };
  return (<>
    <aside ref={ref} tabIndex={-1} className="drawer add-part" aria-labelledby="add-part-title">
      <div className="drawer-head">
        <h2 id="add-part-title">Add part to {r.name}</h2>
        <DrawerClose onClose={onCancel} />
      </div>
      <DrawerForm onSubmit={() => { if (chosen) onAdd({ role, file: chosen.file, slot: chosen.slot, strength: clamp(strength), asNew: lora && asNew }); }}
        actions={<button type="submit" className="primary" disabled={L.busy || !chosen}>{lora ? "Add" : "Replace"}</button>}>
        <div className="seg" role="group" aria-label="Part">
          {roles.map((x) => <button key={x} type="button" aria-pressed={role === x} onClick={() => { setRole(x); setFile(undefined); }}>{ROLE_WORD[x]}</button>)}
        </div>
        {files.length ? (
          <div className="choices" role="radiogroup" aria-label={`${ROLE_WORD[role]} files for ${r.name}`}>
            {files.map((x) => (
              <label key={x.file} className="choice">
                <input type="radio" name="part" checked={chosen?.file === x.file} onChange={() => setFile(x.file)} />
                <span className="choice-file"><code className="raw">{fileName(x.file)}</code><span className="cap">{usedBy(x)}</span></span>
                <span className="muted"><Size text={size(x.size)} /></span>
              </label>
            ))}
          </div>
        ) : <p className="muted">No {roleWord(role)} for {archWord(r.arch)} on {c.host} yet.</p>}
        <p><a className="link" href={href({ page: "models", userId: L.ctx.user.id, tab: "images", add: "image" })}>Download another…</a></p>
        {lora ? files.length > 0 && <>
          <label className="field strength"><span>Strength</span>
            <input type="number" min={-LORA_MAX} max={LORA_MAX} step={0.05} value={strength} onChange={(e) => setStrength(e.target.value)} onBlur={() => setStrength(String(clamp(strength)))} />
            <span className="muted">of <span className="num">{LORA_MAX}</span></span>
          </label>
          <label className="check"><input type="checkbox" checked={asNew} onChange={(e) => setAsNew(e.target.checked)} /> <span title={`${r.name} stays as it is.`}>Add to a new model</span></label>
        </> : <p className="meta">Replaces the {roleWord(role)} this model uses now.</p>}
      </DrawerForm>
    </aside>
    <div className="scrim drawer-scrim" aria-hidden="true" onClick={onCancel} />
  </>);
}

/** Delete a recipe: what goes and what it frees, what stays and why, and which lists skip it from now on. */
function DeleteRecipe({ L, c, usedIn, working, onConfirm, onCancel }: { L: Lib; c: RecipeCopy; usedIn: ModelUse[]; working: boolean; onConfirm: () => void; onCancel: () => void }) {
  const plan = deletePlan(c.recipe, L.libOf(c.hostId)?.parts ?? [], (id) => recipeOf(L, c.hostId, id));
  if (working) return <DeletingDialog title={`Deleting ${c.recipe.name} from ${c.host}`} onClose={onCancel} />;
  const names = (files: string[]) => files.map((f, i) => <Fragment key={f}>{i > 0 && ", "}<code>{fileName(f)}</code></Fragment>);
  return (
    <Dialog labelledBy="delete-recipe-title" onCancel={onCancel} onSubmit={onConfirm}>
      <h2 id="delete-recipe-title">Delete {c.recipe.name} from {c.host}?</h2>
      <p>{plan.goes.length ? <>Deletes {names(plan.goes.map((x) => x.file))}, which frees <Size text={size(plan.frees)} />.</> : "Deletes nothing."}</p>
      {plan.goes.some((x) => !x.downloaded) && <p>Not downloaded by Lyrica, can't be downloaded again from here: {names(plan.goes.filter((x) => !x.downloaded).map((x) => x.file))}.</p>}
      {plan.keeps.length > 0 && <p className="meta">Keeps {plan.keeps.map((k, i) => <Fragment key={k.file}>{i > 0 && ", "}<code>{fileName(k.file)}</code> ({k.why})</Fragment>)}.</p>}
      <UsedIn ctx={L.ctx} usedIn={usedIn} />
      <div className="dlg-actions">
        <button type="button" autoFocus onClick={onCancel}>Cancel</button>
        <button type="submit" className="danger primary" disabled={L.busy}>Delete</button>
      </div>
    </Dialog>
  );
}

/** A host's status, as the Models page last read it. */
const statusOn = (p: ModelsPage | undefined, hostId: string): HostStatus | undefined => {
  const h = p?.hosts.find((x) => x.endpointId === hostId);
  return h && "status" in h ? h.status : undefined;
};
/** A host's free space over its models folders, as the Models page last read its status. */
const freeOn = (p: ModelsPage | undefined, hostId: string): number | null => {
  const s = statusOn(p, hostId);
  return s ? totalFree(s) : null;
};

/** A host a model can be copied to: its endpoint, name and free space when known. */
interface CopyTarget { id: string; name: string; free: number | null; status?: HostStatus }

/** What fetch keeps free on a host beyond a download (host/API.md, "Downloads"). */
const MARGIN = 2 ** 30;

/**
 * Copy to host…: which host (a select when there are several), then where each file would come from there, as the
 * target plans it: already there, downloaded again from its hub, or copied from this host; files it can't get, and
 * nodes its ComfyUI lacks, as warnings. Copy fetches them; the model is ready there once they arrive.
 */
function CopyToHost({ L, c, targets, onCopy, onCancel }: { L: Lib; c: RecipeCopy; targets: CopyTarget[]; onCopy: (to: CopyTarget, folder?: string) => void; onCancel: () => void }) {
  const [toId, setToId] = useState(targets[0]!.id);
  const to = targets.find((t) => t.id === toId) ?? targets[0]!;
  const [chosenFolder, setFolder] = useState<string>();
  const folder = pickedFolder(to.status, chosenFolder);
  // One folder holds the files the copy fetches: the picked one's free space, or the largest.
  const room = to.status ? freeFor(to.status, folder) : to.free;
  const plan = useLoad<RecipeCopyPlan | undefined>(() => post<RecipeCopyPlan>(u(L.ctx.user.id, "hosts", c.hostId, "recipes", c.recipe.id), { do: "copy-to", host: to.id, check: true }), [c.hostId, c.recipe.id, to.id]);
  // Another host: the last one's plan goes at once, so Copy waits for this one's.
  const { set: setPlan } = plan;
  useEffect(() => setPlan(undefined), [to.id, setPlan]);
  const placed = plan.data?.placed ?? [];
  const of = (how: RecipeCopyPlan["placed"][number]["how"]) => placed.filter((p) => p.how === how);
  const fetched = [...of("download"), ...of("copy")];
  const bytes = fetched.reduce((n, p) => n + (p.size ?? 0), 0);
  const short = room !== null && fetched.length > 0 && bytes + MARGIN > room;
  const problems = plan.data?.problems ?? [];
  const hubs = [...new Set(of("download").map((p) => p.origin!.source))];
  const files = (list: typeof placed) => (
    <ul className="dl-parts">
      {list.map((p) => <li key={p.file}><code className="raw">{fileName(p.file)}</code>{p.size ? <> <span className="muted"><Size text={size(p.size)} /></span></> : null}{p.reason && <span className="muted"> {p.reason}</span>}</li>)}
    </ul>
  );
  return (
    <Dialog labelledBy="copy-to-title" onCancel={onCancel} onSubmit={() => onCopy(to, folder)}>
      <h2 id="copy-to-title">{targets.length > 1 ? `Copy ${c.recipe.name} to another host?` : `Copy ${c.recipe.name} to ${to.name}?`}</h2>
      {targets.length > 1 && (
        <label className="field"><span>To</span>
          <select value={to.id} onChange={(e) => setToId(e.target.value)}>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.name}{t.free !== null ? ` · ${size(t.free)} free` : ""}</option>)}
          </select>
        </label>
      )}
      {to.status && <FolderField status={to.status} value={folder} onChange={setFolder} />}
      <ErrorText error={plan.error} />
      {!plan.data && !plan.error && <p className="muted">Asking {to.name}…</p>}
      {plan.data && <>
        <p>{plan.data.existing ? `${to.name} has this model from an earlier copy: copying again fetches only what is still missing.` : `The model, its workflow, LoRAs and settings go to ${to.name}. It is ready there once its files arrive.`}</p>
        {of("here").length > 0 && <><p className="eyebrow">On {to.name} already</p>{files(of("here"))}</>}
        {of("download").length > 0 && <><p className="eyebrow">Downloads from {hubs.map((h) => HUB_WORD[h]).join(" and ")}</p>{files(of("download"))}</>}
        {of("copy").length > 0 && <><p className="eyebrow">Copies from {c.host}</p>{files(of("copy"))}</>}
        {of("unavailable").length > 0 && <><p className="eyebrow warn-text">Can't be copied</p>{files(of("unavailable"))}</>}
        {problems.map((x) => <p key={x} className="warn-text">{x}</p>)}
        {!!plan.data.missingNodes?.length && <p className="warn-text">{to.name}'s ComfyUI doesn't have these nodes: {plan.data.missingNodes.join(", ")}. The model does nothing there until they are added.</p>}
        {short && <p className="warn-text">Not enough space {folder ? <>in <code>{folder}</code></> : `on ${to.name}`}: <Size text={size(room!)} /> free.</p>}
      </>}
      <div className="dlg-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary" disabled={L.busy || !plan.data || short || problems.length > 0} autoFocus>
          {bytes > 0 ? <span>Copy (<Size text={size(bytes)} />)</span> : "Copy"}
        </button>
      </div>
    </Dialog>
  );
}

/* ---- To review: the hosts' proposals, one at a time or selected together ---- */

/** A proposal: its name and whether it's ready, its files, Use or Download parts, and a ⋯ with Select, Details and Ignore. */
function ReviewRow({ L, c, selected, menu, setMenu, onPick, onSelect, details, onDetails }: {
  L: Lib; c: RecipeCopy; selected?: boolean; menu: boolean; setMenu: (open: boolean) => void;
  onPick?: (e: React.MouseEvent) => void; onSelect?: () => void; details: boolean; onDetails: () => void;
}) {
  const r = c.recipe;
  const miss = missingOf(r);
  const [main, ...others] = recipeFiles(r);
  const hold = useLongPress();
  const inside = (e: React.SyntheticEvent) => !!(e.target as Element).closest("button, a, select, input, .menu");
  return (
    <li className={`rvrow${selected ? " sel" : ""}`} data-recipe={r.id}
      onClick={(e) => { if (!inside(e)) onPick?.(e); }}
      onContextMenu={(e) => { if (inside(e)) return; e.preventDefault(); setMenu(true); }}
      {...hold(() => setMenu(true), inside)}>
      <div className="main-col">
        <span className="name">
          {r.name}{selected && <span className="sr-only"> (selected)</span>}
          {r.ready ? <span className="pill ok">ready</span> : <span className="pill warn"><span>{plural(miss.count, "part missing", "parts missing")}{miss.bytes > 0 && <> · <Size text={size(miss.bytes)} /></>}</span></span>}
        </span>
        <span className="meta">{[archWord(r.arch), ...r.does.map(doesWord)].join(" · ")}{main && <> · <span className="mono">{main}</span>{others.length > 0 && <> with {others.map((f, i) => <Fragment key={f}>{i > 0 && ", "}<span className="mono">{f}</span></Fragment>)}</>}</>}</span>
      </div>
      {L.editable(c.hostId) && (
        <div className="actions">
          {r.ready
            ? <button type="button" className="sm" disabled={L.busy} onClick={() => L.act(c, { do: "confirm" })}>Use</button>
            : <button type="button" className="sm" disabled={L.busy || !miss.known} onClick={() => L.act(c, { do: "download-parts" })}>Download parts</button>}
          <RowMenu label={`Actions for ${r.name} on ${c.host}`} open={menu} onOpen={setMenu} items={[
            ...(onSelect ? [{ label: "Select", onPick: onSelect }] : []),
            { label: "Details", onPick: onDetails },
            { label: "Ignore", onPick: () => L.act(c, { do: "ignore" }) },
          ]} />
        </div>
      )}
      {details && <div className="ldetail"><CopyBlock L={L} c={c} details /></div>}
    </li>
  );
}

const keyOf = (c: RecipeCopy) => `${c.hostId}/${c.recipe.id}`;

/** Rows shown open to their details, and the one whose ⋯ is open, for a list of proposals. */
function useRowState() {
  const [menu, setMenu] = useState<string>();
  const [details, setDetails] = useState<Set<string>>(() => new Set());
  const toggleDetails = (k: string) => setDetails((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  return { menu, setMenu, details, toggleDetails };
}

/** To review: every recipe the hosts proposed on hosts this user manages, by host, 50 at a time. */
export function ImageReview({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const libs = useLibraries(ctx, (ep) => canEdit(ctx, ep));
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<"all" | "ready" | "missing">("all");
  const [arch, setArch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const rows = useRowState();
  const [run, busy, error] = useAction();
  const reads = useMemo(() => libs.data ?? [], [libs.data]);
  const all = useMemo(() => proposalsOf(reads.map((r) => r.lib)), [reads]);
  const needle = q.trim().toLowerCase();
  const list = all.filter((c) => (status === "all" || (status === "ready") === c.recipe.ready) && (!arch || c.recipe.arch === arch)
    && (!needle || `${c.recipe.name} ${recipeFiles(c.recipe).join(" ")}`.toLowerCase().includes(needle)));
  const visible = list.slice(0, shown);
  const { sel, setSel, pick, toggle } = useSelection(visible.map(keyOf));
  useEffect(() => { setSel(new Set()); setShown(PAGE); }, [needle, status, arch, setSel]);
  // Escape clears the selection, once an open ⋯ has closed.
  useEffect(() => {
    if (!sel.size || rows.menu) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setSel(new Set()); };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [sel.size, rows.menu, setSel]);
  const { reload } = libs, { reload: reloadModels } = ctx.models;
  const each = (cs: RecipeCopy[], a: RecipeAction) => void run(async () => {
    // One that fails stays selected and listed; the rest go on.
    const failed: { c: RecipeCopy; why: string }[] = [];
    for (const c of cs) {
      try { await post(u(userId, "hosts", c.hostId, "recipes", c.recipe.id), a); } catch (e) { failed.push({ c, why: (e as Error).message }); }
    }
    setSel(new Set(cs.length > 1 ? failed.map((f) => keyOf(f.c)) : []));
    reload(); reloadModels();
    if (failed.length) throw new Error(cs.length > 1 ? failed.map((f) => `${f.c.recipe.name} on ${f.c.host}: ${f.why}`).join(" ") : failed[0]!.why);
  });
  const L: Lib = { ctx, busy, editable: () => true, libOf: (hostId) => reads.find((r) => r.ep.id === hostId)?.lib, act: (c, a) => each([c], a) };
  const chosen = all.filter((c) => sel.has(keyOf(c)));
  const ready = chosen.filter((c) => c.recipe.ready);
  const lacking = chosen.filter((c) => missingOf(c.recipe).known);
  const bytes = lacking.reduce((n, c) => n + missingOf(c.recipe).bytes, 0);
  const byHost = new Map<string, RecipeCopy[]>();
  for (const c of visible) byHost.set(c.hostId, [...(byHost.get(c.hostId) ?? []), c]);
  const facts = <><a href={href({ page: "models", userId, tab: "images" })}>Image models</a>{libs.data && <> · <span className="num">{all.length}</span> found on your hosts</>}</>;
  return (
    <Frame ctx={ctx} tab="images" title="To review" facts={facts}>
      <ErrorText error={ctx.models.error || libs.error || error} />
      {reads.map((r) => r.error && <ErrorText key={r.ep.id} error={r.error} />)}
      {libs.data && <>
        <div className="lib-filters">
          <input type="search" aria-label="Search to review" placeholder="Search by name or file" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="chip-row" role="group" aria-label="Show">
            {chip(<>All <span className="num">{all.length}</span></>, status === "all", () => setStatus("all"))}
            {chip("Ready", status === "ready", () => setStatus(status === "ready" ? "all" : "ready"))}
            {chip("Parts missing", status === "missing", () => setStatus(status === "missing" ? "all" : "missing"))}
          </div>
          <ArchChips arches={archesOf(all.map((c) => ({ hostId: c.hostId, host: c.host, recipes: [c.recipe], parts: [] })))} arch={arch} setArch={setArch} />
        </div>
        <ul className="list review" aria-label="To review" data-selecting={sel.size > 0 || undefined}>
          {[...byHost].map(([hostId, cs]) => (
            <Fragment key={hostId}>
              <li className="group-head eyebrow">{cs[0]!.host} · <span className="num">{cs.length}</span></li>
              {cs.map((c) => {
                const k = keyOf(c);
                return (
                  <ReviewRow key={k} L={L} c={c} selected={sel.has(k)} menu={rows.menu === k} setMenu={(o) => rows.setMenu(o ? k : undefined)}
                    // While selecting, a plain click (a tap) adds or takes away a row too.
                    onPick={(e) => { if (sel.size && !e.metaKey && !e.ctrlKey && !e.shiftKey) toggle(k); else pick(e, k); }}
                    onSelect={() => { if (!sel.has(k)) toggle(k); }} details={rows.details.has(k)} onDetails={() => rows.toggleDetails(k)} />
                );
              })}
            </Fragment>
          ))}
          {!list.length && <li className="empty">Nothing to review.</li>}
          {list.length > shown && (
            <li className="more-row">
              <button type="button" onClick={() => setShown(shown + PAGE)}><span>Show <span className="num">{Math.min(PAGE, list.length - shown)}</span> more of <span className="num">{list.length - shown}</span></span></button>
            </li>
          )}
        </ul>
        {sel.size > 0 && (
          <div className="selbar review-bar" role="toolbar" aria-label="Selection">
            <span><span className="num">{sel.size}</span> selected</span>
            <button type="button" className="sm" onClick={() => setSel(new Set(visible.map(keyOf)))}>
              {list.length > visible.length ? <span>Select all <span className="num">{visible.length}</span> shown</span> : "Select all"}
            </button>
            <button type="button" className="sm primary" disabled={busy || !ready.length} onClick={() => each(ready, { do: "confirm" })}><span>Use <span className="num">{ready.length}</span> ready</span></button>
            <button type="button" className="sm" disabled={busy || !lacking.length} onClick={() => each(lacking, { do: "download-parts" })}>
              <span>Download parts{bytes > 0 && <> (<Size text={size(bytes)} />)</>}</span>
            </button>
            <button type="button" className="sm" disabled={busy} onClick={() => each(chosen, { do: "ignore" })}>Ignore</button>
            <button type="button" className="icon sm" aria-label="Clear the selection" onClick={() => setSel(new Set())}><Icon name="close" /></button>
          </div>
        )}
      </>}
    </Frame>
  );
}

/** The foot's picked starter and what it downloads. */
const StarterPicked = ({ s, engine }: { s?: HostStarter; engine?: HostEngine }) => (
  <span className="dl-picked">{s ? <><b>{s.name}</b><span className="cap"><PickedSize bytes={toFetch(s).bytes} engine={engine} none="every part is on this host" /></span></> : <span className="cap">No starter picked</span>}</span>
);

/* ---- Download image model: a starter recipe, files from Hugging Face, a link, a scan of the host's models folder, or files from this computer ---- */

type ImageSource = "starters" | "huggingface" | "civitai" | "url" | "scan" | "upload" | "workflow";
const SOURCES: [ImageSource, string][] = [["starters", "Starter recipes"], ["huggingface", "Hugging Face"], ["civitai", "Civitai"], ["url", "Link"], ["scan", "Scan folder"], ["upload", "Upload"], ["workflow", "Workflow"]];

/** A starter's parts not on the host yet, and their bytes. */
const toFetch = (s: HostStarter) => { const parts = s.parts.filter((p) => !p.present); return { parts, bytes: parts.reduce((n, p) => n + (p.size ?? 0), 0) }; };

type StarterKind = "all" | "create" | "edit" | "video" | "upscale" | "translate";
const STARTER_KINDS: [StarterKind, string][] = [["all", "All"], ["create", "Generate"], ["edit", "Edit"], ["video", "Video"], ["upscale", "Upscale"], ["translate", "Translate"]];
/** Which Does a template's action falls under: clips, animating and motion are all Video; a translation pipeline is Translate. */
const kindOf = (d: string): StarterKind => (d === "create" || d === "edit" || d === "translate" ? d : d === "upscale" || d === "upscale_video" ? "upscale" : "video");
type StarterShow = "all" | "new";

/** A row of Starter recipes: one starter, or a model's variants folded together (by name). */
interface StarterRow { key: string; name: string; family: string; items: HostStarter[] }
function starterRows(list: HostStarter[]): StarterRow[] {
  const rows = new Map<string, StarterRow>();
  for (const s of list) {
    const key = s.variantOf ? `${s.family}\n${s.variantOf}` : s.id;
    const row = rows.get(key) ?? { key, name: s.variantOf ?? s.name, family: s.family, items: [] };
    row.items.push(s);
    rows.set(key, row);
  }
  for (const r of rows.values()) r.items.sort((a, b) => a.name.localeCompare(b.name));
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const doesWords = (s: HostStarter) => [...new Set(s.does.map((d) => doesWord(d as HostRecipe["does"][number])))];

/**
 * Starter recipes: the host's own, searched, filtered and grouped by family, a model's variants folded into one row
 * with a Variant switch once picked; each with its parts and what is left to download. One is picked.
 */
function Starters({ list: all, added, tokens, picked, setPicked, free, status }: { list: HostStarter[]; added: Set<string>; tokens?: HubTokenInfo[]; picked?: string; setPicked: (id: string) => void; free: number; status: HostStatus }) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<StarterKind>("all");
  const [show, setShow] = useState<StarterShow>("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const list = all;
  if (!all.length) return <p className="muted">This host ships no starter recipes.</p>;
  const tooBig = (s: HostStarter) => toFetch(s).bytes > free;
  const ofKind = list.filter((s) => kind === "all" || s.does.some((d) => kindOf(d) === kind));
  // Not currently installed: the host hasn't made a recipe from it yet.
  const shows = (s: HostStarter, x: StarterShow) => x === "all" || !added.has(s.id);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (s: HostStarter) => {
    const text = [s.name, s.family, s.variantOf, s.variant, s.useFor, ...doesWords(s)].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const kept = ofKind.filter((s) => shows(s, show) && matches(s));
  const filtering = words.length > 0 || show !== "all";
  const families = new Map<string, StarterRow[]>();
  for (const r of starterRows(kept)) families.set(r.family, [...(families.get(r.family) ?? []), r]);
  const toggle = (f: string) => setOpen((o) => { const n = new Set(o); if (n.has(f)) n.delete(f); else n.add(f); return n; });
  const clear = () => { setQ(""); setKind("all"); setShow("all"); };
  return <>
    <div className="img-filters">
      <input type="search" aria-label="Search starters" placeholder="Search by name or family" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="seg" role="group" aria-label="Does">
        {STARTER_KINDS.map(([k, label]) => <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{label}</button>)}
      </div>
    </div>
    <div className="chip-row" role="group" aria-label="Show">
      {([["all", "All"], ["new", "Not currently installed"]] as [StarterShow, string][]).map(([x, label]) => (
        <Fragment key={x}>{chip(<>{label} <span className="num">{ofKind.filter((s) => shows(s, x)).length}</span></>, show === x, () => setShow(x))}</Fragment>
      ))}
    </div>
    <p className="sr-only" aria-live="polite">{plural(kept.length, "starter", "starters")}</p>
    {families.size ? (
      <div className="starter-groups" role="radiogroup" aria-label="Starter recipes">
        {[...families.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([family, rows]) => {
          const items = rows.flatMap((r) => r.items);
          const isOpen = filtering || open.has(family) || items.some((s) => s.id === picked);
          const nAdded = items.filter((s) => added.has(s.id)).length;
          return (
            <details key={family} className="starter-family" open={isOpen}>
              <summary onClick={(e) => { e.preventDefault(); toggle(family); }} aria-expanded={isOpen}>
                <Icon name="right" />
                <span className="starter-family-name">{family} <span className="cap">{[...new Set(items.flatMap(doesWords))].join(" · ")}</span></span>
                <span className="cap">{plural(items.length, "starter", "starters")}{nAdded > 0 && <> · <span className="num">{nAdded}</span> added</>}</span>
              </summary>
              {isOpen && rows.map((r) => <StarterChoice key={r.key} row={r} added={added} tokens={tokens} picked={picked} setPicked={setPicked} tooBig={tooBig} free={free} status={status} />)}
            </details>
          );
        })}
      </div>
    ) : <p className="muted">No starters match. <button type="button" className="link" onClick={clear}>Clear</button></p>}
  </>;
}

/** One row: a starter, or a model's variants; a picked row with variants shows a Variant switch. */
function StarterChoice({ row, added, tokens, picked, setPicked, tooBig, free, status }: { row: StarterRow; added: Set<string>; tokens?: HubTokenInfo[]; picked?: string; setPicked: (id: string) => void; tooBig: (s: HostStarter) => boolean; free: number; status: HostStatus }) {
  const many = row.items.length > 1;
  const isPicked = row.items.some((s) => s.id === picked);
  const s = row.items.find((x) => x.id === picked) ?? row.items.find((x) => !tooBig(x)) ?? row.items[0]!;
  const big = tooBig(s);
  const needs = starterEngine(status, s.missing);
  const f = toFetch(s);
  // A part its hub gives only to an account, while no token for that hub is saved.
  const lockedBy = (x: HostStarter) => tokens && toFetch(x).parts.find((p) => p.token && !tokenFor(tokens, p.source as Hub))?.source as Hub | undefined;
  const locked = lockedBy(s);
  const fetchOf = row.items.map((x) => toFetch(x).bytes);
  const lo = Math.min(...fetchOf), hi = Math.max(...fetchOf);
  const facts = many && !isPicked
    ? <>{[...new Set(row.items.flatMap(doesWords))].join(" · ")} · {plural(row.items.length, "variant", "variants")} · {hi === 0 ? "every part is on this host" : <>{lo === hi ? <Size text={size(lo)} /> : <>{lo ? <Size text={size(lo)} /> : "nothing"} to <Size text={size(hi)} /></>} to download</>}</>
    : <>{[...doesWords(s), ...(s.useFor ? [s.useFor] : [])].join(" · ")} · {plural(s.parts.length, "part", "parts")} · {f.parts.length ? <><Size text={size(f.bytes)} /> to download</> : "every part is on this host"}</>;
  return (
    <div className="starter">
      <label className="choice">
        <input type="radio" name="starter" checked={isPicked} disabled={big || !!needs?.why || !!locked} onChange={() => setPicked(s.id)} />
        <span className="choice-file">
          <span className="choice-name">{row.name}{row.items.some((x) => added.has(x.id)) && <span className="pill">added</span>}{big && <span className="pill warn" title={`${size(f.bytes)} to download, ${size(free)} free.`}>not enough space</span>}{!big && needs && <span className={needs.why ? "pill warn" : "pill"}>{needs.word}</span>}</span>
          <span className="cap">{facts}</span>
          {!big && needs?.why && <span className="warn-text">{needs.why}</span>}
          {!big && locked && <span className="warn-text">Needs a {HUB_WORD[locked]} token. Save one in Downloads → Accounts.</span>}
        </span>
      </label>
      {many && isPicked && (
        <div className="seg starter-variant" role="group" aria-label="Variant">
          {row.items.map((x) => (
            <button key={x.id} type="button" aria-pressed={x.id === s.id} disabled={tooBig(x) || !!lockedBy(x)} title={tooBig(x) ? `Not enough space: ${size(toFetch(x).bytes)} to download.` : undefined} onClick={() => setPicked(x.id)}>{x.variant}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function DownloadImage({ ctx }: { ctx: MCtx }) {
  const userId = ctx.user.id;
  const { hosts, host, pick } = useDownloadHost(ctx);
  const [source, setSource] = useState<ImageSource>("starters");
  const hub = source === "civitai" ? "civitai" : "huggingface";
  const look = useLookup(userId, host?.ep.id, source === "huggingface" || source === "civitai" ? source : "url");
  const unfinished = useUnfinishedUploads(userId, host?.ep.id, source === "upload");
  const starterHost = host?.ep;
  // The host's starters, and which it has made a recipe from already.
  const starters = useLoad(() => (starterHost ? Promise.all([
    get<{ starters: HostStarter[] }>(u(userId, "hosts", starterHost.id, "starters")).then((x) => x.starters),
    readLibrary(userId, starterHost).then((l) => new Set(l.recipes.filter((r) => r.starter && r.state !== "ignored").map((r) => r.starter!))),
  ] as const) : Promise.resolve(undefined)), [userId, starterHost?.id]);
  const [starter, setStarter] = useState<string>();
  const [confirming, setConfirming] = useState<HostStarter>();
  const tokens = useLoad(() => get<HubTokenInfo[]>(u(userId, "hub-tokens")), [userId]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [token, setToken] = useState("");
  const [keep, setKeep] = useState(true);
  const [link, setLink] = useState("");
  const [sha, setSha] = useState("");
  const [problem, setProblem] = useState("");
  const [scanned, setScanned] = useState<HostLibrary>();
  const [uploads, setUploads] = useState<File[]>([]);
  const [chosenFolder, setFolder] = useState<string>();
  const folder = pickedFolder(host?.status, chosenFolder);
  const rows = useRowState();
  const [run, busy, error] = useAction();
  const [back] = useState(() => wayBack(href({ page: "models", userId, tab: "images" })));
  const found = look.found;
  useEffect(() => { setPicked(new Set()); setProblem(""); }, [found, look.repo]);
  const { set: setStarters } = starters;
  useEffect(() => { setScanned(undefined); setStarter(undefined); setStarters(undefined); }, [host?.ep.id, setStarters]);
  const saved = tokenFor(tokens.data, hub);
  const files = found?.files.filter((f) => f.allowed) ?? [];
  const lacks = starterEngine(host?.status, starters.data?.[0].find((x) => x.id === starter)?.missing);
  const refused = useMemo(() => (found ? fileChoices(found).refused : []), [found]);

  /** Makes the starter's recipe on the host; its missing parts download, and the Downloads tab shows them. */
  const install = (s: HostStarter, engine?: HostEngine) => void run(async () => {
    setConfirming(undefined);
    await post(u(userId, "hosts", host!.ep.id, "starters", s.id, "install"), folder ? { folder } : {});
    setStarter(undefined);
    if (engine) await addEngine(ctx, host!.ep.id, host!.status!, engine);
    starters.reload();
    ctx.models.reload();
    // The page stays, so several can be queued; Downloads shows the parts coming.
    ctx.toast(toFetch(s).parts.length ? started(s.name, host!.ep.name) : `Added ${s.name} on ${host!.ep.name}.`);
  });
  const download = () => {
    if (!host) return;
    if (source === "upload") {
      const why = uploadProblem(uploads, freeFor(host.status!, folder), host.ep.name, unfinished);
      setProblem(why);
      if (!why) void run(async () => { await startUploads(userId, host.ep.id, uploads, folder); setUploads([]); ctx.toast(started(uploads.length === 1 ? uploads[0]!.name : `${uploads.length} files`, host.ep.name, true)); });
      return;
    }
    if (source === "starters") {
      const s = starters.data?.[0].find((x) => x.id === starter);
      if (!s) { setProblem("No starter recipe chosen."); return; }
      setProblem("");
      // Parts not on the host yet download only once the user says so.
      if (toFetch(s).parts.length || lacks) setConfirming(s); else install(s);
      return;
    }
    let body: Parameters<typeof startDownload>[2];
    if (source === "url") {
      const why = linkProblem(link, sha);
      if (why) { setProblem(why); return; }
      body = { source: "url", url: link.trim(), ...(sha.trim() ? { sha256: sha.trim() } : {}), ...(folder ? { folder } : {}) };
    } else {
      const chosen = files.filter((f) => picked.has(f.path));
      const why = !found ? "Repository not looked up yet." : !chosen.length ? "No file chosen."
        : found.gated && !saved && !token.trim() ? "Repository needs a token."
        : chosen.reduce((n, f) => n + f.size, 0) > (folder ? freeFor(host.status!, folder) : found.free) ? `Not enough space ${folder ? `in ${folder}` : `on ${host.ep.name}`}.` : "";
      if (why || !found) { setProblem(why); return; }
      body = { source: hub, repo: found.repo, files: chosen.map((f) => f.path), ...(folder ? { folder } : {}) };
    }
    setProblem("");
    void run(async () => {
      await startDownload(userId, host.ep.id, body, found?.gated && !saved ? { text: token, keep } : undefined);
      setToken("");
      setPicked(new Set()); setLink(""); setSha("");
      ctx.models.reload();
      ctx.toast(started(body.source === "url" ? linkName(body.url) : body.repo, host.ep.name));
    });
  };
  // The host reads its models folder again; what it proposes shows as To review's rows.
  const scan = () => run(async () => {
    await post(u(userId, "hosts", host!.ep.id, "manage"), { method: "POST", path: "/host/v1/scan" });
    setScanned(await readLibrary(userId, host!.ep));
  });
  const L: Lib = {
    ctx, busy, editable: () => true, libOf: () => scanned,
    act: (c, a) => void run(async () => { await post(u(userId, "hosts", c.hostId, "recipes", c.recipe.id), a); ctx.models.reload(); setScanned(await readLibrary(userId, host!.ep)); }),
  };
  const proposed = scanned ? proposalsOf([scanned]) : [];

  return (
    <Frame ctx={ctx} tab="images" title="Download image model">
      <ErrorText error={ctx.models.error} />
      {ctx.models.page && !host && (
        <p className="empty">No model host to download to. <a href={href({ page: "models", userId, tab: "hosts", add: "host" })}>Add model host</a></p>
      )}
      {host && (
        <div className="card dl-form">
          <HostField hosts={hosts} value={host.ep.id} onChange={pick} />
          {source !== "scan" && source !== "workflow" && <FolderField status={host.status!} value={folder} onChange={setFolder} />}
          <div className="seg" role="group" aria-label="Source">
            {SOURCES.map(([s, label]) => <button key={s} type="button" aria-pressed={source === s} onClick={() => { if (s !== source) setToken(""); setSource(s); setProblem(""); }}>{label}</button>)}
          </div>
          {(source === "huggingface" || source === "civitai") && <>
            <RepoField look={look} label={source === "civitai" ? "Model" : undefined} placeholder={source === "civitai" ? "2731465, or the model page's link" : "Comfy-Org/Qwen-Image_ComfyUI, or the page's link"} />
            {found && <>
              {found.gated && <GatedNote hub={hub} saved={saved} token={token} setToken={setToken} keep={keep} setKeep={setKeep} />}
              <div className="field">
                <span id="h-files">Files to download</span>
                {files.length ? (
                  <div className="choices" role="group" aria-labelledby="h-files">
                    {files.map((f) => (
                      <label key={f.path} className="choice">
                        <input type="checkbox" checked={picked.has(f.path)} disabled={f.present || !f.fits}
                          onChange={(e) => { setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(f.path); else n.delete(f.path); return n; }); setProblem(""); }} />
                        <span className="choice-name">
                          <span className="mono">{f.path}</span>
                          {f.present ? <span className="pill">already on this host</span> : !f.fits && <span className="pill warn">not enough space</span>}
                        </span>
                        <span className="muted"><Size text={size(f.size)} /></span>
                      </label>
                    ))}
                  </div>
                ) : <p className="muted">Nothing in it can be downloaded.</p>}
              </div>
              {refused.map((line) => <p key={line} className="meta">{line}</p>)}
            </>}
          </>}
          {source === "starters" && <>
            <ErrorText error={starters.error} />
            {starters.data && <Starters list={starters.data[0]} added={starters.data[1]} tokens={tokens.data} picked={starter} setPicked={(id) => { setStarter(id); setProblem(""); }} free={freeFor(host.status!, folder)} status={host.status!} />}
          </>}
          {source === "workflow" && <WorkflowImport ctx={ctx} hostId={host.ep.id} onCancel={() => { location.hash = back; }} />}
          {source === "upload" && <UploadFields files={uploads} setFiles={(f) => { setUploads(f); setProblem(""); }} free={freeFor(host.status!, folder)} unfinished={unfinished} />}
          {source === "url" && <LinkFields link={link} setLink={(t) => { setLink(t); setProblem(""); }} sha={sha} setSha={setSha} />}
          {source === "scan" && <>
            <div className="row"><button type="button" disabled={busy} title={host.status!.modelsFolder.path} onClick={() => void scan()}>Scan now</button></div>
            {scanned && (proposed.length ? (
              <ul className="list review" aria-label="Found">
                {proposed.map((c) => {
                  const k = keyOf(c);
                  return <ReviewRow key={k} L={L} c={c} menu={rows.menu === k} setMenu={(o) => rows.setMenu(o ? k : undefined)} details={rows.details.has(k)} onDetails={() => rows.toggleDetails(k)} />;
                })}
              </ul>
            ) : <p className="muted">{foldersOf(host.status!).length > 1 ? "Nothing new in the models folders." : <>Nothing new in <code>{host.status!.modelsFolder.path}</code>.</>}</p>)}
          </>}
          {source !== "workflow" && <ErrorText error={problem || (source === "huggingface" || source === "civitai" ? look.error : "") || error} />}
          {source !== "workflow" && <div className={source === "starters" ? "row dl-foot" : "row model-actions"}>
            {source === "starters" && <StarterPicked s={starters.data?.[0].find((x) => x.id === starter)} engine={lacks?.engine} />}
            <button type="button" onClick={() => { location.hash = back; }}>{source === "scan" ? "Back" : "Cancel"}</button>
            {source !== "scan" && <button type="button" className="primary" disabled={busy || look.busy || host.off} title={host.off ? `${host.ep.name} can't be reached.` : undefined} onClick={download}>{source === "starters" ? (lacks ? "Install engine and add…" : "Add model") : source === "upload" ? "Upload" : "Download"}</button>}
          </div>}
        </div>
      )}
      {confirming && lacks ? <EngineDialog engine={lacks.engine} host={host!.ep.name} also={{ name: confirming.name, bytes: toFetch(confirming).bytes }} onCancel={() => setConfirming(undefined)} onConfirm={() => install(confirming, lacks.engine)} />
        : confirming && <DownloadParts host={host!.ep.name} s={confirming} busy={busy} onConfirm={() => install(confirming)} onCancel={() => setConfirming(undefined)} />}
    </Frame>
  );
}

/** Asks before a starter's missing parts download: which files, how big, and where. */
function DownloadParts({ host, s, busy, onConfirm, onCancel }: { host: string; s: HostStarter; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  const f = toFetch(s);
  const one = f.parts.length === 1;
  return (
    <Dialog labelledBy="download-parts-title" onCancel={onCancel} onSubmit={onConfirm}>
      <h2 id="download-parts-title">Download the missing parts?</h2>
      <p>{s.name} needs {one ? "this part" : <>these <span className="num">{f.parts.length}</span> parts</>}, which {one ? "isn't" : "aren't"} on {host} yet. The model is ready when {one ? "it finishes" : "they finish"}.</p>
      <ul className="dl-parts">
        {f.parts.map((p) => (
          <li key={p.path}><span className="muted">{ROLE_WORD[p.role as Role] ?? p.role}</span> <code className="raw">{fileName(p.path)}</code>{p.size ? <> <span className="muted"><Size text={size(p.size)} /></span></> : null}</li>
        ))}
      </ul>
      <div className="dlg-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary" disabled={busy} autoFocus><span>Download (<Size text={size(f.bytes)} />)</span></button>
      </div>
    </Dialog>
  );
}

/* ---- Translation: the translation pipelines (a host's Headless Koharu), a group after the architectures ---- */

const KOHARU_STARTER = "headless-koharu";
const PIPELINE_ROLE: Record<string, string> = { detector: "Detector", reader: "Reader", "clean-up": "Clean-up", "font detection": "Font detection", fonts: "Fonts", "picture detector": "Picture detector", "picture clean-up": "Picture clean-up" };

/**
 * Headless Koharu's Style detection on one host, its `styles` setting (host/API.md): unchecked, as the desktop app
 * starts, it letters every line in CCWildWords; checked, the font model picks each line's face. Saved at once, with the placement.
 */
function KoharuStyles({ ctx, ep, editable }: { ctx: MCtx; ep: Endpoint; editable: boolean }) {
  const userId = ctx.user.id;
  const offering = ep.models.find((m) => m.translates)?.id;
  const [stamp, setStamp] = useState(0);
  const serving = useLoad(() => (offering ? get<ServingSettings>(u(userId, "offerings", offering, "serving")) : Promise.resolve(undefined)), [userId, offering, stamp]);
  const [run, busy, error] = useAction();
  if (!offering || !serving.data) return null;
  const on = serving.data.settings.styles === true;
  const save = (styles: boolean) => void run(async () => {
    await put(u(userId, "offerings", offering, "serving"), { settings: { ...serving.data!.settings, styles } });
    setStamp((n) => n + 1);
  });
  return (
    <div className="field">
      <label className="check" title="Reads each comic line's lettering style and sets its translation in a matching face. Off sets every comic line in CCWildWords; signs and documents are always in Helvetica Neue.">
        <input type="checkbox" checked={on} disabled={!editable || busy} onChange={(e) => save(e.target.checked)} /> <span>Style detection</span>
      </label>
      <ErrorText error={error} />
    </div>
  );
}

/**
 * The Translation group: one row per pipeline, opening to a block per host that has any of its parts: each part with
 * its file and size or "Missing on this host", Download the missing parts while one is, and Delete model….
 */
function Translation({ ctx, hosts, filtered }: { ctx: MCtx; hosts: Endpoint[]; filtered: boolean }) {
  const userId = ctx.user.id;
  const key = hosts.map((h) => h.id).join(" ");
  const [stamp, setStamp] = useState(0);
  const found = useLoad(() => Promise.all(hosts.map(async (ep) => {
    const all = await get<{ starters: HostStarter[] }>(u(userId, "hosts", ep.id, "starters")).catch(() => ({ starters: [] as HostStarter[] }));
    return { ep, starter: all.starters.find((s) => s.id === KOHARU_STARTER) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  })), [userId, key, stamp]);
  const [opened, setOpen] = useState(false);
  // Open while Role is Translate, as an architecture's group is while a filter has matches in it.
  const open = opened || filtered;
  const [rowOpen, setRowOpen] = useState(false);
  const [deleting, setDeleting] = useState<Endpoint>();
  const [working, setWorking] = useState(false);
  const [run, busy, error] = useAction();
  const here = (found.data ?? []).filter((h): h is { ep: Endpoint; starter: HostStarter } => !!h.starter && h.starter.parts.some((p) => p.present));
  if (!here.length) return filtered && found.data ? <p className="empty">No translation models yet.</p> : null;
  const reload = () => { setStamp((n) => n + 1); ctx.models.reload(); };
  const fetchMissing = (ep: Endpoint) => void run(async () => { await post(u(userId, "hosts", ep.id, "starters", KOHARU_STARTER, "install"), {}); reload(); });
  const remove = () => {
    const ep = deleting!;
    setWorking(true);
    void run(async () => {
      try {
        await post(u(userId, "hosts", ep.id, "manage"), { method: "DELETE", path: `/host/v1/starters/${KOHARU_STARTER}` });
      } finally {
        setWorking(false);
        setDeleting(undefined);
        reload();
      }
    });
  };
  return (
    <section className="arch-group" aria-labelledby="arch-translation">
      <h3 className="arch-head">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="right" />
          <span className="arch-name"><span id="arch-translation">Translation</span><span className="cap">translate</span></span>
          <span className="cap">{plural(1, "model", "models")}</span>
        </button>
      </h3>
      {open && <ul className="list library" aria-label="Translation models">
        <li className={`lrow img-row${rowOpen ? " open" : ""}`} data-entry="headless-koharu">
          <span />
          <button type="button" className="lrow-main" aria-expanded={rowOpen} onClick={() => setRowOpen(!rowOpen)}>
            <span className="name">Headless Koharu</span>
            <span className="meta">translation · reads and letters comics, signs and documents · {here.map((h) => h.ep.name).join(", ")}</span>
            <Icon name="right" className="lchev" />
          </button>
          {rowOpen && <div className="ldetail">{here.map(({ ep, starter }) => {
            const missing = starter.parts.filter((p) => !p.present), bytes = missing.reduce((n, p) => n + (p.size ?? 0), 0);
            const editable = canEdit(ctx, ep);
            return (
              <section key={ep.id} className="copyblock" aria-label={`Headless Koharu on ${ep.name}`}>
                <div className="copyhead"><b>{ep.name}</b><Lacking ctx={ctx} hostId={ep.id} host={ep.name} modelId="koharu" manages={editable} /><span className="cap">Koharu <span className="num">0.117.0</span> · one GPU, about <span className="num">2.5</span> GB</span></div>
                <ul className="partrows" aria-label={`Parts of Headless Koharu on ${ep.name}`}>
                  {starter.parts.map((p) => (
                    <li key={p.repo} className={`partrow${p.present ? "" : " missing"}`}>
                      <span className="role">{PIPELINE_ROLE[p.role] ?? p.role}</span>
                      <span className="pfile"><code className="raw">{`${p.repo.split("/").at(-1)}/${p.path}`}</code>{!p.present && <span className="cap warn-text">Missing on this host</span>}</span>
                      <span className="size">{p.size ? <Size text={size(p.size)} /> : null}</span>
                      <span className="actions" />
                    </li>
                  ))}
                </ul>
                {(editable || starter.parts.every((p) => p.present)) && (
                  <div className="copyfoot">
                    {starter.parts.every((p) => p.present) && <div className="copyfoot-settings"><KoharuStyles ctx={ctx} ep={ep} editable={editable} /></div>}
                    {editable && <div className="copyfoot-actions">
                    {missing.length > 0 && <button type="button" className="sm" disabled={busy} onClick={() => fetchMissing(ep)}><span>Download the missing parts (<Size text={size(bytes)} />)</span></button>}
                    <button type="button" className="sm danger" disabled={busy} onClick={() => setDeleting(ep)}>Delete model…</button>
                  </div>}</div>
                )}
              </section>
            );
          })}</div>}
        </li>
      </ul>}
      <ErrorText error={error} />
      {deleting && working && <DeletingDialog title={`Deleting Headless Koharu from ${deleting.name}`} onClose={() => { setDeleting(undefined); setWorking(false); }} />}
      {deleting && !working && <ConfirmDialog title={`Delete Headless Koharu on ${deleting.name}?`} danger confirm="Delete"
        sentence={`Its files on ${deleting.name} that the agent downloaded are deleted, and Image translation skips it there until it is downloaded again.`}
        onCancel={() => setDeleting(undefined)} onConfirm={remove} />}
    </section>
  );
}
