// Principle 1: a model host's job takes its images and clips, and gives its results, as bytes in a multipart form
// (host/API.md, "Sending files"), not as base64 in JSON: a third smaller on the wire, and never a string, so a clip
// isn't bounded by Node's longest string. In memory only.

/** A job's files by field: `references` is a list, the rest one file each. */
export type JobFiles = Record<string, Uint8Array | Uint8Array[] | undefined>;

/** A host answer's files by part name, each in the order the answer gave them. */
export const FILES = Symbol("job files");
export type JobAnswer = Record<string, any> & { [FILES]?: Record<string, Buffer[]> };

/** The job as a form: its fields in the `json` part, each file a part named by its field. */
export function jobForm(fields: Record<string, unknown>, files: JobFiles): FormData {
  const form = new FormData();
  form.set("json", JSON.stringify(fields));
  for (const [name, v] of Object.entries(files)) {
    for (const bytes of v === undefined ? [] : Array.isArray(v) ? v : [v]) form.append(name, new Blob([bytes as Uint8Array<ArrayBuffer>]), name);
  }
  return form;
}

/** Sends a job as a form. */
export async function postJob<T>(fields: Record<string, unknown>, files: JobFiles, send: (body: FormData, headers: Record<string, string>) => Promise<T>): Promise<T> {
  // fetch sets the form's content type, with its boundary.
  return send(jobForm(fields, files), {});
}

/** An answer: a form's `json` part with its files beside it under FILES (a host's), or JSON as it is (a cloud endpoint's). */
export async function readAnswer(res: Response): Promise<JobAnswer> {
  if (!/^multipart\/form-data\s*;/i.test(res.headers.get("content-type") ?? "")) return await res.json() as JobAnswer;
  const form = await res.formData();
  const json = form.get("json");
  const out = JSON.parse(typeof json === "string" ? json : "null") as unknown;
  if (!out || typeof out !== "object" || Array.isArray(out)) throw new Error("the answer's json part isn't an object");
  const files: Record<string, Buffer[]> = {};
  for (const [name, v] of form.entries()) {
    if (name === "json" || typeof v === "string") continue;
    (files[name] ??= []).push(Buffer.from(await v.arrayBuffer()));
  }
  return Object.assign(out, { [FILES]: files }) as JobAnswer;
}
