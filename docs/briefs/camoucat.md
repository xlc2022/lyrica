# Camoucat for Lyrica’s web tools

**Ready for implementation.** Checked against `main` at `113a031f`.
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

## What the spike established

The supplied `camoucat-spike-findings.md` tested Linux x86-64 inside
bubblewrap with Node 22.23.5. The tests exercised Lyrica’s relay and
page script. Full Lyrica integration, upgrades, NixOS and ARM64 remain
to be verified. The spike gives no production site success rate.

| Component | Tested version |
| --- | --- |
| [Browser release](https://github.com/daijro/camoucat/releases/tag/v159.0-beta.48) | `159.0-beta.48-712e6b1c` |
| [Node launcher](https://github.com/CamouBrowser/camoucore/blob/main/typescript/camoucat/docs/README.md) | `camoucat@0.5.12` |
| Launcher core | `camoucore@0.8.3` |
| Browser driver | `playwright-core@1.62.1` |

**Prove concurrent download handling first.** The spike demonstrated
progress, cancellation and a safe file handoff individually. It did not
establish reliable attribution of live byte counts to simultaneous
downloads. See “Files” below before committing to a driver design.

## 1. Install once and remove discovery

- Pin the tested set and per-architecture artifact hashes. Document how
  to update the set for Firefox security fixes. Isolate the
  launcher’s production dependencies in a read-only tool package with
  its own lockfile. [Camoucat 0.5.12](https://registry.npmjs.org/camoucat/0.5.12)
  requires `playwright-core <1.63`. **1.63.0 is excluded.** Use the
  spike’s `1.62.1` for Camoucat. Keep `web/` on `@playwright/test@1.65.1`.
  Debian’s installer also reads that web version to select Chromium.
  A global downgrade to 1.62.1 would take its headless shell from
  Chromium 159 back to 151. Verify both dependency trees after installation.
  Resolve modules from the installed driver. The sandbox’s `node -e`
  cannot rely on a checkout or its `node_modules`.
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
- Budget about 1.34 GB for the archive, 2.7 GB unpacked (2.1 GB of fonts)
  and 211 MB for fpgen. Allow room for upgrades. Ship the required
  libraries, fonts and data. Omit the unused 125 MB GeoIP database that
  `camoucat fetch` can pull in. First use must work without downloads,
  cache population from the network or a display server.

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

Share the launch configuration between the two drivers. Use an explicit
`executable_path` and read-only `CAMOUCAT_FPGEN_DATA`. Start with
`headless: true`, `os: "linux"`, `canvas_noise: true` and
`disable_coop: false`. The spike’s Linux default launched a second browser
for GPU discovery even with `canvas_noise: false`. The single-launch
configuration retained WebGL and fit the existing timeouts. Keep the
current per-thread memory cgroup and RAM accounting.

Set `geoip: false` explicitly. The launcher otherwise treated the loopback
relay at `127.0.0.1` as an external proxy and attempted a public IP lookup.
Use `telemetry: false`, `CAMOUCAT_TELEMETRY=0`, `DO_NOT_TRACK=1` and
`exclude_addons: ["UBO"]` as in the spike. The spike used
`i_know_what_im_doing: true` to silence a proxy warning. That flag
provides no isolation. Verify denied traffic at the sandbox boundary,
including DNS and UDP.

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

3. Without a relay CA, leave the policy target absent. Verify a trusted
   GET, a denied upload and rejection of an unrelated certificate. Reopen
   the same persistent profile with a different CA and then without one.
   Verify that earlier relay trust cannot outlive its run. Keep normal
   TLS validation enabled. Fail closed if the required relay cannot work.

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
The spike blocked six of six POST cases with `route.abort("aborted")`,
kept both documents intact and observed one approved POST. Keep approval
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
before navigation. The spike observed live UUID files for fixed-length
and chunked responses. Public `download.path()` resolves only on completion.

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
