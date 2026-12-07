// Principle 1: a model that can see gets the images the person sends with their message. An upload (or an image
// attached from the Files panel) is a path on a line of its own in the message; such a model gets the image itself
// with the message, so it needn't spend a whole call on `read` to see what they sent. A model without vision gets
// the path alone and looks through the look tool (look.ts). The message's text is stored and shown as it was written.
//
// Principle 2: a user message has no details to carry the photoOfUser mark (photos.ts), so an image that counts as a
// photo of the user (ThreadImages.read's portrait: the photos folder, a recorded hash or a marked folder) is never
// attached. She reads it, and that read is marked, so a cloud model gets it only under the user's photo setting.
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ThreadImages } from "@lyrica/core";
import { fitImage, MAX_LOOK_FILES, sees } from "./look.ts";

export interface AttachTools {
  files: Pick<ThreadImages, "read">;
}

/** At most this many images go with one message; any more stay paths for her to read. */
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

export function createAttachExtension(o: AttachTools): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("input", async (event, ctx) => {
      if (!sees(ctx.model)) return { action: "continue" };
      const images = [...event.images ?? []];
      for (const path of attachedPaths(event.text)) {
        if (images.length >= MAX_ATTACHED) break;
        // One she can't read here (gone, too big, not an image) or that is a photo of the user stays a path: her
        // own read of it says why, or marks it.
        try {
          const read = await o.files.read(path);
          if (read.portrait) continue;
          images.push({ type: "image", ...await fitImage(read.input.bytes, read.input.type, path) });
        } catch { continue; }
      }
      return images.length === (event.images?.length ?? 0) ? { action: "continue" } : { action: "transform", text: event.text, images };
    });
  };
}
