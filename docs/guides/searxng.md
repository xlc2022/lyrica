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

`daemon/deploy/install.sh` asks if it must run SearXNG in Docker on this
machine. The default answer is yes.

- To answer before the script asks, set `LYRICA_SEARXNG=yes` or
  `LYRICA_SEARXNG=no`.
- If there is no terminal and the variable is not set, the answer is no.
- Docker must be installed (`docker` on the PATH). The script never
  installs Docker. If Docker is not there, the script tells you and
  continues.
- In a Proxmox LXC container, Docker needs the **nesting** feature
  (Options → Features).

If the answer is yes, the script does these steps:

1. It writes `/etc/lyrica/searxng/settings.yml` one time, from
   `daemon/deploy/searxng-settings.yml`, with a random `secret_key`. The
   settings are those in [Configure it](#configure-it): JSON on, limiter
   off, five general engines and short rests.
2. It pulls the official image at the tag and digest that the script pins.
3. It runs the image as `lyrica-searxng.service`. The service starts at
   boot. It uses the network of the machine, but it listens only on
   `127.0.0.1:8888`. `/etc/lyrica/searxng.env` contains the image and the
   port.
4. It writes `http://127.0.0.1:8888` to `/var/lib/lyrica/searxng-address`.

When `lyricad` unlocks and no address is set, it stores that address in
**Administration → Web search**. It does this one time. If you clear or
change the address there, `lyricad` keeps your value.

After the first setup, each run of `install.sh` keeps SearXNG and does not
ask again. It also moves SearXNG to the image that the script pins.

To change the settings:

1. Edit `/etc/lyrica/searxng/settings.yml`.
2. Run `systemctl restart lyrica-searxng`.

To remove SearXNG:

1. Run `systemctl disable --now lyrica-searxng`.
2. Delete `/etc/lyrica/searxng`, `/etc/lyrica/searxng.env`,
   `/var/cache/lyrica-searxng` and `/var/lib/lyrica/searxng-address`.
3. Delete `/etc/systemd/system/lyrica-searxng.service`, then run
   `systemctl daemon-reload`.
4. Clear the address in Administration.

## Set up by the NixOS module

If `services.lyrica.enable` is set, `services.lyrica.searxng` is on. Set it
to `false` to turn it off.

- **Service.** The option turns on the NixOS service `services.searx`. It
  does not use Docker. SearXNG runs in uWSGI with request logging off,
  because the built-in server of SearXNG logs each query.
- **Version.** The module builds SearXNG from source (`nix/searxng.nix`),
  at the same version as install.sh. It does not use the version in your
  NixOS release. A release keeps the version that it had at its start.
  Search engines change how they find bots, and they refuse an old SearXNG
  ([Engines that refuse](#engines-that-refuse)). To use a different
  package, set `services.searx.package`.
- **Settings.** SearXNG listens on `127.0.0.1:8888` with the same settings
  as install.sh: JSON on, limiter off, five general engines, short rests.
  Other `services.searx.settings` merge in. For example, you can add
  engines.
- **Secret.** `lyrica-searxng-secret.service` makes the `secret_key` one
  time, in `/var/lib/lyrica-searxng/env`.
- **Address.** The module writes the address to
  `/var/lib/lyrica/searxng-address`. `lyricad` stores it in Administration
  as it does for install.sh.

If you turn the option off, the module removes the address file. It does
not remove the address that `lyricad` stored. Clear that address in
Administration, or enter the address of your own SearXNG
([Giving Lyrica the address](#giving-lyrica-the-address)).

## Where to run it

You can run SearXNG on any machine that `lyricad` can connect to through
HTTP or HTTPS. Examples are a container on the same Proxmox node, a machine
on your LAN or tailnet, and a small VPS. All threads use it, and that
includes private threads. Thus use a machine that you trust.

### Docker (a VPS or a Proxmox LXC)

1. In an LXC container, turn on the **nesting** feature (Options →
   Features). Docker needs it.
2. Write this `compose.yaml`:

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

3. Put `settings.yml` ([Configure it](#configure-it)) in `./config/`.
4. Run `docker compose up -d`.

The compose file from SearXNG also runs Valkey. Only the limiter needs
Valkey, thus a private instance can omit it.

### NixOS, by hand

Use this configuration only in these two conditions:

- SearXNG runs on a different NixOS machine.
- `services.lyrica.searxng = false` is set.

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

- `services.searx.settings` has the same structure as `settings.yml`
  ([Configure it](#configure-it)).
- NixOS fills `$NAME` in the settings from `environmentFile`. This keeps
  the key out of the Nix store.
- `services.searx.limiterSettings` is `limiter.toml`.
- `redisCreateLocally = true` adds the Valkey that the limiter needs.

## Configure it

This is a complete, minimal `settings.yml`:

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

With `use_default_settings: true`, SearXNG loads its default engines. An
entry below `engines:` changes the default engine that has the same name.

The defaults of SearXNG use only DuckDuckGo, Brave and Startpage for a
general search. Wikipedia gives an infobox. GitHub and Stack Overflow
answer only in their own categories. From a home address, the three general
engines refuse quickly:

- DuckDuckGo and Startpage answer with a CAPTCHA.
- Brave answers "too many requests".

Thus the settings above make two changes:

- They turn on Bing, Qwant and Yahoo. These engines answer with no account
  and no key.
- They turn off Startpage, because it answers each request with a
  proof-of-work CAPTCHA.

To change one engine:

```yaml
engines:
  - name: brave
    disabled: true
  - name: google
    disabled: false
```

Google is off, because it gives an empty answer to a plain request. An
engine that times out or answers with a CAPTCHA again and again makes each
search slow. Turn that engine off.

To load only a short list of engines:

```yaml
use_default_settings:
  engines:
    keep_only: [duckduckgo, brave, wikipedia, github, stackoverflow]
```

Bing sometimes gives results about a different subject, and Yahoo does this
less frequently. An example is an App Store page for a search about car
engines. An engine can also match only one word of the search, such as
dinner rolls for a Rolls-Royce engine.

The search tool removes a result that has fewer than one third of the words
of the search. The tool result gives the number of removed results and
their engine. If one engine is there frequently, turn it off as shown
above.

### Engines that refuse

An engine can answer with a CAPTCHA, "too many requests" or "access
denied". SearXNG then rests the engine for the number of seconds in
`search.suspended_times`. During that time, SearXNG reports the engine as
`Suspended`.

The defaults of SearXNG rest an engine for a maximum of one day after one
CAPTCHA. With three engines, that left no engine to search. The settings
above use shorter rests:

| Answer | Rest |
| --- | --- |
| CAPTCHA | 15 minutes |
| Access denied | 10 minutes |
| Too many requests | 3 minutes (Brave sets its own 3 minutes) |

`lyricad` also limits its requests:

- It sends a maximum of one request each second to SearXNG.
- It sends the same search a maximum of one time each minute.
- It tries again only after a temporary failure of an engine, such as a
  timeout.
- It reports how long each engine has refused requests. Thus the agent can
  wait and does not ask again.

**Old installs.** install.sh writes `settings.yml` only one time, thus an
install from before these settings keeps its old file. Copy the
`suspended_times`, `outgoing` and `engines` sections from the file above,
then restart SearXNG. The NixOS module contains the settings, and
`nixos-rebuild switch` applies them.

**Logs.** To find refusals, run `journalctl -u uwsgi` on NixOS or
`journalctl -u lyrica-searxng` on Debian. If an engine refuses at this
request rate, your address is on a list. Then only a different engine or a
different address helps.

**Old versions.** Engines also refuse an old SearXNG. DuckDuckGo, Brave,
Qwant and Yahoo change how they find bots, and SearXNG answers with new
releases. Since September, SearXNG sends requests as a browser does.

- To see the version, run
  `curl -s http://127.0.0.1:8888/config | jq -r .version`.
- Lyrica pins one version for Debian (`SEARXNG_IMAGE` in install.sh) and
  for NixOS (`nix/searxng.nix`). The two change together. An update of
  Lyrica updates your SearXNG.
- If you host SearXNG yourself, keep it up to date.

### The limiter

The limiter and its bot detection protect a public instance from scrapers.
The limiter needs a Valkey database (`valkey: url:` in `settings.yml`). It
is off by default.

A private instance that only `lyricad` and you can connect to does not need
the limiter. Keep `server.limiter: false`.

If you turn the limiter on, the search tool can get a 429 error. The tool
reports the error in its result. To prevent this, permit the address of the
daemon in `limiter.toml`. SearXNG reads this file from the same folder as
`settings.yml` (`/etc/searxng/` in the container):

```toml
[botdetection.ip_lists]
pass_ip = ["100.64.0.0/10", "192.168.1.0/24"]   # the Lyrica server's tailnet or LAN address
```

### Applying changes

SearXNG reads its settings when it starts. To apply a change, run
`docker compose restart searxng`. On NixOS, run `nixos-rebuild switch`,
which restarts `searx.service`.

### Testing it

Run this command on the SearXNG machine. The container publishes only
`127.0.0.1:8080`.

```sh
curl 'http://127.0.0.1:8080/search?q=test&format=json' | head -c 400
```

| Result | Meaning |
| --- | --- |
| JSON with a `results` list | SearXNG operates correctly. |
| 403 | `json` is not in `search.formats`. |
| 429 | The limiter refused the request. |
| 401 | The user and the password are missing. |

After you put HTTPS in front of SearXNG (the next section), do the same
test with the public address. If you added basic auth, add
`-u lyrica:password` to the command.

## HTTPS and who can reach it

- **HTTPS.** Put SearXNG behind Caddy
  (`search.example.org { reverse_proxy 127.0.0.1:8080 }`) or behind the
  proxy of your VPS. On your LAN or tailnet, plain `http://` to a private
  address is also sufficient.
- **Access.** The simplest protection is a firewall that permits only your
  own addresses, or only the tailnet.
- **Basic auth.** On a VPS with no such firewall, add basic auth in the
  proxy. Caddy has `basic_auth`, and `caddy hash-password` makes the hash.
  Then put the user and the password in the address:
  `https://lyrica:password@search.example.org`. `lyricad` sends them as
  basic auth. Administration never shows the password again.

## Giving Lyrica the address

1. Open **Administration → Web search**.
2. Enter the **SearXNG address**. This is the base URL, without `/search`.
3. Select **Save**.

The status below the field shows **Reachable** after a test search returns
JSON. If the test fails, it shows **Unreachable**, and its tooltip gives
the cause. After that, each thread that has the Web search switch on has
the `web_search` tool.

## Through Mullvad

A SearXNG on the same machine as `lyricad` sends its searches through
`lyricad`. This applies to the NixOS module and to install.sh. The address
is `socks5h://127.0.0.1:1058`, the `outgoing.proxies` entry in the settings
above.

- By default, `lyricad` sends the searches directly to the internet.
- While **SearXNG through Mullvad** is on in Administration → Web search,
  `lyricad` sends them through Mullvad. Set up Mullvad there first:
  [getting-started.md](getting-started.md#route-browsing-through-mullvad).
- The switch has an immediate effect. No restart is necessary.
- While `lyricad` is locked, the searches of SearXNG go nowhere.
- A SearXNG on a different machine omits `proxies`, because it cannot
  connect to the loopback address `127.0.0.1:1058` of the daemon.
- Some engines refuse Mullvad addresses more frequently than a home
  address.
