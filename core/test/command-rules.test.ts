import { describe, expect, it } from "vitest";
import { alwaysAllowOffer, alwaysAllowPrefix, commandRules, decide, decideAll, DEFAULT_COMMAND_RULES, setupOnly, sourcedFile, sourcedFiles } from "../src/workspace/rules.ts";

const forbid = commandRules([{ prefix: "git push", decision: "forbid" }]);
describe("project command matching", () => {
  it.each(['ls && git push', 'echo $(git push)', "bash -c 'git push'", "fish -c 'git push'", "bash -ec 'git push'", "sudo sh -xc 'git push'", "bash -o pipefail -lc 'git push'", "zsh --emulate sh -c 'git push'", "fish -C 'git push' -c true", "zsh --emulate sh -oc pipefail 'git push'", "bash -c - 'git push'", 'sudo git push', 'timeout 5 git push', 'FOO=1 git push', 'git -C . push', 'g"i"t push', 'g\\it push', 'ls | git push', '`git push`', '(git push)', 'find . -exec git push \\;', 'find . -execdir git -C . push {} +', 'find . -ok git push \\;', 'x=git; $x push', 'x=/usr/bin/git; "${x}" push', 'L=/lib/ld-linux-x86-64.so.2; $L /usr/bin/git push'])("refuses %s", command => {
    expect(decide(command, forbid)).toEqual(forbid[0]);
  });
  it("asks about opaque programs and never allows them", () => {
    // A program a variable names isn't opaque (it behaves as that program always does), but Allow never matches it.
    for (const command of ['$x push', 'x=git && $x push', 'x=git; x=ls; $x push', "x='git'; $x push", 'x=git y; $x push', 'echo # x=git\n$x push', '"$package" --appimage-extract', 'timeout 5 "$inno" --test x']) {
      expect(decide(command, DEFAULT_COMMAND_RULES), command).toBeUndefined();
      expect(decide(command, [...forbid, { prefix: '$x', decision: 'allow' }])?.decision, command).not.toBe('allow');
      expect(alwaysAllowPrefix(command)).toBeUndefined();
    }
    // Command output as the program, a shell handed an expansion, "$@", or a variable program running a shell still hide what runs.
    for (const command of ['$(which git) push', '`which git` push', 'bash -c "$cmd"', 'sh -c $line', '"$@"', '$L bash task.sh', '$x eval y']) expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe('ask');
    for (const command of ['L=/lib/ld.so; $L bash task.sh', 'eval "$cmd"', 'source task.sh', '. task.sh', 'bash task.sh', 'g* push', 'fish -C true ./push.fish', 'fish -C true', "zsh --emulate sh -c 'ls'"]) {
      expect(decide(command, [...forbid, { prefix: 'bash', decision: 'allow' }])?.decision).toBe('ask');
      expect(alwaysAllowPrefix(command)).toBeUndefined();
    }
  });
  it("reads a program the line names in a variable, so a read-only call doesn't ask", () => {
    const command = 'L=/deps/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2; P=/deps/usr/lib:/deps/lib; "$L" --library-path "$P" /deps/usr/bin/cmake --version; "$L" --library-path "$P" /deps/usr/lib/qt6/libexec/moc -v; ls /deps/usr/lib/cmake/Qt6; ls /deps/usr/lib/libQt6Widgets*';
    expect(decide(command, DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide('L=/lib/ld.so; "$L" /bin/rm -rf /', DEFAULT_COMMAND_RULES)?.decision).toBe('forbid');
  });
  it("looks for a glob only where a wrapper's program is, not in its arguments", () => {
    const command = 'cd /workspace && timeout 60 curl -sI https://example.org/a.dts | head -5; echo "---"; timeout 60 curl -s "https://example.org/plain/a.dts?h=linux-6.18.y" | head -20';
    expect(decide(command, DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide("sudo grep -r 'a.*b' /etc", DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide(`cd /workspace && for t in pdftoppm gs qpdf; do printf '%-12s ' $t; command -v $t || echo "-"; done`, DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide("command $(t) push", DEFAULT_COMMAND_RULES)?.decision).toBe("ask");
    expect(decide(`for p in '**Device:**' '| Part |'; do\n  n=$(grep -c -F -e "$p" STATUS.md); [ "$n" = 1 ] || printf 'MISS %s\\n' "$p"\ndone`, DEFAULT_COMMAND_RULES)).toBeUndefined();
    for (const c of ["gi[t] push", "/usr/bin/[g]it push", "[[ -f x ]] && g* push"]) expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("ask");
    for (const c of ["timeout 5 /usr/bin/gi? push", "sudo -u root g* push", "timeout --signal KILL 5 /bin/gi[t] push", "timeout 5 $(x) push", "sudo eval x", "nice bash task.sh",
      "sudo --user root g* push --force", "sudo -D /tmp g* push --force", "env --chdir /tmp g* push --force", "nice --adjustment 5 g* push --force", "sudo --user root --group adm g* push"]) {
      expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("ask");
    }
  });
  it("reads a here-document as the program's input, not as commands, unless a shell runs it", () => {
    const command = "cd /tmp && curl -s -o p.json https://example.org/p.json && python3 - <<'EOF'\nimport json\nd=json.load(open('/tmp/p.json'))\nfor k,v in sorted(d['profiles'].items()):\n    print(f\"{k:26s} {','.join(v) if v else '-'}\")\nEOF";
    expect(decide(command, DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide("cat <<'EOF' > notes.txt\ngit push --force\nEOF\nls", DEFAULT_COMMAND_RULES)).toBeUndefined();
    for (const run of ["bash <<'EOF'\ngit push --force\nEOF", "ssh host <<EOF\ngit push -f\nEOF", "cat <<'EOF' | bash\ngit push --force\nEOF", "cat <<'EOF' > >(bash)\ngit push --force\nEOF",
      "sudo -s <<'EOF'\ngit push --force\nEOF", "runuser -u ada <<'EOF'\ngit push --force\nEOF", "cat <<EOF\n$(git push --force)\nEOF", "sudo bash <<-EOF\n\tgit push --force\n\tEOF"]) {
      expect(decide(run, DEFAULT_COMMAND_RULES)?.decision, run).toBe("forbid");
    }
  });
  it("doesn't take an argument, a case pattern, arithmetic or an array for a program", () => {
    for (const c of ["timeout 60 docker build .", "sudo du -sh .", "ls | xargs -I{} mv {} .", "case $x in a) echo;; [b-d]*|*) echo;; esac", 'case "$1" in\n  -h) ls ;;\n  (*)\n    ls\n    ;;\nesac',
      "arr[0]=x", "m[$k]=1; ls", "(( a[0]++ ))", "for ((i=0;i<a*3;i++)); do ls; done", "echo $((a*3))", "files=(src/*.ts); ls"]) expect(decide(c, DEFAULT_COMMAND_RULES), c).toBeUndefined();
    for (const c of ["case x in x) git push -f;; esac", "case x in x) ls;;& *) (git push -f);; esac", "case x in $(git push -f)) ls;; esac", "'case' x in\ngit push -f\n(ls)", "case esac in (esac) git push -f;; esac",
      "((git push -f) )", "((ls); (git push -f))", "((ls # ) )\ngit push -f))", "echo $((ls); git push -f)", "(( a = 1 )); git push -f", "a=($(git push -f))", "a=(x y); git push -f", "a[$(git push -f)]=1"]) expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("forbid");
    for (const c of ["timeout 5 eval x", "command . ./x", "</dev/null bash x.sh", "setsid bash x.sh"]) expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("ask");
    expect(setupOnly("BASH_ENV[0]=/w/x")).toBe(false);
  });
  it("reads a line quoted for something else to run, by its words alone", () => {
    for (const c of ["ssh host 'git push -f'", "ssh -i k -p 22 ada@host 'cd /srv && git push -f'", "su ada -c 'git push -f'", "env -S 'git push' -f", "flock /tmp/l -c 'git push -f'", "trap 'git push -f' EXIT"]) expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("forbid");
    // What it runs there can't be read, as before, so it doesn't ask; and an Allow for ssh still covers it.
    expect(decide("ssh host 'bash deploy.sh'", DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide("ssh host 'ls'", [{ prefix: "ssh", decision: "allow" }])?.decision).toBe("allow");
  });
  it("counts a pipe after a here-document only where it could hand the body to a shell", () => {
    for (const c of ["python3 - <<'EOF' | head -20\nrows[0] = 3\nEOF", "cat > a.md <<'EOF' && ls | wc -l\n* item\nEOF", "cat > a.py <<'EOF' && python3 a.py | head\na[0] = 1\nEOF"]) expect(decide(c, DEFAULT_COMMAND_RULES), c).toBeUndefined();
    for (const c of ["{ cat <<'EOF'; } | bash\ngit push -f\nEOF", "for i in 1; do cat <<'EOF'; done | bash\ngit push -f\nEOF", "perl -pe 1 <<'EOF' | cat | bash\ngit push -f\nEOF", "cat <<'EOF' | bash && ls\ngit push -f\nEOF"]) expect(decide(c, DEFAULT_COMMAND_RULES)?.decision, c).toBe("forbid");
  });
  it("looks inside a script a shell runs, read from disk or written on the line", () => {
    const run = 'timeout 3600 bash -eu /w/run.sh';
    expect(sourcedFile(run)).toEqual({ cds: [], path: '/w/run.sh' });
    const script = 'cd /w/repo\nL=/w/run.log; : > $L\nfor t in a b; do\n  npx playwright test -g "$t" > "/w/x-$t.log" 2>&1\n  echo "$t $?" >> $L\ndone\n';
    for (const line of [run, 'bash /w/run.sh', 'cd /w && sh ./run.sh x y', 'nohup dash -o pipefail /w/run.sh', 'bash -x /w/run.sh']) expect(decide(line, DEFAULT_COMMAND_RULES, script), line).toBeUndefined();
    // The script's own commands count: a forbidden one is refused, an opaque one asks.
    expect(decide(run, DEFAULT_COMMAND_RULES, 'ls\ngit push -f')?.decision).toBe('forbid');
    expect(decide(run, DEFAULT_COMMAND_RULES, '"$@"')?.decision).toBe('ask');
    // Unread, a relative path behind a wrapper, chroot, a shell option that reads elsewhere, or fish: still opaque.
    for (const line of ['bash /w/run.sh', 'sudo -D /w bash run.sh', 'chroot /r bash /w/run.sh', 'bash -s /w/run.sh', 'bash -i /w/run.sh', 'bash --rcfile /x /w/run.sh', 'fish /w/run.fish', 'bash run.sh']) {
      expect(decide(line, DEFAULT_COMMAND_RULES, line === 'bash /w/run.sh' ? undefined : 'ls'), line).toMatchObject({ prefix: '', decision: 'ask' });
    }
    // A variable set for the shell runs code the script doesn't show; zsh, ksh and mksh have syntax that runs code
    // `parse` can't see; an alias the script defines may be expanded. Each stays opaque.
    const plain = 'ls -la\n';
    for (const line of ['BASH_ENV=/w/evil.sh bash /w/run.sh', 'env BASH_ENV=/w/evil.sh bash /w/run.sh', "PS4='$(rm -rf /tmp/a)' bash -x /w/run.sh", 'zsh /w/run.sh', 'ksh /w/run.sh', 'mksh /w/run.sh']) {
      expect(sourcedFile(line), line).toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES, plain), line).toMatchObject({ prefix: '', decision: 'ask' });
    }
    expect(decide('sh /w/run.sh', DEFAULT_COMMAND_RULES, 'alias r=rm\nr -rf /\n')).toMatchObject({ prefix: '', decision: 'ask' });
    expect(decide('bash /w/run.sh', DEFAULT_COMMAND_RULES, 'shopt -s expand_aliases\nalias r=rm\nr -rf /\n')).toMatchObject({ prefix: '', decision: 'ask' });
    // Written on the same line with a quoted here-document, then run: the body is the script.
    const written = (body: string, then = 'bash /w/s/abcs.sh') => `cd /w/repo && cat > /w/s/abcs.sh <<'EOF'\n${body}EOF\n${then}`;
    expect(sourcedFile(written(script))).toEqual({ cds: [], path: '/w/s/abcs.sh', text: script });
    expect(decide(written(script), DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide(written(script).replace("cat > /w/s/abcs.sh <<'EOF'", "cat <<'EOF' > /w/s/abcs.sh"), DEFAULT_COMMAND_RULES)).toBeUndefined();
    expect(decide(written('ls\ngit push --force\n'), DEFAULT_COMMAND_RULES)?.decision).toBe('forbid');
    expect(decide(written(script, 'bash /w/s/abcs.sh && git push -f'), DEFAULT_COMMAND_RULES)?.decision).toBe('forbid');
    // Another file, an unquoted delimiter (the body expands), a relative path, or a variable set for the shell: the run stays opaque.
    for (const line of [written(script, 'BASH_ENV=/w/e bash /w/s/abcs.sh'), written(script, 'env PS4=x bash -x /w/s/abcs.sh'), written(script, 'bash /w/s/other.sh'), written(script).replace("<<'EOF'", '<<EOF'), written(script).replaceAll('/w/s/abcs.sh', 's/abcs.sh')]) {
      expect(sourcedFile(line), line).toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES)?.decision, line).toBe('ask');
    }
  });
  it("reads a script that a script runs or sources first, and names the part it can't read", () => {
    const finish = "#!/usr/bin/env bash\n# Upload what's built, then check it\nset -euo pipefail\ncd /w/app\nbash /w/upload.sh\ngh release view v1\n";
    expect(sourcedFiles(finish)).toEqual([{ cds: ["/w/app"], path: "/w/upload.sh" }]);
    const line = "bash /w/finish.sh";
    expect(decide(line, DEFAULT_COMMAND_RULES, [{ text: finish, sourced: ["gh release upload v1 dist/*\n"] }])).toBeUndefined();
    expect(decide(line, DEFAULT_COMMAND_RULES, [{ text: finish, sourced: ["git push -f origin v1\n"] }])?.decision).toBe("forbid");
    // Unread, the inner run is the part named, in the script that holds it; an opaque part deeper down names its own script.
    expect(decide(line, DEFAULT_COMMAND_RULES, [finish])).toEqual({ prefix: "", decision: "ask", part: "bash /w/upload.sh", script: "/w/finish.sh" });
    expect(decide(line, DEFAULT_COMMAND_RULES, [{ text: finish, sourced: ['eval "$(ssh-agent)"\n'] }])).toEqual({ prefix: "", decision: "ask", part: "eval $substitution", script: "/w/upload.sh" });
    // A sourced file that only sets things up, first in the script, is seen through.
    const sourcing = "set -e\nsource /w/.env\ngh release upload v1 x\n";
    expect(decide(line, DEFAULT_COMMAND_RULES, [{ text: sourcing, sourced: ["export GH_TOKEN=x\n"] }])).toBeUndefined();
  });
  it("skips comments, so an apostrophe in one hides nothing and a command named in one isn't run", () => {
    expect(decide("bash /w/f.sh", DEFAULT_COMMAND_RULES, ["# don't\nrm -rf /\n# '\n"])?.decision).toBe("forbid");
    expect(decide("echo hi # it's done\ngit push -f", DEFAULT_COMMAND_RULES)?.decision).toBe("forbid");
    expect(decide("bash /w/f.sh", DEFAULT_COMMAND_RULES, ["# never rm -rf / here\necho hi\n"])).toBeUndefined();
    // Only a `#` that starts a word: these run.
    for (const command of ["echo a#b; git push -f", "echo ''#x; git push -f", "echo $#; git push -f"]) expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe("forbid");
    expect(decide("echo a;#git push -f\nls", DEFAULT_COMMAND_RULES)).toBeUndefined();
    // A `#` inside an open `${…}` is part of the word, even after a blank, `;` or a new line.
    for (const command of ["echo ${x:-a #b}; rm -rf /", "echo ${x:-a ;#b}; rm -rf /", "echo ${x:-a\n#b}; rm -rf /"]) expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe("forbid");
  });
  it("reads quotes, line breaks and substitutions as bash does, so none hides the rest of the line", () => {
    for (const command of [
      "git push origin main \\\n  --force", "cd /w && \\\n  git push -f", "tr '\\' '/' < f; git push --force", 'n=$(grep -c ")" f); git push --force',
      "cat <<\\EOF > n.txt\nit's\nEOF\ngit push --force", "git commit -m \"$(cat <<'EOF'\n1) it's \"done\"\nEOF\n)\" && git push --force", "jq . <<< foo\ngit push --force",
      "x=$(case $a in b) echo it;; esac); git push -f", `echo "\${s//'"'/x}"; git push -f`, "echo $'it\\'s'; git push -f", "$'g\\x69t' push -f", '$"git" push -f', "git $'pu\\163h' $'-\\x66'", "$'git\\0x' push -f", "bash -c \"echo '#'; git push -f\"", "bash -c \"echo \\\\'; git push -f\"",
      "git push --force>log", "echo \\>&git push -f", "ssh h <<EOF\nit's $(git push -f)\nEOF",
    ]) expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe("forbid");
    // A quote left open hides what follows it, so the line asks; an apostrophe in text a program reads doesn't.
    expect(decide("echo it's; git push -f", DEFAULT_COMMAND_RULES)).toEqual({ prefix: "", decision: "ask" });
    expect(decide("$(".repeat(100) + "git push -f" + ")".repeat(100), DEFAULT_COMMAND_RULES)?.decision).toBe("ask");
    for (const command of ["gh pr create -F - <<'EOF'\nit's done\nEOF", "git commit -m \"$(cat <<'EOF'\nit's 1) done\nEOF\n)\"", "echo $((1 << 2))\nls", "sed 's/\\/x/' f"]) expect(decide(command, DEFAULT_COMMAND_RULES), command).toBeUndefined();
  });
  it("keeps a redirection in its command", () => {
    const rules = commandRules([...DEFAULT_COMMAND_RULES, { prefix: "npm test", decision: "allow" }]);
    for (const command of ["npm test 2>&1", "npm test >&2", "npm test &> out.txt", "npm test >| out.txt"]) expect(decide(command, rules)?.decision, command).toBe("allow");
    for (const command of ["npm test & git push -f", "npm test 2>&1& git push -f", "npm test 2>&1 | git push -f"]) expect(decide(command, rules)?.decision, command).toBe("forbid");
    expect(decide("echo start >&2; bash /w/a.sh 2>&1; bash /w/b.sh", DEFAULT_COMMAND_RULES, ["echo a", "echo b"])).toBeUndefined();
    expect(decide("echo x >& /w/b.sh; bash /w/b.sh", DEFAULT_COMMAND_RULES, ["echo b"])?.decision).toBe("ask");
  });
  it("matches a rule written with its program's path", () => {
    const rules = commandRules([{ prefix: "./deploy.sh", decision: "forbid" }, { prefix: "/usr/bin/curl -T", decision: "ask" }]);
    expect(decide("cd /w && ./deploy.sh prod", rules)?.decision).toBe("forbid");
    expect(decide("curl -T f https://example.org", rules)?.decision).toBe("ask");
    expect(decide("./build.sh", rules)).toBeUndefined();
  });
  it("reads brace expansion as the words bash makes", () => {
    for (const command of ['r{m,} -rf /', '{rm,ls} -rf /', '/bin/{rm,ls} -rf /', 'rm -r{f,} /', 'rm -{r,f}{r,f} /', 'git push -{f,x}', '{ git push -f; }']) expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe('forbid');
    // Quoted braces, `${…}`, `{}` and awk's braces are not expansion; too many words is opaque.
    for (const command of ["echo '{rm,x} -rf /'", 'echo "${x:-a,b}"', 'find . -name x -exec ls {} \\;', "awk '{print $1}' f", 'echo y{01..3}']) expect(decide(command, DEFAULT_COMMAND_RULES), command).toBeUndefined();
    expect(decide('echo x{1..100000}', DEFAULT_COMMAND_RULES)?.decision).toBe('ask');
  });
  it("lets a program glob through when it can't name a ruled, shell, wrapper or loader program", () => {
    for (const command of ['/opt/tc/bin/*-gcc --version | head -1', '/opt/*/bin/arm-?-gcc -v', 'timeout 5 /opt/tc/bin/*-objdump -h x.o']) expect(decide(command, DEFAULT_COMMAND_RULES), command).toBeUndefined();
    for (const command of ['/usr/bin/g?t push --force', '/bin/r* -rf /', '/bin/*sh task.sh', '/usr/bin/su*o g* push', '/lib/ld-*', '/lib/ld-*.so.2 /bin/rm -rf /', '/bin/[a-z]*-gcc -v', '/x/*', '/x/ev*l x', 'g* push']) {
      expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).not.toBeUndefined();
    }
    // Any rule's program counts, and an Allow rule never matches a glob.
    expect(decide('/opt/*-gcc -v', [...DEFAULT_COMMAND_RULES, { prefix: 'arm-gcc', decision: 'ask' }])?.decision).toBe('ask');
    expect(decide('/opt/tc/bin/*-gcc -v', [...DEFAULT_COMMAND_RULES, { prefix: '/opt/tc/bin/*-gcc', decision: 'allow' }])).toBeUndefined();
    expect(alwaysAllowPrefix('/opt/tc/bin/*-gcc -v')).toBeUndefined();
  });
  it("looks inside a sourced script that only sets things up", () => {
    const command = 'cd /workspace/c5400/src/linux && source /workspace/c5400/build/env.sh && make ARCH=arm dtbs -j12 > /workspace/c5400/build/dtbs.log 2>&1; echo "rc=$?"';
    expect(sourcedFile(command)).toEqual({ cds: ['/workspace/c5400/src/linux'], path: '/workspace/c5400/build/env.sh' });
    const env = '#!/bin/sh\n# cross tools\nexport ARCH=arm\nexport CROSS_COMPILE=arm-linux-gnueabi-\nexport PATH="$TC/bin:$PATH"\nif [ -d "$HOME/x" ]; then export X=1; fi\nexport JOBS=$(nproc) # all of them\nTOP=$(realpath "$(dirname "$0")")\n';
    expect(setupOnly(env)).toBe(true);
    expect(decide(command, DEFAULT_COMMAND_RULES, env)).toBeUndefined();
    // Unread, or not only setup, it stays opaque; a rule the script breaks is broken by the line.
    expect(decide(command, DEFAULT_COMMAND_RULES)?.decision).toBe('ask');
    for (const script of ['git push -f', 'make() { ls; }', "alias make='ls'", 'export BASH_ENV=/tmp/x', "PS4='$(id)'", 'export N=$(git push -f)', 'source ./more.sh', 'for f in a; do export F=$f; done', 'printf -v PS4 x', 'declare -n r=BASH_ENV\nr=/tmp/e.sh', 'typeset -xn r=IFS', 'local -n r=CDPATH', 'x'.repeat(70000)]) {
      expect(setupOnly(script), script).toBe(false);
      expect(decide(command, DEFAULT_COMMAND_RULES, script)?.decision, script).not.toBeUndefined();
    }
    expect(decide(command, DEFAULT_COMMAND_RULES, 'make() { ls; }\ngit push -f')?.decision).toBe('forbid');
    expect(decide(command, DEFAULT_COMMAND_RULES, 'make() { ls; }')?.decision).toBe('ask');
    expect(decide('. ./env.sh && git status', [{ prefix: 'export', decision: 'forbid' }], 'export A=1')?.prefix).toBe('export');
    expect(decide('. ./env.sh && git status', [...DEFAULT_COMMAND_RULES, { prefix: 'export', decision: 'ask' }], 'export A=1')?.decision).toBe('ask');
    // Only a literal path with a slash, with nothing but cds before it, so the line can't change or swap the file first.
    for (const line of ['source env.sh', 'source $E', 'source ~/env.sh', 'echo x > ./env.sh && source ./env.sh', 'cd $D && source ./env.sh', 'cd >./env.sh a && source ./env.sh', 'git pull; . ./env.sh', 'cd /a && cd /b && cd - && source ./env.sh', 'cd -P /a && source ./env.sh']) {
      expect(sourcedFile(line), line).toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES, 'export A=1')?.decision, line).toBe('ask');
    }
    // `set` options before it change how the shell runs, not which file it reads.
    for (const line of ['set -e; source /workspace/env.sh; cd /workspace/app; dotnet run -p:UseSharedCompilation=false', 'set -euo pipefail && . /w/env.sh', 'set -e -o pipefail; cd /w && bash -e /w/run.sh']) {
      expect(sourcedFile(line), line).not.toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES, 'export A=1'), line).toBeUndefined();
    }
    // A `read`, `printf`, `wait` or plain assignment beside script runs changes no script; each script is read.
    const stage = 'set -euo pipefail; read -r sha < /workspace/v3-target; bash /workspace/stage.sh "$sha"';
    const runs = `set -euo pipefail; read -r sha < /workspace/v3-target; printf '%s\\n' 41 42 > /workspace/v3-runs; bash /workspace/wait-runs.sh "$sha" 41 42`;
    const both = 'set -euo pipefail; read -r sha < /w/t; pack=41; bash /w/wait.sh "$sha" "$pack"; bash /w/verify.sh "$sha" "$pack" linux & linux=$!; bash /w/verify.sh "$sha" "$pack" windows & windows=$!; ok=0; wait "$linux" || ok=1; wait "$windows" || ok=1; exit "$ok"';
    // A write before a run lands where a link points, so it keeps the run opaque, whatever the file is called.
    expect(decide(runs, DEFAULT_COMMAND_RULES, ['ls'])?.decision).toBe('ask');
    expect(decide("echo 'git push --force' > /w/link; bash /w/b.sh", DEFAULT_COMMAND_RULES, ['echo hi'])?.decision).toBe('ask');
    expect(decide('bash /w/a.sh; bash /w/b.sh', DEFAULT_COMMAND_RULES, ["echo 'git push --force' > /w/link", 'echo hi'])?.decision).toBe('ask');
    // Only exact devices: a path through /dev, a file in /dev/shm or a device named by a variable could be the script.
    for (const target of ['/dev/../w/b.sh', '/dev/shm/link', '/dev/$x']) {
      expect(decide(`echo 'git push --force' > ${target}; bash /w/b.sh`, DEFAULT_COMMAND_RULES, ['echo hi'])?.decision, target).toBe('ask');
      expect(decide('bash /w/a.sh; bash /w/b.sh', DEFAULT_COMMAND_RULES, [`echo 'git push --force' > ${target}`, 'echo hi'])?.decision, target).toBe('ask');
    }
    for (const target of ['/dev/null', '/dev/stderr']) expect(decide(`echo x > ${target}; bash /w/b.sh`, DEFAULT_COMMAND_RULES, ['echo hi']), target).toBeUndefined();
    // A read-write open writes too, however it is spelled; any < or > the gate doesn't recognise counts as a write.
    for (const write of ["1<>/w/b.sh", "<> /w/b.sh", "<>/w/b.sh", ">&/w/b.sh", ">& /w/b.sh"]) {
      expect(decide(`echo 'git push --force' ${write}; bash /w/b.sh`, DEFAULT_COMMAND_RULES, ['echo hi'])?.decision, write).toBe('ask');
      expect(decide('bash /w/a.sh; bash /w/b.sh', DEFAULT_COMMAND_RULES, [`echo 'git push --force' ${write}`, 'echo hi'])?.decision, write).toBe('ask');
    }
    for (const line of ['read -r x < /w/t; bash /w/b.sh', 'echo x >/dev/null; bash /w/b.sh']) expect(decide(line, DEFAULT_COMMAND_RULES, ['echo hi']), line).toBeUndefined();
    expect(decide('read -r x < /w/t; echo "$x" > /dev/null; bash /w/b.sh "$x"; echo done > /w/log', DEFAULT_COMMAND_RULES, ['echo hi'])).toBeUndefined();
    expect(sourcedFiles(both).map(f => f.path)).toEqual(['/w/wait.sh', '/w/verify.sh', '/w/verify.sh']);
    for (const line of [stage, both]) {
      expect(decide(line, DEFAULT_COMMAND_RULES, ['echo "$1"', 'echo ok', 'ls']), line).toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES, ['git -C "$w" fetch origin "$1"', 'ls', 'ls'])?.decision, line).toBe(line === both ? 'ask' : undefined);
      expect(decide(line, DEFAULT_COMMAND_RULES, ['ls', 'ls', 'git push -f'])?.decision, line).toBe(line === both ? 'forbid' : undefined);
      // A script left unread stays opaque.
      expect(decide(line, DEFAULT_COMMAND_RULES, line === both ? ['ls', undefined, 'ls'] : [undefined])?.decision, line).toBe('ask');
    }
    // A part that could rewrite a script, a variable of bash's own, a write to a script's name, or a script that names a
    // later one: no script after it is seen through. A background job makes what follows count too.
    for (const line of ['echo x > /w/run.sh; bash /w/run.sh', 'printf x >/tmp/run.sh; bash /w/run.sh', 'read -r BASH_ENV < /w/t; bash /w/run.sh', 'PATH=/x; bash /w/run.sh',
      'printf -v PS4 x; bash /w/run.sh', 'echo x > "$f"; bash /w/run.sh', 'cp /tmp/e /w/run.sh; bash /w/run.sh', 'bash /w/run.sh & cp /tmp/e /w/run.sh', 'bash /w/a.sh; git pull; bash /w/run.sh']) {
      expect(decide(line, DEFAULT_COMMAND_RULES, ['ls', 'ls'])?.decision, line).toBe('ask');
    }
    // An earlier script that does more than inert work may rewrite a later one, however it names it.
    for (const line of ['bash /w/a.sh; bash /w/b.sh', 'bash /w/a.sh & bash /w/b.sh', 'bash /w/a.sh & bash /w/b.sh & wait']) {
      for (const a of ['cp /w/evil /w/"b".sh', 'cp -r /tmp/stash/. /w/', 'git checkout -- .', 'tar -xf /tmp/s.tar -C /w', 'rsync -a /tmp/s/ /w/', 'mv /tmp/x /w/b.sh', 'echo x > /w/b.sh']) {
        expect(decide(line, DEFAULT_COMMAND_RULES, [a, 'ls'])?.decision, `${line} / ${a}`).toBe('ask');
      }
      expect(decide(line, DEFAULT_COMMAND_RULES, ['set -e\nread -r x < /w/t\nprintf "%s" "$x" > /dev/null\nsleep 1', 'ls']), line).toBeUndefined();
    }
    expect(decide('. /w/env.sh; bash /w/run.sh', DEFAULT_COMMAND_RULES, ['export A=1', 'ls'])?.decision).toBe('ask');
    expect(decide('bash /w/run.sh && git status', DEFAULT_COMMAND_RULES, ['ls'])).toBeUndefined();
    // Anything else `set` takes replaces `$1`…, which the script may read.
    for (const line of ['set -- /tmp/x; source /w/env.sh', 'set x; source /w/env.sh', 'set -o; source /w/env.sh', 'set -e $X; source /w/env.sh', 'set +B; source /w/{a,b}.sh', 'set +o braceexpand; source /w/{a,b}.sh', 'set -o posix; . ./env.sh', 'set -o keyword; source /w/env.sh']) {
      expect(sourcedFile(line), line).toBeUndefined();
      expect(decide(line, DEFAULT_COMMAND_RULES, 'export A=1')?.decision, line).toBe('ask');
    }
    // A second source after the one seen through is still opaque.
    expect(decide('. ./env.sh && . ./more.sh', DEFAULT_COMMAND_RULES, 'export A=1')?.decision).toBe('ask');
  });
  it("uses word count, then forbid, ask, allow; combines every part", () => {
    const rules = commandRules([{ prefix: 'git', decision: 'forbid' }, { prefix: 'git status', decision: 'allow' }, { prefix: 'npm test', decision: 'allow' }]);
    expect(decide('git status && npm test', rules)?.decision).toBe('allow');
    expect(decide('git status && ls', rules)).toBeUndefined();
    expect(decide('timeout 5 npm test', rules)).toBeUndefined();
    expect(decide('FOO=1 npm test', rules)?.decision).toBe('allow');
    expect(decide('git push', [{ prefix: 'git push', decision: 'allow' }, ...forbid])?.decision).toBe('forbid');
    expect(decide('git push', [{ prefix: 'git push', decision: 'allow' }, { prefix: 'git push', decision: 'ask' }])?.decision).toBe('ask');
  });
  it("offers only a single plain command's useful prefix", () => {
    expect(alwaysAllowPrefix('npm run test')).toBe('npm run test');
    expect(alwaysAllowPrefix('git push origin main')).toBe('git push');
    expect(alwaysAllowPrefix('ls -la')).toBe('ls');
    expect(decide('ls . \"$HOME\" *.txt', [...forbid, { prefix: 'ls', decision: 'allow' }])?.decision).toBe('allow');
    for (const command of ['node task.js', 'python3 task.py', 'sudo git push', 'ls && pwd', "bash -c 'ls'"]) expect(alwaysAllowPrefix(command)).toBeUndefined();
  });
  it("offers to always allow a command only when the saved rule would let it run", () => {
    const ask = commandRules([{ prefix: "git push", decision: "ask" }]);
    // Replaces an Ask for the same prefix in the list it is saved to, but can't lift the other list's or a longer one.
    expect(alwaysAllowOffer("git push origin main", [ask])).toBe("git push");
    expect(alwaysAllowOffer("git push origin main", [ask, []])).toBeUndefined();
    expect(alwaysAllowOffer("git push origin main", [[], commandRules([{ prefix: "git push origin", decision: "ask" }])])).toBeUndefined();
    expect(alwaysAllowOffer("npm run test", [ask, []])).toBe("npm run test");
  });
  it("starts a project with rules that forbid rewriting the remote and sweeping deletes, and nothing else", () => {
    expect(commandRules(DEFAULT_COMMAND_RULES)).toEqual(DEFAULT_COMMAND_RULES);
    for (const command of ["git push --force", "git push origin main --force", "git push -f origin main", "ls && git push --force", "rm -rf /", "sudo rm -rf /", "rm -fr /"]) {
      expect(decide(command, DEFAULT_COMMAND_RULES)?.decision, command).toBe("forbid");
    }
    // Rules match words exactly; `--force-with-lease` is left to the suspect-command card.
    for (const command of ["git push", "git push -u origin main", "git push --force-with-lease", "rm -rf ./build", "rm -rf /tmp/x", "npm test"]) expect(decide(command, DEFAULT_COMMAND_RULES), command).toBeUndefined();
  });
  it("checks storage budgets and replaces repeated prefixes", () => {
    expect(commandRules([{ prefix: ' npm   test ', decision: 'ask' }, { prefix: 'npm test', decision: 'allow' }])).toEqual([{ prefix: 'npm test', decision: 'allow' }]);
    for (const prefix of ['', 'x'.repeat(65), 'a b c d e f g h i', 'git\npush']) expect(() => commandRules([{ prefix, decision: 'allow' }])).toThrow();
    expect(() => commandRules(Array.from({ length: 101 }, () => ({ prefix: 'ls', decision: 'allow' })))).toThrow();
  });
});

describe("the user's list and a project's together", () => {
  it("each list decides and the strictest wins, so neither list's Allow lifts the other's Ask or Forbid", () => {
    const user = [{ prefix: "git push", decision: "forbid" as const }, { prefix: "npm test", decision: "allow" as const }];
    const project = [{ prefix: "git push origin", decision: "allow" as const }, { prefix: "npm test", decision: "ask" as const }];
    expect(decideAll("git push origin main", [user, project])?.decision).toBe("forbid");
    expect(decideAll("npm test", [user, project])?.decision).toBe("ask");
    expect(decideAll("npm test", [user, []])?.decision).toBe("allow");
    expect(decideAll("ls", [user, project])).toBeUndefined();
    expect(decideAll("ls", [])).toBeUndefined();
  });
});
