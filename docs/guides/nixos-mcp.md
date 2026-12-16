# Look up Nix packages and options

[mcp-nixos](https://github.com/utensils/mcp-nixos) lets a thread search
Nix packages, module options, flakes and function documentation. It can
also inspect flake inputs and read store paths on the machine running
the service.

No account or API key is required. Package and documentation searches
send queries to external services, including search.nixos.org, FlakeHub,
Noogle and NixHub. Local flake and store inspection stays on the host.

<a id="run-it-beside-her-nixos"></a>

## Run it alongside Lyrica (NixOS)

1. In the system configuration that imports `lyrica.nixosModules.default`,
   enable `mcpNixos` alongside the existing Lyrica setting.

   ```nix
   {
     services.lyrica.enable = true;
     services.lyrica.mcpNixos = true;
   }
   ```

2. Rebuild with `sudo nixos-rebuild switch --flake /etc/nixos#lyrica`.
   Replace `lyrica` after the hash with your configuration name.
3. [Register the local address](#add-it-in-lyrica) in Lyrica.

The module starts `lyrica-mcp-nixos.service` as a dynamic user on
`127.0.0.1:8001`. The service keeps its cache in `/var/cache/lyrica-mcp-nixos`.
Run `nix/check-host.sh` to check that the server responds.

For flake inputs, enable `flakes` and `nix-command` in `nix.settings`.
Supply an absolute source directory such as `/etc/nixos`. The service
runs `nix flake archive` from `/`.

## Run it on another machine

**The service has no authentication.** Bind it to a private address
and restrict the firewall to trusted clients. The flake and store tools
inspect the machine running the service.

Add the input and module to that machine's NixOS flake. Replace the example
address with its LAN or tailnet address.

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

Rebuild the system and confirm that Lyrica can reach the chosen port.

## Add it in Lyrica

1. Open **Settings → MCP servers → Add server**.
2. Enter a name such as `nixos` and the URL `http://127.0.0.1:8001/mcp`.
   For a remote server, replace the address and port.
3. Choose **General**, leave the token blank and save. A successful
   check lists two tools, `nix` and `nix_versions`.
4. Select the server in **Thread settings → Access → MCP servers** or
   **Project settings → Access**.

A General server can use a loopback URL without a token. General
servers with tokens require HTTPS. To use the service in Private or
local-only threads, register it separately under another name in Private.
The service still sends online lookups to external sites.

Each tool asks for permission on first use. **Allow in this thread**
covers subsequent calls to that tool. The tools are unavailable in
Plan mode because the server omits the read-only annotation.

## Remove it

Open the server in **Settings → MCP servers**, then select **⋯ → Remove**.
Review the affected threads. Set `services.lyrica.mcpNixos = false;` or
remove the standalone module and rebuild the system.
