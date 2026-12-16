# Search eBay listings

[eBay's MCP server](https://github.com/eBay/npm-public-api-mcp) can find
active listings, prices, seller details and categories using the Browse,
Taxonomy and GraphQL APIs. Public searches use a developer key. They
cannot retrieve completed sales or place orders.

The program runs in the thread's sandbox and inherits its folders and
network permissions. Searches go to eBay. Each session starts a new
process, with logging disabled by default.

## What you need

Create an application in the [eBay Developer Program](https://developer.ebay.com/).
Use its production **App ID** and **Cert ID**. The sandbox keyset has
little live listing data.

Enable OAuth. Complete the Marketplace Account Deletion notification
requirement or claim an exemption in Alerts and Notifications. Skipping
this step can cause a `401` on token requests. Production use of the
Buy APIs may also require approval. Check your application's permissions
if a request returns `403`.

Keep the client secret out of chat and shell history. Public browsing
needs no personal eBay sign-in.

## Install it for the sandbox

On NixOS, enable the module option and run `nixos-rebuild switch`.

```nix
services.lyrica.ebayMcp = true;
```

On Debian or Ubuntu, install the package in Lyrica's tool directory.

```sh
sudo npm install -g --prefix /opt/lyrica/tools @ebay/npm-public-api-mcp
```

The sandbox includes this directory on its search path. Removing Lyrica
also removes the tool prefix. The package requires Node.js 22 or later.

## Add it to Lyrica

Open **Settings → MCP servers → Add server** and enter the connection
settings.

| Field | Suggested value |
| --- | --- |
| Name | `ebay` |
| Command | `ebay-mcp-server` |
| Pool | General |
| Calls per day | 4000 |
| Calls per minute | 20 |

In **Environment**, replace both placeholders with your application keys.

  ```
  EBAY_CLIENT_ID=<your App ID>
  EBAY_CLIENT_SECRET=<your Cert ID>
  ```

Save the server. Lyrica starts the process with networking disabled.
This checks the configuration. The first search checks the credentials
with eBay.

Enable **Internet** in the thread. Choose the server under **Thread
settings → Access → MCP servers** or **Project settings → Access**.
To change credentials, open the server and select **⋯ → Replace
environment**. Lyrica never displays the stored values again.

## Verify access

Ask for a small number of current listings. If the first request returns
`401`, check the production keyset and notification requirement. If the
server exits with `Token configuration error`, check both variable names
in **Environment**.

The server also accepts `EBAY_API_ENV`, `EBAY_REQUIRED_SCOPES`,
`EBAY_TOKEN_TYPE` and `EBAY_REFRESH_TOKEN`. Access to personal order
data requires a user token and refresh token. Keep this configuration
separate from public browsing.

## Limits and permissions

The daily allowance resets at midnight UTC. Check the server row for
today's usage. The suggested limit leaves room under a typical 5,000-call
eBay quota. Lyrica also counts local API specification lookups. When a
limit is reached, calls stop until that allowance resets.

The API and GraphQL query and call tools each request permission on first
use because they lack the read-only annotation. They are unavailable in
Plan mode. A running server occupies one of the thread's four background
slots. `jobs` lists it and `stop` suspends it until the next turn.

A listing search normally uses `query_ebay_api` to find the operation
and `call_ebay_api` to run it. Keep results small enough to fit the 16 KB
tool output limit.
