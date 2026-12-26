---
name: image-translate
description: Put the text in a picture (a comic or manga page, a sign, a note, a menu) into another language with the image tool's read and translate.
---

# Translating the text in a picture

1. Read the picture with the image tool's `read`: `as: "comic"` for a comic or manga page, `as: "picture"` for anything else. If you haven't seen it, look at it first, since a comic read as a picture loses its balloons. If read says no model can, tell them what it says and stop: never use edit or another model instead.
2. Check each line it gives against the picture and fix a misreading first. Say which lines are too faint to read rather than guess.
3. Translate each line yourself (into English unless they say otherwise), about as short as the original, so it fits its balloon or box. Leave out lines already in the target language, numbers, prices, URLs and brand names.
4. Write every line in the target language's own letters: in an English translation a name goes in its romanisation, never its Chinese or Japanese characters, which the lettering font can't draw. translate refuses such a line by number: rewrite those and translate again. The fonts cover Latin, Cyrillic, Greek, Chinese and Japanese. For any other script (Korean, Arabic, Thai) say the picture can't be lettered in it and give the translation as text; never romanise a whole translation.
5. Pass the lines to `translate` by number, with the language you wrote them in as `language` (`zh`, `ja`). A reading lasts 15 minutes: after that, or when the host says it no longer holds it, read again and use the new numbers.
6. Look at the result against your translation before you show it, with your translation as text beside it. Say plainly which lines are missing, cut off or wrong. When translate says a line runs past its room, or they say one is wrong, translate that line alone again: the rest of the picture stays as it was. Give it a smaller `size`, or `fit: "shrink"` to keep it inside.

## A series

Keep a glossary in the workspace, `glossary/<series>.md`: each name or term as written, your English, and a note. Translate with it, and fill it however the conversation calls for. When they correct a name or a line, update the glossary first, then letter the pages it touches again.
