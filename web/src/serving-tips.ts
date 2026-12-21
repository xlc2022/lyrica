import HOST_TIPS from "../../host/src/dashboard/serving-tips.json";

/**
 * The tooltips of a host model's serving settings. The host dashboard shows the same ones: they live in
 * host/src/dashboard/serving-tips.json, which ships with the host and which the web builds in.
 */
export const SERVING_TIPS = {
  ...HOST_TIPS,
  chatLoras: "Strength for this chat. Empty follows the model's own; 0 turns it off.",
};
