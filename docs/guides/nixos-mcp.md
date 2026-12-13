# Nix and NixOS lookups: the mcp-nixos server

[mcp-nixos](https://github.com/utensils/mcp-nixos) is an MCP server that
finds information about Nix and NixOS. With this server, the agent can look
up an option before it edits a NixOS configuration. The agent can also read
a flake directory and tell you which inputs the flake pins.

1. Run mcp-nixos [alongside Lyrica](#run-it-alongside-lyrica-nixos) or
   [on another machine](#run-it-on-another-machine).
2. Add the server under Settings → **MCP servers**:
   [Add it in Lyrica](#add-it-in-lyrica).

The server gets its data from these sources:

- search.nixos.org, for packages and options.
- Home Manager, nix-darwin and Nixvim, for their options.
- FlakeHub, for flakes.
- Noogle, for the documentation of Nix functions.
- The NixOS wiki and nix.dev.
- NixHub, for the version history of packages.
- The binary cache, for its status.

On the machine where it runs, the server can also list the pinned inputs
of a flake and read files under `/nix/store`.

It needs no account or key and changes nothing. Its lookups go to the sites
above over the internet; the two local actions stay on the machine.

<a id="run-it-beside-her-nixos"></a>

## Run it alongside Lyrica (NixOS)

1. **Turn it on in the configuration of the machine Lyrica runs on.** The
   line goes next to your existing `services.lyrica.enable = true;`. If
   you followed [getting-started.md](getting-started.md), that line is in
   the modules list of `/etc/nixos/flake.nix`, so make that block:

   ```nix
   {
     services.lyrica.enable = true;
     services.lyrica.mcpNixos = true;
   }
   ```

   If your `services.lyrica.enable` line is in `configuration.nix` (or
   another file the system imports), add the second line there instead.
   It only works in the system that also imports
   `lyrica.nixosModules.default`.
2. **Rebuild:** `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`
   (your configuration's name after the `#`).
3. **Add it in Lyrica** under Settings → **MCP servers** at
   `http://127.0.0.1:8001/mcp` ([Add it in Lyrica](#add-it-in-lyrica)).
   The address isn't filled in automatically, so Lyrica can't use the
   server until you add it.

What the rebuild sets up: the module runs `lyrica-mcp-nixos.service`,
`mcp-nixos` in HTTP mode on `127.0.0.1:8001` (endpoint
`http://127.0.0.1:8001/mcp`), as a dynamic user with `nix` on its path and
a cache under `/var/cache/lyrica-mcp-nixos`, so its flake-inputs action
can run `nix flake archive` on a flake of this machine. That action needs
the flake's directory named in the call (its `source`, for example
`/etc/nixos`; the unit's own working directory is `/`), and the `flakes`
and `nix-command` features on in the system's `nix.settings`.
`nix/check-host.sh` checks that it answers.

## Run it on another machine

Any NixOS machine on your LAN or tailnet can run it instead. In that
machine's flake:

```nix
inputs.lyrica.url = "github:xlc2022/lyrica";
# in the system's modules:
lyrica.nixosModules.mcp-nixos
{
  services.lyrica-mcp-nixos.enable = true;
  services.lyrica-mcp-nixos.address = "100.64.0.9"; # its tailnet or LAN address
  # services.lyrica-mcp-nixos.port = 8001;
}
```

The server has no password of its own, so give it only an address that
your own network reaches, never a public one, and open its port in that
machine's firewall for your network alone. Run remotely, its flake-inputs
and store actions describe that machine, not Lyrica's.

## Add it in Lyrica

Settings → **MCP servers** → **Add server**: a name (`nixos`), the URL
(`http://127.0.0.1:8001/mcp`, or the other machine's address and port),
Pool **General**, no token. Lyrica checks the server before saving; the
row then shows its host, General and 2 tools (`nix` and `nix_versions`).
Grant it in a thread's drawer under MCP servers, or in Project settings
→ Access so every thread of the project has it.

The pool is the pool of the threads that may use it, not where it runs: a
general thread takes only General servers, a private or local-only thread
only Private ones. Lyrica's own project and most coding threads are
general, so General is the pool to pick. A loopback address passes the
General pool's checks since there is no token (a General server with a
token must use https). If private threads should have it too, add it a
second time under another name as **Private**: that copy's lookups still
leave the machine for search.nixos.org and the other sites, so a
local-only thread's question does reach them.

The server doesn't mark its tools read-only, so the first call to each
tool in a thread asks with a permission card; **Allow in this thread**
answers for the rest of that thread, and the tools are off in Plan mode.
Both go away if upstream adds the `readOnlyHint` annotation.

## Remove it

Set `services.lyrica.mcpNixos = false` (or drop the module) and rebuild,
then remove the server row in Settings → **MCP servers**; the dialog names
the threads that lose it.
