import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrap, Keyring, PRONOUN_PRESETS, SystemdCredentials } from "@lyrica/core";
import { ARGON2, KDF_ITER } from "../../core/test/helpers.ts";
import { adminKeyring } from "../admin-keyring.ts";

const dirs: string[] = [];
const path = process.env.PATH;
afterEach(() => { process.env.PATH = path; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A stand-in `systemd-creds` on PATH that "seals" by copying, so a saved copy can be read back in the test. */
function fakeSystemdCreds(): void {
  const bin = mkdtempSync(join(tmpdir(), "lyrica-creds-bin-"));
  dirs.push(bin);
  writeFileSync(join(bin, "systemd-creds"), `#!/bin/sh
case "$1" in
  --version) echo "systemd 257 (257.3)" ;;
  encrypt) for a; do out="$a"; done; cat > "$out" ;;
  decrypt) for a; do last="$a"; done; cat "$4" ;;
esac
`);
  chmodSync(join(bin, "systemd-creds"), 0o755);
  process.env.PATH = `${bin}:${path}`;
}

describe("lyrica admin passphrase", () => {
  it("re-saves the saved copy of the self.db passphrase with the new one, so lyricad still starts unlocked", async () => {
    fakeSystemdCreds();
    const home = mkdtempSync(join(tmpdir(), "lyrica-admin-"));
    dirs.push(home);
    await bootstrap(adminKeyring(home, ARGON2, KDF_ITER), { passphrase: "old phrase", name: "Lyrica", seed: fileURLToPath(new URL("../../persona", import.meta.url)), admin: { login: "ada", password: "pw", profile: { displayName: "Ada", pronouns: PRONOUN_PRESETS.she } } });
    // Saved earlier by lyricad, under Administration, Start unlocked.
    const before = new Keyring(home, ARGON2, KDF_ITER);
    before.credentials = new SystemdCredentials(join(home, "credentials"));
    await before.unlockSelf("old phrase");
    await before.saveSelfPassphrase("old phrase");
    before.closeSelf();

    const keyring = adminKeyring(home, ARGON2, KDF_ITER);
    await keyring.unlockSelf("old phrase");
    expect(await keyring.changeSelfPassphrase("old phrase", "new phrase")).toEqual({});
    keyring.closeSelf();
    expect(readFileSync(join(home, "credentials", "self"), "utf8")).toBe("new phrase");
    const restarted = adminKeyring(home, ARGON2, KDF_ITER);
    expect(await restarted.unlockSaved()).toBe(true);
    restarted.closeSelf();
  });
});
