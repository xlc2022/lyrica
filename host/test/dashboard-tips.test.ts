import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SERVING_TIPS } from "../../web/src/serving-tips.ts";

// The dashboard is plain JS with no build, so it carries its own copy of Lyrica's serving tooltips.
describe("the host dashboard's serving tooltips", () => {
  it("are Lyrica's, word for word", () => {
    const js = readFileSync(new URL("../src/dashboard/dashboard.js", import.meta.url), "utf8");
    const at = js.indexOf("const TIPS = {");
    const copy = js.slice(at, js.indexOf("\n};", at));
    for (const [key, text] of Object.entries(SERVING_TIPS)) {
      if (key === "chatLoras") continue; // the thread drawer's, not a serving setting
      expect(copy, key).toContain(`${key}: ${JSON.stringify(text)},`);
    }
  });
});
