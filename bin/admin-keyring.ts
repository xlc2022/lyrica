import { join } from "node:path";
import { Keyring, SystemdCredentials } from "@lyrica/core";

/**
 * The keyring `lyrica admin` works with: the runtime's, with the credentials lyricad saves in it (docs/daemon.md,
 * "Start unlocked"), so a command that changes a key also changes or drops its saved copy, as Administration does.
 * The test KDF parameters are for tests only.
 */
export function adminKeyring(home: string, argon2?: ConstructorParameters<typeof Keyring>[1], kdfIter?: number): Keyring {
  const keyring = new Keyring(home, argon2, kdfIter);
  keyring.credentials = new SystemdCredentials(join(home, "credentials"));
  return keyring;
}
