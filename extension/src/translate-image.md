---
name: translate-image
description: Translate the text in a picture (comics, notes, signs, screenshots; Chinese, Japanese, Korean and more) into another language in place, keeping its layout.
---

# Translating the text in a picture

The work is split so every step can be checked: a translation pipeline on a model host (Headless Koharu) reads the text and letters it back in, you do the translating in between, and you look at the result. Everything runs on the operator's machines.

## 1. Read it

Call `image` with `action: "read"` and the picture as `image`. It answers the picture's lines in reading order, numbered, each with its text and whether it is vertical or a sound effect. Never use `edit` for this, and don't set `model` unless they name one: the Image translation list picks the pipeline.

The reader can misread. Look at the picture yourself (with `look` if your model can't see) and correct a line from what you see before you translate it; if a line is too faint or messy to read for sure, say which, rather than guessing.

If the tool says no model can translate, tell the person what it says (the list to set: a translation pipeline on Image translation, in Models, Tasks) and stop. Don't try an edit model instead.

## 2. Translate it

Translate each line yourself into the language they asked for (English when they didn't say). Keep names as this conversation and your memory have them: a series' characters, places and terms the person has used or told you. Keep each line about as short as the original allows: the lettering fits the new text into the old text's balloon or box. Lines already in the target language, numbers, prices, URLs and brand names stay as they are: leave them out.

## 3. Letter it

Call `image` with `action: "translate"`, the same `image`, and `lines` by number: `[{ "line": 1, "to": "First line" }, …]`. The host letters them level, whatever the original's direction, and leaves lines you left out untouched. It keeps a reading for 15 minutes; after that, or if it says it no longer holds it, read the picture again and use the new numbers.

## 4. Check it

Look at the result against your translation. Show the person the picture with your translation as text beside it. If a line is missing, still in the original script, cut off or overflowing its balloon, or something outside the text changed, say exactly which, plainly and first. Never hand over a result you haven't looked at as if it were right.
