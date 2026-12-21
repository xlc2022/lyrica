# Camoucat for Lyrica’s web tools

**Implementation brief.** Checked against `main` at `113a031f`.
Start from current `main`. Read `AGENTS.md`, `docs/architecture.md`,
`docs/workflow.md`, the browser sections of `DESIGN.md`, `docs/workspace.md`
and `docs/contracts.md`, and the interface rules in `docs/ux.md`.

## Decision

Use [Camoucat](https://github.com/daijro/camoucat) (formerly Camoufox)
for browsing the live web. Keep the conversation, existing approvals and
agent tool calls intact (principles 1, 2, 6 and 8).

| Caller | Engine and lifetime |
| --- | --- |
| `browse` | Camoucat with a persistent profile per thread |
| `web_fetch` | Keep curl and the extraction pipeline. Only thin HTML that needs JavaScript gets a fresh, temporary Camoucat session. |
| Local HTML preview, offline diagrams, PDF printing, development scripts and Playwright UI tests | Chromium, as today |
| `web_search`, offline sources and Page reader | Keep the current providers, routing and settings. |

**Both browsers are required dependencies. Remove runtime availability
checks for both.** No engine selector, Chromium fallback for web tools,
profile migration, separate browser service or comparative benchmark.
Existing users sign in again when a site requires it. Leave old Chromium
profiles untouched.

## Tested versions

**Keep Playwright 1.65.1 across Lyrica.** Use the following set for the
implementation. The launchers still declare `playwright-core <1.63`.
Running 1.65.1 requires a scoped override and is outside upstream’s
declared compatibility range. Pin the exact versions together.

| Component | Version tested on Linux x86-64 |
| --- | --- |
| [Browser](https://github.com/daijro/camoucat/releases/tag/v159.0-beta.51) | `159.0-beta.51` |
| [Node launcher](https://registry.npmjs.org/camoucat/0.5.13-beta.3) | `camoucat@0.5.13-beta.3` |
| [Launcher core](https://registry.npmjs.org/camoucore/0.9.0) | `camoucore@0.9.0` |
| Driver | `playwright-core@1.65.1`, matching `web/`’s `@playwright/test` |

The supplied spike used beta.48, camoucat 0.5.12, camoucore 0.8.3 and
Playwright 1.62.1 on Node 22.23.5. Beta.51 includes the Firefox protocol
changes for [request interception](https://github.com/daijro/camoucat/pull/976)
and [download options](https://github.com/daijro/camoucat/pull/1171).
The follow-up ran on Debian 13 with Node 24.22.3 and npm 11.19.1 in
network-isolated bubblewrap. Both persistent and temporary contexts
opened headlessly. The test used loopback fixtures, Lyrica’s `PAGE`
script and its real relay. It did not run the complete Lyrica drivers,
a live site, an upgrade, NixOS or ARM64.

**Resolve two issues before shipping.** Relay trust survived profile
reuse, and the driver could not associate a live byte count with a
specific concurrent download. See “Relay trust” and “Files” below.

## 1. Install once and remove discovery

Keep `web/` and its Chromium version unchanged. Install the browser
driver as a read-only production tool with its own lockfile. Resolve
modules from that tool inside the sandbox. The sandbox’s `node -e`
cannot rely on a checkout or its `node_modules`. Use this fragment in
the tool package’s root `package.json`.

```json
{
  "dependencies": {
    "camoucat": "0.5.13-beta.3",
    "playwright-core": "1.65.1"
  },
  "overrides": {
    "camoucat": { "playwright-core": "$playwright-core" },
    "camoucore": { "playwright-core": "$playwright-core" }
  }
}
```

- Commit the lockfile. In the test package, `npm ci --omit=dev --ignore-scripts`
  succeeded and `npm ls playwright-core --omit=dev` showed one version.
  Recheck the protocol, routing, trust and download cases on each upgrade.
  Remove the overrides once both peer ranges include the selected version.
- Pin browser archives by architecture. The verified SHA-256 for
  `camoucat-159.0-beta.51-lin.x86_64.zip` is
  `7076c29f16d28f913f2d1822b85a79f5fae45074319764dc65c6274a5050db22`.
  Verify the arm64 archive separately. Document how to refresh the set
  for Firefox security fixes.
- Cover Debian/Ubuntu amd64 and arm64 in `daemon/deploy/install.sh`.
  Use the root-owned tools prefix. In `daemon/deploy/updater/lyrica-update`,
  account for `npm prune --omit=dev` and upgrades from installations
  predating Camoucat. An app update alone does not rerun the installer.
  Provision tools before activation, document any required installer
  rerun and preserve rollback. Do not add browser probes to the updater.
- Cover NixOS in `nix/sandbox-tools.nix`, `nix/sandbox-env.nix`,
  `nix/module.nix` and the sandbox closure in `flake.nix`. Map the correct
  archive for `x86_64-linux` and `aarch64-linux`. The current flake names
  x86-64 explicitly. Retain #1593’s rule that each mounted store path
  must itself be a real output. A symlink inside an output is fine.
- Budget 1.34 GB for the x86-64 archive and 2.62 GB unpacked, plus
  room for upgrades. Include the libraries, fonts and bundled
  `browserforge-js@2.0.1` data. This launcher worked offline without
  beta.48’s separate fpgen data, a GeoIP database or a display server.

### Remove these gates

| Location | Change |
| --- | --- |
| `core/src/workspace/sandbox.ts` | Remove `BROWSERS`, `find(BROWSERS)` and the optional `sandboxTools().browser` field. Set Chromium’s `CHROME_PATH`, Puppeteer path and download-suppression variables directly from the installed layout. Leave unrelated tool discovery alone. |
| `core/src/workspace/index.ts` | Remove the Chromium and Node preflight in `Workspace.startBrowser`. Keep inherited permission checks. |
| `daemon/src/hosted.ts` and `extension/src/delegate/runs.ts` | Remove browser and paired Node presence tests from registration. Keep the web switch, role restrictions and the thread’s actual tool bindings. |
| `extension/src/web.ts` and its callers | Remove `canRender`. Keep the thin-page condition and the sandbox execution requirement. |
| `extension/src/page.ts` and `extension/src/workspace.ts` | Remove the injected browser probe and conditional browser wording in `toolsLine`. Keep the offline preview target and Chromium guidance. |

Handle actual launch failures through existing error paths. An install
failure belongs in deployment output. A failed interactive launch should
explain the failure in the tool result. A render failure leaves the curl
result available. Never silently hide tools or switch engines.

## 2. Launch inside the sandbox

Share the launch configuration between the two drivers. Set
`executable_path` to the installed `camoucat` executable. The beta.51
test used `headless: true`, `os: "linux"`, `canvas_noise: true`,
`disable_coop: false`, `geoip: false`, `telemetry: false`,
`CAMOUCAT_TELEMETRY=0`, `DO_NOT_TRACK=1` and `exclude_addons: ["UBO"]`.

The earlier spike found an extra GPU discovery launch with the Linux
defaults and a public IP lookup with a loopback proxy. Keep the explicit
settings. Check process count, WebGL and memory on the packaged build.
Preserve the per-thread memory cgroup and RAM accounting. Verify denied
traffic at the sandbox boundary, including DNS and UDP.

### Relay trust

Use the thread’s network settings, allowed hosts and Mullvad routing.
For uploads-off HTTPS, the spike verified this arrangement with
`openRelay` and `makeAuthority`.

1. Package `<browser-dir>/distribution/policies.json` as a symlink to
   `/run/lyrica/certs/policies.json`. Camoucat ignored system Firefox
   policy paths. Creating a mount point inside the read-only installation
   failed.
2. In `core/src/workspace/sandbox.ts`, when the browser uses a relay that
   terminates TLS, bind the existing per-run `run.pem` and the following
   policy under `/run/lyrica/certs/` with `--ro-bind-data`. A proxy alone
   does not imply a relay CA.

   `{"policies":{"Certificates":{"Install":["/run/lyrica/certs/run.pem"]}}}`

3. Without a relay CA, leave the policy target absent. Keep normal TLS
   validation enabled. Fail closed if the required relay cannot work.

**Give each run a fresh certificate database.** Beta.51 imported relay
roots into the persistent profile. With policy B active, the browser
still accepted relay A. Removing the policy left both A and B trusted.
A fresh profile rejected A. Merely unmounting the policy at shutdown
does not revoke trust.

In a dedicated test profile, removing `cert9.db` and its SQLite sidecars
(`-journal`, `-wal`, `-shm`) before each launch preserved the login cookie
and rejected old roots. The current relay still returned 200 for GET and
403 for POST. An unrelated HTTPS certificate failed throughout. Setting
`security.nocertdb` alone also broke the current relay’s GET.

Use a run-local database or reset only those files in Lyrica’s dedicated
Camoucat profile while holding exclusive access before launch. Never
modify a user’s own browser profile. Test crash recovery and concurrent
launch protection. The follow-up used temporary policy files under
`/run`. Repeat the rotation test with the actual read-only sandbox mounts.

## 3. Port the drivers and keep the user experience

Camoucat uses Firefox’s Playwright protocol. Replace the Chromium DevTools
Protocol code in `core/src/browse.cjs` and `core/src/web-render.cjs`.
Retain the `Browser` interface in `core/src/browse.ts` and JSON lines on
stdin and stdout. Keep launcher diagnostics out of protocol output.
Retire `chromium-agent.cjs` and its imports after both web callers move.

**Interactive browsing.** Keep `open`, `read`, `click`, `type`, `select`,
`attach`, `scroll`, `back`, `screenshot` and `close`. Preserve stable
numbered controls, text for non-vision models, pagination, single-tab
navigation and dialog handling. Reuse `PAGE` and `__ly` in the isolated
evaluation world. The spike verified selectors, labels, open shadow roots,
file inputs and cross-origin frames with COOP intact. Pointer hit testing
can lag in frames. Recheck the target before clicking and never double-fire.

Keep `Workspace.startBrowser`, its empty grants, background job slot and
`this.cg(t)`. Use a dedicated Camoucat subdirectory in the encrypted
`BROWSER_PROFILE`. Preserve separate researcher logins, 10-minute idle
shutdown, 90-second start/action limit, cancellation and cleanup on lock,
forget and job stop. Test a fresh login through close and forced termination.

**Forms.** Preserve `Browser.look`, the gate in `extension/src/workspace.ts`,
Plan mode and the existing search and single-field exceptions. Install
context-wide routing before navigation. Stop unapproved document requests
other than GET and HEAD, including script-created and framed submissions.
Both spikes blocked all six POST cases with `route.abort("aborted")` and
observed one approved POST. Beta.51 covered form and script submissions
in the main document and same-origin and cross-origin frames. Keep approval
single-use and tied to the call. Do not extend this result to all scripted
network traffic. Keep **Tick bot checks** off by default.

**Interface.** Follow `docs/ux.md` sections 1–5, the form approval row in
section 6 and the review checklist. Keep decisions in the current permission
card beside the conversation. Show the site, destination, method, fields,
masked passwords and file names. Preserve **Allow** and **Deny** for this
action. Keep progress and failures in the existing result. Use short,
self-contained wording and preserve keyboard focus and touch behavior.
No new settings, badges, drawers or approval shortcuts.

**Rendering.** Keep `renderArgv` and `renderedPage` in `core/src/web.ts`.
Put the fresh profile, caches and temporary writes under `RUN_TMP`.
Never share interactive cookies. Preserve HTTP(S) restrictions, blocked
media, time and size caps, the fuller-text rule, secret masking, outside
content markers and the three `WebTally` categories. Never log addresses,
page text, cookies or form values.

## 4. Files

Use `Workspace.stageAttachment` only after the separate approval that
identifies the file and site. Retain the 100 MB limit and staging cleanup.

Set Playwright’s `downloadsPath` to a private scratch directory on the same
filesystem as `BROWSER_PROFILE/downloads`. Listen for download events
before navigation. In beta.51, five simultaneous downloads with the same
suggested name produced five growing files. Cancelling one chunked
transfer removed only its partial file. The other four finished out of
order with the correct bytes. Three renamed files survived context close,
which removed the fourth.

While all five bodies were still streaming, no `download.path()` had
resolved. The sampled `createReadStream()` was also pending. Cancellation
by download handle worked, but the test could not tell which handle
owned a growing file using the public API.

- Establish a deterministic link from each active download to its file.
  Test simultaneous starts, identical suggested names, out-of-order
  finishes and cancellation of just one transfer. Directory order and
  aggregate size cannot identify the offending transfer.
- Check declared lengths when available. Poll live sizes, progress and
  free space while transfers run, including between actions. The spike’s
  100 ms poll overshot a 1 MB test limit. Recheck final size before
  handoff. Cancel rejected transfers and verify partial-file cleanup.
- Preserve five active transfers, 2 GB per file, a free-space reserve of
  10% or 2 GB, whichever is larger, a 120-second stall limit and a
  45-second initial wait. Later actions must report progress or completion.
- Playwright deletes its downloads on context close. Rename each completed
  file into the separate handoff directory under a validated ID before
  closing. Let `Workspace.saveDownload` move it once into the correct
  thread or project folder with a safe, unique name. Avoid a second copy.

## Acceptance and handoff

Run one focused suite at a time. Use synthetic local pages, the packaged
drivers and real sandbox paths. Cover `core/test/{browse,web,sandbox,page}.test.ts`
and `extension/test/{web,workspace,delegate}.test.ts`. Replace engine-specific
assertions and availability-based skips. Provision CI and development
tools in `.github/workflows/ci.yml` and `.agents/environment.json` as needed.

- Exercise ordinary threads, project chats, authorized researchers and a
  disallowed role through their real registration paths. Verify isolation,
  relay trust, approvals, file controls, profile lifetime and cleanup.
- Confirm a thin page renders without interactive cookies. Check ordinary
  HTML, JSON, text and PDFs still use their existing paths. Smoke-test
  Chromium preview, diagrams and web UI tests.
- Check a fresh install and an upgrade with runtime downloads disabled.
  Exercise the Nix sandbox with the tools closure already in the pool’s
  store. State which architectures were actually tested.
- Check the existing approval and result flow on desktop and phone,
  including long destinations, denial, keyboard focus and touch. Keep
  screenshots local. Report any moved controls or shared-client impact.

Update design, contracts, sandbox, daemon, CI and install guides in the
implementation PR. Document upgrade steps, sign-in and how to refresh
pinned versions. Follow `docs/workflow.md` for risky changes. The code PR
touches boundary paths in `.github/CODEOWNERS` and requires review and
owner approval before merge. Report tested versions, results and remaining
limitations. Retire this brief once the work has merged and the component
docs record the behavior.
