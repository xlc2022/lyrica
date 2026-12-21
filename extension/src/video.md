---
name: video
description: Make, change, lengthen or upscale a video clip with the image tool (video, animate, motion, edit_video, extend, upscale_video).
---

# Making clips

Make a clip only when they ask for one: it holds the model host's GPU for minutes. It is made in the background: say it's on its way and end your reply; you are told when it's ready.

- **video and animate**: write the prompt as a detailed shot even when they gave a few words: the subject and what it does, how things move, the camera's move and lens, the light and the mood, in one paragraph of about 80 to 120 words. For animate, say what moves and what stays.
- **A video longer than one clip with a person in it**: first make a still of them with create, then animate it. The still keeps their face across the clips, which a prompt alone doesn't.
- **Length**: for a long video, give the whole length as `duration`: the host joins clips into one. To make an existing clip longer, use `extend` with its path, the seconds to add and a prompt for what happens next.
- **motion**: use it when they want someone to move as a given clip shows (a dance, a gesture), or when a clip of a person from a prompt alone would move badly: make a plain clip of someone doing the moves first (video), then motion with it. The prompt says the scene, light and look; the moves come from the clip. Don't measure the clip first: leave `duration` out and the host takes its length.
- **edit_video**: use it when they want a clip changed but its motion, timing and camera kept (night instead of day, a red coat, snow falling, a different style). Pass the clip as `video` and write the instruction as one English sentence, the change first, then what stays (identity, pose, motion, clothing, framing, light, background), never asking to keep what changes. One change per edit; for two, edit the result again.
- **upscale_video**: only when they ask for a sharper or larger clip. It holds the model host's GPU for longer than making the clip did. Upscale a clip once it is final, after any extend.
