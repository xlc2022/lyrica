import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const host = fileURLToPath(new URL("..", import.meta.url));

function install(caps: string, ...args: string[]) {
  return installWith("", caps, ...args);
}

/** install.sh in a fresh tree whose .env also holds `env` (lines), as the updater carries settings. */
function installWith(given: string | null | { env: string | null; df?: string; card?: string; driver?: string }, caps: string, ...args: string[]) {
  const { env, df, card = "", driver = "580.0" } = given && typeof given === "object" ? given : { env: given };
  const dir = mkdtempSync(join(tmpdir(), "lyrica-host-install-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const bin = join(dir, "bin"), models = join(dir, "models");
  mkdirSync(bin);
  mkdirSync(models);
  for (const f of ["install.sh", "prebuilt.sh", "engines.sh", "engines.conf"]) copyFileSync(join(host, f), join(dir, f));
  for (const f of ["llamacpp", "whispercpp", "sdcpp", "comfyui", "speech", "speech-qwen", "koharu"]) symlinkSync(join(host, f), join(dir, f));
  // Like the updater, carry settings into a release tree and run install.sh --yes.
  if (env !== null) writeFileSync(join(dir, ".env"), `HOST_NAME=test-host\nGPU_VENDOR=nvidia\nMODELS_DIR=${models}\nTS_HOSTNAME=test-host\n${env}`);
  const stub = (name: string, script: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  stub("nvidia-smi", `case "$1" in
    -L) exit 0 ;;
    --query-gpu=name) echo "Test GPU" ;;
    --query-gpu=driver_version) echo "$TEST_DRIVER" ;;
    # A CMP 100-210, or an RTX 4090 for 8.9; a V100 or another card when TEST_CARD names one.
    --query-gpu=pci.device_id) if [[ $TEST_CAPS == 8.9 || -n $TEST_CARD ]]; then echo "0x268410de"; else echo "0x1df410de"; fi ;;
    --query-gpu=compute_cap,name) while IFS= read -r cap; do echo "$cap, \${TEST_CARD:-NVIDIA GeForce RTX 4090}"; done <<<"$TEST_CAPS" ;;
    --query-gpu=index,pci.device_id)
      echo "0, 0x1df410de"
      if [[ $TEST_CAPS == *$'\\n'* ]]; then echo "1, 0x000010de"; fi ;;
    --query-gpu=compute_cap)
      if [[ $TEST_CAPS == fail ]]; then echo "compute query failed" >&2; exit 3; fi
      printf '%s\\n' "$TEST_CAPS" ;;
    *) exit 99 ;;
  esac`);
  stub("docker", `case "$*" in
    'compose version'|info) ;;
    *'.Runtimes'*) echo nvidia ;;
    *'.CDISpecDirs'*) echo '["/etc/cdi"]' ;;
    *'.FirewallBackend.Driver'*) echo iptables ;;
    *'.DockerRootDir'*) echo / ;;
    'compose build') echo build >>pulls ;;
    *'config --services') printf 'host-api\\nfetch\\nllamacpp\\ncomfyui\\n' ;;
    'pull -q '*) echo "$3" >>pulls; exit 1 ;;
    *) exit 99 ;;
  esac`);
  stub("ip", "exit 0");
  stub("nvidia-ctk", "exit 0");
  if (df) stub("df", df);
  stub("id", "echo 1000");
  stub("iptables", "exit 99");
  // Stop where installation first needs root. Never run a real system command there.
  stub("sudo", 'echo "stub sudo: $*" >&2; exit 42');

  writeFileSync(join(dir, "pulls"), "");
  const result = spawnSync("bash", ["./install.sh", "--yes", ...args], {
    cwd: dir, encoding: "utf8", timeout: 10_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`, LC_ALL: "C", TEST_CAPS: caps, TEST_CARD: card, TEST_DRIVER: driver,
      // Someone types --engines by hand; the updater's --engines comes with --prepare here.
      ...(args.includes("--engines") && !args.includes("--prepare") ? {} : { LYRICA_HOST_UPDATING: "1" }), LYRICA_HOST_COMMIT: "a".repeat(40), LYRICA_HOST_VERSION: "test-release",
      LYRICA_HOST_REGISTRY: "registry.example/test",
    },
  });
  const folders = join(dir, "compose.folders.yaml");
  return { ...result, settings: existsSync(join(dir, ".env")) ? readFileSync(join(dir, ".env"), "utf8") : "", pulls: readFileSync(join(dir, "pulls"), "utf8"), folders: existsSync(folders) ? readFileSync(folders, "utf8") : null };
}

it("skips Koharu on a 7.0-only NVIDIA host and continues installation", () => {
  const run = install("7.0");
  expect(run.status, run.stdout + run.stderr).toBe(42);
  expect(run.stderr).toContain("stub sudo: ./egress.sh apply");
  expect(run.settings).toContain("KOHARU_IMAGE=none\n");
  expect(run.settings).toContain("COMPOSE_PROFILES=sdcpp,whispercpp,kokoro,qwen-tts\n");
  expect(run.settings).not.toContain(":compose.koharu.build.yaml");
  expect(run.pulls).toContain("lyrica-host-speech-qwen-cu126:");
  expect(run.pulls).not.toContain("lyrica-host-koharu:");
});

it("keeps Koharu on a host with a 12.0 GPU alongside the 7.0 GPU", () => {
  const run = install("7.0\n12.0", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toMatch(/^KOHARU_IMAGE=registry\.example\/test\/lyrica-host-koharu:[0-9a-f]{16}$/m);
  expect(run.settings).toMatch(/^COMPOSE_PROFILES=.*koharu$/m);
});

it("keeps Qwen3-TTS when the later GPU does not match its image", () => {
  const run = install("7.0\n7.2", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toMatch(/^SPEECH_QWEN_IMAGE=registry\.example\/test\/lyrica-host-speech-qwen-cu126:[0-9a-f]{16}$/m);
  expect(run.settings).not.toMatch(/^COMPOSE_PROFILES=.*koharu/m);
});

it("pulls ComfyUI and Kokoro on NVIDIA, with Kokoro's Volta image beside a CMP", () => {
  const run = install("8.9", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toMatch(/^COMFYUI_IMAGE=registry\.example\/test\/lyrica-host-comfyui:[0-9a-f]{16}$/m);
  expect(run.settings).toMatch(/^SPEECH_IMAGE=registry\.example\/test\/lyrica-host-speech-cuda:[0-9a-f]{16}$/m);
  expect(run.settings).not.toMatch(/compose\.(comfyui|speech)\.build\.yaml/);
  expect(install("7.0\n8.6", "--no-start").settings).toMatch(/^SPEECH_IMAGE=registry\.example\/test\/lyrica-host-speech-cuda-volta:[0-9a-f]{16}$/m);
});

it("still aborts when the NVIDIA compute query fails", () => {
  const run = install("fail");
  expect(run.status, run.stdout + run.stderr).toBe(3);
  expect(run.stderr).toContain("compute query failed");
  expect(run.settings).not.toContain("COMPOSE_FILE=");
});

it("mounts each extra models folder in the services that read models, and its lyrica/ in fetch", () => {
  const drives = mkdtempSync(join(tmpdir(), "lyrica-host-drives-"));
  onTestFinished(() => rmSync(drives, { recursive: true }));
  for (const d of ["nvme2", "Big Disk"]) mkdirSync(join(drives, d));
  const run = install("8.6", "--no-start", "--models-extra", `fast=${drives}/nvme2`, "--models-extra", `${drives}/Big Disk`);
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toContain(`MODELS_EXTRA=fast=${drives}/nvme2:big-disk=${drives}/Big Disk\n`);
  expect(run.settings).toContain(":compose.folders.yaml");
  expect(run.folders).toContain(`  llamacpp:\n    volumes:\n      - "${drives}/nvme2:/models-extra/1:ro"\n      - "${drives}/Big Disk:/models-extra/2:ro"\n`);
  expect(run.folders).toContain(`  fetch:\n    volumes:\n      - "${drives}/nvme2/lyrica:/models-extra/1/lyrica"\n`);
  expect(run.folders).toContain("MODELS_EXTRA: ${MODELS_EXTRA:-}");
  // Only services this host runs: the stub's config lists no vLLM.
  expect(run.folders).not.toContain("vllm:");
});

it("leaves a listed folder with no marker unmarked, as a drive that isn't mounted, and marks a new one", () => {
  const drives = mkdtempSync(join(tmpdir(), "lyrica-host-drives-"));
  onTestFinished(() => rmSync(drives, { recursive: true }));
  for (const d of ["old", "new", "kept/lyrica"]) mkdirSync(join(drives, d), { recursive: true });
  writeFileSync(join(drives, "kept", "lyrica", ".lyrica-folder"), `${drives}/kept\n`);
  const run = installWith(`MODELS_EXTRA=old=${drives}/old:kept=${drives}/kept\n`, "8.6", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.stdout).toContain(`Models folder old isn't mounted at ${drives}/old: mount its drive, then restart the host.`);
  expect(run.stdout).not.toContain("Models folder kept isn't mounted");
  const added = installWith(`MODELS_EXTRA=old=${drives}/old\n`, "8.6", "--no-start", "--models-extra", `old=${drives}/old`, "--models-extra", `new=${drives}/new`);
  expect(added.stdout).not.toContain("Models folder new isn't mounted");
  expect(added.stdout).toContain("Models folder old isn't mounted");
});

it("refuses an extra models folder whose path .env or the compose files can't hold", () => {
  const drives = mkdtempSync(join(tmpdir(), "lyrica-host-drives-"));
  onTestFinished(() => rmSync(drives, { recursive: true }));
  mkdirSync(join(drives, "a#b"));
  const run = install("8.6", "--no-start", "--models-extra", `odd=${drives}/a#b`);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("has a character");
});

it("refuses an extra models folder inside the models folder", () => {
  const run = install("8.6", "--no-start", "--models-extra", "inner=/");
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("overlap");
});

it("uninstalls from a fresh clone, which has no .env", () => {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-host-uninstall-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const f of ["install.sh", "prebuilt.sh"]) copyFileSync(join(host, f), join(dir, f));
  // Every command that would change this machine only says what it was asked.
  const stub = (name: string, script: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  stub("docker", `case "$*" in 'ps -aq'*) echo c1 ;; 'inspect -f {{.Image}} c1') echo sha256:i1 ;; 'image rm'*) echo "$3" >>removed ;; esac`);
  stub("sudo", 'echo "sudo $*"');
  stub("id", "echo 1000");
  const run = spawnSync("bash", ["./install.sh", "--uninstall", "--yes"], { cwd: dir, encoding: "utf8", timeout: 10_000, env: { PATH: `${bin}:${process.env.PATH}`, LC_ALL: "C" } });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(readFileSync(join(dir, "removed"), "utf8")).toBe("sha256:i1\n");
  expect(run.stdout).toContain("sudo ./egress.sh remove none");
  expect(run.stdout).toContain("Removed the egress rules");
});

/** A new host: no .env yet. */
const fresh = (caps: string, ...args: string[]) => installWith(null, caps, "--no-start", "--no-lan", "--tailscale", "test-host", "--models", "/tmp", ...args);
const engines = (settings: string) => [/^ENGINES=(.*)$/m.exec(settings)?.[1], /^COMPOSE_PROFILES=(.*)$/m.exec(settings)?.[1]];

it("gives a new host image making only, and one from before the choice every engine it had", () => {
  const run = fresh("7.0\n8.6");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(engines(run.settings)).toEqual(["comfyui", "comfyui"]);
  expect(run.settings).toContain("SPEECH_QWEN_IMAGE=none\n");
  const all = "comfyui,vllm,whispercpp,kokoro,qwen-tts,koharu";
  expect(engines(install("7.0\n8.6", "--no-start").settings)).toEqual([all, all]);
  expect(engines(installWith("MAYA=1\n", "7.0\n8.6", "--no-start").settings)).toEqual([`${all},maya`, `${all},maya`]);
  // Without a CMP 100-210 it had no whisper.cpp, which can be chosen now.
  expect(engines(install("8.9", "--no-start").settings)).toEqual(Array(2).fill(all.replace("whispercpp,", "")));
  const chosen = fresh("8.9", "--engines", "whispercpp");
  expect(engines(chosen.settings)).toEqual(["whispercpp", "whispercpp"]);
  expect(chosen.settings).toMatch(/^WHISPER_IMAGE=registry\.example\/test\/lyrica-host-whispercpp:/m);
});

it("keeps the engines .env names through an update, with those that can't run now or aren't known", () => {
  const run = installWith("ENGINES=vllm,kokoro,newer\n", "7.0", "--no-start");
  expect(engines(run.settings)).toEqual(["vllm,kokoro,newer", "kokoro"]);
  expect(run.stdout).toContain("vLLM left out: it can't run on a CMP 100-210.");
  expect(run.stdout).toContain("Engine newer left out: this release doesn't have it.");
  // None chosen stays none, and isn't taken for a host from before the choice.
  expect(engines(installWith("ENGINES=\n", "7.0", "--no-start").settings)).toEqual(["", ""]);
});

it("takes --engines, and refuses one that doesn't exist or can't run here", () => {
  expect(engines(fresh("7.0", "--engines", "comfyui,kokoro").settings)).toEqual(["sdcpp,kokoro", "sdcpp,kokoro"]);
  expect(fresh("7.0", "--engines", "vlm").stderr).toContain("\"vlm\" isn't an engine. The engines are: comfyui sdcpp vllm whispercpp kokoro qwen-tts koharu maya strata.");
  expect(fresh("7.0", "--engines", "koharu").stderr).toContain("Headless Koharu needs an NVIDIA GPU of compute capability 7.5 or newer.");
});

it("picks and offers only engines the driver can run", () => {
  const on = (driver: string, card: string, caps = "8.9", env: string | null = null, ...args: string[]) =>
    installWith({ env, driver, card }, caps, "--no-start", "--no-lan", "--tailscale", "test-host", "--models", "/tmp", ...args);
  const old = on("550.90", "NVIDIA GeForce RTX 4090");
  expect(old.status, old.stdout + old.stderr).toBe(0);
  expect(engines(old.settings)).toEqual(["", ""]);
  expect(old.stdout).toContain("ComfyUI left out: it needs NVIDIA driver 580 or newer (this host has 550.90).");
  // CUDA's forward-compat library runs vLLM's image from 570, on data-center cards alone.
  const chosen = "ENGINES=comfyui,vllm,kokoro,qwen-tts,koharu\n";
  expect(engines(on("575.51", "NVIDIA GeForce RTX 4090", "8.9", chosen).settings)[1]).toBe("kokoro,qwen-tts");
  expect(engines(on("575.51", "NVIDIA A100-SXM4-80GB", "8.0", chosen).settings)[1]).toBe("vllm,kokoro,qwen-tts");
  expect(engines(on("550.90", "NVIDIA A100-SXM4-80GB", "8.0", chosen).settings)[1]).toBe("kokoro,qwen-tts");
  // Blackwell's Qwen3-TTS image is CUDA 13.
  expect(engines(on("575.51", "NVIDIA RTX PRO 6000", "12.0", chosen).settings)[1]).toBe("vllm,kokoro");
});

it("gives a V100 alone the speech image with Volta's kernels, and none of the engines that dropped it", () => {
  const v100 = { env: "MAYA=1\n", card: "Tesla V100-SXM2-16GB" };
  const run = installWith(v100, "7.0", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(engines(run.settings)[1]).toBe("kokoro,qwen-tts");
  expect(run.settings).toContain("SPEECH_FLAVOUR=cuda-volta\n");
  expect(run.settings).toContain("SPEECH_QWEN_FLAVOUR=cu126\n");
  // Beside a newer card, Maya is built for that one alone, and Kokoro runs there.
  const both = installWith(v100, "7.0\n12.0", "--no-start");
  expect(both.settings).toMatch(/^COMPOSE_PROFILES=comfyui,.*,maya$/m);
  expect(both.settings).toContain("MAYA_ARCHS=120\n");
  expect(both.settings).toContain("SPEECH_FLAVOUR=cuda\n");
});

it("takes Strata on a V100-class card only, from the published image for that card alone", () => {
  const run = fresh("7.0\n8.6", "--engines", "strata");
  expect(engines(run.settings)).toEqual(["strata", "strata"]);
  expect(run.settings).toMatch(/^STRATA_IMAGE=registry\.example\/test\/lyrica-host-strata:/m);
  expect(run.settings).toMatch(/^COMPOSE_FILE=.*:compose\.strata\.yaml/m);
  expect(run.settings).not.toContain("compose.strata.build.yaml");
});

it("gives a CMP 100-210 with Strata the driver's own CUDA library up to driver 574, which other cards and engines need only below 570", () => {
  const cdi = (driver: string, chosen: string, card = "") => {
    const run = installWith({ env: `ENGINES=${chosen}\n`, driver, card }, "7.0", "--no-start");
    expect(run.status, run.stdout + run.stderr).toBe(0);
    return run.settings.includes(":compose.cdi.yaml");
  };
  expect(cdi("570.133", "strata")).toBe(true);
  expect(cdi("575.57", "strata")).toBe(false);
  expect(cdi("570.133", "kokoro")).toBe(false);
  expect(cdi("570.133", "strata", "Tesla V100-SXM2-16GB")).toBe(false);
});

it("updates a host installed with no GPU as it is", () => {
  const run = installWith("GPU_VENDOR=none\n", "8.9", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toContain("GPU_VENDOR=none\n");
  expect(run.settings).toContain("COMPOSE_FILE=compose.yaml");
});

it("reads the free space where Docker keeps its images: its own folder, or the machine's containerd's", () => {
  const measured = (status: string, socket: string) => spawnSync("bash", ["-c", `. ./engines.sh; df() { echo; case $2 in /docker) echo "- - - 1048576" ;; /var/lib/containerd) echo "- - - 2097152" ;; esac; }
    docker() { case "$*" in *DockerRootDir*) echo /docker ;; *DriverStatus*) echo '${status}' ;; *Containerd*) echo ${socket} ;; esac; }; docker_free`], { cwd: host, encoding: "utf8" }).stdout.trim();
  const store = '[["driver-type","io.containerd.snapshotter.v1"]]';
  expect(measured('[["Backing Filesystem","extfs"]]', "/run/containerd/containerd.sock")).toBe("1");
  expect(measured(store, "/run/containerd/containerd.sock")).toBe("2");
  expect(measured(store, "/var/run/docker/containerd/containerd.sock")).toBe("1");
});

it("--prepare builds images without touching the machine, and ends with 3 when the new engines don't fit", () => {
  const df = (free: number) => `echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "/dev/x 1 1 ${free * 1048576} 1% /"`;
  const env = "ENGINES=comfyui\nCOMPOSE_PROFILES=comfyui\n";
  const fits = installWith({ env, df: df(200) }, "8.6", "--engines", "comfyui,kokoro", "--prepare");
  // The stub has a CMP, whose images stable-diffusion.cpp makes.
  expect(fits.status, fits.stdout + fits.stderr).toBe(0);
  expect(fits.pulls).toContain("build\n");
  expect(fits.settings).toContain("ENGINES=sdcpp,kokoro\n");
  const full = installWith({ env, df: df(4) }, "8.6", "--engines", "comfyui,kokoro", "--prepare");
  expect(full.status, full.stdout + full.stderr).toBe(3);
  expect(full.pulls).toBe("");
  expect(full.stdout).toContain("GiB on Docker's drive, which has 4 GiB free.");
});

it("picks from Docker's build cache only what was built on an uninstalled engine's own base images, the latest first", () => {
  const record = (id: string, description: string, ...parents: string[]) => `ID:           ${id}\n${parents.length ? `Parents:\n${parents.map((p) => ` - ${p}\n`).join("")}` : ""}Mutable:      false\nDescription:  ${description}\nType:         regular\n\n`;
  const du = record("run2", "mount / from exec /bin/sh -c pip install b", "run1") + record("theirs2", "mount / from exec /bin/sh -c make", "theirs")
    + record("base", "pulled from docker.io/vllm/vllm-openai:x@sha256:aaaa") + record("run1", "mount / from exec /bin/sh -c pip install a", "base")
    + record("theirs", "pulled from docker.io/library/debian@sha256:bbbb") + "Reclaimable:\t33MB\nTotal:\t\t33MB\n";
  const picked = spawnSync("bash", ["-c", ". ./engines.sh; build_cache_on sha256:aaaa sha256:cccc"], { cwd: host, input: du, encoding: "utf8" });
  expect(picked.stdout).toBe("run2\nrun1\nbase\n");
  // Every engine has a base to look for, and the Kokoro and Qwen3-TTS servers share theirs.
  const bases = (id: string) => spawnSync("bash", ["-c", `. ./engines.sh; engine_bases ${id}`], { cwd: host, encoding: "utf8" }).stdout;
  for (const id of ["comfyui", "sdcpp", "vllm", "whispercpp", "kokoro", "qwen-tts", "koharu", "maya", "strata"]) expect(bases(id), id).toMatch(/^(sha256:[0-9a-f]{64}|nvidia\/cuda:13\.0\.0-)$/m);
  expect(bases("kokoro")).toBe(bases("qwen-tts"));
});

it("tells host-api what this machine offers, and that an older updater can't change it", () => {
  const json = (vars: string) => JSON.parse(spawnSync("bash", ["-c", `. ./prebuilt.sh; . ./engines.sh; systemctl() { return 1; }; VENDOR=nvidia AMD_BACKEND= CMP=0 CMP_ONLY=0 CMP_IMAGES=0 CUDA_COMPAT=0 CAPS=8.6 DRIVER=575.51 ENGINES_ASK=; ${vars}; load_engines; engines_json`], { cwd: host, encoding: "utf8" }).stdout);
  const nvidia = json("WANTED=(comfyui) ENGINES_ASK=1");
  expect(nvidia).toMatchObject({ asked: false, wanted: ["comfyui"], locked: "Run install.sh on the host once to change engines from here." });
  expect(nvidia.engines.map((e: { id: string }) => e.id)).toEqual(["llamacpp", "comfyui", "vllm", "whispercpp", "kokoro", "qwen-tts", "koharu", "maya", "strata"]);
  expect(nvidia.engines.at(-2)).toMatchObject({ disk: null, reason: "needs NVIDIA driver 580 or newer (this host has 575.51)" });
  expect(nvidia.engines.at(-1)).toMatchObject({ reason: "needs a V100-class NVIDIA GPU (compute capability 7.0)" });
  // whisper.cpp runs on Volta, a CMP 100-210 included, but on no older card.
  const whisper = (vars: string) => json(`WANTED=() ${vars}`).engines.find((e: { id: string }) => e.id === "whispercpp").reason;
  expect(whisper("CAPS=6.1")).toBe("needs an NVIDIA GPU of compute capability 7.0 or newer");
  expect(whisper("CAPS=7.0")).toBeUndefined();
  expect(whisper("CAPS=7.0 CMP=1 CMP_ONLY=1 CMP_IMAGES=1")).toBeUndefined();
  expect(json("WANTED=() VENDOR=amd AMD_BACKEND=vulkan").engines[1]).toMatchObject({ id: "comfyui", download: null, disk: null });
});
