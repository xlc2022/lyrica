# eBay listings: eBay's own MCP server

[eBay's MCP server](https://github.com/eBay/npm-public-api-mcp)
(`@ebay/npm-public-api-mcp`, Apache 2.0, maintained by eBay) gives a thread
read-only access to the public eBay APIs:

- The Browse API: search for active listings, and read the details, the
  prices and the seller of an item.
- The Taxonomy API: categories.
- The GraphQL API.

The tools of the server find the correct endpoint in the eBay API
specifications, then call it with `GET`. The server changes nothing on
eBay. It has no data about completed sales, only about current listings.

It is a local server (DESIGN.md, "MCP servers"):

- `lyricad` starts the program in the sandbox of the thread for each
  session. The program has the folders and the network of the thread.
- `lyricad` stops the program when the session stops.
- The program keeps no state between starts. It writes no log unless you
  tell it to. Thus no data about a session stays on the disk.

## What you need

You need a free [eBay developer account](https://developer.ebay.com/) with
an application and its **production** keyset. The keyset gives a Client ID
(App ID) and a Client Secret (Cert ID).

- The sandbox keyset also operates, but it finds almost no real listings.
- On the keyset, enable OAuth.
- Complete the Marketplace Account Deletion notification step, or claim the
  exemption in Alerts and Notifications. A new keyset that skips this step
  fails each token request with 401.
- The eBay documentation says that production use of the Buy APIs needs
  approval. A plain keyset answers Browse searches and item lookups at
  approximately 5,000 calls each day. A 403 means that you need the
  approval.

The server does not need a sign-in to your own eBay account. It uses only
the keyset to browse.

The server also has a user-token mode for private data such as orders. This
mode uses `EBAY_TOKEN_TYPE=user` and a refresh token in
`EBAY_REFRESH_TOKEN`. The harness gives these variables to the server as it
does all other variables.

<a id="install-it-where-her-sandboxes-see-it"></a>

## Install it for the sandbox

**NixOS.** Set this option, then run `nixos-rebuild switch`:

```nix
services.lyrica.ebayMcp = true;
```

The module builds the package from its npm lock file (`nix/ebay-mcp.nix`)
and adds `ebay-mcp-server` to the sandbox path.

**Debian or Ubuntu.** Install the package into the tool prefix of Lyrica:

```sh
sudo npm install -g --prefix /opt/lyrica/tools @ebay/npm-public-api-mcp
```

The sandboxes mount the tool prefix with its `bin` on the PATH, and
`uninstall.sh` removes the full prefix. Thus the package puts nothing in
the `/usr` of the machine. The package needs Node 22 or later, and
install.sh already does a check for that.

## Add it to Lyrica

Go to Settings → **MCP servers** → **Add server** and enter these values:

- **Name:** `ebay`, or any name.
- **Command:** `ebay-mcp-server`.
- **Environment:** the two variables below. They are necessary. Without
  them, the server stops when it starts, and the check shows "The program
  stopped: Token configuration error: EBAY_CLIENT_ID and EBAY_CLIENT_SECRET
  are required…".

  ```
  EBAY_CLIENT_ID=<your App ID>
  EBAY_CLIENT_SECRET=<your Cert ID>
  ```

- **Pool:** **General**, for the threads in which most people shop. The
  server sends each search to eBay, which is a cloud service. Thus the
  server goes in the pool of the threads that use it. Do not select Private
  only because the server runs on this machine (DESIGN.md, "MCP servers",
  pools).
- **Calls per day:** `4000`. This is below the eBay limit of 5,000.
- **Calls per minute:** `20`. This prevents a loop that sends too many
  requests to eBay and puts your developer account at risk.

The budgets operate as follows:

- When a budget is used up, the harness tells the agent, and the agent
  stops. It does not try again.
- The daily budget starts again at midnight UTC, as the eBay count does.
- The harness counts each call to the server. `query_ebay_api` only reads
  the API specification locally. Thus the count of the harness is a small
  quantity more than the eBay count, which is the safe side.
- The row shows the count for today.

`lyricad` starts the server one time as a check. It saves the settings only
if the server answers.

Then give the server to the threads or projects that need it. Use the MCP
servers row in the thread drawer, or Project settings → Access. The
searches go out through the network of the thread, thus the thread must
have **Internet** on.

The harness never shows the environment again. To set a new keyset, use
**Replace environment** in the ⋯ menu. The variables in the eBay README
operate in the same way: `EBAY_API_ENV` (`production`, the default),
`EBAY_REQUIRED_SCOPES`, `EBAY_TOKEN_TYPE` and `EBAY_REFRESH_TOKEN`.

The check runs with no network, thus it does not connect to eBay. An
incorrect keyset passes the check and shows as a 401 on the first search.

## What to expect

- **Permission.** The four tools (`query_ebay_api`, `call_ebay_api`,
  `query_ebay_graphql`, `call_ebay_graphql`) do not mark themselves as
  read-only. Thus each tool asks one time in each thread (**Allow in this
  thread**), and no tool runs in Plan mode. If upstream adds the hint, the
  question goes away.
- **Background slot.** While the server runs, it uses one of the four
  background-command slots of the thread. `jobs` lists it as the MCP server
  `ebay`. `stop` stops it until the next turn.
- **Calls.** A search or an item lookup is one `query_ebay_api` call that
  finds the endpoint, then one `call_ebay_api` call. The harness cuts tool
  results to 16 KB. Thus the agent asks for a small number of fields or
  items in each call.
