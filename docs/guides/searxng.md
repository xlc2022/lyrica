# SearXNG: a search engine for Lyrica

<a id="searxng-a-search-engine-for-her-web-search"></a>

The `web_search` tool uses SearXNG. SearXNG is a search engine that you
host. It sends a query to engines such as DuckDuckGo, Brave and Wikipedia,
and it combines their results.

`lyricad` uses one SearXNG instance for the queries of all users. Thus the
engines get the query text, but they cannot tell which user sent it.

There are three ways to set up SearXNG:

- **NixOS.** The `services.lyrica` module runs SearXNG by default:
  [Set up by the NixOS module](#set-up-by-the-nixos-module).
- **Debian or Ubuntu.** `install.sh` can run SearXNG in Docker on the same
  machine: [Set up by install.sh](#set-up-by-installsh).
- **Your own instance.** Host SearXNG yourself
  ([Where to run it](#where-to-run-it)), then set its address in
  Administration: [Giving Lyrica the address](#giving-lyrica-the-address).

The SearXNG documentation (docs.searxng.org) is the reference.

## Set up by install.sh

`daemon/deploy/install.sh` asks whether to run SearXNG in Docker on this
machine (the default is yes). Set `LYRICA_SEARXNG=yes` or
`LYRICA_SEARXNG=no` to answer ahead; without a terminal and without it, the
answer is no. It needs Docker already installed (`docker` on the PATH) and
never installs Docker itself; without it, it says so and goes on. In a
Proxmox LXC container, Docker needs the **nesting** feature (Options →
Features).

With a yes it:

- writes `/etc/lyrica/searxng/settings.yml` once, from
  `daemon/deploy/searxng-settings.yml` with a random `secret_key`: JSON
  on, limiter off, five general engines and short rests (the settings in
  "Configure it" below);
- pulls the official image at the tag and digest the script pins and runs
  it as `lyrica-searxng.service`, on the host's network but listening on
  `127.0.0.1:8888` only, started at boot (`/etc/lyrica/searxng.env` holds
  the image and port);
- leaves `http://127.0.0.1:8888` in `/var/lib/lyrica/searxng-address`.
  When lyricad unlocks with no address set, it stores that one in
  **Administration → Web search**, once. If you clear or change the
  address there later, it stays as you left it.

Once set up, each run of `install.sh` keeps it without asking and moves it
to the script's pinned image. To change its settings, edit
`/etc/lyrica/searxng/settings.yml`, then `systemctl restart
lyrica-searxng`. To remove it: `systemctl disable --now lyrica-searxng`,
then delete `/etc/lyrica/searxng`, `/etc/lyrica/searxng.env`,
`/var/cache/lyrica-searxng`, `/var/lib/lyrica/searxng-address` and
`/etc/systemd/system/lyrica-searxng.service` (then `systemctl
daemon-reload`), and clear the address in Administration.

## Set up by the NixOS module

With `services.lyrica.enable`, `services.lyrica.searxng` is on unless you
set it to `false`. It turns on NixOS's own `services.searx` (no Docker),
in uWSGI with request logging off, since its built-in server logs every
query. It runs the same SearXNG version as install.sh, built from source
(`nix/searxng.nix`), rather than the one in your NixOS release: a
release's SearXNG is frozen when the release branches off, and search
engines keep changing how they spot bots, so they refuse an old one
(below). Set `services.searx.package` to use another. It listens on `127.0.0.1:8888` with the same settings as
install.sh's: JSON on, limiter off, five general engines, short rests.
`lyrica-searxng-secret.service` makes its `secret_key` once, in
`/var/lib/lyrica-searxng/env`. The address goes to
`/var/lib/lyrica/searxng-address` and fills in under Administration in
the same way. More `services.searx.settings` merge in, engines for example.
Turning it off removes the address file, but not the address lyricad
already stored: clear it in Administration, or give the address of a
SearXNG you host yourself as below.

## Where to run it

Anywhere `lyricad` can reach over HTTP(S): a container on the same
Proxmox, a machine on your LAN or tailnet, or a small VPS. Every thread
uses it, private ones included, so pick a place you trust.

### Docker (a VPS or a Proxmox LXC)

In an LXC container, turn on the **nesting** feature first (Options →
Features), as Docker needs it.

`compose.yaml`:

```yaml
services:
  searxng:
    image: docker.io/searxng/searxng:latest   # pin a tag once it works
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:8080"     # the container listens on 8080; only the local proxy reaches it
    volumes:
      - ./config:/etc/searxng     # settings.yml (and limiter.toml) live here
      - ./data:/var/cache/searxng
```

Put `settings.yml` (below) in `./config/`, then `docker compose up -d`.
SearXNG's own compose file also runs Valkey, which only the limiter needs;
a private instance can leave it out.

### NixOS, by hand

Only for a SearXNG on another NixOS machine, or with
`services.lyrica.searxng = false`:

```nix
services.searx = {
  enable = true;                              # package defaults to pkgs.searxng
  domain = "search.example.org";
  environmentFile = "/run/secrets/searxng";   # holds SEARX_SECRET_KEY=…
  settings = {
    use_default_settings = true;
    server = { bind_address = "127.0.0.1"; port = 8080; secret_key = "$SEARX_SECRET_KEY"; limiter = false; image_proxy = false; };
    search = { formats = [ "html" "json" ]; safe_search = 0; default_lang = "auto"; };
  };
};
```

`services.searx.settings` is the same tree as `settings.yml` below, and
`$NAME` in it is filled from `environmentFile`, which keeps the key out of
the Nix store. `services.searx.limiterSettings` is `limiter.toml`, and
`redisCreateLocally = true` adds the Valkey the limiter needs.

## Configure it

A complete minimal `settings.yml`:

```yaml
use_default_settings: true      # start from SearXNG's defaults; list only changes

server:
  secret_key: "change-me"       # any long random string: openssl rand -hex 32
  limiter: false                # see "The limiter" below
  image_proxy: false            # search results are text; no images to proxy

search:
  formats: [html, json]         # Lyrica requests JSON; the HTML-only default returns 403
  safe_search: 0                # 0 off, 1 moderate, 2 strict
  default_lang: "auto"          # or "en", "de", …
  suspended_times:              # see "Engines that refuse" below
    SearxEngineAccessDenied: 600
    SearxEngineCaptcha: 900
    SearxEngineTooManyRequests: 180

outgoing:
  request_timeout: 6.0          # seconds each engine gets; SearXNG's own 3.0 is too short for qwant and yahoo
  max_request_timeout: 10.0     # the most any request may wait
  proxies:                      # only for a SearXNG on Lyrica's own machine: see "Through Mullvad"
    all://:
      - socks5h://127.0.0.1:1058

engines:                        # see "Engines" below
  - name: bing
    disabled: false
  - name: qwant
    disabled: false
  - name: yahoo
    disabled: false
  - name: startpage
    disabled: true

ui:                             # optional: only for using it in a browser
  default_theme: simple
```

### Engines

With `use_default_settings: true`, the default engines load, and an entry
under `engines:` changes the default engine of that name. SearXNG's own
defaults ask only DuckDuckGo, Brave and Startpage for a general search
(Wikipedia gives an infobox; GitHub and Stack Overflow answer their own
categories), and all three refuse a home address quickly: DuckDuckGo and
Startpage with a CAPTCHA, Brave with "too many requests". The settings
above also turn on Bing, Qwant and Yahoo, which answer without a sign-up
or key, and turn Startpage off, since it answers every request with a
proof-of-work CAPTCHA. To change one:

```yaml
engines:
  - name: brave
    disabled: true
  - name: google
    disabled: false
```

Google is off: it answers a plain request with nothing. An engine that
keeps timing out or answering with a CAPTCHA only slows every search;
turn it off. To load only a short list instead:

```yaml
use_default_settings:
  engines:
    keep_only: [duckduckgo, brave, wikipedia, github, stackoverflow]
```

Bing (and now and then Yahoo) sometimes answers a search with results
about something else entirely, such as an App Store page for a search
about car engines, or matches one word of it alone (dinner rolls for a
Rolls-Royce engine). The search tool leaves out a result that shares fewer than
one in three of the search's words. The tool result says how many it left
out and from which engine. If one engine keeps showing up there, turn it
off as above.

### Engines that refuse

When an engine answers with a CAPTCHA, "too many requests" or "access
denied", SearXNG rests it for `search.suspended_times` seconds, and
meanwhile reports it as `Suspended`. Its own defaults rest an engine for
up to a day after one CAPTCHA, which with three engines left no engines
to search. The settings above rest one for 15 minutes after a CAPTCHA,
10 after "access denied" and 3 after "too many requests" (Brave sets
its own 3 minutes). `lyricad` asks SearXNG no more than once a second, asks
the same search once a minute, retries only when an engine failed
passingly (a timeout), and reports how long each engine has been refusing
requests so the agent can wait instead of asking again.

An install made before these settings existed keeps its old
`settings.yml` (install.sh writes it once): copy the `suspended_times`,
`outgoing` and `engines` sections in from above and restart SearXNG. The
NixOS module carries them itself; `nixos-rebuild switch` applies them.
Watch for refusals with `journalctl -u uwsgi` on NixOS (`-u
lyrica-searxng` on Debian): an engine that still refuses at this rate
has your address on a list, and only another engine, or another
address, helps.

An old SearXNG also gets refused: DuckDuckGo, Brave, Qwant and Yahoo
change how they spot bots, and SearXNG answers with new releases (since
September it sends requests the way a browser does). See its version
with `curl -s http://127.0.0.1:8888/config | jq -r .version`. Lyrica
pins one, the same on Debian (`SEARXNG_IMAGE` in install.sh) and NixOS
(`nix/searxng.nix`), and moves both together; updating Lyrica moves
yours. A SearXNG you host yourself, keep current.

### The limiter

The limiter and its bot detection protect a public instance from scrapers,
and need a Valkey database (`valkey: url:` in `settings.yml`). It is off by
default. A private instance that only `lyricad` and you can reach doesn't
need it: keep `server.limiter: false`. If you turn it on, the search tool
can get a 429, which it reports in its result. Let the daemon's address
through in `limiter.toml`, which SearXNG reads from the same folder
(`/etc/searxng/` in the container):

```toml
[botdetection.ip_lists]
pass_ip = ["100.64.0.0/10", "192.168.1.0/24"]   # the Lyrica server's tailnet or LAN address
```

### Applying changes

SearXNG reads its settings at start: `docker compose restart searxng`, or
on NixOS `nixos-rebuild switch` (which restarts `searx.service`).

### Testing it

On the SearXNG machine (the container publishes only 127.0.0.1:8080):

```sh
curl 'http://127.0.0.1:8080/search?q=test&format=json' | head -c 400
```

JSON with a `results` list means it works. A 403 means `json` is missing
from `search.formats`; a 429 means the limiter refused you. Once HTTPS is
in front (below), try the public address the same way, with
`-u lyrica:password` if you added basic auth; a 401 means the user and
password are missing.

## HTTPS and who can reach it

- **HTTPS:** put it behind Caddy (`search.example.org { reverse_proxy
  127.0.0.1:8080 }`) or your VPS's proxy. On your LAN or tailnet, plain
  `http://` to a private address works too.
- **Who can reach it:** a firewall that lets in only your own addresses
  (or only the tailnet) is the simplest. On a VPS without that, add basic
  auth in the proxy (Caddy's `basic_auth` with a hash from `caddy
  hash-password`) and set the address with the user and password in it:
  `https://lyrica:password@search.example.org`. `lyricad` sends them as
  basic auth, and Administration never shows the password again.

## Giving Lyrica the address

In **Administration → Web search**, enter the **SearXNG address** (the base
URL, without `/search`) and **Save**. The status beneath says **Reachable**
once a test search returns JSON, or **Unreachable**, with what failed as its
tooltip. From then on, every thread with the Web search switch on has
`web_search`.

## Through Mullvad

A SearXNG on the same machine as `lyricad` (from the NixOS module or install.sh) sends
its searches through `lyricad` (`socks5h://127.0.0.1:1058`, the
`outgoing.proxies` above), which sends them straight on, or through
Mullvad while **SearXNG through Mullvad** is on under Administration → Web
search (set Mullvad up there first:
[getting-started.md](getting-started.md#route-browsing-through-mullvad)).
The switch takes effect at once, with no restart. While `lyricad` is locked,
SearXNG's searches go nowhere. A SearXNG elsewhere leaves `proxies` out,
since it can't reach the daemon's loopback address `127.0.0.1:1058`. Some engines
refuse Mullvad's addresses more often than a home address.
