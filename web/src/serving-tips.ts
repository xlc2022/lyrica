import HOST_TIPS from "../../host/src/dashboard/serving-tips.json";
import SHARED_UI from "./shared.json";

/**
 * The tooltips of a host model's serving settings. The host dashboard shows the same ones: they live in
 * host/src/dashboard/serving-tips.json, which ships with the host and which the web builds in.
 */
export const SERVING_TIPS = {
  ...HOST_TIPS,
  chatLoras: SHARED_UI.loras.tip,
};
