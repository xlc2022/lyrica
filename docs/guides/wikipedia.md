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

The files are at https://download.kiwix.org/zim/wikipedia/, one per
language and flavour, dated. For English:

| File | Holds | Size, roughly |
|---|---|---|
| `wikipedia_en_all_maxi_<date>.zim` | every article with its pictures | 110 GB |
| `wikipedia_en_all_nopic_<date>.zim` | every article, no pictures | 55 GB |
| `wikipedia_en_all_mini_<date>.zim` | each article's introduction | 14 GB |
| `wikipedia_en_simple_all_maxi_<date>.zim` | Simple English, with pictures | 0.3 GB |

Any other Kiwix ZIM (Wiktionary, Wikibooks, another language's Wikipedia)
goes in the same folder and is searched too; only a Wikipedia's hits show
as wikipedia.org links, the rest as pages on kiwix-serve. Each file takes
its own request per search, so keep only the books Lyrica needs.

Download with something resumable (`wget -c` or `curl -C -`) **under
another name**, such as `….zim.part`, and rename it to `.zim` once it is
complete and its `.sha256` (beside the file on the server) checks out:
the service serves every `.zim` in the folder and skips one it can't open
yet, with a line in its journal, so a half-downloaded `.zim` is simply
missing until the next restart. A new dump replaces the old file in the
folder; restart the service afterwards.

## Set up by the NixOS module

Put the file in a folder every user can read, outside `/home` (the
service runs as its own user and cannot see home folders), say `/srv/lyrica/zim`, and set

```nix
services.lyrica.zimDir = "/srv/lyrica/zim";
```

The module runs `lyrica-kiwix.service`: kiwix-serve from `kiwix-tools` on
`127.0.0.1:8889`, as a dynamic user, serving every `.zim` in the folder
that kiwix can open at start, without its search bar. It leaves `http://127.0.0.1:8889` in
`/var/lib/lyrica/kiwix-address`; when lyricad unlocks with no Kiwix address
set, it stores that one in **Administration → Web search**, once. If you
clear or change the address there later, it stays as you left it.
`nix/check-host.sh` checks that kiwix-serve answers its catalog. Setting
`zimDir` back to null removes the service and the address file, not the
address lyricad already stored.

## Set up by install.sh

Make the folder `/var/lib/lyrica-kiwix` (`mkdir -p`) and put the file
there, then run `install.sh` again. To use another folder, set
`LYRICA_ZIM_DIR` to it on every run of the script: the script doesn't
remember it, and a run without it finds no `.zim` in
`/var/lib/lyrica-kiwix` and removes the service. With a
`.zim` there it installs Debian's `kiwix-tools`, writes
`/etc/lyrica/kiwix.env` (the folder and the port), installs
`/usr/local/sbin/lyrica-kiwix-start` and starts
`lyrica-kiwix.service` (kiwix-serve on `127.0.0.1:8889` only, as a dynamic
user, the readable `.zim` files gathered into a library by the start
script), waits for its catalog, and leaves `http://127.0.0.1:8889` in
`/var/lib/lyrica/kiwix-address`, which fills in under Administration as
above. When the folder has no `.zim` any more, the next run removes the
unit and the address file. After swapping in a new dump:
`systemctl restart lyrica-kiwix`.

## Host it elsewhere

kiwix-serve runs anywhere (the `kiwix-tools` package, or the
`ghcr.io/kiwix/kiwix-serve` image). Serve the folder on an address
the Lyrica server can reach, over the LAN or the tailnet, and type it as the **Kiwix
address** in **Administration → Web search**. The state word says
**Reachable** once its catalog answers, and its tooltip names the books.
Pictures then travel over that link, so keep it local.

<a id="what-she-sees"></a>

## Search results and articles

A search answers, after the web results:

```
Offline copy of Wikipedia 2026-06:
- Lute
  https://en.wikipedia.org/wiki/Lute
  A lute is any plucked string instrument with a neck and a deep round back …
```

Reading a wikipedia.org link gives the article as Markdown, headed by its
title and link, and from a copy with pictures a list of them under that,
each an address on kiwix-serve. Fetching one returns the picture itself
(WebP converted to PNG through ImageMagick, which both installs have).
A picture Lyrica includes in a reply shows in the message,
loaded through Lyrica's server, so kiwix-serve can stay on loopback. A page the copy lacks, or any other site, is fetched from
the thread's sandbox as before.

A search naming Wikipedia that the copy answered is headed as a search
of the offline copy, and its line in the conversation reads **from
Offline Wikipedia**. Kiwix finds only articles holding every word of a
search, so the word "wikipedia" is left out of what it is asked. Ask
Lyrica for the live Wikipedia to use the tools' `online` option instead.
