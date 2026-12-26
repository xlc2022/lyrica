// Memory and sleep: who wrote a memory, and what a night of sleep did.

export type Origin = "lyrica" | "sleep" | "user";

export type SleepMode = "scheduled" | "manual";
export type SleepPhase = "tidy" | "dream" | "wake";
/** `undone`: a person took the night back (`undoSleepRun`), so it counts as a skip. */
export type SkipReason = "no-key" | "no-model" | "endpoint-down" | "no-activity" | "plan-limit" | "undone";
