/**
 * The tooltips of a host model's serving settings. The host dashboard
 * (host/src/dashboard/dashboard.js, plain JS with no build) carries the same
 * strings; host/test/dashboard-tips.test.ts keeps the two the same.
 */
export const SERVING_TIPS = {
  ram: "Lets this model keep part of itself in system RAM, which is slower, for a longer context or a model too big for its GPUs. Unticked, it stays on its GPUs, and a context they can't hold isn't saved.",
  stretch: "RoPE scaling (YaRN): off while empty. It applies to every request, so publishers suggest it only for long contexts.",
  originalContext: "The context the model was trained for, which the stretch multiplies.",
  tableDisk: "Disk reads this model's per-layer embedding table from its file as needed, which is slow when other files crowd it out of memory.",
  tableGpu: "GPU loads it whole onto the model's first GPU, taking that room from its context and other models.",
  projector: "The vision projector the model loads with. By name is the one beside it whose name matches; a fine-tune may need one picked by hand. A wrong one fails when the model loads.",
  vision: "The vision projector: off saves its memory, and the model no longer sees images.",
  mtpFile: "Multi-token prediction with the model's MTP file: faster answers for a little more memory.",
  mtpBuiltIn: "Multi-token prediction with the model's own MTP layers: faster answers.",
  draftTokens: "Tokens MTP guesses ahead. Try 1 to 6.",
  loras: "Adapters loaded with this model. Each takes room on its first GPU and can slow it down.",
  chatLoras: "Strength for this chat. Empty follows the model's own; 0 turns it off.",
  memoryReset: "Back to the host's defaults",
} as const;
