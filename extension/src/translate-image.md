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

Call `image` with `action: "edit"`, the picture as `image`, `model: "Qwen-Image 2.1 Translate"`, and as `instruction` exactly this form, with at most 8 pairs, longest first:

```
Replace the text exactly as follows, keeping each line's font style, colour, size and position: "原文一" -> "First line"; "原文二" -> "Second line"
```

The host puts the model's `<translate>` tag in front for you. With more than 8 lines, edit again from the last result with the next 8, until every line is done. The model works at about a megapixel: for a full page of small writing, offer to do it a part at a time from crops, since small text comes out unreadable otherwise.

If no host has that model, the tool says so: tell the person it needs the **Qwen-Image 2.1 Translate** model on a model host (Download image model), and stop. Don't use another image model for this; they redraw text badly and change the rest of the picture.

## 4. Check it

Look at the result and read every line back against your translation. Show the person the picture with your translation as text beside it. If any line came out misspelled, missing, still in the original script, or something outside the text changed (a face, a hand, the background), say exactly which, plainly and first, and offer to try again with another seed. Never hand over a result you haven't read back as if it were right.
