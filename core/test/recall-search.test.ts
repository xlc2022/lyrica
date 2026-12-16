import { describe, expect, it } from "vitest";
import { Memory, Users } from "../src/index.ts";
import { forgetVectors, VECTOR_CACHE_BYTES, vectorCacheLimits } from "../src/store/vector-cache.ts";
import { freshKeyring, lineOn, profile } from "./helpers.ts";

// Search by meaning keeps what the caller asked for before it cuts to the nearest few (docs/memory.md, "Recall by
// meaning"): items of another kind, or outside the scope, never take the places of one that fits. Made-up vectors.

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Al"), { admin: true });
  await users.authenticate("ada", "pw");
  return new Memory(keyring, users).openThreadView(ada.id, "general");
}

/** A unit vector at `cos` from [1, 0, 0]. */
const at = (cos: number, turn = 0) => Float32Array.from([cos, Math.sqrt(1 - cos * cos) * Math.cos(turn), Math.sqrt(1 - cos * cos) * Math.sin(turn)]);
const q = Float32Array.from([1, 0, 0]);

describe("search by meaning", () => {
  for (const where of ["memory", "disk"] as const) {
    it(`finds a line behind many nearer messages and lines outside the scope (${where})`, async () => {
      const view = await setup();
      const own = view.own;
      try {
        if (where === "disk") vectorCacheLimits.bytes = 1;
        const thread = own.createThread({ interface: "cli" }).id;
        const project = own.createThread({ interface: "web", project: true, title: "Boat" }).id;
        const inProject = own.createThread({ interface: "web", parent: project, child: true }).id;
        const line = lineOn(own, "Gate", "the gate code is 4417", { thread });
        // 320 nearer past messages, and 100 nearer lines in a project this search doesn't read.
        const elsewhere = Array.from({ length: 100 }, (_, i) => lineOn(own, `Hull ${i % 5}`, `hull note ${i}`, { thread: inProject }));
        own.putVectors("m", [
          { id: line, kind: "line", vec: at(0.7) },
          ...Array.from({ length: 320 }, (_, i) => ({ id: `e:${thread}#${i + 1}`, kind: "entry" as const, vec: at(0.9, i) })),
          ...elsewhere.map((id, i) => ({ id, kind: "line" as const, vec: at(0.85, i) })),
        ]);
        const vector = { model: "m", values: q };
        expect(own.search("zzz", { kinds: ["line"], limit: 10, areas: [null], vector }).map((h) => h.id)).toEqual([line]);
        // As the extension asks when something is hidden from the thread: four times the places.
        expect(own.search("zzz", { kinds: ["line"], limit: 40, areas: [null], vector, hide: () => false }).map((h) => h.id)).toEqual([line]);
        // Hidden lines never take its place either.
        const hidden = new Set(elsewhere.slice(0, 50));
        expect(own.search("zzz", { kinds: ["line"], limit: 10, vector, hide: (id) => hidden.has(id) }).map((h) => h.id)).toContain(line);
      } finally {
        vectorCacheLimits.bytes = VECTOR_CACHE_BYTES;
        forgetVectors("/");
      }
    });
  }
});
