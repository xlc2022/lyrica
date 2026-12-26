# Remote access and notifications

Open **Administration → Web access** to choose where the browser can
connect. Keep the current browser session open until you have tested
the new address. When **Apply** stops an address that answers now, a
dialog shows each such address first. Select **Cancel** to keep it.

| Mode | Use |
| --- | --- |
| **Only this machine** | Connect from the server itself. |
| **Direct** | Connect to a LAN address or the computer's own Tailscale address. |
| **Tailnet** | Use Lyrica's separate Tailscale device. |
| **Built-in Caddy** | Serve a domain with an automatically managed TLS certificate. |
| **A proxy elsewhere** | Use a reverse proxy on another machine. |

## Direct

New installations use Direct. The server listens on port 7340 on the LAN
and the machine's Tailscale addresses. Compare the SHA-256 fingerprint in
the browser with the one printed on the server. The server follows its
addresses while it runs. If it gets a new address, it issues a new
certificate and logs its fingerprint. Direct does not listen on the bridges
of the containers and VMs of the server (such as `docker0` or `virbr0`).
Thus a container or VM on the server cannot reach it at its bridge address.

For Lyrica's separate Tailscale device, choose **Tailnet** and open
`https://<Lyrica’s MagicDNS name>/` without a port. On that device,
ports 7340 and 7342 accept plain HTTP. In Tailnet mode they redirect
to the HTTPS address. In other modes they display instructions.

## Built-in Caddy

Use the built-in Caddy for your own domain name with a certificate that
browsers trust.

1. **Select a name and set its DNS record.** Use a name in a domain that
   you control, such as `lyrica.example.net`. Point its DNS record to one
   of the addresses that the page lists below **Serve on**. This is the
   Tailscale address of the machine or, with split DNS, its LAN address.
   The tailnet address of Lyrica is also possible: its `tailscaled` gives
   port 443 there to Caddy on the loopback of this machine, with **Tailnet
   name** on or off. A machine that is not on a tailnet can serve the name
   only on its LAN address.
2. **Make an API token at your DNS provider.** Limit the token to that one
   zone. The page lists the providers that Caddy was built with
   (Cloudflare, Porkbun, Namecheap, Route 53, DigitalOcean, Hetzner, deSEC,
   Duck DNS) and tells you how to limit each token. `lyricad` keeps the
   token encrypted. But the saved configuration of Caddy contains it
   unencrypted in its own state folder (mode `0700`). Thus keep the token
   limited.
3. **Apply the mode.** In Web access, select **Built-in Caddy**. Enter the
   name. Select the Tailscale and LAN addresses to serve on. Select the
   provider and paste the token. Apply.

- The certificate comes through a DNS-01 challenge. Thus the internet does
  not need access to the machine.
- A new name can take approximately 90 seconds.
- The page shows the state of the certificate with the address at which it
  was read. It shows where the DNS record of the name points, as this
  machine resolves it. It shows the last error of Caddy.
- To keep the ts.net name of Lyrica in operation, keep **Tailnet name** on.
  It is on when you change from Tailnet mode. Then the two names open the
  web UI.

## Changing proxies

- **A change never locks you out.** The old configuration continues to
  serve until the new configuration has a good certificate.
- **A proxy elsewhere.** This mode is for a Caddy or a different proxy on a
  different machine of your network. The page gives you a Caddyfile snippet
  and a certificate to pin. The details are in
  [docs/daemon.md](../daemon.md#web-access).
- **Locked daemon.** Caddy and Direct continue to serve while `lyricad` is
  locked. Thus you can open the unlock page after a restart of the machine.

## The tailnet

**Check the tailnet's access rules before connecting.** Lyrica forwards
other ports on its tailnet address to the server's loopback interface.
To limit access to the web service, restrict the device to TCP port 443
in the tailnet ACL.

1. Enter a Tailscale auth key during setup or in **Administration → Tailnet**.
2. In **Web access**, select **Tailnet**. **Apply** stays unavailable
   until the server joins a tailnet.
3. Select **Apply**. Lyrica uses `tailscale serve` to publish the
   interface at its `ts.net` name.
4. If Direct is on, a dialog shows the addresses that stop answering.
   Select **Switch**. Direct turns off only after the `ts.net` name
   answers.
5. Open the address from another device on the tailnet.

With built-in Caddy, enable **Tailnet name** to serve the `ts.net` name
alongside your own domain. Leaving the tailnet disables the `ts.net`
name. The configured Caddy domain stays active.

**Connect to another tailnet** also stops Web access over the tailnet.
Turn it on again once the server has joined.

Lyrica refuses **Disconnect**, **Leave** and **Connect to another tailnet**
on a page that you opened over the tailnet, at the `ts.net` name or the
tailnet address. Open the page over the LAN or on the machine to do these
steps.

See [the tailnet configuration](../daemon.md#the-tailnet) for details.

## Get pushes on your phone

`lyricad` can send a push to an [ntfy](https://ntfy.sh) topic when an item
waits for you: a question, a permission, a share, a persona change or a
thread. A push contains only that fact, such as "A question is waiting." or
"3 things are waiting.". It never contains message text. Each user sets
their own destination.

1. Install the ntfy app on your phone. Subscribe to a topic name that
   nobody can guess. On ntfy.sh, the topic is the only secret.
2. In Lyrica, go to **Settings → Push** (after Appearance). Enter the
   **URL** of the topic, such as `https://ntfy.sh/<topic>`. For a private
   ntfy server that needs a login, put an access token in **Token**. The
   harness sends it as a Bearer token.
3. Keep **Include a link** off, unless you want a tap on the push to open
   Notifications. The link gives the address of this server to the
   receiver.
4. Select **Save**, then **Send a test**. The page shows **Sent**, or the
   status and the reason from the receiver.

A failed push shows "Last push failed at" with the time and the status,
until the next push is successful.

- Users who are not administrators need a public HTTPS host.
- An administrator can also use an ntfy server on your own network (private
  addresses or the tailnet), and HTTP is permitted there.
- The harness always refuses loopback addresses, link-local addresses, this
  machine and the front door.
- To replace the destination, enter the full URL and the token again.
  **Turn off** removes the destination.
