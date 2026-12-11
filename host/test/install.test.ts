import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const host = fileURLToPath(new URL("..", import.meta.url));

function install(caps: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-host-install-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const bin = join(dir, "bin"), models = join(dir, "models");
  mkdirSync(bin);
  mkdirSync(models);
  for (const f of ["install.sh", "prebuilt.sh"]) copyFileSync(join(host, f), join(dir, f));
  for (const f of ["llamacpp", "whispercpp", "sdcpp", "speech-qwen", "koharu"]) symlinkSync(join(host, f), join(dir, f));
  // Like the updater, carry settings into a release tree and run install.sh --yes.
  writeFileSync(join(dir, ".env"), `HOST_NAME=test-host\nGPU_VENDOR=nvidia\nMODELS_DIR=${models}\nTS_HOSTNAME=test-host\n`);
  const stub = (name: string, script: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  stub("nvidia-smi", `case "$1" in
    -L) exit 0 ;;
    --query-gpu=name) echo "Test GPU" ;;
    --query-gpu=driver_version) echo "580.0" ;;
    --query-gpu=pci.device_id) echo "0x1df410de" ;;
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
    *'.FirewallBackend.Driver'*) echo iptables ;;
    'pull -q '*) echo "$3" >>pulls; exit 1 ;;
    *) exit 99 ;;
  esac`);
  stub("ip", "exit 0");
  stub("id", "echo 1000");
  stub("iptables", "exit 99");
  // Stop where installation first needs root. Never run a real system command there.
  stub("sudo", 'echo "stub sudo: $*" >&2; exit 42');

  writeFileSync(join(dir, "pulls"), "");
  const result = spawnSync("bash", ["./install.sh", "--yes", ...args], {
    cwd: dir, encoding: "utf8", timeout: 10_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`, LC_ALL: "C", TEST_CAPS: caps,
      LYRICA_HOST_UPDATING: "1", LYRICA_HOST_COMMIT: "a".repeat(40), LYRICA_HOST_VERSION: "test-release",
      LYRICA_HOST_REGISTRY: "registry.example/test",
    },
  });
  return { ...result, settings: readFileSync(join(dir, ".env"), "utf8"), pulls: readFileSync(join(dir, "pulls"), "utf8") };
}

it("skips Koharu on a 7.0-only NVIDIA host and continues installation", () => {
  const run = install("7.0");
  expect(run.status, run.stdout + run.stderr).toBe(42);
  expect(run.stderr).toContain("stub sudo: ./egress.sh apply");
  expect(run.stdout).toContain("Headless Koharu left out");
  expect(run.settings).toContain("KOHARU_IMAGE=none\n");
  expect(run.settings).toContain(":compose.nokoharu.yaml");
  expect(run.settings).not.toContain(":compose.koharu.build.yaml");
  expect(run.pulls).toContain("lyrica-host-speech-qwen-cu126:");
  expect(run.pulls).not.toContain("lyrica-host-koharu:");
});

it("keeps Koharu on a host with a 12.0 GPU alongside the 7.0 GPU", () => {
  const run = install("7.0\n12.0", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toMatch(/^KOHARU_IMAGE=registry\.example\/test\/lyrica-host-koharu:[0-9a-f]{16}$/m);
  expect(run.settings).not.toContain(":compose.nokoharu.yaml");
});

it("keeps Qwen3-TTS when the later GPU does not match its image", () => {
  const run = install("7.0\n7.2", "--no-start");
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(run.settings).toMatch(/^SPEECH_QWEN_IMAGE=registry\.example\/test\/lyrica-host-speech-qwen-cu126:[0-9a-f]{16}$/m);
  expect(run.settings).toContain(":compose.nokoharu.yaml");
});

it("still aborts when the NVIDIA compute query fails", () => {
  const run = install("fail");
  expect(run.status, run.stdout + run.stderr).toBe(3);
  expect(run.stderr).toContain("compute query failed");
  expect(run.settings).not.toContain("COMPOSE_FILE=");
});
