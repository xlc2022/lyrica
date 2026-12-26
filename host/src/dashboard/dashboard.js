// The host dashboard. Plain DOM, no build step; it follows Lyrica's interface rules (docs/ux.md).
const $ = (id) => document.getElementById(id);

/** An element: h("button", { class: "sm", onclick }, "Load"). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el[k] = v;
    else if (k === "class") el.className = v;
    else if (k === "hidden" || k === "disabled" || k === "checked" || k === "required") el[k] = !!v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const ICONS = { more: "M5 12h.01M12 12h.01M19 12h.01", close: "M6 6l12 12M18 6L6 18", right: "M9 5l7 7-7 7" };
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ic");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  for (const [k, v] of Object.entries({ fill: "none", stroke: "currentColor", "stroke-width": name === "more" ? 3 : 1.75, "stroke-linecap": "round", "stroke-linejoin": "round" })) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { "content-type": "application/json", ...options.headers }, credentials: "same-origin" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error?.message ?? `Request failed (${res.status}).`), { code: body.error?.code });
  return body;
}
const post = (path, body = {}) => api(path, { method: "POST", body: JSON.stringify(body) });

// An action's error stays in the banner until the user clicks it away or acts again; a refresh's error clears with the next good refresh.
let kept = false;
function show(error, keep = false) {
  if (!error && kept) return;
  kept = !!error && keep;
  $("error-text").textContent = error ? error.message ?? String(error) : "";
  $("error").hidden = !error;
}
const failed = (error) => show(error, true);
function dismiss() {
  kept = false;
  show();
}
$("error-dismiss").replaceChildren(icon("close"));
$("error-dismiss").addEventListener("click", dismiss);

/** Sizes as Lyrica writes them: "812.0 GB", "1.31 TB", "420 MB". */
function size(bytes) {
  if (bytes == null) return "?";
  if (bytes <= 0) return "0 GB";
  if (bytes >= 2 ** 40) return `${(bytes / 2 ** 40).toFixed(2)} TB`;
  if (bytes >= 0.1 * 2 ** 30) return `${(bytes / 2 ** 30).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 2 ** 20))} MB`;
}
const num = (n) => h("span", { class: "num" }, typeof n === "number" ? n.toLocaleString("en") : n);
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
function duration(seconds) {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}
/** A facts line: values joined by " · ". */
const facts = (...parts) => h("p", { class: "facts" }, parts.filter(Boolean).flatMap((p, i) => (i ? [h("span", {}, "·"), p] : [p])));
const state = (word, dot, title) => h("span", { class: "state", title }, h("span", { class: `dot ${dot}` }), word);

/** Runs an action, then refreshes; a failure shows in the banner. */
const act = (fn) => () => {
  dismiss();
  return Promise.resolve(fn()).then(() => refresh(true), failed);
};
const button = (label, fn, cls = "sm") => h("button", { type: "button", class: cls, onclick: act(fn) }, label);

// ---- Menus, the drawer and the confirmation dialog ----

let openMenu = null;
function closeMenu() {
  openMenu?.previousElementSibling?.setAttribute("aria-expanded", "false");
  openMenu?.remove();
  openMenu = null;
}
document.addEventListener("click", (e) => {
  if (openMenu && !openMenu.parentElement.contains(e.target)) closeMenu();
});

/** The ⋯ menu for a row's rare actions: [label, action, { danger }]. */
function rowMenu(label, items, id) {
  const wrap = h("div", { class: "row-menu" });
  const toggle = h("button", { type: "button", class: "icon sm", "aria-label": `More for ${label}`, title: `More for ${label}`, "aria-haspopup": "menu", "aria-expanded": "false" }, icon("more"));
  if (id) toggle.id = id;
  toggle.onclick = () => {
    const was = openMenu?.parentElement === wrap;
    closeMenu();
    if (was) return;
    openMenu = h("div", { class: "menu", role: "menu" },
      items.filter(Boolean).map(([text, fn, opts = {}]) => h("button", { type: "button", role: "menuitem", class: opts.danger ? "danger" : undefined, title: opts.title,
        // A disabled item stays focusable and says why when pressed (its tooltip, which a phone never shows).
        "aria-disabled": opts.disabled ? "true" : undefined, onclick: () => {
          closeMenu();
          if (id) toggle.focus({ preventScroll: true });
          if (opts.disabled) { fn(); render(); } else act(fn)();
        } }, text)));
    wrap.append(openMenu);
    toggle.setAttribute("aria-expanded", "true");
    const rect = openMenu.getBoundingClientRect();
    if (rect.left < 8) { openMenu.style.right = "auto"; openMenu.style.left = "0"; }
    if (rect.bottom > innerHeight && wrap.getBoundingClientRect().top > rect.height + 8) {
      openMenu.style.top = "auto";
      openMenu.style.bottom = "calc(100% + 4px)";
    }
    openMenu.onkeydown = (e) => {
      if (e.key === "Escape") { closeMenu(); toggle.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = e.key === "ArrowDown" ? e.target.nextElementSibling ?? openMenu.firstChild : e.target.previousElementSibling ?? openMenu.lastChild;
        next.focus();
      }
    };
    openMenu.firstChild?.focus({ preventScroll: true });
  };
  wrap.append(toggle);
  return wrap;
}

/** Asks first: the sentence and two buttons. Resolves true on the action. */
function confirmFirst(text, ok, danger = false, title = null) {
  const dlg = $("confirm");
  $("confirm-title").textContent = title ?? "";
  $("confirm-title").hidden = !title;
  $("confirm-text").replaceChildren(text);
  dlg.setAttribute("aria-labelledby", title ? "confirm-title" : "confirm-text");
  $("confirm-ok").textContent = ok;
  $("confirm-ok").className = danger ? "danger primary" : "primary";
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true }));
}

let drawer = null;
function closeDrawer() {
  if (!drawer) return;
  drawer.scrim.remove();
  drawer.form.remove();
  $("main").inert = false;
  drawer.opener.focus({ preventScroll: true });
  drawer = null;
}
/** Edits one thing in context: a title, its facts, the fields and one Save. save() throws to keep it open. */
function openDrawer({ title, sub, fields, save, saveLabel = "Save", saveTitle, alt }) {
  closeDrawer();
  const error = h("p", { class: "error", role: "alert", hidden: true });
  // `alt`, a second way to save ({ label, title, run }), sits before Save.
  const form = h("form", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-label": title },
    h("div", { class: "drawer-head" },
      h("div", { class: "head-title" }, h("h2", {}, title), sub ? h("p", { class: "facts" }, sub) : null),
      h("button", { type: "button", class: "icon sm", "aria-label": "Close", title: "Close", onclick: closeDrawer }, icon("close"))),
    h("div", { class: "drawer-body" }, fields, error),
    h("div", { class: "drawer-foot" },
      alt ? h("button", { type: "button", title: alt.title, onclick: () => submit(alt.run) }, alt.label) : null,
      h("button", { type: "submit", class: "primary", title: saveTitle }, saveLabel)));
  form.onsubmit = (e) => {
    e.preventDefault();
    submit(save);
  };
  function submit(run) {
    error.hidden = true;
    Promise.resolve(run()).then((keep) => {
      if (keep === false) return;
      closeDrawer();
      refresh(true);
    }, (err) => {
      error.textContent = err.message;
      error.hidden = false;
      error.scrollIntoView({ block: "nearest" });
    });
  }
  // A block body: a handler property that returns false cancels the key, so no field could be typed in.
  form.onkeydown = (e) => {
    if (e.key === "Escape") closeDrawer();
  };
  const scrim = h("div", { class: "scrim", onclick: closeDrawer });
  drawer = { scrim, form, opener: document.activeElement };
  $("main").inert = true;
  document.body.append(scrim, form);
  // The first field may be a hidden GPU checkbox. Close is visible and leaves the phone keyboard down.
  form.querySelector(".drawer-head button").focus();
}

const field = (label, input, title) => h("label", { class: "field", title }, h("span", {}, label), input);

// ---- State and refreshing ----

const nothing = () => ({ me: null, status: null, models: [], pipelines: [], downloads: [], recipes: [], starters: [], textStarters: [], usage: [], clients: [], code: null, api: null, apiError: null, hub: { source: "huggingface", repo: "", token: "", url: "", sha: "", listing: null } });
const S = nothing();
// What the user has set on the page: searches, chips, open groups (true or false once toggled), the picked starters.
const UI = { textQ: "", textShow: "all", open: new Map(), source: "starters", q: "", show: "all", does: "all", pick: {},
  // API access: the key while its card is open (until Done; never fetched again), the model and Share prompt cache picked while off,
  // and the model whose disabled action was tapped, to show why on a phone.
  apiKey: null, apiModel: null, apiShare: false, modelWhy: null, apiFailed: null,
  // The first-run Engines page: the engines ticked, ComfyUI (or stable-diffusion.cpp in its place) to begin with.
  engines: null };

const SECTIONS = [
  ["overview", "Overview"], ["text", "Text models"], ["images", "Image models"], ["engines", "Engines"], ["downloads", "Downloads"], ["usage", "Usage"], ["servers", "Lyrica servers"], ["api", "API access"], ["password", "Password"],
];
// Pages under a section: the two download pages.
const PAGES = { "download-text": "text", "download-image": "images" };
const ownerOnly = new Set(["servers", "api", "password"]);
const page = () => (location.hash.slice(1) in PAGES ? location.hash.slice(1) : null);
const section = () => {
  const want = PAGES[location.hash.slice(1)] ?? location.hash.slice(1);
  const allowed = sections().map(([k]) => k);
  // A new host whose engines install.sh left to be chosen here opens on them.
  return allowed.includes(want) ? want : enginesUnasked() ? "engines" : "overview";
};
/** The sections shown: a paired Lyrica server has none of the owner's, and a host from before the choice of engines has no Engines. */
const sections = () => SECTIONS.filter(([k]) => (S.me?.access !== "client" || !ownerOnly.has(k)) && (k !== "engines" || S.status?.engineChoice));
window.addEventListener("hashchange", () => {
  closeMenu();
  // A download page starts from its starters, with nothing searched or picked.
  Object.assign(UI, { source: "starters", q: "", show: "all", does: "all", pick: {} });
  S.hub.listing = null;
  S.hub.token = "";
  closeDrawer();
  render();
});

/** Something the user has open, which a timed refresh mustn't redraw under them. */
const busy = () => !!(drawer || openMenu || $("confirm").open || deletingModels.size || document.activeElement?.closest?.("#content form"));
const going = (d) => ["queued", "downloading", "uploading", "verifying"].includes(d.state);

async function refresh(force = false) {
  if (!force && busy()) return;
  const code = S.code;
  const me = await api("/dashboard/me");
  S.me = me;
  if (me.access === null) {
    // Signed out: nothing read, and no key or pairing code, stays for the browser's Back to show.
    Object.assign(S, nothing(), { me });
    UI.apiKey = null;
    closeMenu();
    closeDrawer();
    $("content").replaceChildren();
    $("login").hidden = false;
    $("main").hidden = true;
    $("login-name").textContent = me.name;
    $("login-fingerprint").textContent = me.fingerprint;
    $("login-unset").hidden = me.passwordSet;
    return;
  }
  const [status, models, downloads, recipes, starters, textStarters, usage, clients, access] = await Promise.all([
    api("/host/v1/status"),
    api("/host/v1/models").catch(() => ({ models: [] })),
    api("/host/v1/downloads").catch(() => ({ downloads: [] })),
    api("/host/v1/recipes").catch(() => ({ recipes: [] })),
    api("/host/v1/starters").catch(() => ({ starters: [] })),
    api("/host/v1/text-starters").catch(() => ({ starters: [] })),
    api("/host/v1/usage").catch(() => ({ models: [] })),
    me.access === "client" ? { clients: [] } : api("/dashboard/clients"),
    me.access === "client" ? { apiAccess: null } : api("/dashboard/api-access").catch(() => ({ apiAccess: null })),
  ]);
  // Signed out while this one read.
  if (S.me?.access === null) return;
  Object.assign(S, { status, models: models.models.filter((m) => m.kind !== "translate"), pipelines: models.models.filter((m) => m.kind === "translate"), downloads: downloads.downloads, recipes: recipes.recipes.filter((r) => r.state !== "ignored"), starters: starters.starters, textStarters: textStarters.starters, usage: usage.models, clients: clients.clients, api: access.apiAccess, apiError: access.lastError ?? null });
  // The code goes once the host no longer takes it: used, run out, or replaced by a newer one.
  if (code && S.code === code && clients.pairing?.expiresAt !== code.expiresAt) S.code = null;
  show();
  if (!busy() || force) render();
}

// ---- The header ----

const STATES = { running: ["Running", "up"], pausing: ["Pausing", "away", "Finishing the current job."], paused: ["Paused", "away"], restarting: ["Restarting", "info"] };
const BACKENDS = { cuda: "CUDA", rocm: "ROCm", vulkan: "Vulkan" };

/** An update's step as the host's state, in Lyrica's words (web/src/Models.tsx, stateOf). */
const UPDATE_STEPS = { fetching: "Fetching", draining: "Draining", building: "Building", "rolling-back": "Rolling back" };
/** The updater is replacing what runs, so the host's own state isn't the person's to change: not while it only gets new engines' images. */
const beingReplaced = () => updaterBusy() && !(S.status.update.engines && ["requested", "fetching", "downloading"].includes(S.status.update.state));
function hostState() {
  const { state, update } = S.status;
  if (!beingReplaced()) return STATES[state] ?? [state, ""];
  if (update.models) return ["Changing folders", "info"];
  if (update.engines) return ["Changing engines", "info"];
  return [UPDATE_STEPS[update.state] ?? "Updating", "info", update.tag && `Updating to ${update.tag.startsWith("update/") ? update.tag : "the latest merge"}`];
}

function renderHead() {
  const { me, status } = S;
  $("login").hidden = true;
  $("main").hidden = false;
  document.title = `${me.name} · Lyrica model host`;
  $("name").textContent = me.name;
  $("fingerprint").textContent = me.fingerprint;
  const [word, dot, why] = hostState();
  $("state").replaceWith(Object.assign(state(word, dot, why), { id: "state" }));
  $("facts").replaceChildren(...facts(
    status.version ? h("span", {}, "version ", h("code", {}, status.version)) : null,
    ((list) => list.length > 1
      ? h("span", { title: list.map(folderLine).join("\n") }, "models folders ", h("code", {}, list[0].path), " +", num(list.length - 1))
      : h("span", { title: status.modelsFoldersSetBy === "nixos" ? NIX_FOLDERS : FOLDER_HOW }, "models folder ", h("code", {}, list[0].path)))(foldersOf()),
    h("span", {}, num(size(totalFree())), " free"),
    status.backend ? h("span", {}, BACKENDS[status.backend] ?? status.backend) : null,
  ).childNodes);
  const running = status.state === "running";
  const off = beingReplaced() ? "The host is updating." : undefined;
  $("head-actions").replaceChildren(
    h("button", { type: "button", class: "sm", disabled: !!off || status.state === "restarting", title: off, onclick: act(() => post(running ? "/host/v1/pause" : "/host/v1/resume")) }, running ? "Pause" : "Resume"),
    rowMenu(me.name, [
      ["Restart…", off ? () => failed(new Error(off)) : async () => (await confirmFirst(`Restart ${me.name}? Queued requests fail, and pinned models load again.`, "Restart")) && post("/host/v1/restart"), { disabled: !!off, title: off }],
      me.access === "password" && ["Sign out", () => post("/dashboard/logout")],
    ]),
  );
  const problems = status.problems ?? [];
  const unmounted = foldersOf().filter((f) => f.unmounted);
  const dups = status.duplicates ?? [];
  $("problems").hidden = !problems.length && !unmounted.length && !dups.length;
  $("problems").replaceChildren(...problems.map((p) => h("p", { class: "warn-text" }, p)),
    ...unmounted.map((f) => h("p", { class: "warn-text" }, "Models folder ", h("code", {}, f.name), " not mounted at ", h("code", {}, f.path), ". Mount the drive, then restart the host.")),
    // A path two folders hold: the first folder's copy is the one served.
    ...(dups.length ? [h("p", { class: "warn-text" }, `${dups.length} ${dups.length === 1 ? "file is" : "files are"} in two folders: `,
      dups[0].folders[0] === "Main" ? "Main" : h("code", {}, dups[0].folders[0]), `'s copy is used, and the other once it goes. Delete one copy${dups.length === 1 ? "" : " of each"}. `,
      h("button", { type: "button", class: "link", "aria-expanded": String(!!UI.dupsOpen), onclick: () => { UI.dupsOpen = !UI.dupsOpen; render(); } }, UI.dupsOpen ? "Hide files" : "Show files")),
    UI.dupsOpen ? h("ul", { class: "dups" }, dups.map((d) => h("li", {}, h("code", {}, d.path), " ", h("span", { class: "cap" }, `in ${d.folders.join(" and ")}`)))) : null] : []));

  const queue = S.downloads.filter(going).length;
  const current = section();
  $("subnav").replaceChildren(...sections().map(([k, label]) =>
    h("a", { href: `#${k}`, "aria-current": k === current ? "page" : undefined }, label,
      k === "downloads" && queue ? h("span", { class: "badge", "aria-label": `${queue} running` }, String(queue)) : null)));
  // On a phone the sections are a scrolling row: the current one stays in view.
  $("subnav").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function render() {
  if (!S.status) return;
  renderHead();
  const draw = page() ? () => downloadPage(page() === "download-text" ? "text" : "image")
    : { overview, text: textModels, images: imageModels, engines: enginesSection, downloads: downloadsSection, usage: usageSection, servers: serversSection, api: apiSection, password: passwordSection }[section()];
  // A redraw keeps the keyboard where it was: the search box and its caret, a chip, a group's heading.
  const at = document.activeElement?.closest?.("#content") ? document.activeElement : null;
  const caret = at?.type === "search" ? at.selectionStart : null;
  // A password being typed is in its field alone, so a redraw would lose it: the Password page waits until it's empty.
  if (draw === passwordSection && [...document.querySelectorAll("#password-form input")].some((x) => x.value)) return;
  $("content").replaceChildren(...draw().filter(Boolean));
  const again = at?.id ? document.getElementById(at.id) : null;
  again?.focus();
  if (again && caret != null) again.setSelectionRange(caret, caret);
}

/** A section's head: its title, a facts line under it, its actions at the right. */
const sectionHead = (title, sub, ...actions) => h("div", { class: "section-head" }, h("div", { class: "st" }, title, sub), actions);
/** A model as a line shows it, as Lyrica does: its file's name without the extension, the whole ID as the tooltip. */
const WEIGHTS = /\.(gguf|safetensors|bin)$/i;
/** A quantisation at the end of a file's name, as Lyrica's shortModel (web/src/ModelLabel.tsx). */
const QUANT = /[-_.]((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32|FP8|FP16|MXFP4(?:_MOE)?|NVFP4|AWQ|GPTQ|INT[48]))$/i;
/** A file's short name, as Lyrica's: "DeepSeek V4.1 Flash · IQ2_XXS", without folders, extension or shard suffix. */
const shortFile = (id) => {
  const last = id.split("/").pop() || id;
  const file = WEIGHTS.test(last);
  const stem = last.replace(WEIGHTS, "").replace(/-\d{5}-of-\d{5}$/, "");
  const q = QUANT.exec(stem);
  const base = (q && q.index > 0 ? stem.slice(0, q.index) : stem) || stem;
  const name = file ? base.replaceAll(/[-_]+/g, " ").trim() || base : base;
  return q && q.index > 0 ? `${name} · ${q[1]}` : name;
};
const short = (id) => S.models.find((m) => m.id === id)?.displayName || shortFile(id);
const shortName = (id) => h("span", { title: short(id) === id ? undefined : id }, short(id));
/** A loaded model from the status: an image recipe by its name (its ID in the tooltip), a file by its short ID. */
const loadedName = (m) => (m.name ? h("span", { title: m.id }, m.name) : shortName(m.id));
const plural = (count, one, many) => [num(count), ` ${count === 1 ? one : many}`];
/** A toggle that stays pressed: a chip, or a button of a segmented control. Its id lets a redraw keep the focus on it. */
const toggle = (id, label, pressed, on, cls) => h("button", { type: "button", id, class: cls, "aria-pressed": String(pressed), onclick: () => { on(); render(); } }, label);
const search = (id, key, label, placeholder) => h("input", { type: "search", id, "aria-label": label, placeholder, value: UI[key], oninput: (e) => { UI[key] = e.target.value; render(); } });
/** A collapsible group: open by `open` until the user toggles it, then as they left it; `force` opens it whatever they did. */
function group(key, open, name, count, rows, force = false) {
  const isOpen = force || (UI.open.get(key) ?? open);
  const summary = h("summary", { id: `group-${key}`, onclick: (e) => { e.preventDefault(); UI.open.set(key, !isOpen); render(); } }, icon("right"), h("span", { class: "group-name" }, name), h("span", { class: "cap" }, count));
  return h("details", { class: "group", open: isOpen ? "" : undefined }, summary, isOpen ? rows : null);
}

// ---- GPUs ----

const SERVERS = [["llamacpp", "llama.cpp"], ["vllm", "vLLM"], ["images", "Images"], ["speech", "Speech"]];
/** The most requests Maya serves at once (its --parallel; the host refuses more). */
const MAYA_PARALLEL = 8;

/** "loading, 64%", as Lyrica's host card says it: how much of the model's files the server has read from disk. */
function loadingWord(id) {
  const model = S.models.find((m) => m.id === id);
  if (model?.calibrating) return "calibrating DSpark";
  const l = model?.loading;
  return l?.of ? `loading, ${Math.min(100, Math.floor((100 * l.read) / l.of))}%` : "loading";
}

function overview() {
  const { gpus: list, servers } = S.status;
  const loaded = S.models.filter((m) => m.state === "loaded").length, loading = S.models.filter((m) => m.state === "loading").length;
  const pinned = S.models.filter((m) => m.pinned || m.apiAccess).length, images = S.recipes.filter((r) => r.state === "confirmed").length;
  const used = list.reduce((n, g) => n + g.vram.used, 0), total = list.reduce((n, g) => n + g.vram.total, 0);
  const [usedN, usedUnit] = size(used).split(" ");
  const running = S.downloads.filter(going).length;
  const tile = (href, label, value, sub) => h(href ? "a" : "div", { class: "tile", href }, h("span", { class: "k" }, label), h("span", { class: "v" }, value), h("span", { class: "s" }, sub));
  const dots = (...parts) => parts.filter(Boolean).flatMap((p, i) => (i ? [" · ", p] : [p])).flat();
  const head = sectionHead(h("h2", {}, "Overview"), null,
    h("div", { class: "legend" }, h("span", {}, h("i", { class: "seg-pinned" }), "Pinned"), h("span", {}, h("i", { class: "seg-loaded" }), "Loaded on demand"),
      S.status.systemRam?.allowance ? h("span", {}, h("i", { class: "seg-ram" }), "In system RAM") : null));
  const tiles = h("div", { class: "tiles" },
    list.length ? tile(null, "GPU memory", [h("b", {}, usedN), usedUnit === size(total).split(" ")[1] ? null : ` ${usedUnit}`, " of ", num(size(total))], plural(list.length, "GPU", "GPUs")) : null,
    tile("#text", "Models", [h("b", {}, String(loaded)), " of ", num(S.models.length), " loaded"],
      dots(pinned ? [num(pinned), " pinned"] : null, loading ? [num(loading), " loading"] : null, plural(images, "image model", "image models"))),
    ((folders, free) => tile("#downloads", folders.length > 1 ? "Models folders" : "Models folder", [h("b", {}, free.split(" ")[0]), " ", num(free.split(" ")[1]), " free"],
      h("span", {}, folders.length > 1 ? h("span", { class: "flist" }, folders.map((f) => h("span", f.unmounted ? { class: "warn-text" } : {}, f.name, " ", ...(f.unmounted ? ["not mounted"] : [num(size(f.free ?? 0)), " free"])))) : null,
        h("span", {}, running ? [num(running), " downloading"] : "no downloads running"))))(foldersOf(), size(totalFree())));
  if (!list.length) return [head, tiles, h("p", { class: "empty" }, "No GPUs found."), ...cpu(), ...systemRam()];
  return [head, tiles, ...list.map((g) => {
    const allowed = SERVERS.filter(([s]) => servers.includes(s) && g.settings.servers.includes(s)).map(([, l]) => l);
    const waiting = [["chat", g.queue.chat], ["image", g.queue.image], ["background", g.queue.background]].filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
    return h("section", { class: "card" },
      h("div", { class: "gpu-line" },
        h("h3", {}, "GPU ", num(g.index), ` · ${g.name}`, ...(g.pciId ? [" · ", num(g.pciId)] : [])),
        g.settings.excluded ? h("span", { class: "pill warn", title: "Nothing loads on it." }, "left out") : null,
        h("button", { type: "button", class: "sm", onclick: () => editGpu(g) }, "Edit")),
      facts(h("span", {}, num(size(g.vram.used)), " of ", num(size(g.vram.total)), " used"),
        g.integrated ? h("span", {}, "integrated") : null,
        h("span", {}, allowed.length ? allowed.join(", ") : "no servers"),
        h("span", {}, "keeps ", num(size(g.settings.keepFree)), " free")),
      h("div", { class: "bar", role: "img", "aria-label": `${size(g.vram.used)} of ${size(g.vram.total)} used` },
        g.models.map((m) => h("span", { class: m.pinned ? "seg-pinned" : "seg-loaded", style: `width:${Math.min(100, (100 * m.vram) / g.vram.total)}%`, title: `${m.name ?? short(m.id)}: ${size(m.vram)}` }))),
      g.models.length ? h("ul", { class: "model-list" }, g.models.map((m) =>
        h("li", {}, loadedName(m),
          h("span", { class: "muted" }, `(${[m.state === "loading" ? loadingWord(m.id) : m.pinned ? "pinned" : "loaded", m.busy ? "busy" : null, m.gpus.length > 1 ? `split over GPUs ${m.gpus.join(" and ")}` : null].filter(Boolean).join(" · ")})`),
          h("span", { class: "num muted" }, size(m.vram)),
          m.pinned ? null : button(m.state === "loading" ? "Cancel" : "Unload", () => post("/host/v1/models/unload", { model: m.id }))))) : null,
      waiting.length ? h("p", { class: "facts" }, `Waiting: ${waiting.join(", ")}`) : null);
  }), ...cpu(), ...systemRam()];
}

/** The CPU, as a card after the GPUs: its cores and threads, the machine's memory, and the servers that run on it. */
function cpu() {
  const m = S.status.machine;
  if (!m) return [];
  const on = SERVERS.filter(([s]) => (S.status.cpuServers ?? []).includes(s)).map(([, l]) => l);
  return [h("section", { class: "card" },
    h("div", { class: "gpu-line" }, h("h3", {}, "CPU", ...(m.cpu ? [` · ${m.cpu}`] : []))),
    facts(h("span", {}, num(m.cores), " cores"), h("span", {}, num(m.threads), " threads"), h("span", {}, num(size(m.memory)), " RAM"),
      on.length ? h("span", {}, on.join(", ")) : null))];
}

const RAM_TIP = "Memory a llama.cpp model may keep in system RAM when it doesn't fit the GPUs. It runs slower. Empty is off. vLLM and image models don't use it.";

/** The system RAM allowance, as a card after the GPUs: what spilled models keep there, and Edit. */
function systemRam() {
  const r = S.status.systemRam;
  if (!r || !S.status.servers.includes("llamacpp")) return [];
  return [h("section", { class: "card" },
    h("div", { class: "gpu-line" }, h("h3", { title: RAM_TIP }, "System RAM"),
      r.allowance ? null : h("span", { class: "pill" }, "off"),
      h("button", { type: "button", class: "sm", onclick: () => editRam(r) }, "Edit")),
    facts(r.allowance ? h("span", {}, num(size(r.used)), " of ", num(size(r.allowance)), " used") : null, h("span", {}, "llama.cpp")),
    r.allowance ? h("div", { class: "bar", role: "img", "aria-label": `${size(r.used)} of ${size(r.allowance)} used` },
      r.models.map((m) => h("span", { class: "seg-ram", style: `width:${Math.min(100, (100 * m.ram) / r.allowance)}%`, title: `${m.name ?? short(m.id)}: ${size(m.ram)}` }))) : null,
    r.models.length ? h("ul", { class: "model-list" }, r.models.map((m) => h("li", {}, loadedName(m), h("span", { class: "num muted" }, size(m.ram))))) : null)];
}

function editRam(r) {
  const most = Math.floor(r.most / 2 ** 30);
  const input = h("input", { type: "number", min: "0", max: String(most), step: "1", placeholder: "Off", value: r.allowance ? String(Math.round(r.allowance / 2 ** 30)) : "", class: "num" });
  openDrawer({
    title: "System RAM",
    sub: [h("span", {}, num(size(r.total)), " in this machine")],
    fields: [field("System RAM (GB)", h("span", { class: "with-unit" }, input, h("span", { class: "muted" }, "of ", num(most))), RAM_TIP)],
    save: () => {
      const gb = input.value.trim() ? Math.min(most, Math.max(0, Math.round(Number(input.value) || 0))) : 0;
      return api("/host/v1/memory", { method: "PUT", body: JSON.stringify({ systemRam: gb * 2 ** 30 }) });
    },
  });
}

function editGpu(g) {
  const boxes = SERVERS.filter(([s]) => S.status.servers.includes(s)).map(([s, label]) => [s, h("input", { type: "checkbox", checked: g.settings.servers.includes(s) }), label]);
  const keep = h("input", { type: "number", min: "0", step: "0.5", value: (g.settings.keepFree / 2 ** 30).toFixed(1), class: "num" });
  const out = h("input", { type: "checkbox", checked: g.settings.excluded });
  openDrawer({
    title: `GPU ${g.index}`,
    sub: [h("span", {}, g.name)],
    fields: [
      h("fieldset", {}, h("legend", {}, "Servers"), boxes.map(([, box, label]) => h("label", { class: "check" }, box, label))),
      field("Keep free (GB)", keep, "Memory loads leave unused, for the system or other programs."),
      h("label", { class: "check", title: "Nothing loads on it." }, out, "Left out"),
    ],
    save: () => api(`/host/v1/gpus/${g.index}`, { method: "PUT", body: JSON.stringify({ servers: boxes.filter(([, b]) => b.checked).map(([s]) => s), keepFree: Math.round(Number(keep.value) * 2 ** 30), excluded: out.checked }) }),
  });
}

// ---- Models ----

const KINDS = { chat: "chat", embedding: "embedding", rerank: "reranker", transcribe: "transcription", speak: "voice" };
const SERVER_NAMES = { ...Object.fromEntries(SERVERS), whispercpp: "whisper.cpp" };
/** The engines that serve some models in llama.cpp's place. */
const ENGINE_SERVERS = { maya: "Maya", strata: "Strata" };
/** A model's or starter's server, by name; the engine's for one it serves in llama.cpp's place. */
const serverName = (x) => (ENGINE_SERVERS[x.engine] ?? SERVER_NAMES[x.server] ?? x.server);

/** Load waits for the whole load; one stopped with Cancel is no error to show. */
const loadModel = (id) => post("/host/v1/models/load", { model: id }).catch((e) => {
  if (e.code !== "load_cancelled") throw e;
});

// Keep the same live status through redraws: the row's controls give way to it while the host unloads and removes files.
const deletingModels = new Map();
async function duringDeletion(key, name, remove) {
  if (deletingModels.has(key)) return;
  const row = h("div", { class: "delete-progress", role: "status", "aria-label": `Deleting ${name}` }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", {}, "Deleting"));
  deletingModels.set(key, row);
  render();
  try {
    await remove();
  } finally {
    deletingModels.delete(key);
    render();
  }
}

/** Every file of the model, downloaded or not (the host lists its shards or its folder); the person asked. */
async function deleteModel(m) {
  const params = new URLSearchParams({ model: m.id });
  const { files, folder, preview } = await api(`/host/v1/models/files?${params}`);
  if (!files.length) throw new Error("No files found for this model.");
  if (section() !== "text" || page() || $("confirm").open || drawer || deletingModels.has(m.id)) return;
  const load = m.state === "loaded" ? " The host unloads it first." : m.state === "loading" ? " Loading stops first." : "";
  const body = h("div", { class: "delete-model" },
    h("p", {}, "All connected servers lose this copy." + load),
    facts(folder ? h("span", {}, "Folder ", h("code", {}, folder)) : null, h("span", {}, plural(files.length, "file", "files")), num(size(files.reduce((sum, f) => sum + f.size, 0)))),
    h("div", { class: "delete-files" }, files.map((f) => h("code", {}, f.path))));
  if (!await confirmFirst(body, "Delete", true, `Delete ${short(m.id)} from ${S.me.name}?`)) return;
  await duringDeletion(m.id, short(m.id), async () => {
    if (preview) params.set("preview", preview);
    const done = await api(`/host/v1/models/files?${params}`, { method: "DELETE" });
    // A refusal after a file went: say how many went and which file stopped it. Keep it visible when act() refreshes.
    if (done.left) {
      failed(new Error(`${done.deleted.length} of ${files.length} files deleted. ${done.left.files[0]} — ${done.left.reason}`));
      $("error").scrollIntoView({ block: "nearest" });
    }
  });
}

function textModels() {
  const loaded = S.models.filter((m) => m.state !== "unloaded");
  const head = sectionHead(h("h2", {}, "Text models"), facts(h("span", {}, plural(S.models.length, "model", "models")), h("span", {}, num(S.models.filter((m) => m.state === "loaded").length), " loaded"),
    loaded.length - S.models.filter((m) => m.state === "loaded").length ? h("span", {}, num(S.models.filter((m) => m.state === "loading").length), " loading") : null),
    h("button", { type: "button", onclick: act(() => post("/host/v1/scan")) }, "Scan the folder"), h("a", { class: "button primary", href: "#download-text" }, "Download text model"));
  if (!S.models.length) return [head, h("ul", { class: "list" }, h("li", { class: "empty" }, "No text or voice models in the models folder."))];
  const cpu = S.status.cpuServers ?? [];
  const words = UI.textQ.trim().toLowerCase().split(" ").filter(Boolean);
  const kept = (UI.textShow === "loaded" ? loaded : S.models).filter((m) => words.every((w) => `${m.id} ${m.displayName ?? ""} ${KINDS[m.kind] ?? m.kind} ${serverName(m)}`.toLowerCase().includes(w)));
  const filters = h("div", { class: "filters" }, search("text-q", "textQ", "Search text models", "Search by name"),
    h("div", { class: "chip-row", role: "group", "aria-label": "Show" },
      [["all", "All", S.models.length], ["loaded", "Loaded", loaded.length]].map(([k, label, count]) => toggle(`text-show-${k}`, [label, " ", num(count)], UI.textShow === k, () => (UI.textShow = k), "chip"))));
  return [head, filters, h("ul", { class: "list" }, kept.length ? kept.map((m) => {
    const where = cpu.includes(m.server) ? "CPU" : m.placement.mode === "auto" ? "placed automatically" : `GPU ${m.placement.gpus.join("+")}`;
    // While loading, how much of the model has been read from disk; a model already in the page cache reads nothing and shows no percent.
    const pct = m.state === "loading" && m.loading?.of ? Math.min(100, Math.floor((100 * m.loading.read) / m.loading.of)) : null;
    const [word, dot] = m.state === "loaded" ? ["Loaded", "up"] : m.state === "loading" ? [m.calibrating ? "Calibrating DSpark" : pct == null ? "Loading" : h("span", {}, "Loading ", num(`${pct}%`)), "info"] : ["Unloaded", ""];
    const reading = pct == null ? undefined : `${size(m.loading.read)} of ${size(m.loading.of)} read from disk`;
    const blocked = m.apiAccess ? API_SERVES : m.pinned ? "Unpin before deleting." : null;
    return h("li", {},
      h("div", { class: "main" },
        h("div", { class: "name" }, shortName(m.id), m.pinned ? h("span", { class: "pill" }, "pinned") : null,
          m.apiAccess ? h("a", { class: "pill", href: "#api", title: API_SERVES }, "API") : null, needsPill(lackingEngine(m.id))),
        facts(h("span", {}, KINDS[m.kind] ?? m.kind), h("span", {}, serverName(m)), num(size(m.size)), h("span", {}, where),
          foldersOf().length > 1 && m.folder ? h("span", {}, "in ", h("code", {}, m.folder)) : null,
          m.capabilities?.speak ? h("span", {}, num(m.capabilities.speak.voices.length), " voices") : null,
          m.contextLength ? h("span", {}, num(m.contextLength), " context") : null,
          m.stretch ? h("span", {}, "stretch ×", num(m.stretch)) : null,
          m.kvBytes ? h("span", {}, "KV ", num(size(m.kvBytes))) : null),
        UI.modelWhy === m.id && blocked ? h("p", { class: "cap", role: "status" }, blocked) : null,
        engineWaitLine(lackingEngine(m.id))),
      deletingModels.get(m.id) ?? h("div", { class: "actions" },
        state(word, dot, reading),
        lackingEngine(m.id) ? engineButton(lackingEngine(m.id))
          : m.state === "unloaded" ? button("Load", () => loadModel(m.id))
          : m.apiAccess ? servedButton(m, m.state === "loading" ? "Cancel" : "Unload")
          : h("button", { type: "button", class: "sm", disabled: m.pinned, title: m.pinned ? "Unpin it first." : undefined, onclick: act(() => post("/host/v1/models/unload", { model: m.id })) }, m.state === "loading" ? "Cancel" : "Unload"),
        h("button", { type: "button", class: "link sm", onclick: () => editModel(m).catch(failed) }, "Settings"),
        rowMenu(short(m.id), [
          ["Rename…", () => renameModel(m)],
          m.apiAccess && m.pinned ? ["Unpin", () => { UI.modelWhy = m.id; }, { disabled: true, title: API_SERVES }]
            : [m.pinned ? "Unpin" : "Pin", () => post("/host/v1/models/pin", { model: m.id, pinned: !m.pinned })],
          m.state !== "unloaded" && ["Reload", () => post("/host/v1/models/reload", { model: m.id })],
          ["Delete from host…", () => {
            if (blocked) { UI.modelWhy = m.id; return; }
            return deleteModel(m);
          }, { danger: true, disabled: !!blocked, title: blocked }],
        ], `model-menu-${encodeURIComponent(m.id)}`)));
  }) : h("li", { class: "empty" }, "No models match."))];
}

/** The engine a model here needs that isn't installed, if this machine could run it. */
const lackingEngine = (id) => S.status.engineChoice?.engines.find((e) => !e.installed && e.models.some((m) => m.id === id));
const engineComing = (e) => updaterBusy() && !!S.status.update.engines?.includes(e.id);
/** "needs vLLM" beside such a model's name. */
const needsPill = (e) => (e ? h("span", { class: engineComing(e) ? "pill info" : "pill warn" }, `${engineComing(e) ? "installing" : "needs"} ${e.name}`) : null);
/** Why its engine can't be installed now, as a line in the model's row. */
const engineWait = (e) => (!e || e.reason || engineComing(e) ? undefined : S.status.engineChoice.locked ?? (updaterBusy() ? "The host is updating." : undefined));
const engineWaitLine = (e) => (engineWait(e) ? h("p", { class: "cap" }, engineWait(e)) : null);
/** Install vLLM…, in place of what the model's row would do with it. */
const engineButton = (e) => {
  return e.reason || engineComing(e) ? null
    : h("button", { type: "button", class: "sm", disabled: !!engineWait(e), onclick: act(() => installEngine(e)) }, `Install ${e.name}…`);
};

/** A starter's missing engine: its pill, why it can't be installed now, and the way to get both with one confirmation. */
function starterEngine(s, bytes, get) {
  const e = s.missing && S.status.engineChoice?.engines.find((x) => x.id === s.missing);
  if (!e || e.installed || engineComing(e)) return null;
  const { free } = S.status.engineChoice;
  const why = free != null && (e.disk ?? 0) * 2 ** 30 > free ? `${e.name} needs ${e.disk} GB on Docker's drive, which has ${size(free)} free.`
    : updaterBusy() ? "The host is updating. Its engines can change once that ends." : undefined;
  return {
    pill: h("span", { class: why ? "pill warn" : "pill" }, `needs ${e.name} engine`), why, download: e.download,
    get: () => installEngine(e, { name: s.name, bytes, get }),
  };
}

/** Downloads a starter's files at its pinned revision (host/src/text-starters.ts). */
const getStarter = (s) => post(`/host/v1/text-starters/${encodeURIComponent(s.id)}/download`, withFolder({}));

const STARTER_GROUPS = { chat: "Chat", embedding: "Embedding", speak: "Voice", transcribe: "Voice" };

/** The text starters the host lists for its servers (host/API.md, "Text starters"), as the download page's choices: a model's sizes share a row. */
function textStarters() {
  const free = freeFor(pickedFolder());
  return S.textStarters.map((s) => {
    const kinds = [KINDS[s.kind], s.vision ? "vision" : null];
    const installed = s.state !== "available";
    const engine = starterEngine(s, s.size, () => getStarter(s));
    return {
      id: s.id, name: s.name, row: s.variantOf ?? s.name, variant: s.variant, group: STARTER_GROUPS[s.kind], words: [...kinds, serverName(s), s.variantOf, s.variant], bytes: s.size, installed,
      facts: [...kinds, serverName(s), [num(size(s.size)), " to download"], s.fits === "cpu" ? "CPU" : ["needs ", num(size(s.needs)), " of GPU memory"]],
      pill: s.state === "here" ? h("span", { class: "pill" }, "existing") : s.state === "downloading" ? h("span", { class: "pill info" }, "downloading")
        : s.size > free ? h("span", { class: "pill warn", title: `${size(s.size)} to download, ${size(free)} free.` }, "not enough space")
        : s.fits === "too_big" ? h("span", { class: "pill warn", title: "More than any GPU here can give it." }, "too big for these GPUs")
        : engine ? engine.pill
        : s.fits === "ram" ? h("span", { class: "pill warn", title: "Runs slower: part of it stays in system RAM." }, "uses system RAM") : null,
      off: installed || s.size > free || s.fits === "too_big" || !!engine?.why,
      engine, get: engine?.get ?? (() => getStarter(s)),
    };
  });
}

// TIPS, the serving settings' tooltips, comes from /serving-tips.js (serving-tips.json), which Lyrica's Serving drawer shows too.
/** The settings that size a model's memory: the Memory group's Reset takes them back to the host's defaults. */
const MEMORY_KEYS = ["contextLength", "stretch", "kvCacheType", "gpuLayers", "systemRam", "layerTable", "flashAttention", "vision", "mmproj", "mtp", "draftMax", "loras"];
/** The settings with a control in the drawer; Other settings holds the rest. */
const CONTROLLED = ["placement", "contextLength", "stretch", "kvCacheType", "systemRam", "layerTable", "flashAttention", "mmproj", "loras", "vision", "mtp", "draftMax", "dspark", "parallel", "batchSize", "maxSeqs", "dtype", "memoryShare", "chatTemplate"];
const GiB = 2 ** 30;
const tokensK = (n) => `${Math.round(n / 1024).toLocaleString("en")}k`;
const gbText = (bytes) => (bytes / GiB).toFixed(1);
const fileName = (path) => path.split("/").pop() ?? path;
/** A label, its control and unit, as Lyrica's Serving rows: `word` is the value's source after the label. */
function srow(label, control, { title, unit, word } = {}) {
  return h("label", { class: "srow" },
    h("span", { class: "lbl" }, h("span", { title }, label), word ? h("span", { class: "cap src" }, word) : null),
    unit ? h("span", { class: "with-unit" }, control, h("span", { class: "unit" }, unit)) : control);
}
const checkRow = (label, box, title) => h("label", { class: "check", title }, box, label, title ? h("span", { class: "sr-only" }, `. ${title}`) : null);
/** A typed number: empty unsets it, a value outside min..max is brought back in when the field is left. */
function numberInput(label, value, { min, max, step = 1, placeholder, whole = true, onValue }) {
  const el = h("input", { type: "number", min: String(min), ...(max !== undefined && max !== Infinity ? { max: String(max) } : {}), step: String(step), class: "num", "aria-label": label, placeholder, value: value ?? "" });
  el.oninput = () => onValue(el.value.trim() === "" ? undefined : Number(el.value));
  el.onblur = () => {
    if (el.value.trim() === "" || !Number.isFinite(Number(el.value))) return;
    const n = Math.min(el.max ? Number(el.max) : Infinity, Math.max(min, whole ? Math.round(Number(el.value)) : Number(el.value)));
    el.value = String(n);
    onValue(n);
  };
  return el;
}

function renameModel(m) {
  const name = h("input", { value: m.displayName ?? "", placeholder: shortFile(m.id), maxlength: 120 });
  openDrawer({
    title: "Rename model",
    sub: [h("code", {}, m.id)],
    fields: [
      field("Display name", name),
      h("p", { class: "cap" }, "Everyone using this host will see this name. Clear the field to restore the original name."),
    ],
    save: () => api("/host/v1/models/display-name", { method: "PUT", body: JSON.stringify({ model: m.id, displayName: name.value.trim() || null }) }),
  });
}

/**
 * A model's serving settings, in the groups, order, labels and tooltips of Lyrica's Serving drawer (docs/ux.md):
 * Placement, Memory, Throughput and Template, then Other settings, collapsed, for keys with no control.
 */
async function editModel(m) {
  let info = await api(`/host/v1/models/settings?model=${encodeURIComponent(m.id)}`);
  const d = JSON.parse(JSON.stringify(info.settings));
  const set = (k, v) => { if (v === undefined) delete d[k]; else d[k] = v; sync(); };
  const maya = info.engine === "maya", strata = info.engine === "strata", llama = m.server === "llamacpp" && !info.engine, vllm = m.server === "vllm";
  const server = ENGINE_SERVERS[info.engine] ?? (llama ? "llama.cpp" : m.server === "vllm" ? "vLLM" : m.server);
  const gpus = S.status.gpus.filter((g) => !g.settings.excluded && (!info.gpus || info.gpus.includes(g.index) || info.settings.placement?.gpus?.includes(g.index)));
  const allowance = S.status.systemRam?.allowance ?? 0;
  const allowGb = Math.floor(allowance / GiB);
  const placement = () => d.placement ?? { mode: "auto" };
  const chosen = () => (placement().mode === "gpus" ? placement().gpus ?? [] : []);
  const place = (next) => set("placement", next.mode === "auto" && !info.settings.placement ? undefined : next);
  const refresh = []; // what to redo when the draft changes: shown or hidden rows, values set by another control
  const sync = () => refresh.forEach((f) => f());

  // ---- Placement ----
  const seg = h("div", { class: "seg", role: "group", "aria-label": "Placement" });
  const segAuto = h("button", { type: "button", onclick: () => place({ mode: "auto" }) }, "Auto");
  const segPick = h("button", { type: "button", onclick: () => placement().mode !== "gpus" && place({ mode: "gpus", gpus: [] }) }, "Choose GPUs");
  seg.append(segAuto, segPick);
  const gpuBoxes = gpus.map((g) => {
    const box = h("input", { type: "checkbox" });
    box.onchange = () => {
      const p = placement();
      if (p.mode !== "gpus") return;
      const list = box.checked ? strata ? [g.index] : [...(p.gpus ?? []), g.index].sort((a, b) => a - b) : (p.gpus ?? []).filter((i) => i !== g.index);
      const { split, parallel, ...rest } = p;
      split_.value = "";
      place(list.length > 1 ? { ...rest, gpus: list, ...(parallel ? { parallel } : {}) } : { ...rest, gpus: list });
    };
    return [g, box];
  });
  const gpuPick = h("div", { class: "gpu-pick" }, gpuBoxes.map(([g, box]) => h("label", { class: "check" }, box, h("span", {}, "GPU ", num(g.index), ` · ${g.name} · `, num(Math.round(g.vram.total / GiB)), " GB"))));
  const split_ = h("input", { type: "text", class: "mono", "aria-label": "Split ratio", placeholder: "even", value: placement().split?.join(", ") ?? "" });
  const splitNums = () => split_.value.split(/[\s,:]+/).filter(Boolean).map(Number);
  const splitBad = () => !!split_.value.trim() && (splitNums().length !== chosen().length || splitNums().some((n) => !(n >= 0.01 && n <= 1000)));
  split_.oninput = () => {
    const p = placement();
    if (p.mode !== "gpus") return;
    const { split, ...rest } = p;
    if (!split_.value.trim()) place(rest);
    else if (!splitBad()) place({ ...rest, split: splitNums() });
    else sync();
  };
  const splitRow = srow("Split ratio", split_);
  const parallelism = h("select", { "aria-label": "Parallelism" }, h("option", { value: "tensor" }, "Tensor parallel"), h("option", { value: "pipeline" }, "Pipeline parallel"));
  parallelism.onchange = () => placement().mode === "gpus" && place({ ...placement(), parallel: parallelism.value });
  const parallelismRow = srow("Parallelism", parallelism);
  const share = numberInput("Memory share", d.memoryShare ? Math.round(d.memoryShare * 100) : "", { min: 5, max: 95, step: 5, onValue: (v) => set("memoryShare", v === undefined ? undefined : v / 100) });
  const estimate = h("p", { class: "estimate", role: "status" });
  const spilled = (info.ramBytes ?? 0) - (info.settings.layerTable === "ram" ? info.layerTableBytes ?? 0 : 0);
  refresh.push(() => {
    const p = placement();
    segAuto.setAttribute("aria-pressed", String(p.mode === "auto"));
    segPick.setAttribute("aria-pressed", String(p.mode === "gpus"));
    gpuPick.hidden = p.mode !== "gpus";
    gpuBoxes.forEach(([g, box]) => (box.checked = chosen().includes(g.index)));
    splitRow.hidden = !llama || chosen().length < 2;
    const same = new Set(chosen().map((i) => gpus.find((g) => g.index === i)?.name)).size === 1;
    parallelism.value = p.mode === "gpus" ? p.parallel ?? (same ? "tensor" : "pipeline") : "tensor";
    parallelismRow.hidden = llama || maya || strata || chosen().length < 2;
    const bad = p.mode === "gpus" && !chosen().length ? "Choose at least one GPU." : splitBad() ? "Split ratio needs one number per chosen GPU, each from 0.01 to 1000." : "";
    estimate.className = bad ? "estimate bad" : "estimate";
    estimate.replaceChildren(...(bad ? [bad] : info.kvBytes != null ? ["KV cache ", num(gbText(info.kvBytes)), " GB at ", num(tokensK(info.contextLength)), " tokens"] : []));
  });
  const placementGroup = h("fieldset", { class: "sgroup" }, h("legend", { class: "eyebrow" }, `Placement · ${server}`),
    seg, gpuPick, splitRow, parallelismRow,
    !llama && !maya && !strata ? srow("Memory share", share, { unit: "%" }) : null,
    estimate,
    spilled > 0 ? h("p", { class: "estimate", role: "status" }, num(gbText(spilled)), " GB stays in system RAM, so it runs slower.") : null);

  // ---- Memory ----
  const rec = () => info.recommended;
  const base = () => info.trainedContextLength ?? rec()?.originalContext ?? null;
  const maxContext = () => (base() ? (d.stretch?.originalContext ?? base()) * (d.stretch?.factor ?? 1) : info.maxContextLength);
  // Native form validation counts steps from min. Both context values accept any integer from 512.
  const ctx = numberInput("Context length", d.contextLength, { min: 512, max: maxContext() ?? Infinity, placeholder: maya && info.settings.contextLength !== undefined ? "Auto-fit" : String(info.contextLength ?? ""), onValue: (v) => set("contextLength", v) });
  const ctxUnit = h("span", {});
  const factor = numberInput("Stretch", d.stretch?.factor, { min: 1, max: 8, step: llama ? 1 : 0.5, whole: llama, placeholder: "Off",
    onValue: (v) => set("stretch", v === undefined ? undefined : { type: "yarn", factor: v, ...(d.stretch?.originalContext ? { originalContext: d.stretch.originalContext } : !info.trainedContextLength && rec()?.originalContext ? { originalContext: rec().originalContext } : {}) }) });
  const stretchRow = srow("Stretch", factor, { unit: "×" });
  const original = numberInput("Original context", d.stretch?.originalContext, { min: 512, placeholder: String(rec()?.originalContext ?? info.trainedContextLength ?? ""),
    onValue: (v) => { if (!d.stretch) return; const { originalContext, ...rest } = d.stretch; set("stretch", v === undefined ? rest : { ...rest, originalContext: v }); } });
  const originalRow = srow("Original context", original, { title: TIPS.originalContext, unit: "tokens" });
  const kv = h("select", { "aria-label": "KV cache" }, ["f16", "q8_0", strata ? "q4_1" : "q4_0"].map((v) => h("option", { value: v }, v.toUpperCase())));
  // A Q8_0 or Q4_0 KV cache needs Flash attention on (host/API.md), so choosing one turns it on.
  kv.onchange = () => { d.kvCacheType = kv.value; if (llama && kv.value !== "f16") d.flashAttention = "on"; sync(); };
  const ramBox = h("input", { type: "checkbox" });
  const ramGb = numberInput("System RAM limit", "", { min: 1, max: Math.max(1, allowGb), onValue: (v) => v !== undefined && set("systemRam", v * GiB) });
  ramBox.onchange = () => set("systemRam", ramBox.checked ? Math.max(GiB, allowGb * GiB) : undefined);
  const ramLimit = h("span", { class: "with-unit" }, h("span", { class: "unit" }, "up to"), ramGb, h("span", { class: "unit" }, `of ${allowGb} GB`));
  const ramRow = llama && (allowance || typeof d.systemRam === "number") ? h("div", { class: "srow" }, checkRow("System RAM", ramBox, TIPS.ram), ramLimit) : null;
  const table = h("select", { "aria-label": "Embedding table" }, h("option", { value: "disk" }, "Disk"), allowance || d.layerTable === "ram" ? h("option", { value: "ram" }, "RAM") : null, h("option", { value: "gpu" }, "GPU"));
  table.onchange = () => set("layerTable", table.value === "disk" ? undefined : table.value);
  const tableRow = llama && info.layerTableBytes ? srow("Embedding table", table,
    { title: `${TIPS.tableDisk}${allowance || d.layerTable === "ram" ? ` RAM loads it whole, ${gbText(info.layerTableBytes)} GB of the host's allowance.` : ""} ${TIPS.tableGpu}` }) : null;
  const flash = h("input", { type: "checkbox" });
  flash.onchange = () => set("flashAttention", flash.checked ? "on" : "off");
  const projector = h("select", { "aria-label": "Projector" },
    h("option", { value: "" }, info.matchedProjector ? `By name: ${fileName(info.matchedProjector)}` : "By name: none"),
    (info.projectors ?? []).map((p) => h("option", { value: p.path }, `${(info.projectors ?? []).some((x) => x.path !== p.path && fileName(x.path) === fileName(p.path)) ? p.path.split("/").slice(-2).join("/") : fileName(p.path)} · ${size(p.size)}`)));
  projector.onchange = () => set("mmproj", projector.value || undefined);
  const projectorRow = (llama || strata) && info.projectors?.length ? srow("Projector", projector, { title: TIPS.projector }) : null;
  const vision = h("input", { type: "checkbox" });
  // On unless turned off, but for Strata where only the processor could read the pictures.
  const visionDefault = !strata || info.visionDefault === true;
  vision.onchange = () => set("vision", vision.checked === visionDefault ? undefined : vision.checked);
  const mtp = h("input", { type: "checkbox" });
  mtp.onchange = () => set("mtp", mtp.checked ? undefined : false);
  const block = info.extras?.draftTokens;
  const draftCheck = () => block ? checkRow("DFlash", mtp, TIPS.dflash) : checkRow("MTP", mtp, info.extras.mtp === "file" ? TIPS.mtpFile : TIPS.mtpBuiltIn);
  const draftMax = numberInput("Draft tokens", d.draftMax, { min: 1, max: block ?? 6, placeholder: String(block ?? 2), onValue: (v) => set("draftMax", v) });
  const draftRow = srow("Draft tokens", draftMax, { title: block ? TIPS.dflashTokens : TIPS.draftTokens, unit: `of ${block ?? 6}` });
  const loras = llama && info.adapters ? lorasRow(info, () => d.loras ?? [], (v) => set("loras", v.length ? v : undefined), refresh) : null;
  const reset = h("button", { type: "button", class: "link sm", title: TIPS.memoryReset, onclick: () => {
    for (const k of MEMORY_KEYS) delete d[k];
    // gpuLayers has no control: it is in Other settings' text, which is saved too.
    try {
      const extra = JSON.parse(other.value);
      for (const k of MEMORY_KEYS) delete extra[k];
      other.value = Object.keys(extra).length ? JSON.stringify(extra, null, 2) : "";
    } catch { /* empty, or not JSON yet: Save says so */ }
    fill(); sync();
  } }, "Reset");
  const repo = h("input", { class: "mono", placeholder: "owner/name", "aria-label": "Repository", autocapitalize: "none" });
  const repoPop = h("div", { class: "row", hidden: true }, field("Repository", repo), h("button", { type: "button", class: "sm", onclick: () => lookUp(repo.value.trim()) }, "Look up"));
  const lookError = h("p", { class: "error", hidden: true });
  async function lookUp(r) {
    lookError.hidden = true;
    try {
      info = await post("/host/v1/models/lookup", { model: m.id, ...(r ? { repo: r } : {}) });
      repoPop.hidden = true;
      sync();
    } catch (e) {
      if (e.code === "need_repo" && !r) { repoPop.hidden = false; repo.focus(); return; }
      lookError.textContent = e.message;
      lookError.hidden = false;
    }
  }
  refresh.push(() => {
    ctxUnit.textContent = maxContext() ? `of ${tokensK(maxContext())}` : "tokens";
    if (maxContext()) ctx.max = String(maxContext());
    factor.disabled = !base();
    stretchRow.querySelector(".lbl > span").title = `${TIPS.stretch}${rec()?.factor ? ` The model's card suggests ${rec().factor}×.` : ""}`;
    // A hidden field is disabled too: the browser won't save a form over a value it can't show the problem of.
    originalRow.hidden = original.disabled = !d.stretch;
    kv.value = d.kvCacheType ?? "f16";
    ramBox.checked = typeof d.systemRam === "number";
    ramLimit.hidden = ramGb.disabled = !ramBox.checked;
    if (ramBox.checked && document.activeElement !== ramGb) ramGb.value = String(Math.round(d.systemRam / GiB));
    table.value = d.layerTable ?? "disk";
    flash.checked = (d.flashAttention ?? "on") === "on";
    flash.disabled = kv.value === "q8_0" || kv.value === "q4_0";
    projector.value = typeof d.mmproj === "string" ? d.mmproj : "";
    vision.checked = d.vision ?? visionDefault;
    mtp.checked = d.mtp !== false;
    draftRow.hidden = draftMax.disabled = d.mtp === false;
    reset.hidden = !MEMORY_KEYS.some((k) => d[k] !== undefined);
  });
  // After Reset: the typed fields show the defaults again.
  const fill = () => { ctx.value = d.contextLength ?? ""; factor.value = d.stretch?.factor ?? ""; original.value = d.stretch?.originalContext ?? ""; draftMax.value = d.draftMax ?? ""; };
  const memoryGroup = h("fieldset", { class: "sgroup" }, h("legend", { class: "sr-only" }, "Memory"),
    h("div", { class: "sgroup-head" }, h("span", { class: "eyebrow", "aria-hidden": "true" }, "Memory"), h("span", { class: "spacer" }),
      h("button", { type: "button", class: "link sm", onclick: () => lookUp() }, "Look up"), reset),
    repoPop, lookError,
    info.contextLength != null ? h("label", { class: "srow" }, h("span", { class: "lbl" }, h("span", {}, "Context length")), h("span", { class: "with-unit" }, ctx, h("span", { class: "unit" }, ctxUnit))) : null,
    maya && maxContext() > 262144 ? h("p", { class: "cap" }, "Leave blank to fit at least 256K tokens when the model loads.") : null,
    m.kind === "chat" && !maya && !strata ? [stretchRow, originalRow] : null,
    maya && info.extras?.vision ? checkRow("Vision", vision, "Load the vision tower so this model can read images.") : null,
    llama ? [srow("KV cache", kv), ramRow, tableRow, checkRow("Flash attention", flash), projectorRow, loras,
      info.extras?.vision ? checkRow("Vision", vision, TIPS.vision) : null,
      info.extras?.mtp ? [draftCheck(), draftRow] : null].flat() : null,
    strata ? [srow("KV cache", kv), projectorRow, info.extras?.vision ? checkRow("Vision", vision, TIPS.vision) : null].flat() : null,
    (vllm || strata) && info.extras?.mtp ? draftCheck() : null);

  // ---- Throughput ----
  const mayaMtp = h("select", { "aria-label": "MTP drafting" },
    h("option", { value: "auto" }, "Automatic"), h("option", { value: "on" }, "On"), h("option", { value: "off" }, "Off"));
  mayaMtp.onchange = () => set("mtp", mayaMtp.value === "auto" ? undefined : mayaMtp.value === "on");
  refresh.push(() => { mayaMtp.value = d.mtp === undefined ? "auto" : d.mtp ? "on" : "off"; });
  const dspark = h("select", { "aria-label": "DSpark drafter" },
    h("option", { value: "auto" }, "Automatic"), h("option", { value: "on" }, "On"), h("option", { value: "off" }, "Off"));
  const calibration = h("p", { class: "cap" });
  dspark.onchange = () => set("dspark", dspark.value === "auto" ? undefined : dspark.value);
  refresh.push(() => {
    const r = info.calibration;
    dspark.value = d.dspark ?? "auto";
    calibration.textContent = d.dspark === "on" ? "Always load the drafter." : d.dspark === "off" ? "Skip drafting and calibration."
      : r?.state === "complete" ? `Last calibration chose ${r.enabled ? "On" : "Off"}. ${r.withDraft.toFixed(1)} tok/s with drafting, ${r.withoutDraft.toFixed(1)} without.`
      : r?.state === "failed" ? "Calibration failed. Drafting is off until Maya retries on the next load."
      : r?.state === "calibrating" ? "Calibrating DSpark… This usually takes 10–30 minutes."
      : "Maya tests drafting on the first load (10–30 minutes) and keeps it if it’s faster.";
  });
  const throughput = strata ? null : h("fieldset", { class: "sgroup" }, h("legend", { class: "eyebrow" }, "Throughput"),
    maya && info.extras?.mtp === "built-in" ? srow("MTP drafting", mayaMtp, { title: "Automatic follows Maya’s default for this GPU setup. On requires Parallel set to 1." }) : null,
    maya && info.extras?.dspark ? [srow("DSpark drafter", dspark), calibration] : null,
    maya ? srow("Parallel", numberInput("Parallel", d.parallel, { min: 1, max: MAYA_PARALLEL, placeholder: "Auto", onValue: (v) => set("parallel", v) }), { unit: `of ${MAYA_PARALLEL}` })
    : llama ? [
      srow("Parallel", numberInput("Parallel", d.parallel, { min: 1, max: 64, placeholder: "1", onValue: (v) => set("parallel", v) }), { unit: "of 64" }),
      srow("Batch size", numberInput("Batch size", d.batchSize, { min: 32, max: 65536, onValue: (v) => set("batchSize", v) }), { unit: "tokens" }),
    ] : vllm ? [
      srow("Max sequences", numberInput("Max sequences", d.maxSeqs, { min: 1, max: 1024, onValue: (v) => set("maxSeqs", v) }), { unit: "of 1,024" }),
      srow("Data type", (() => {
        const el = h("select", { "aria-label": "Data type" }, h("option", { value: "auto" }, "Auto"), h("option", { value: "bfloat16" }, "BF16"), h("option", { value: "float16" }, "FP16"));
        el.value = d.dtype ?? "auto";
        el.onchange = () => set("dtype", el.value === "auto" ? undefined : el.value);
        return el;
      })()),
    ] : null);

  // ---- Template ----
  const template = h("select", { "aria-label": "Template" }, h("option", { value: "model" }, "From the model"), h("option", { value: "custom" }, "Custom file…"));
  const templateFile = h("input", { type: "file", hidden: true, accept: ".jinja,.j2,.txt,text/plain" });
  template.onchange = () => { if (template.value === "custom") templateFile.click(); else set("chatTemplate", undefined); };
  templateFile.onchange = async () => { const file = templateFile.files?.[0]; templateFile.value = ""; if (file) set("chatTemplate", await file.text()); else sync(); };
  refresh.push(() => (template.value = typeof d.chatTemplate === "string" ? "custom" : "model"));
  const templateGroup = h("fieldset", { class: "sgroup" }, h("legend", { class: "eyebrow" }, "Template"), srow("Template", template), templateFile);

  // ---- Other settings: only keys with no control of their own ----
  const rest = Object.fromEntries(Object.entries(info.settings).filter(([k]) => !CONTROLLED.includes(k)));
  const other = h("textarea", { rows: "4", spellcheck: "false", "aria-label": "Other settings" });
  other.value = Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "";
  const otherGroup = h("details", { class: "other", open: Object.keys(rest).length > 0 },
    h("summary", {}, "Other settings", icon("right")), h("p", { class: "estimate" }, "Settings with no control here, as JSON (the host's API.md), such as gpuLayers."), other);

  const build = () => {
    let extra = {};
    if (other.value.trim()) {
      try { extra = JSON.parse(other.value); } catch { throw new Error("Other settings isn't valid JSON."); }
      if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("Other settings isn't a JSON object.");
    }
    const twice = Object.keys(extra).find((k) => CONTROLLED.includes(k));
    if (twice) throw new Error(`${twice} has its own control; set it there.`);
    if (placement().mode === "gpus" && !chosen().length) throw new Error("Choose at least one GPU.");
    if (splitBad()) throw new Error("Split ratio needs one number per chosen GPU, each from 0.01 to 1000.");
    const kept = Object.fromEntries(Object.entries(d).filter(([k]) => CONTROLLED.includes(k)));
    return { ...extra, ...kept, placement: d.placement ?? { mode: "auto" } };
  };
  const put = (anyway) => api("/host/v1/models/settings", { method: "PUT", body: JSON.stringify({ model: m.id, settings: build(), ...(anyway ? { anyway } : {}) }) });
  const save = (reload) => async () => {
    try {
      await put(false);
    } catch (e) {
      // A stretch past the publisher's: saved only on purpose.
      if (e.code !== "above_recommended") throw e;
      if (!(await confirmFirst(`${e.message} Save the stretch anyway?`, "Save anyway"))) return false;
      await put(true);
    }
    if (reload) await post("/host/v1/models/reload", { model: m.id });
  };

  sync();
  openDrawer({
    title: m.displayName ?? "Model settings",
    saveTitle: "Applies at the next load",
    sub: [h("code", {}, m.id)],
    fields: [placementGroup, memoryGroup, throughput, maya || strata ? null : templateGroup, otherGroup],
    save: save(false),
    alt: m.state !== "unloaded" ? { label: "Save and reload", title: "Reload the model with these settings now", run: save(true) } : undefined,
  });
}

/**
 * Memory's LoRAs (llama.cpp chat models), as Lyrica's: each adapter the model loads with its file, size, strength
 * "of 2" and Remove, one no longer here marked missing, and Add… listing the host's others for its architecture.
 */
function lorasRow(info, get, onChange, refresh) {
  const adapters = info.adapters ?? [];
  const list = h("ul", { class: "lora-list" });
  const add = h("select", { "aria-label": "Add LoRA" });
  add.onchange = () => add.value && onChange([...get(), { file: add.value, strength: 1 }]);
  const none = h("p", { class: "estimate" }, `No LoRAs for ${info.architecture ?? "this model"} on this host.`);
  const name = (file) => fileName(file).replace(/\.gguf$/i, "");
  refresh.push(() => {
    const value = get();
    list.hidden = !value.length;
    list.replaceChildren(...value.map((l) => {
      const here = adapters.find((a) => a.path === l.file);
      const strength = numberInput(`Strength of ${name(l.file)}`, l.strength, { min: 0, max: 2, step: 0.1, whole: false,
        onValue: (v) => v !== undefined && onChange(get().map((x) => (x.file === l.file ? { ...x, strength: Math.round(v * 100) / 100 } : x))) });
      // While typing, the draft changes in place: redrawing the list would take the field away.
      strength.oninput = () => { const v = Number(strength.value); if (strength.value.trim() !== "" && Number.isFinite(v)) l.strength = v; };
      return h("li", {},
        h("span", { class: "lora-file" }, h("code", { title: l.file }, fileName(l.file)), here ? h("span", { class: "unit" }, size(here.size)) : h("span", { class: "pill warn" }, "Missing on this host")),
        h("span", { class: "lora-acts" },
          here ? h("span", { class: "with-unit" }, h("span", { class: "unit" }, "Strength"), strength, h("span", { class: "unit" }, "of 2")) : null,
          h("button", { type: "button", class: "link sm", "aria-label": `Remove the LoRA ${name(l.file)}`, onclick: () => onChange(get().filter((x) => x.file !== l.file)) }, "Remove")));
    }));
    const left = adapters.filter((a) => !value.some((l) => l.file === a.path));
    add.replaceChildren(h("option", { value: "" }, "Add…"), ...left.map((a) => h("option", { value: a.path }, `${fileName(a.path)} · ${size(a.size)}`)));
    add.value = "";
    add.hidden = !left.length;
    none.hidden = adapters.length > 0;
  });
  return h("div", { class: "loras" }, h("span", { class: "lbl", title: TIPS.loras }, "LoRAs"), list, add, none);
}

// ---- Image models ----

const doesWord = (d) => (d === "create" ? "generate" : d === "upscale_video" ? "upscale clips" : d === "edit_video" ? "edit clips" : d);
/** Which Does an action falls under: clips, animating and motion are all Video. */
const doesKind = (d) => (d === "create" || d === "edit" || d === "translate" ? d : d === "upscale" || d === "upscale_video" ? "upscale" : "video");
const unique = (list) => [...new Set(list)];

function imageModels() {
  const head = sectionHead(h("h2", {}, "Image models"), facts(h("span", {}, plural(S.recipes.length, "model", "models")), h("span", {}, plural(unique(S.recipes.map((r) => r.arch)).length, "group", "groups"))),
    h("button", { type: "button", onclick: act(() => post("/host/v1/scan")) }, "Scan the folder"), h("a", { class: "button primary", href: "#download-image" }, "Download image model"));
  const translation = translationGroup();
  if (!S.recipes.length && !translation) return [head, h("ul", { class: "list" }, h("li", { class: "empty" }, "None yet."))];
  const missing = (r) => r.parts.filter((p) => !p.file || p.missing).length;
  const review = (r) => r.state === "proposed" || missing(r) > 0;
  const row = (r) => {
    const lacks = missing(r);
    const engine = lackingEngine(`recipe:${r.id}`);
    const badge = r.state === "proposed" ? h("span", { class: "pill info", title: "Found in the models folder; Use adds it." }, "proposed")
      : lacks ? h("span", { class: "pill warn" }, `${lacks} part${lacks > 1 ? "s" : ""} missing`)
      : engine ? null : r.ready ? state("Ready", "up") : state("Not ready", "away");
    const key = `recipe:${r.id}`;
    const del = ["Delete…", async () => (await confirmFirst(`Delete ${r.name}? Its parts that no other recipe uses are deleted too.`, "Delete", true)) &&
      duringDeletion(key, r.name, () => api(`/host/v1/recipes/${r.id}`, { method: "DELETE" })), { danger: true }];
    const parts = ["Download parts", () => post(`/host/v1/recipes/${r.id}/download-parts`)];
    return h("li", {},
      h("div", { class: "main" }, h("div", { class: "name" }, r.name, needsPill(engine)), facts(h("span", {}, r.does.map(doesWord).join(" · ")), r.useFor && r.useFor !== "both" ? h("span", {}, r.useFor) : null), engineWaitLine(engine)),
      deletingModels.get(key) ?? h("div", { class: "actions" }, badge,
        r.state === "proposed" ? button("Use", () => post(`/host/v1/recipes/${r.id}/confirm`)) : lacks ? button(...parts) : engine ? engineButton(engine) : null,
        rowMenu(r.name, [
          r.state === "proposed" && ["Ignore", () => post(`/host/v1/recipes/${r.id}/ignore`)],
          r.state === "proposed" && lacks && parts,
          del,
        ])));
  };
  const arches = unique(S.recipes.map((r) => r.arch)).sort((a, b) => a.localeCompare(b));
  // A group opens by itself while one of its models waits for the user, or while it is the only group.
  return [head, h("div", { class: "groups" }, arches.map((arch) => {
    const mine = S.recipes.filter((r) => r.arch === arch).sort((a, b) => a.name.localeCompare(b.name));
    const waiting = mine.filter(review).length;
    return group(`arch-${arch}`, waiting > 0 || arches.length === 1, [arch, " ", h("span", { class: "cap" }, unique(mine.flatMap((r) => r.does.map(doesWord))).join(" · "))],
      [...plural(mine.length, "model", "models"), ...(waiting ? [" · ", num(waiting), " to review"] : [])], h("ul", { class: "rows" }, mine.map(row)));
  }), translation)];
}

/**
 * The Translation group: Headless Koharu, once any of its parts is here. Ready once every part is (the library lists
 * the model then); its parts and size as facts; Download parts while one is missing; Delete… deletes the files the
 * host downloaded.
 */
function translationGroup() {
  const starter = S.starters.find((s) => s.id === "headless-koharu");
  if (!starter || !starter.parts.some((p) => p.present)) return null;
  const lacks = starter.parts.filter((p) => !p.present).length;
  const bytes = starter.parts.reduce((n, p) => n + (p.size ?? 0), 0);
  const engine = lackingEngine("koharu");
  const badge = lacks ? h("span", { class: "pill warn" }, `${lacks} part${lacks > 1 ? "s" : ""} missing`) : engine ? engineButton(engine) : S.pipelines.length ? state("Ready", "up") : state("Not ready", "away");
  const parts = ["Download parts", () => post(`/host/v1/starters/${starter.id}/install`)];
  const key = `starter:${starter.id}`;
  const del = ["Delete…", async () => (await confirmFirst("Delete Headless Koharu? Its files the host downloaded are deleted.", "Delete", true)) &&
    duringDeletion(key, "Headless Koharu", () => api(`/host/v1/starters/${starter.id}`, { method: "DELETE" })), { danger: true }];
  const row = h("li", {},
    h("div", { class: "main" }, h("div", { class: "name" }, "Headless Koharu", needsPill(engine)), facts(h("span", {}, "translate"), h("span", {}, plural(starter.parts.length, "part", "parts")), num(size(bytes))), engineWaitLine(engine)),
    deletingModels.get(key) ?? h("div", { class: "actions" }, badge, lacks ? button(...parts) : null, rowMenu("Headless Koharu", [lacks && parts, del])));
  return group("arch-translation", lacks > 0, ["Translation", " ", h("span", { class: "cap" }, "translate")], plural(1, "model", "models"), h("ul", { class: "rows" }, row));
}

/** What a picked starter downloads: its own files, then its engine. */
function pickedSize({ bytes, engine }) {
  const forEngine = engine?.download != null ? [num(engine.download), " GB"] : null;
  if (!bytes) return forEngine ? [...forEngine, " to download for the engine"] : "nothing to download";
  return [num(size(bytes)), " to download", ...(forEngine ? [", and ", ...forEngine, " for the engine"] : [])];
}

/** The host's starter recipes, as the download page's choices: a model's variants share a row. */
function imageStarters() {
  const free = freeFor(pickedFolder());
  return S.starters.map((s) => {
    const lacks = s.parts.filter((p) => !p.present);
    const bytes = lacks.reduce((n, p) => n + (p.size ?? 0), 0);
    const here = S.recipes.some((r) => r.starter === s.id);
    const does = unique((s.does ?? []).map(doesWord));
    const add = () => post(`/host/v1/starters/${s.id}/install`, withFolder({}));
    const engine = starterEngine(s, bytes, add);
    // Only Lyrica keeps hub tokens, so a part behind one can't come from here (a repository's own form takes a token).
    const locked = lacks.find((p) => p.token)?.source;
    const needsToken = locked === "civitai" ? "Needs a Civitai token. Install it from Lyrica."
      : locked ? "Needs a Hugging Face token. Install it from Lyrica, or download its files under Hugging Face." : null;
    const full = bytes > free;
    return {
      id: s.id, name: s.name, row: s.variantOf ?? s.name, variant: s.variant, group: s.family || s.template, does: s.does ?? [], words: [s.variantOf, s.variant, s.useFor, ...does], bytes, installed: here,
      facts: [...does, s.useFor, plural(s.parts.length, "part", "parts"), lacks.length ? [num(size(bytes)), " to download"] : "every part is on this host"],
      pill: here ? h("span", { class: "pill" }, "existing") : full ? h("span", { class: "pill warn", title: `${size(bytes)} to download, ${size(free)} free.` }, "not enough space") : needsToken ? h("span", { class: "pill warn" }, "needs token") : engine?.pill ?? null,
      why: here || full ? null : needsToken,
      off: here || full || !!needsToken || !!engine?.why,
      engine, get: engine?.get ?? add,
    };
  });
}

// ---- The download pages ----

/**
 * The starters to pick one from: a search box, Does for image starters, All and Not currently installed, then a
 * collapsed group per kind or family. A model's variants fold into one row, with a Variant switch once it is picked.
 */
function starterPicker(kind, all) {
  if (!all.length) return [h("p", { class: "empty" }, kind === "text" ? "This host's servers run none of the starters." : "This host ships no starter recipes.")];
  if (all.find((s) => s.id === UI.pick[kind])?.off) delete UI.pick[kind];
  const picked = all.find((s) => s.id === UI.pick[kind]);
  const ofKind = all.filter((s) => UI.does === "all" || !s.does || s.does.some((d) => doesKind(d) === UI.does));
  const shows = (s, x) => x === "all" || !s.installed;
  const words = UI.q.trim().toLowerCase().split(" ").filter(Boolean);
  const kept = ofKind.filter((s) => shows(s, UI.show) && words.every((w) => [s.name, s.group, ...s.words].join(" ").toLowerCase().includes(w)));
  const filtering = words.length > 0 || UI.show !== "all";
  const joined = (parts) => parts.filter(Boolean).flatMap((p, i) => (i ? [" · ", p] : [p])).flat();
  const choice = (row, n) => {
    const many = row.length > 1, isPicked = row.includes(picked);
    const s = isPicked ? picked : row.find((x) => !x.off) ?? row[0];
    const sizes = row.map((x) => x.bytes);
    const lo = Math.min(...sizes), hi = Math.max(...sizes);
    const summary = many && !isPicked
      ? joined([...s.facts.slice(0, kind === "text" ? 3 : 1), plural(row.length, "variant", "variants"), hi === 0 ? null : lo === hi ? [num(size(lo)), " to download"] : [num(size(lo)), " to ", num(size(hi)), " to download"]])
      : joined(s.facts);
    const allOff = row.every((x) => x.off);
    const pill = many && !isPicked ? (allOff ? s.pill : row.find((x) => x.installed)?.pill) : s.pill;
    return h("div", { class: "starter" },
      h("label", { class: "choice" },
        h("input", { type: "radio", name: "starter", id: `starter-${kind}-${n}`, checked: isPicked, disabled: many ? allOff : s.off, onchange: () => { UI.pick[kind] = s.id; render(); } }),
        h("span", { class: "choice-file" }, h("span", { class: "choice-name" }, many ? s.row : s.name, pill ? pill.cloneNode(true) : null), h("span", { class: "cap" }, summary), s.why ? h("span", { class: "warn-text" }, s.why) : pill && pill === s.engine?.pill && s.engine.why ? h("span", { class: "warn-text" }, s.engine.why) : null)),
      many && isPicked ? h("div", { class: "seg variant", role: "group", "aria-label": "Variant" },
        row.map((x, i) => h("button", { type: "button", id: `variant-${kind}-${i}`, "aria-pressed": String(x === s), disabled: x.off, title: x.off ? x.pill?.textContent : undefined, onclick: () => { UI.pick[kind] = x.id; render(); } }, x.variant ?? x.name))) : null);
  };
  let n = 0;
  const groups = unique(kept.map((s) => s.group)).sort((a, b) => (kind === "text" ? 0 : a.localeCompare(b))).map((g) => {
    const items = kept.filter((s) => s.group === g);
    // Image variants in name order, as Lyrica lists them ("Full size" before "Q5").
    const rows = unique(items.map((s) => s.row)).map((r) => items.filter((s) => s.row === r).sort((a, b) => (kind === "text" ? 0 : a.name.localeCompare(b.name))));
    const existing = items.filter((s) => s.pill?.textContent === "existing").length;
    return group(`${kind}-${g}`, false, [g, ...(kind === "image" ? [" ", h("span", { class: "cap" }, unique(items.flatMap((s) => s.does.map(doesWord))).join(" · "))] : [])],
      [...plural(items.length, "starter", "starters"), ...(existing ? [" · ", num(existing), " existing"] : [])], rows.map((row) => choice(row, n++)),
      filtering || items.includes(picked));
  });
  const clear = () => { Object.assign(UI, { q: "", show: "all", does: "all" }); render(); };
  return [
    h("div", { class: "filters" }, search(`${kind}-q`, "q", "Search starters", kind === "text" ? "Search by name" : "Search by name or family"),
      kind === "image" ? h("div", { class: "seg", role: "group", "aria-label": "Does" },
        [["all", "All"], ["create", "Generate"], ["edit", "Edit"], ["video", "Video"], ["upscale", "Upscale"], ["translate", "Translate"]].map(([k, label]) => toggle(`does-${k}`, label, UI.does === k, () => (UI.does = k)))) : null),
    h("div", { class: "chip-row", role: "group", "aria-label": "Show" },
      [["all", "All"], ["new", "Not currently installed"]].map(([x, label]) => toggle(`show-${x}`, [label, " ", num(ofKind.filter((s) => shows(s, x)).length)], UI.show === x, () => (UI.show = x), "chip"))),
    h("p", { class: "sr-only", "aria-live": "polite" }, `${kept.length} ${kept.length === 1 ? "starter" : "starters"}`),
    groups.length ? h("div", { class: "groups", role: "radiogroup", "aria-label": kind === "text" ? "Starters" : "Starter recipes" }, groups)
      : h("p", { class: "empty" }, "No starters match. ", h("button", { type: "button", class: "link", onclick: clear }, "Clear")),
    h("div", { class: "foot" },
      h("span", { class: "picked" }, picked ? [h("b", {}, picked.name), h("br"), h("span", { class: "cap" }, pickedSize(picked))] : h("span", { class: "cap" }, "No starter picked")),
      // The page stays put, as Lyrica's does: the row turns to downloading or existing, and Downloads counts it.
      h("button", { type: "button", id: `get-${kind}`, class: "primary", disabled: !picked, onclick: act(async () => { if (await picked.get() !== false) delete UI.pick[kind]; }) },
        picked?.engine ? (kind === "text" ? "Install engine and download…" : "Install engine and add…") : kind === "text" ? "Download" : "Add model"),
      h("a", { class: "button", href: kind === "text" ? "#text" : "#images" }, "Cancel")),
  ];
}

/* ---- Models folders (docs/briefs/models-folders.md): the main one, "Main", and extra ones on other drives, read as one ---- */

/** Every models folder, the main one first; a host from before several folders reports the main one alone. */
const foldersOf = () => S.status.modelsFolders?.length ? S.status.modelsFolders : [{ name: "Main", path: S.status.modelsFolder.path, free: S.status.modelsFolder.free }];
const mounted = () => foldersOf().filter((f) => !f.unmounted);
/** Free bytes over the mounted folders, one file system counted once. */
function totalFree() {
  const disks = new Set();
  let total = 0;
  for (const f of mounted()) {
    if (f.free == null || (f.disk !== undefined && disks.has(f.disk))) continue;
    if (f.disk !== undefined) disks.add(f.disk);
    total += f.free;
  }
  return total;
}
/** What one download can use: the picked folder's free space, or the largest. */
const freeFor = (folder) => { const list = mounted(); const f = folder && list.find((x) => x.name === folder); return f ? f.free ?? 0 : Math.max(0, ...list.map((x) => x.free ?? 0)); };
/** The picked folder while it is mounted; otherwise none, which means the most free space. */
const pickedFolder = () => (UI.folder && mounted().some((f) => f.name === UI.folder) ? UI.folder : undefined);
const withFolder = (body) => (pickedFolder() ? { ...body, folder: pickedFolder() } : body);
const folderLine = (f) => `${f.name}  ${f.path}  ${f.unmounted ? "not mounted" : `${size(f.free ?? 0)} free`}`;
const FOLDER_HOW = "To change them, run host/install.sh --models <folder> --models-extra <name>=<folder> on this machine, or use Edit on this host in Lyrica.";
const NIX_FOLDERS = "Set by services.lyrica-host.modelsDir and extraModelsDirs on the host.";
/** Folder: on a host with two or more mounted folders, where a download goes. */
function folderSelect() {
  const list = mounted();
  if (list.length < 2) return null;
  const select = h("select", { id: "download-folder", onchange: (e) => { UI.folder = e.target.value || undefined; render(); } },
    h("option", { value: "", selected: !pickedFolder() }, "Most free space"),
    list.map((f) => h("option", { value: f.name, selected: pickedFolder() === f.name }, `${f.name} · ${size(f.free ?? 0)} free`)));
  return field("Folder", select);
}

/** The token is for one hub and its downloads: choosing another source or leaving the page clears it. */
const hubHeaders = () => ({ ...(S.hub.token ? { "x-hub-token": S.hub.token } : {}) });
const bound = (key, props = {}) => h("input", { ...props, id: `hub-${key}`, value: S.hub[key], oninput: (e) => (S.hub[key] = e.target.value) });

/** Download text model and Download image model: the starters first, then a repository's files or a link. */
function downloadPage(kind) {
  const hub = S.hub;
  const pick = ([source, label]) => toggle(`source-${source}`, label, UI.source === source, () => { UI.source = source; hub.listing = null; if (source !== "starters" && hub.source !== source) { hub.source = source; hub.token = ""; } });
  const form = UI.source === "starters" ? starterPicker(kind, kind === "text" ? textStarters() : imageStarters())
    : UI.source === "url"
    ? [h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); act(async () => { await post("/host/v1/downloads", withFolder({ source: "url", url: hub.url.trim(), ...(hub.sha.trim() ? { sha256: hub.sha.trim() } : {}) })); hub.url = hub.sha = ""; location.hash = "#downloads"; })(); } },
      field("Link", bound("url", { type: "url", required: true, placeholder: "https://…/model.gguf" }), "A .gguf, .safetensors or .bin file."),
      field("SHA-256", bound("sha", { class: "num" }), "If the page lists one."),
      h("button", { type: "submit", class: "primary" }, "Download"))]
    : [h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); listFiles().catch(failed); } },
      field("Repository", bound("repo", { required: true, placeholder: "owner/name" })),
      field("Access token", bound("token", { type: "password", autocomplete: "off" }), "Only for a gated repository. Used for this download, never kept."),
      h("button", { type: "submit", class: "primary" }, "List files"))];
  const listing = UI.source === "starters" ? null : hub.listing;
  const one = foldersOf().length === 1 ? foldersOf()[0] : null;
  return [
    h("a", { class: "link back", href: kind === "text" ? "#text" : "#images" }, icon("right"), kind === "text" ? "Text models" : "Image models"),
    sectionHead(h("h2", {}, kind === "text" ? "Download text model" : "Download image model"), facts(one ? h("span", {}, num(size(one.free)), " free in ", h("code", {}, one.path)) : h("span", {}, num(size(totalFree())), " free in ", num(mounted().length), " folders"))),
    h("section", { class: `card download${UI.source === "starters" ? " picking" : ""}` }, folderSelect(),
      h("div", { class: "seg", role: "group", "aria-label": "Source" }, [["starters", kind === "text" ? "Starters" : "Starter recipes"], ["huggingface", "Hugging Face"], ["modelscope", "ModelScope"], ["url", "Link"]].map(pick)), form),
    listing ? h("div", { class: "section-head" }, h("h3", {}, h("code", {}, listing.repo)), h("span", { class: "facts" }, "revision ", h("code", {}, listing.revision.slice(0, 12)))) : null,
    listing ? h("ul", { class: "list" }, listing.files.length ? listing.files.map((f) =>
      h("li", {}, h("div", { class: "main" }, h("div", { class: "name" }, h("code", {}, f.path)), facts(num(size(f.size)))),
        h("div", { class: "actions" }, !f.allowed ? h("span", { class: "facts" }, f.reason) : f.present ? state("Here", "up") : !f.fits ? h("span", { class: "pill warn" }, "too big for the free space")
          : button("Download", () => fetch("/host/v1/downloads", { method: "POST", headers: { "content-type": "application/json", ...hubHeaders() }, credentials: "same-origin", body: JSON.stringify(withFolder({ source: hub.source, repo: listing.repo, revision: listing.revision, files: [f.path] })) })
            .then((r) => r.json().then((b) => (r.ok ? b : Promise.reject(new Error(b.error?.message)))))))))
      : h("li", { class: "empty" }, "No files.")) : null,
  ];
}

async function listFiles() {
  const { source, repo } = S.hub;
  const res = await fetch(`/host/v1/hub/files?source=${source}&repo=${encodeURIComponent(repo.trim())}`, { headers: hubHeaders(), credentials: "same-origin" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message ?? `Request failed (${res.status}).`);
  S.hub.listing = { ...body, repo: repo.trim() };
  show();
  render();
}

// ---- Downloads ----

const SOURCES = { huggingface: "Hugging Face", modelscope: "ModelScope", civitai: "Civitai", upload: "an upload" };

/** The queue: what is on its way, then what finished, as Lyrica's Downloads lists them. */
function downloadsSection() {
  const running = S.downloads.filter(going), finished = S.downloads.filter((d) => !going(d));
  const clear = () => Promise.all(finished.map((d) => api(`/host/v1/downloads/${encodeURIComponent(d.id)}`, { method: "DELETE" })));
  const part = (label, list) => (list.length ? h("ul", { class: "list" }, h("li", { class: "eyebrow part" }, label), list.map(downloadRow)) : null);
  return [
    sectionHead(h("h2", {}, "Downloads"), facts(h("span", {}, num(running.length), " running"), h("span", {}, num(finished.length), " finished"), h("span", {}, num(size(totalFree())), " free")),
      h("a", { class: "button", href: "#download-text" }, "Download text model"), h("a", { class: "button", href: "#download-image" }, "Download image model")),
    h("div", { class: "section-head" }, h("h3", {}, "Queue"), finished.length ? h("button", { type: "button", class: "link", onclick: act(clear) }, "Clear finished") : null),
    S.downloads.length ? null : h("ul", { class: "list" }, h("li", { class: "empty" }, "Nothing downloaded yet.")),
    part("In progress", running), part("History", finished),
  ];
}

function downloadRow(d) {
  const pct = d.size ? Math.floor((100 * d.received) / d.size) : null;
  const moving = d.state === "downloading" || d.state === "uploading";
  // An upload is sent from a browser through Lyrica; it waits here between pieces.
  const word = moving ? state(pct == null ? "Downloading" : h("span", {}, d.state === "uploading" ? "Uploading " : "Downloading ", num(`${pct}%`)), "info")
    : d.state === "queued" ? state("Queued", "") : d.state === "verifying" ? state("Verifying", "info")
    : d.state === "done" ? (d.source === "upload" ? state("Uploaded", "up") : d.verified === false ? state("Done, unverified", "away", "No SHA-256 to check it against.") : state("Done", "up"))
    : state(d.state === "failed" ? "Failed" : d.state, "down");
  let from = SOURCES[d.source] ?? d.source;
  if (d.url) try { from = new URL(d.url).hostname; } catch { /* keeps the source's name */ }
  return h("li", {},
    h("div", { class: "main" }, h("div", { class: "name" }, h("span", { title: d.url ?? d.path }, d.path.split("/").pop()), from ? h("span", { class: "cap" }, `from ${from}${d.folder ? ` to ${d.folder}` : ""}`) : null),
      moving && pct != null ? h("div", { class: "progress" }, h("span", { style: `width:${pct}%` })) : null,
      facts(word, d.size ? h("span", {}, ...(moving ? [num(size(d.received)), " of "] : []), num(size(d.size))) : null)),
    h("div", { class: "actions" }, button(going(d) ? "Cancel" : "Clear", () => api(`/host/v1/downloads/${encodeURIComponent(d.id)}`, { method: "DELETE" }))),
    d.error ? h("p", { class: "warn-text wide" }, d.error) : null);
}

// ---- Engines ----

const enginesUnasked = () => !!S.status?.engineChoice && !S.status.engineChoice.asked && !S.status.engineChoice.locked && !updaterBusy();
const updaterBusy = () => !["idle", "failed", undefined].includes(S.status.update?.state);
const gb = (n) => [num(n), " GB"];
/** "ComfyUI, vLLM and Kokoro" */
const names = (list) => list.map((x, i) => (i ? (i === list.length - 1 ? " and " : ", ") : "") + x).join("");
/** The engines chosen now besides llama.cpp. */
const chosen = () => S.status.engineChoice.engines.filter((e) => e.installed && !e.always).map((e) => e.id);
const setEngines = (engines) => post("/host/v1/engines", { engines });

/** Why a change of engines failed, from the updater's step, as Lyrica says it (web/src/Engines.tsx). */
function engineFailure(step, adding) {
  if (step === "not enough disk") return `${adding.some((e) => e.disk == null) ? "Docker's drive is too full" : `Docker's drive needs ${adding.reduce((n, e) => n + e.disk, 0)} GB free`}, so nothing changed`;
  if (step === "download") return "the download or the build stopped, so nothing changed";
  if (step === "drain") return "jobs were still running after 10 minutes, so nothing changed";
  if (step === "probation") return "the host didn't start with the new engines, so it went back to the ones before";
  if (step === "stopped") return "the host's updater was stopped before it finished. Run install.sh on the host if it doesn't come back";
  return `the host's updater stopped at "${step}", so nothing changed`;
}

/** Asks, then installs an engine; `also` is a starter whose files are downloaded first. False when it was called off. */
async function installEngine(e, also) {
  const text = h("p", {}, "This will download ", gb(e.download), ...(also ? [" for the engine", ...(also.bytes ? [" and ", num(size(also.bytes)), ` for ${also.name}`] : [])] : []),
    ...(e.disk != null ? [also ? ". The engine will use " : " and use ", gb(e.disk), " of disk"] : []), ". The host will keep serving during the download, then pause once running jobs finish and restart.");
  if (!await confirmFirst(text, "Install", false, also ? `Install the ${e.name} engine and ${also.name}?` : `Install ${e.name}?`)) return false;
  await also?.get();
  await setEngines([...chosen(), e.id]);
}

function engineRow(e) {
  const { engineChoice: { locked }, update } = S.status;
  const asked = updaterBusy() ? update.engines : undefined;
  const changing = asked && !e.always && asked.includes(e.id) !== e.installed;
  const off = !!locked || updaterBusy();
  const size = e.disk != null ? h("span", {}, gb(e.disk)) : e.download != null ? h("span", {}, gb(e.download), " to download") : null;
  const uninstall = async () => (await confirmFirst(h("p", {}, "This will free about ", gb(e.disk ?? e.download), ". ",
    ...(e.models.length ? [h("b", {}, names(e.models.slice(0, 3).map((m) => m.name ?? short(m.id)).concat(e.models.length > 3 ? [`${e.models.length - 3} more`] : []))), ` will stop working until ${e.name} is installed again. The files will stay on the host. `] : []),
    "The host will pause once running jobs finish, then restart."), "Uninstall", true, `Uninstall ${e.name}?`))
    && setEngines(chosen().filter((id) => id !== e.id));
  return h("li", { class: "engine" },
    h("div", { class: "main" }, h("div", { class: "name" }, e.name),
      e.reason && !e.installed ? facts(e.reason[0].toUpperCase() + e.reason.slice(1)) : facts(e.runs, size, e.installed ? h("span", {}, plural(e.models.length, "model", "models")) : null)),
    h("div", { class: "actions" }, e.always ? h("span", { class: "facts" }, "Always installed")
      : changing ? state(e.installed ? "Uninstalling" : update.state === "downloading" ? "Downloading" : "Installing", "info")
      : e.installed ? h("button", { type: "button", id: `engine-${e.id}`, class: "sm", disabled: off, onclick: act(uninstall) }, "Uninstall…")
      : e.reason ? null : h("button", { type: "button", id: `engine-${e.id}`, class: "sm", disabled: off, onclick: act(() => installEngine(e)) }, "Install…")));
}

function enginesSection() {
  if (enginesUnasked()) return enginePicker();
  const { engineChoice: { engines, free, locked }, update } = S.status;
  const here = engines.filter((e) => e.installed), others = engines.filter((e) => !e.installed);
  const adding = update.state === "failed" && update.engines ? engines.filter((e) => update.engines.includes(e.id) && !e.installed) : [];
  const used = here.reduce((n, e) => n + (e.disk ?? 0), 0);
  const part = (label, list) => (list.length ? h("ul", { class: "list" }, h("li", { class: "eyebrow part" }, label), list.map(engineRow)) : null);
  return [
    sectionHead(h("h2", {}, "Engines"), facts(h("span", {}, gb(used), " used"), free != null ? h("span", { title: "On the drive Docker keeps its images on." }, num(size(free)), " free") : null)),
    locked ? h("p", { class: "muted" }, locked) : null,
    update.state === "failed" && update.engines ? h("p", { class: "warn-text", role: "note" }, `${adding.length ? `${names(adding.map((e) => e.name))} not installed` : "Engines not changed"}: ${engineFailure(update.error, adding)}.`) : null,
    part("Installed", here), part("Not installed", others),
  ];
}

/** The first-run page: what install.sh asks in the terminal, when its answer was "on the dashboard". */
function enginePicker() {
  const { engines, free } = S.status.engineChoice;
  const list = engines.filter((e) => !e.reason);
  UI.engines ??= new Set(list.filter((e) => e.id === "comfyui" || e.id === "sdcpp").map((e) => e.id));
  const on = list.filter((e) => e.always || UI.engines.has(e.id)), added = on.filter((e) => !e.installed);
  const sum = (key, of) => of.reduce((n, e) => n + (e[key] ?? 0), 0);
  return [
    sectionHead(h("h2", {}, "Engines"), null),
    h("ul", { class: "list" }, list.map((e) => h("li", { class: "engine" }, h("label", { class: "check engine" },
      h("input", { type: "checkbox", id: `pick-${e.id}`, checked: e.always || UI.engines.has(e.id), disabled: e.always, onchange: () => { if (!UI.engines.delete(e.id)) UI.engines.add(e.id); render(); } }),
      h("span", { class: "main" }, h("span", { class: "name" }, e.name), facts(e.runs, e.always ? "always installed" : null))),
      h("span", { class: "facts" }, e.disk != null ? gb(e.disk) : null)))),
    h("div", { class: "engine-sum" },
      facts(h("span", {}, gb(sum("download", added).toFixed(1)), " to download"), h("span", {}, gb(sum("disk", on)), on.some((e) => e.disk == null) ? " or more" : "", " on disk"), free != null ? h("span", {}, num(size(free)), " free") : null),
      h("div", { class: "actions" }, button("Skip", () => setEngines([]), ""), button("Install", () => setEngines([...UI.engines]), "primary"))),
  ];
}

// ---- Usage ----

function usageSection() {
  const cell = (label, value) => h("td", { class: "num", "data-label": label }, value ?? "");
  return [
    sectionHead(h("h2", { title: "Counts only: never prompts, results or who asked. Nothing leaves this machine." }, "Usage"), null),
    S.usage.length ? h("div", { class: "table" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Model"), ["Requests", "Tokens", "Images", "Audio", "Busy"].map((l) => h("th", { scope: "col", class: "num" }, l)))),
      h("tbody", {}, S.usage.map((u) => h("tr", {}, h("th", { scope: "row" }, u.displayName ? h("span", { title: u.id }, u.displayName) : shortName(u.id)),
        cell("Requests", u.requests.toLocaleString("en")),
        cell("Tokens", u.promptTokens + u.completionTokens ? (u.promptTokens + u.completionTokens).toLocaleString("en") : null),
        cell("Images", u.images ? u.images.toLocaleString("en") : null),
        cell("Audio", u.audioSeconds ? duration(u.audioSeconds) : null),
        cell("Busy", duration(u.seconds)))))))
      : h("ul", { class: "list" }, h("li", { class: "empty" }, "Nothing yet.")),
  ];
}

// ---- Lyrica servers and the password ----

function serversSection() {
  const { code } = S;
  return [
    h("div", { class: "section-head" }, h("h2", {}, "Lyrica servers"),
      h("button", { type: "button", class: "primary", onclick: () => post("/dashboard/pairing").then((made) => { S.code = { ...made, until: Date.now() + made.secondsLeft * 1000 }; render(); }, show) }, code ? "New code" : "Pair with Lyrica")),
    code ? h("section", { class: "card" }, h("div", { class: "code", title: "In Lyrica: Models, Hosts and endpoints, Add model host." }, code.code),
      facts(h("span", {}, "enter it on Lyrica's Add model host"), h("span", {}, "works once, until ", h("span", { class: "num" }, new Date(code.until).toLocaleTimeString(undefined, { timeStyle: "short" }))))) : null,
    h("ul", { class: "list" }, S.clients.length ? S.clients.map((c) => h("li", {},
      h("div", { class: "main" }, h("div", { class: "name" }, c.name),
        facts(h("code", { title: c.fingerprint }, `${c.fingerprint.slice(0, 16)}…`), h("span", {}, c.lastSeen ? "seen " : "paired ", h("span", { class: "num" }, when(c.lastSeen ?? c.pairedAt))))),
      h("div", { class: "actions" }, button("Revoke…", async () => (await confirmFirst(`Revoke ${c.name}? It will need to pair again.`, "Revoke", true)) && api(`/dashboard/clients/${c.fingerprint}`, { method: "DELETE" })))))
      : h("li", { class: "empty" }, "None paired yet.")),
  ];
}

// ---- API access ----

const API_SERVES = "API access serves this model.";
const SHARE_TIP = "Lets requests here reuse prompts Lyrica's chats left in the cache. Faster for long chats, but anyone with the key could slowly work out what those prompts said.";
const SHARE_ASK = "Requests here will reuse prompts Lyrica's chats left in the cache. Faster for long chats, but anyone with the key could slowly work out what those prompts said.";

/** A served model's Unload: focusable, disabled, and a tap says why in its row. */
const servedButton = (m, label) => h("button", { type: "button", class: "sm", "aria-disabled": "true", title: API_SERVES, onclick: () => { UI.modelWhy = m.id; render(); } }, label);

/** Share prompt cache: ticking asks first; unticking doesn't. `set` saves the choice. */
function shareBox(checked, set) {
  const box = h("input", { type: "checkbox", id: "api-share", checked });
  box.onchange = async () => {
    const want = box.checked;
    box.checked = !want;
    if (want && !(await confirmFirst(SHARE_ASK, "Share", false, "Share the prompt cache?"))) return;
    await set(want);
  };
  return h("div", { class: "block" },
    h("label", { class: "check tall", title: SHARE_TIP }, box, "Share prompt cache"),
    checked ? h("p", { class: "warn-text" }, "Anyone with the key could slowly work out what Lyrica's chats said.") : null);
}

const copyButton = (text) => h("button", { type: "button", class: "sm", "aria-live": "polite", onclick: (e) => navigator.clipboard?.writeText(text).then(() => { e.target.textContent = "Copied"; setTimeout(() => (e.target.textContent = "Copy"), 1500); }, failed) }, "Copy");

function apiSection() {
  const a = S.api;
  const intro = [h("p", {}, "Other programs can use one model here through the OpenAI API, with a key."), h("p", {}, "Anyone with the key can use this model. Treat it like the host's password.")];
  const refusal = UI.apiFailed ?? S.apiError;
  if (!a) {
    const choices = S.models.filter((m) => m.kind === "chat" || m.kind === "embedding");
    const needsShare = (m) => m.kind === "embedding" || m.server !== "llamacpp" || !!m.engine;
    const usable = choices.filter((m) => UI.apiShare || !needsShare(m));
    if (!usable.some((m) => m.id === UI.apiModel)) UI.apiModel = usable[0]?.id ?? null;
    const select = h("select", { id: "api-model", onchange: (e) => { UI.apiModel = e.target.value; } },
      choices.map((m) => h("option", { value: m.id, disabled: !UI.apiShare && needsShare(m), selected: m.id === UI.apiModel }, short(m.id))));
    const turnOn = h("button", { type: "button", class: "primary", disabled: !UI.apiModel, onclick: () => {
      dismiss();
      UI.apiFailed = null;
      api("/dashboard/api-access", { method: "POST", body: JSON.stringify({ model: UI.apiModel, shareCache: UI.apiShare }) })
        .then((r) => { UI.apiKey = r.key; return refresh(true); }, (e) => { UI.apiFailed = e.message; render(); });
    } }, "Turn on");
    return [
      h("div", { class: "section-head" }, h("h2", {}, "API access")),
      h("form", { class: "card narrow", onsubmit: (e) => e.preventDefault() }, intro,
        choices.length ? field("Model", select) : h("p", { class: "muted" }, "No chat or embedding models in the models folder."),
        choices.some(needsShare) && !UI.apiShare ? h("p", { class: "cap" }, "vLLM, Maya, Strata and embedding models need Share prompt cache.") : null,
        shareBox(UI.apiShare, (v) => { UI.apiShare = v; render(); }),
        h("div", {}, turnOn),
        refusal ? h("p", { class: "error", role: "alert" }, refusal) : null),
    ];
  }
  const m = S.models.find((x) => x.id === a.model);
  const pct = m?.state === "loading" && m.loading?.of ? Math.min(100, Math.floor((100 * m.loading.read) / m.loading.of)) : null;
  const word = !m ? state("Missing", "down") : m.state === "loaded" ? state("Loaded", "up") : m.state === "loading" ? state(pct == null ? "Loading" : h("span", {}, "Loading ", num(`${pct}%`)), "info") : state("Unloaded", "");
  const since = new Date(a.since);
  const sinceText = since.toDateString() === new Date().toDateString() ? since.toLocaleTimeString(undefined, { timeStyle: "short" }) : since.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const keyCard = UI.apiKey ? h("section", { class: "card narrow", "aria-label": "API key" }, h("h3", {}, "API key"),
    h("div", { class: "keyline" }, h("code", { class: "key" }, UI.apiKey), copyButton(UI.apiKey)),
    h("p", { class: "cap" }, "Shown once. Regenerate key… makes a new one."),
    h("div", {}, h("button", { type: "button", class: "primary", onclick: () => { UI.apiKey = null; render(); } }, "Done"))) : null;
  const lines = [["LAN", a.addresses.lan], ["Tailnet", a.addresses.tailnet ?? (a.addresses.tailnetName ? `https://${a.addresses.tailnetName}.<tailnet>.ts.net/v1` : null)]].filter(([, v]) => v);
  const fp = a.certificate.fingerprint;
  const save = (body) => api("/dashboard/api-access", { method: "PUT", body: JSON.stringify(body) }).then(() => refresh(true), failed);
  return [
    h("div", { class: "section-head" }, h("h2", {}, "API access"), word),
    keyCard,
    h("section", { class: "card narrow" }, intro,
      facts(h("code", { title: a.model }, short(a.model)), h("span", {}, "since ", num(sinceText)), h("span", {}, num(a.requests), " requests"), h("span", {}, num(a.tokens), " tokens")),
      a.certificate.changedAt ? h("p", { class: "warn-text" }, "The LAN address changed, so the certificate is new. Programs that trusted the old one need this one.") : null,
      lines.length ? h("div", { class: "block" }, h("span", { class: "lbl" }, "Address"), h("div", { class: "addr" },
        lines.map(([tag, url]) => h("div", {}, h("span", { class: "tag" }, tag), h("code", {}, url), url.includes("<tailnet>") ? h("span", { class: "muted", title: "The host doesn't know its tailnet's name." }, "your tailnet's name") : copyButton(url))))) : null,
      a.addresses.lan ? h("div", { class: "block" }, h("span", { class: "lbl" }, "Certificate"), h("p", { class: "cap" }, "Only the LAN address needs it."),
        h("div", { class: "keyline" }, h("code", { class: "fp", title: fp }, `${fp.slice(0, 4)} ${fp.slice(4, 8)} ${fp.slice(8, 12)} … ${fp.slice(-4)}`),
          h("a", { class: "button sm", href: "/dashboard/api-access/certificate", download: "", onclick: () => a.certificate.changedAt && save({ seenCertificate: true }) }, "Download"))) : null,
      a.needsShare ? h("p", { class: "warn-text" }, "Requests are refused: this model needs Share prompt cache.") : null,
      shareBox(a.shareCache, (v) => save({ shareCache: v })),
      h("p", { class: "cap" }, "To use another model, turn it off first; that makes a new key."),
      h("div", { class: "end" },
        h("button", { type: "button", onclick: async () => {
          if (!(await confirmFirst("Programs using the old key stop working.", "Regenerate key", false, "Regenerate the key?"))) return;
          post("/dashboard/api-access/key").then((r) => { UI.apiKey = r.key; render(); }, failed);
        } }, "Regenerate key…"),
        h("button", { type: "button", class: "danger", onclick: async () => {
          if (!(await confirmFirst(`Programs using it stop working. ${short(a.model)} stays loaded only if you pinned it.`, "Turn off", true, "Turn off API access?"))) return;
          UI.apiKey = null;
          api("/dashboard/api-access", { method: "DELETE" }).then(() => refresh(true), failed);
        } }, "Turn off…"))),
  ];
}

function passwordSection() {
  const { me } = S;
  const current = h("input", { type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", autocomplete: "new-password", minlength: "10", required: true });
  const save = h("button", { type: "submit", class: "primary" }, "Save");
  const form = h("form", { class: "card", id: "password-form", onsubmit: (e) => {
    e.preventDefault();
    post("/dashboard/password", { password: next.value, ...(me.access === "password" ? { current: current.value } : {}) }).then(() => {
      current.value = next.value = "";
      document.activeElement?.blur();
      save.textContent = "Saved";
      setTimeout(() => refresh(true).catch(show), 2000);
    }, show);
  } },
    me.access === "password" ? field("Current password", current) : null,
    field(me.passwordSet ? "New password" : "Password", next, "10 or more characters."),
    h("div", {}, save));
  return [
    h("div", { class: "section-head" }, h("h2", {}, "Password"),
      me.passwordSet ? state("Set", "up", "Needed to open this dashboard from another machine.") : state("Not set", "away", "The dashboard opens only at this machine until one is set.")),
    form,
  ];
}

$("login-form").onsubmit = (e) => {
  e.preventDefault();
  post("/dashboard/login", { password: $("login-password").value })
    .then(() => { $("login-password").value = ""; show(); return refresh(true); }, show);
};

refresh(true).catch(show);
setInterval(() => refresh().catch(show), 10_000);
