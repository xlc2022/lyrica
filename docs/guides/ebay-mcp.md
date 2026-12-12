# eBay listings: eBay's own MCP server

[eBay's MCP server](https://github.com/eBay/npm-public-api-mcp)
(`@ebay/npm-public-api-mcp`, Apache 2.0, maintained by eBay) gives a
thread read-only access to eBay's public APIs: searching active listings
and reading an item's details, prices and seller (the Browse API),
categories (Taxonomy) and the GraphQL API. Its tools find the right
endpoint in eBay's API specs, then call it with `GET`; nothing it does
changes anything on eBay, and it has no completed-sales data, only what
is listed now.

It is a local server: `lyricad` starts the program in the thread's sandbox
for each session, with the thread's folders and network, and stops it
with the session (DESIGN.md, "MCP servers"). It keeps no state between
starts and writes no log unless told to, so nothing about a session is
left behind.

## What you need

A free [eBay developer account](https://developer.ebay.com/) with an
application and its **production** keyset, which gives a Client ID (App
ID) and Client Secret (Cert ID). The sandbox keyset works too but sees
almost no real listings. On the keyset, enable OAuth and complete the
Marketplace Account Deletion notification step (or claim the exemption
under Alerts and Notifications): a fresh keyset that skips it fails every
token request with 401. eBay's documentation says production use of the
Buy APIs needs approval; a plain keyset answers Browse searches and item
lookups at about 5,000 calls a day, and a 403 means the approval is
needed.

The server needs no sign-in of your own eBay account: the keyset is all
it uses for browsing. (Its user-token mode, for private data such as
orders, takes `EBAY_TOKEN_TYPE=user` and a refresh token in
`EBAY_REFRESH_TOKEN`; Lyrica passes them on like any other variable.)

<a id="install-it-where-her-sandboxes-see-it"></a>

## Install it for the sandbox

On NixOS:

```nix
services.lyrica.ebayMcp = true;
```

Then `nixos-rebuild switch`. The module builds the package from its npm
lock file (`nix/ebay-mcp.nix`) and adds `ebay-mcp-server` to the sandbox path.

On Debian or Ubuntu, install it into Lyrica's tool prefix, which the
sandboxes mount with its `bin` on the PATH and which `uninstall.sh`
removes whole, so nothing lands in the host's own `/usr`:

```sh
sudo npm install -g --prefix /opt/lyrica/tools @ebay/npm-public-api-mcp
```

It needs Node 22 or later, which install.sh already checks for.

## Add it to Lyrica

Under Settings → **MCP servers**, **Add server**:

- Name: `ebay` (or any name).
- Command: `ebay-mcp-server`.
- Environment (both are required: without them the server stops as it
  starts, and the check says "The program stopped: Token configuration
  error: EBAY_CLIENT_ID and EBAY_CLIENT_SECRET are required…"):

  ```
  EBAY_CLIENT_ID=<your App ID>
  EBAY_CLIENT_SECRET=<your Cert ID>
  ```

- Pool: **General** for the threads most people shop in. The server sends
  each search to eBay, a cloud service, so it belongs in the pool of the
  threads that use it, not in Private because it runs on this machine
  (DESIGN.md, "MCP servers", pools).
- Calls per day: `4000`, headroom under eBay's 5,000; Calls per minute:
  `20`, so a loop can't hammer eBay and risk your developer account. Once
  a budget is used up, Lyrica is told so and stops instead of retrying; the
  day's resets at midnight UTC, which is how eBay counts it. Lyrica counts
  every call to the server, and `query_ebay_api` only reads the API spec
  locally, so Lyrica's count runs a little ahead of eBay's: the safe side. The
  row shows today's count.

`lyricad` starts it once to check it and saves the settings only when it answers.
Then grant it to the threads or projects that should have it: the MCP
servers row in the thread drawer, or in Project settings → Access. Its
searches go out through the thread's own network, so the thread needs
**Internet** on.

The environment is never shown again; **Replace environment** behind ⋯
sets a new keyset. The variables eBay's README lists work the same way:
`EBAY_API_ENV` (`production`, the default), `EBAY_REQUIRED_SCOPES`,
`EBAY_TOKEN_TYPE`, `EBAY_REFRESH_TOKEN`. The check doesn't reach eBay (it
runs with no network), so a wrong keyset passes it and shows as a 401 on
the first search.

## What to expect

- Its four tools (`query_ebay_api`, `call_ebay_api`,
  `query_ebay_graphql`, `call_ebay_graphql`) don't mark themselves
  read-only, so each asks once per thread (**Allow in this thread**) and
  none run in Plan mode. An upstream change adding the hint would remove
  the question.
- While it runs it holds one of the thread's four background-command
  slots: `jobs` lists it as the MCP server `ebay`, and `stop` ends it
  until the next turn.
- A search or item lookup is one `call_ebay_api` call after a
  `query_ebay_api` that finds the endpoint. Tool results are cut to
  16 KB, so Lyrica asks for a few fields or a few items at a time.
