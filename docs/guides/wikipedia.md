# Read Wikipedia offline

A local copy of Wikipedia lets threads search and open articles when
internet access is off. [Kiwix](https://kiwix.org/) distributes articles
and a search index in a single ZIM archive. Lyrica uses one Kiwix server
for all accounts.

Choose a [ZIM archive](#choose-a-dump) and configure
[NixOS](#set-up-by-the-nixos-module), [Debian or Ubuntu](#set-up-by-installsh)
or a [separate server](#host-it-elsewhere). For offline access on a
single machine, run Kiwix on the Lyrica server. A remote Kiwix server
receives search queries and article titles.

## Choose a dump

In the [Kiwix Wikipedia directory](https://download.kiwix.org/zim/wikipedia/),
choose a language, edition and date. English editions vary considerably
in size.

| File | Contents | Approximate size |
|---|---|---|
| `wikipedia_en_all_maxi_<date>.zim` | All articles with their pictures | 110 GB |
| `wikipedia_en_all_nopic_<date>.zim` | All articles, no pictures | 55 GB |
| `wikipedia_en_all_mini_<date>.zim` | The introduction of each article | 14 GB |
| `wikipedia_en_simple_all_maxi_<date>.zim` | Simple English, with pictures | 0.3 GB |

The same directory can hold several languages, Wiktionary or Wikibooks.
Each search sends one request per archive. Wikipedia results link to
wikipedia.org. Other collections link to the local reader.

### Download and verify the archive

1. Use a tool that can continue a stopped download, such as `wget -c` or
   `curl -C -`.
2. Save the file **with a different name**, such as `….zim.part`.
3. When the download is complete, check the file against its `.sha256`.
   This file is adjacent to the ZIM file on the server.
4. Change the name of the file to `.zim`.

Restart the service after replacing an archive. Kiwix loads readable
`.zim` files at startup and logs any file it cannot open.

## Set up by the NixOS module

1. Place the verified file in a directory readable by the service, such
   as `/srv/lyrica/zim`. The service cannot read user home directories.
2. Add the directory to your Lyrica configuration.

   ```nix
   services.lyrica.zimDir = "/srv/lyrica/zim";
   ```

3. Rebuild the system. Run `nix/check-host.sh` to verify the catalog.

The module starts `lyrica-kiwix.service` under a dynamic user on
`127.0.0.1:8889` and writes the local URL to `/var/lib/lyrica/kiwix-address`.
At the first unlock, Lyrica uses that address if none is configured.
Subsequent changes in **Administration → Web search** take precedence.

To remove the service, reset `zimDir` to `null`, rebuild and clear the
Kiwix address in Administration.

## Set up by install.sh

On Debian or Ubuntu, create `/var/lib/lyrica-kiwix`, put the verified
archive there and rerun `daemon/deploy/install.sh`.

**Custom directories require `LYRICA_ZIM_DIR` on every installer run.**
If the installer finds no archive in the selected directory, it removes
the service.

### Installed files and service

1. It installs the Debian package `kiwix-tools`.
2. It writes `/etc/lyrica/kiwix.env`, which contains the folder and the
   port.
3. It installs `/usr/local/sbin/lyrica-kiwix-start`. This start script
   collects the readable `.zim` files into a library.
4. It starts `lyrica-kiwix.service`. The service runs kiwix-serve only on
   `127.0.0.1:8889`, as a dynamic user.
5. It waits for the catalog.
6. It writes `http://127.0.0.1:8889` to `/var/lib/lyrica/kiwix-address`.
   `lyricad` stores this address in Administration as it does on NixOS.

If the folder has no `.zim`, the next run removes the unit and the address
file. After you replace a dump, run `systemctl restart lyrica-kiwix`.

## Host it elsewhere

Use the `kiwix-tools` package or `ghcr.io/kiwix/kiwix-serve` container.
Serve the archive over a trusted LAN or tailnet. Enter the **Kiwix
address** in **Administration → Web search**. The status changes to
**Reachable** when the catalog responds. The tooltip lists the books.

## Search results and articles

A regular search appends offline matches to web results. A query naming
Wikipedia or `site:en.wikipedia.org` checks the local collection first.
If there are no local matches and web access is available, Lyrica can
search online. When opening a wikipedia.org URL, Lyrica tries the archive
first, including any available illustrations.

```
Offline copy of Wikipedia 2026-06:
- Lute
  https://en.wikipedia.org/wiki/Lute
  A lute is any plucked string instrument with a neck and a deep round back …
```

**Articles.** When the agent reads a wikipedia.org link, it gets the
article as Markdown. The title and the link of the article are at the top.
If the copy has pictures, a list of the pictures follows. Each picture has
an address on kiwix-serve.

**Pictures.** A fetch of a picture address returns the picture. The
harness converts WebP to PNG with ImageMagick, which the two installs
include. A picture that the agent puts in a reply shows in the message.
The Lyrica server loads it, thus kiwix-serve can stay on the loopback
address.

**Other pages.** The sandbox of the thread fetches a page that the copy
does not have, and each page of a different site, as before.

**Searches that name Wikipedia.** If the copy answered the search, the
result has a heading for a search of the offline copy. Its line in the
conversation shows **from Offline Wikipedia**. Kiwix finds only articles
that contain all words of a search. Thus the harness removes the word
"wikipedia" from the query that it sends to Kiwix.

**The live Wikipedia.** Ask the agent for the live Wikipedia. The agent
then uses the `online` option of the tools.
