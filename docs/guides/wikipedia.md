# Offline Wikipedia: search and read without the internet

<a id="offline-wikipedia-a-copy-she-searches-and-reads-without-the-internet"></a>

With this function, the agent searches and reads a copy of Wikipedia that
is on your server. It does not need the internet. To start,
[choose a dump](#choose-a-dump) for your language and your disk space.

Kiwix supplies Wikipedia as one ZIM file with a full-text index.
`kiwix-serve` serves that file through HTTP. `lyricad` uses one Kiwix
instance for all users, as it does with SearXNG.

The tools use the copy as follows:

- **`web_search`.** A search lists the articles from the copy after the web
  results. If no web search engine is set up, it lists only the articles
  from the copy.
- **A search that names Wikipedia.** Examples are "V24 engine wikipedia"
  and `site:en.wikipedia.org`. This search uses only the copy. It goes to
  the web only if the copy has no result.
- **`web_fetch`.** A fetch of a wikipedia.org page reads the copy first and
  the internet second. It includes the pictures if the copy has them.

The two installs put kiwix-serve on the Lyrica server. Then these requests
stay on that machine, and the function operates in these conditions:

- The internet is off.
- The thread is local-only.
- All search engines are resting.

If kiwix-serve is on a different machine, that machine gets the query and
the article title, as a SearXNG instance does.

## Choose a dump

The files are at https://download.kiwix.org/zim/wikipedia/. There is one
file for each language and each type, and each file name has a date. These
are the English files:

| File | Contents | Approximate size |
|---|---|---|
| `wikipedia_en_all_maxi_<date>.zim` | All articles with their pictures | 110 GB |
| `wikipedia_en_all_nopic_<date>.zim` | All articles, no pictures | 55 GB |
| `wikipedia_en_all_mini_<date>.zim` | The introduction of each article | 14 GB |
| `wikipedia_en_simple_all_maxi_<date>.zim` | Simple English, with pictures | 0.3 GB |

You can put other Kiwix ZIM files in the same folder, such as Wiktionary,
Wikibooks or the Wikipedia of a different language. The search uses them
too. Only results from a Wikipedia show as wikipedia.org links. The other
results show as pages on kiwix-serve. Each file needs its own request for
each search, thus keep only the books that the agent needs.

Download the file as follows:

1. Use a tool that can continue a stopped download, such as `wget -c` or
   `curl -C -`.
2. Save the file **with a different name**, such as `….zim.part`.
3. When the download is complete, check the file against its `.sha256`.
   This file is adjacent to the ZIM file on the server.
4. Change the name of the file to `.zim`.

The service serves each `.zim` in the folder. It skips a file that it
cannot open and writes a line in its journal. Thus an incomplete `.zim` is
missing until the next restart.

A new dump replaces the old file in the folder. Restart the service after
you replace the file.

## Set up by the NixOS module

1. Put the file in a folder that all users can read, for example
   `/srv/lyrica/zim`. Do not use a folder in `/home`: the service runs as
   its own user and cannot read home folders.
2. Set this option:

   ```nix
   services.lyrica.zimDir = "/srv/lyrica/zim";
   ```

The module runs `lyrica-kiwix.service`:

- The service runs kiwix-serve from `kiwix-tools` on `127.0.0.1:8889`, as a
  dynamic user.
- It serves each `.zim` in the folder that kiwix can open at the start. It
  does not show the kiwix search bar.
- It writes `http://127.0.0.1:8889` to `/var/lib/lyrica/kiwix-address`.

When `lyricad` unlocks and no Kiwix address is set, it stores that address
in **Administration → Web search**. It does this one time. If you clear or
change the address there, `lyricad` keeps your value.

`nix/check-host.sh` makes sure that kiwix-serve returns its catalog.

If you set `zimDir` back to null, the module removes the service and the
address file. It does not remove the address that `lyricad` stored.

## Set up by install.sh

1. Make the folder `/var/lib/lyrica-kiwix` (`mkdir -p`).
2. Put the file there.
3. Run `install.sh` again.

To use a different folder, set `LYRICA_ZIM_DIR` on each run of the script.
The script does not keep this value. A run without it finds no `.zim` in
`/var/lib/lyrica-kiwix` and removes the service.

If the folder contains a `.zim`, the script does these steps:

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

kiwix-serve runs on any machine. Use the `kiwix-tools` package or the
`ghcr.io/kiwix/kiwix-serve` image.

1. Serve the folder on an address that the Lyrica server can connect to,
   through the LAN or the tailnet.
2. Enter that address as the **Kiwix address** in **Administration → Web
   search**.

The state shows **Reachable** after the catalog answers, and its tooltip
gives the names of the books. In this configuration, the pictures go
through that connection, thus keep the connection local.

<a id="what-she-sees"></a>

## Search results and articles

After the web results, a search shows the results from the copy:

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
