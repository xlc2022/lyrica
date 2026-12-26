// A tool's input schema as every provider takes it. OpenAI refuses the whole
// request when a tool's schema has a top-level anyOf/oneOf/allOf, and Claude
// Code drops the tool ("its input schema uses top-level anyOf, which the
// Anthropic API does not accept"; its own normalizer is gated off for the
// Claude plan's server). There the tool stays in the served-name map, so a call
// Claude makes to it anyway is forwarded to pi and runs while CC answers "No
// such tool available" and retries under a fresh id: the tool runs twice, or the
// retry's handler waits forever. So a tool is advertised with a flat object, built the way CC's
// normalizer does: root properties win over branch ones, root `required` stays,
// and allOf requirements join it (anyOf/oneOf ones hold only for one branch).
// Like CC, branch `$ref`s into the root's `$defs`/`definitions` are followed,
// and the lost constraint is restated as a note for the tool description, so
// the model's first call is likely to pass the full schema's validation.
const ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLocalRef(branch: unknown, root: Record<string, unknown>): unknown {
  if (!isRecord(branch) || typeof branch.$ref !== "string") return branch;
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(branch.$ref);
  const defs = match && root[match[1]!];
  const target = match && isRecord(defs) ? defs[match[2]!] : undefined;
  return isRecord(target) ? target : branch;
}

// A branch is named by its required keys, else by all of its keys.
function branchGroup(branch: unknown): string | null {
  if (!isRecord(branch)) return null;
  const { required, properties } = branch;
  if (Array.isArray(required) && required.length > 0 && required.every((key) => typeof key === "string")) return required.join(", ");
  const keys = isRecord(properties) ? Object.keys(properties) : [];
  return keys.length > 0 ? keys.join(", ") : null;
}

// CC's wording, so the tool reads the same as one CC normalized itself.
function combinatorNote(combinators: readonly string[], branchesOf: (key: string) => unknown[]): string {
  if (!combinators.includes("anyOf") && !combinators.includes("oneOf")) {
    return "Input constraint: all listed parameters apply together (flattened from a JSON Schema allOf).";
  }
  const key = combinators.includes("oneOf") ? "oneOf" : "anyOf";
  const rule = key === "oneOf" ? "Provide parameters for exactly one of" : "Provide parameters for at least one of";
  const groups = [...new Set(branchesOf(key).map(branchGroup).filter((group) => group !== null))];
  if (groups.length === 0) return `Input constraint: ${rule} the documented parameter groups (flattened from a JSON Schema ${key}).`;
  return `Input constraint: ${rule}: ${groups.map((group) => `(${group})`).join(" or ")}.`;
}

/** A tool's input schema without a combinator at its root, and the note that says what the combinator said. */
export function flattenRootCombinators(schema: Record<string, unknown>): { schema: Record<string, unknown>; note?: string } {
  const combinators = ROOT_COMBINATORS.filter((key) => key in schema);
  if (combinators.length === 0) return { schema };

  const { anyOf: _anyOf, oneOf: _oneOf, allOf: _allOf, ...rest } = schema;
  const branchesOf = (key: string) => {
    const branches = schema[key];
    return Array.isArray(branches) ? branches.map((branch) => resolveLocalRef(branch, schema)) : [];
  };
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const addProperties = (source: unknown) => {
    if (!isRecord(source) || !isRecord(source.properties)) return;
    for (const [key, value] of Object.entries(source.properties)) if (!(key in properties)) properties[key] = value;
  };
  const addRequired = (source: unknown) => {
    if (!isRecord(source) || !Array.isArray(source.required)) return;
    for (const key of source.required) if (typeof key === "string" && !required.includes(key)) required.push(key);
  };

  addProperties(schema);
  for (const key of combinators) for (const branch of branchesOf(key)) addProperties(branch);
  addRequired(schema);
  for (const branch of branchesOf("allOf")) addRequired(branch);

  const flat: Record<string, unknown> = { ...rest, type: "object", properties };
  if (required.length > 0) flat.required = required;
  else delete flat.required;
  return { schema: flat, note: combinatorNote(combinators, branchesOf) };
}
