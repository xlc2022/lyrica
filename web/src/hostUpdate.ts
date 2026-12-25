// What a model host's updater is doing (host/API.md, "POST /host/v1/update").
import type { HostStatus } from "./api.ts";

/** The host's updater is at work: on a release, its models folders or its engines. */
export const hostUpdating = (s: HostStatus) => !!s.update && ["requested", "fetching", "downloading", "draining", "building", "rolling-back"].includes(s.update.state);
/** It is getting new engines' images, and the host keeps serving. */
export const fetchingEngines = (s: HostStatus) => !!s.update?.engines && ["requested", "fetching", "downloading"].includes(s.update.state);
