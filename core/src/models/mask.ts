import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { imageSize } from "./image-size.ts";
import type { ImageInput } from "./images.ts";

// An edit's mask as OpenAI reads it. The agent's masks are white where the image may change, as model hosts take
// them; OpenAI's /images/edits changes the fully transparent part, and takes a PNG of the image's own size
// (openai-python, image_edit_params.py). Decoding a photo takes up to half a second, so it runs on a worker thread,
// in memory only. Plain JavaScript evaluated in the worker, as remove-tree.ts, so it needs no loader for TypeScript.

const SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { PhotonImage, SamplingFilter, resize } = require(workerData.photon);
const image = PhotonImage.new_from_byteslice(workerData.image);
const width = image.get_width(), height = image.get_height();
image.free();
const given = PhotonImage.new_from_byteslice(workerData.mask);
const same = given.get_width() === width && given.get_height() === height;
const px = (same ? given : resize(given, width, height, SamplingFilter.Nearest)).get_raw_pixels();
for (let i = 0; i < px.length; i += 4) {
  const white = (px[i] + px[i + 1] + px[i + 2]) / 3 >= 128;
  px[i] = px[i + 1] = px[i + 2] = 0;
  px[i + 3] = white ? 0 : 255;
}
parentPort.postMessage(new PhotonImage(px, width, height).get_bytes());
`;

/** The largest picture decoded here, read from its header first: a decoded one takes about 20 bytes a pixel. */
const MAX_PIXELS = 50_000_000;

/** `mask`, white where `image` may change, as a PNG of the image's size that is transparent there and opaque elsewhere. */
export async function transparentMask(image: ImageInput, mask: ImageInput, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  for (const picture of [image, mask]) {
    const size = imageSize(picture.bytes);
    if (!size) throw new Error("the image or its mask couldn't be read");
    if (size.width * size.height > MAX_PIXELS) throw new Error(`a masked edit takes pictures of at most ${MAX_PIXELS / 1_000_000} megapixels`);
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(SOURCE, { eval: true, workerData: { photon: fileURLToPath(import.meta.resolve("@silvia-odwyer/photon-node")), image: image.bytes, mask: mask.bytes } });
    const stop = () => { void worker.terminate(); reject(signal!.reason as Error); };
    signal?.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", () => reject(new Error("the image or its mask couldn't be read")));
    worker.once("exit", () => { signal?.removeEventListener("abort", stop); reject(new Error("the image or its mask couldn't be read")); });
  });
}
