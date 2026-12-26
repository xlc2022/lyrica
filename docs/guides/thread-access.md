# Thread permissions and network access

Open **Thread settings** in the conversation header. Expand **Access**
to select folders, machines, repositories or MCP servers. A project also
has an **Access** section in **Project settings**.

## Folders

By default, the agent can work in the thread's own workspace in your
encrypted home directory. To share a server folder, an administrator
must first grant access to your account in the appropriate pool.

1. Choose a real directory with no symbolic links in its path. The
   `lyrica` user needs read access. For write access, use a group or ACL.
2. Add the directory in **Administration → Users**, or run the following
   commands on the server. Replace `ada` and the path with your own values.

   ```sh
   lyrica admin grants add --user ada --pool general /srv/shared/notes
   lyrica admin grants list --user ada
   ```

3. Open **Thread settings → Access → Folders** and select the directory.

A directory can belong to only one pool. The server excludes `/opt/lyrica`,
updater data, snapshots and Lyrica's Tailscale directories
(`/var/lib/lyrica-tailscale` and `/run/lyrica-tailscale`).

## Network

Set account defaults in **Settings → Network**. To override a default in
one conversation, open **Thread settings → Privacy and network**. The
initial settings depend on the thread type.

| Pool | Internet | Local services | Uploads |
|---|---|---|---|
| General threads | on | off | on |
| Private threads | off | off | on |

- **Uploads** controls whether sandbox commands and the browser can send
  data to the internet. With uploads off, they can read through the relay.
- **Mullvad** routes commands, page requests and browser traffic through
  the configured VPN. An administrator needs to [set up Mullvad](#route-browsing-through-mullvad)
  first.
- **Page reader** sends each fetched page to a separate model. The agent
  receives that model's answer. This option and Mullvad are off by default.

An administrator can also change a default in the terminal, for example
`lyrica admin net set --user ada --pool general uploads off`.

When you turn off an access that a running command uses, a dialog names
the command. Choose **Stop** to end it, **Keep running** to let it finish
with the access that it has, or **Cancel** to leave the setting as it was.
A change in the terminal does not stop running commands.

To remove an override, choose **Restore defaults** at the top of the
thread settings and select the setting. For command approval modes and
**Allow bypass**, use **Settings → Permissions**.

## Enable web search

All threads use the same [SearXNG service](searxng.md). **Search engines
receive the query text, even from a private thread.** Lyrica omits
your account name, but a query itself can contain personal information.

1. In **Administration → Web search**, check the SearXNG address. The
   NixOS module and the optional Docker setup on Debian and Ubuntu supply
   it automatically. For a separate instance, enter its address here.
2. Wait for **Reachable**. This indicates a successful test search.
3. Enable **Web search** in the thread.

| Tool | Access |
| --- | --- |
| `web_search` | Sends a query to SearXNG. |
| `web_fetch` | Reads a page with curl in the thread's sandbox. The thread's network restrictions apply. |
| `browse` | Opens pages and interacts with forms in the thread's browser. It uses the same network settings and asks before submitting a form. |

Each thread has its own Camoucat profile. Sign in separately in each
thread that needs access. Closing the browser keeps those logins.
When you change a network setting, an open browser that it affects closes
at once. The agent opens the next page with the new setting.
When `web_fetch` needs JavaScript, it opens a temporary session without
the thread's cookies.

An administrator can turn on **Try bot checks** in **Administration → Web
search**. This setting is off by default. It tells the agent it may try
verification challenges where the site allows automated assistance,
including checks that appear on a separate page.

For search and article access without an internet connection, install
[offline Wikipedia](wikipedia.md). Check the **Kiwix address** in
**Administration → Web search** after setup.

## Take control of a web page

If you need to sign in or complete a verification step yourself, ask the
agent to hand over the page. The agent can also offer the page when a site
requires your help. You can do this with **Try bot checks** turned off.

1. Select **Open browser** in the conversation. The agent waits while you
   use the same tab. Check the site address at the top before entering
   any information.
2. Click or tap the page. On a phone, swipe to scroll, or choose **Zoom**
   and pan to read small print. **Fit** shows the whole view again.
   Turn on **Drag** to move an item with your finger.
3. To type on a phone, tap the field and select **Keyboard**. Use **Tab**
   to move to the next field. If a form needs confirmation, check the
   destination before choosing **Send form**.
4. Select **Resume** to return control. The agent can read the resulting
   page and use accounts you signed in to. Keep passwords out of chat.

**Close** hides the drawer. You can reopen it from the card before the
timer runs out. **Cancel** ends the request and closes the tab if you
opened the live view. Closing a tab does not sign you out. Only one view
can control the page at a time. If you switch devices, close the first
view and allow 15 seconds before reopening.

The handover is available in regular threads and project chats outside
Plan mode. A subagent has a separate browser that it cannot hand over.

## Route browsing through Mullvad

With **Mullvad** enabled, the thread connects to the internet only
through the VPN. Sites see the VPN exit address.

`lyricad` runs one WireGuard tunnel for all such threads. It uses
wireproxy, a userspace WireGuard client. On NixOS, wireproxy comes from
nixpkgs and is on the PATH of `lyricad`. On Debian, `install.sh` builds it
into `/usr/local/bin/wireproxy`. No other traffic of the machine goes
through the tunnel.

1. **Get a configuration.** On mullvad.net, open **WireGuard
   configuration** (mullvad.net/account/wireguard-config). Generate a key,
   select one server and download its `.conf`. This uses one of the five
   devices of the account.
2. **Save the configuration.** In Administration, **Web search**, select
   **Set up…** for Mullvad. Paste the text of the file into **WireGuard
   configuration** and select **Save**. The line shows **Connected** with
   the city after the check of Mullvad finds the tunnel.
3. **Turn Mullvad on.** Turn **Mullvad** on for a thread in its settings
   drawer, or as a default in Settings, **Network**.

**SearXNG through Mullvad**, in Administration, **Web search**, also sends
web searches through the tunnel. Some engines refuse Mullvad addresses.

While the tunnel is down, a thread with Mullvad on has no internet. The
harness never sends its traffic from your own address as an alternative.

**Remove…** deletes the configuration. The device stays on your Mullvad
account until you remove it there.

## Search Nix packages or eBay listings

Connect [mcp-nixos](nixos-mcp.md) or [eBay's MCP server](ebay-mcp.md) in
**Settings → MCP servers**. Then give the thread access under
**Thread settings → Access → MCP servers**.
