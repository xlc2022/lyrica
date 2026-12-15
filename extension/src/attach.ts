// Principle 1: a model that can see gets the images the person sends with their message. An upload (or an image
// attached from the Files panel) is a path on a line of its own in the message; such a model gets the image itself
// with the message, so it needn't spend a whole call on `read` to see what they sent. A model without vision gets
// the path alone and looks through the look tool (look.ts). The message's text is stored and shown as it was written.
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ThreadImages } from "@lyrica/core";
import { fitImage, MAX_LOOK_FILES, sees } from "./look.ts";

export interface AttachTools {
  files: Pick<ThreadImages, "read">;
}

/** At most this many images go with one message; any more stay paths for the agent to read. */
export const MAX_ATTACHED = MAX_LOOK_FILES;

const IMAGE = /\.(?:png|jpe?g|webp)$/i;

/** The image paths on lines of their own in a message, each once, in order: as the message box puts an upload's. */
export function attachedPaths(text: string): string[] {
  const paths: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("/") && line.length <= 4096 && IMAGE.test(line) && !paths.includes(line)) paths.push(line);
  }
  return paths;
}

/**
 * The images a message names on lines of their own, read and fitted, for a model that sees (none for one that
 * doesn't), at most MAX_ATTACHED counting `already`. One the agent can't read here (gone, too big, not an image) stays a
 * path: the agent's own read of it says why.
 */
export async function attachImages(files: AttachTools["files"], model: Model<Api> | undefined, text: string, already = 0): Promise<ImageContent[]> {
  if (!sees(model)) return [];
  const images: ImageContent[] = [];
  for (const path of attachedPaths(text)) {
    if (already + images.length >= MAX_ATTACHED) break;
    try {
      const read = await files.read(path);
      images.push({ type: "image", ...await fitImage(read.input.bytes, read.input.type, path) });
    } catch { continue; }
  }
  return images;
}

/** A message Pi takes as a prompt; lyricad reads a steer's itself (hosted.ts, steerQueued), since Pi's steers skip this. */
export function createAttachExtension(o: AttachTools): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("input", async (event, ctx) => {
      const images = await attachImages(o.files, ctx.model, event.text, event.images?.length ?? 0);
      return images.length ? { action: "transform", text: event.text, images: [...event.images ?? [], ...images] } : { action: "continue" };
    });
  };
}
