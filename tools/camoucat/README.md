# Camoucat for the sandbox

Lyrica uses [Camoucat](https://github.com/daijro/camoucat) for `browse`
and for the temporary JavaScript render in `web_fetch`. Chromium handles
offline previews, diagram rendering, PDF printing and UI tests.
[Workspace](../../docs/workspace.md) describes network and profile isolation.

## Installation

On Debian and Ubuntu, run [the installer](../../docs/guides/install-debian.md).
For a development machine with Node and npm, install both browsers from
the root of the checkout.

```sh
sudo env "PATH=$PATH" bash tools/install-browsers.sh
```

The installer stages a verified archive and production dependencies in
`/opt/lyrica/tools/lib`, then switches the `camoucat` symlink. A failed
download leaves the previous directory in use. NixOS builds the same
package from [camoucat.nix](../../nix/camoucat.nix) and exposes it at
`/usr/lib/camoucat` in the sandbox. An application update alone leaves
both installations unchanged. For the first deployment and each tool
update, [upgrade from a checkout](../../docs/guides/server-administration.md#upgrading-from-a-checkout)
or rebuild the NixOS system.

## Updating the browser

1. Select the Linux build and its Node launcher together. Check the
   launcher's `camoucat_pin/browser-pin.json`. Update `browser.json` with
   the browser version and SHA-256 of each Linux archive. The release
   names use `arm64` for aarch64.
2. Pin the launcher and the same Playwright version used by `web/` in
   this directory's `package.json`. Regenerate the lockfile here with
   `npm install --package-lock-only --ignore-scripts`. Check the installed
   tree with `npm ls playwright-core --omit=dev`.
3. Reinstall the tools. From the repository root, run
   `npx vitest run core/test/browse.test.ts` and then
   `npx vitest run core/test/sandbox.test.ts -t 'the browsers in the sandbox'`.
   Repeat the sandbox test on NixOS with the new tools closure.
4. Test a persistent profile with two successive relay authorities, then
   with no policy. Each run must reject the previous authority and an
   unrelated certificate. With uploads off, a GET through the current
   relay should succeed and a POST should return 403. Check that the
   login survives a forced stop.

## Compatibility

[Beta.51](https://github.com/daijro/camoucat/releases/tag/v159.0-beta.51)
accepts Playwright's [request interception](https://github.com/daijro/camoucat/pull/976)
and [download options](https://github.com/daijro/camoucat/pull/1171).
The tested pair of `camoucat@0.5.13-beta.3` and `camoucore@0.9.0` still
declares `playwright-core <1.63`. The scoped npm overrides use 1.65.1.
Remove them when the launcher packages support the selected version.

Playwright's public `download.path()` waits for completion. The driver
uses the pinned version's internal artifact path to track each growing
file. A missing or unexpected path cancels that transfer. Keep the
concurrent same-name download test when updating Playwright.

The launcher uses bundled BrowserForge data. It needs no separate
fingerprint or GeoIP download. The browser's `distribution/policies.json`
symlink intentionally has no target outside a sandbox with a relay CA.
Keep the bundled Firefox libraries intact on NixOS. Rewriting
`libgkcodecs.so` with patchelf caused a crash at startup.
