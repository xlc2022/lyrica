import { expect, test } from "vitest";
import { applyEdit } from "../src/lists.ts";

const rule = (prefix: string, decision: string) => ({ prefix, decision });

test("an edit made on an old copy of a list keeps what was added and removed meanwhile", () => {
  const from = [rule("npm test", "allow"), rule("git push", "ask"), rule("rm", "ask")];
  const to = [rule("npm test", "allow"), rule("git push", "forbid"), rule("curl", "ask")]; // changed git push, removed rm, added curl
  const now = [rule("git push", "ask"), rule("rm", "ask"), rule("docker", "forbid")]; // removed npm test, added docker
  expect(applyEdit(now, { from, to }, (r) => r.prefix)).toEqual([rule("git push", "forbid"), rule("docker", "forbid"), rule("curl", "ask")]);
  expect(applyEdit(from, { from, to }, (r) => r.prefix)).toEqual(to);
});
