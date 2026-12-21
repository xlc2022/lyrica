import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTrees } from "../src/remove-tree.ts";

describe("removeTrees", () => {
  it("removes folders on a worker thread without following a symlink out of them", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-remove-")));
    try {
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "not the thread's");
      const thread = join(root, "threads", "web%2Ft");
      mkdirSync(join(thread, "repos", "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(thread, "repos", "node_modules", "pkg", "index.js"), "");
      symlinkSync(outside, join(thread, "link"));
      // A Nix store path is read-only until `writable` gives it back.
      const store = join(root, "nix", "general", "store", "0-source");
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, "f"), "");
      chmodSync(store, 0o555);
      chmodSync(join(root, "nix", "general", "store"), 0o555);
      await removeTrees([thread, join(root, "missing")]);
      await removeTrees([join(root, "nix", "general")], { writable: true });
      expect(existsSync(thread)).toBe(false);
      expect(existsSync(join(root, "nix", "general"))).toBe(false);
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
