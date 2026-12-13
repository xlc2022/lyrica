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

The server needs no account and no key, and it changes nothing. Its lookups
go to the sites above through the internet. The two local actions stay on
the machine.

<a id="run-it-beside-her-nixos"></a>

## Run it alongside Lyrica (NixOS)

1. **Turn the server on in the configuration of the Lyrica machine.** Put
   the line adjacent to your `services.lyrica.enable = true;` line. If you
   followed [getting-started.md](getting-started.md), that line is in the
   modules list of `/etc/nixos/flake.nix`. Change that block to this:

   ```nix
   {
     services.lyrica.enable = true;
     services.lyrica.mcpNixos = true;
   }
   ```

   If your `services.lyrica.enable` line is in `configuration.nix`, or in a
   different file that the system imports, add the second line there. The
   option operates only in the system that also imports
   `lyrica.nixosModules.default`.
2. **Rebuild.** Run `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`.
   Use the name of your configuration after the `#`.
3. **Add the server in Lyrica.** Go to Settings → **MCP servers** and use
   the address `http://127.0.0.1:8001/mcp`
   ([Add it in Lyrica](#add-it-in-lyrica)). The harness does not fill in
   the address, thus the agent cannot use the server until you add it.

The rebuild sets up these items:

- The module runs `lyrica-mcp-nixos.service`. This is `mcp-nixos` in HTTP
  mode on `127.0.0.1:8001`, with the endpoint `http://127.0.0.1:8001/mcp`.
- The service runs as a dynamic user. It has `nix` on its path and a cache
  in `/var/cache/lyrica-mcp-nixos`. Thus its flake-inputs action can run
  `nix flake archive` on a flake of this machine.
- The flake-inputs action needs the directory of the flake in the call (its
  `source`, for example `/etc/nixos`). The working directory of the unit is
  `/`.
- The action also needs the `flakes` and `nix-command` features in the
  `nix.settings` of the system.
- `nix/check-host.sh` makes sure that the server answers.

## Run it on another machine

Any NixOS machine on your LAN or tailnet can run the server. Put this in
the flake of that machine:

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

The server has no password. Obey these rules:

- Give the server only an address that your own network can connect to.
  Never use a public address.
- Open its port in the firewall of that machine only for your network.

On a different machine, the flake-inputs action and the store action
describe that machine. They do not describe the Lyrica machine.

## Add it in Lyrica

1. Go to Settings → **MCP servers** → **Add server**.
2. Enter a name (`nixos`).
3. Enter the URL: `http://127.0.0.1:8001/mcp`, or the address and the port
   of the other machine.
4. Set Pool to **General**. Do not enter a token.

The harness does a check of the server before it saves. The row then shows
the host, General and 2 tools (`nix` and `nix_versions`).

To give the server to a thread, use MCP servers in the drawer of the
thread. To give it to all threads of a project, use Project settings →
Access.

**Pool.** The pool controls which threads can use the server. It does not
show where the server runs.

- A general thread uses only General servers.
- A private thread or a local-only thread uses only Private servers.
- The project of the harness itself and most coding threads are general.
  Thus select General.
- A loopback address is permitted in the General pool because there is no
  token. A General server with a token must use https.
- If private threads also need the server, add it again with a different
  name as **Private**. The lookups of that copy still go from the machine
  to search.nixos.org and the other sites. Thus a question from a
  local-only thread does go to those sites.

**Permission.** The server does not mark its tools as read-only. Thus the
first call to each tool in a thread shows a permission card. **Allow in
this thread** answers for the remaining calls in that thread. The tools are
off in Plan mode. If upstream adds the `readOnlyHint` annotation, the card
and the Plan mode limit go away.

## Remove it

1. Set `services.lyrica.mcpNixos = false`, or remove the module.
2. Rebuild.
3. Remove the server row in Settings → **MCP servers**. The dialog gives
   the names of the threads that lose the server.
