---
name: translate-image
description: Translate the text in a picture (notes, signs, screenshots, comics; Chinese, Japanese, Korean and more) into another language in place, keeping its layout.
---

# Translating the text in a picture

The work is split so every step can be checked: you read the text, you translate it, the image model only redraws it, and you read the result back. Everything runs on this machine.

## 1. Read it

Look at the picture (with `look` if your model can't see) and write down every piece of text, one line per line of text as it sits in the picture, in the original script, exactly as written. Leave numbers, prices, dates in numerals, URLs, emails and brand names as they are. If a line is too faint or messy to read for sure, mark it, and tell the person which one rather than guessing.

## 2. Translate it

Translate each line yourself into the language they asked for (English when they didn't say). Keep each one about as short as the original allows: the model fits the new text where the old text was.

## 3. Redraw it

Call `image` with `action: "translate"`, the picture as `image`, and every line as `lines`: `[{ "from": "原文一", "to": "First line" }, …]`. Never use `edit` for this, and don't set `model` unless they name one: the Image translation list picks the model, a host's edit model, which only redraws the lines you give it. With more than 8 lines the tool runs several passes, each from the last result. For a full page of small writing, offer to do it a part at a time from crops, since small text comes out unreadable otherwise.

**Text that isn't horizontal.** The model writes English well only in level lines: given a vertical column it writes the English sideways, badly. So turn the text level first and turn the result back, with Pillow in the sandbox, working on copies in `images/` and never on their original:

- Vertical columns (Chinese or Japanese written top to bottom, read right to left): `rotate(90, expand=True)` turns the picture or crop a quarter left, so the first column becomes the top line and each column reads left to right. Translate that, then `rotate(-90, expand=True)` turns the result back: the English runs down where each column was. Quarter turns lose no pixels.
- Text at a slant (a sign, a label on a box): turn the crop by the angle that makes its lines level (`rotate(angle, expand=True, resample=Image.BICUBIC)`), translate, and turn the result back by the same angle.
- A picture with both level and vertical text: translate the level lines first, then each vertical block from a crop of the result, so the rest of the picture is edited once.

**Masks, so a crop goes back pixel perfect.** Whenever you work on a crop or a turned picture, pass a `mask` the same size as it: black everywhere, white over the text and the room its translation needs, and the white kept at least 64 pixels from every edge (the host grows a mask by 24 pixels and blends 31 more). Crop with enough margin to allow it. With a mask the model changes only that part and every other pixel comes back as it went in, so the crop's edges match the picture it came from. Paste it back with the turned-back mask, grown by 64 pixels, as the paste mask (`Image.composite`), so only translated pixels replace the original, even where a slanted turn resampled the rest. Check the paste: outside the grown mask the result must equal the original pixel for pixel (`ImageChops.difference(...).getbbox()` on that part is None).

Give `lines` in the order they read in the turned picture. Show the person the picture turned back and pasted in, never the turned crop, unless they ask for it.

If the tool says no model can translate, tell the person what it says (the list to set) and stop. Don't try another model or an edit instead.

## 4. Check it

Look at the result and read every line back against your translation. Show the person the picture with your translation as text beside it. If any line came out misspelled, missing, still in the original script, or something outside the text changed (a face, a hand, the background), say exactly which, plainly and first, and offer to try again with another seed. Never hand over a result you haven't read back as if it were right.
