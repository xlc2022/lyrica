import { describe, expect, it } from "vitest";
import { releaseVersion } from "../src/build.ts";

// The version lyricad shows comes from the RELEASE.json an updater wrote, an older updater's too (it records the tag
// and commit, and its version field is whatever the build said): the same names as the model hosts'.
describe("releaseVersion", () => {
  it("names a release by its update tag, or main and the commit for the latest merge", () => {
    expect(releaseVersion("update/2026-11-08", "967e065e1407e667cc5bb7c4d94ad8744d0eae1d")).toBe("2026-11-08");
    expect(releaseVersion("main", "967e065e1407e667cc5bb7c4d94ad8744d0eae1d")).toBe("main-967e065e1407");
    expect(releaseVersion(undefined, "967e065e1407e667cc5bb7c4d94ad8744d0eae1d")).toBeUndefined();
    expect(releaseVersion("main", "dirty")).toBeUndefined();
  });
});
