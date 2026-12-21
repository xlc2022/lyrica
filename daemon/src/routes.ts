// Every API route (daemon/src/api.ts lists them beside their types). The routes live in
// daemon/src/routes/, one module per area; this file puts them together in the order they
// are matched. Locked, only /api/state, /api/unlock and /api/setup answer; setting up, only
// state and setup (lyricad.ts enforces it).

import type { Route } from "./http.ts";
import type { Lyricad } from "./lyricad.ts";
import { routeContext } from "./routes/context.ts";
import { pictureRoutes, roleRoutes, groupRoutes, shareRoutes, threadRoutes } from "./routes/threads.ts";
import { skillRoutes } from "./routes/skills.ts";
import { artifactRoutes } from "./routes/artifacts.ts";
import { stateRoutes, userRoutes } from "./routes/auth.ts";
import { endpointRoutes, planRoutes, openRouterRoutes, libraryRoutes, codexRoutes } from "./routes/models.ts";
import { workspaceRoutes, gitRoutes, mcpRoutes, fileRoutes, changeRoutes } from "./routes/workspace.ts";
import { transferRoutes } from "./routes/transfer.ts";
import { conversationRoutes } from "./routes/conversation.ts";
import { speechRoutes } from "./routes/speech.ts";
import { sleepRoutes } from "./routes/sleep.ts";
import { memoryRoutes } from "./routes/memory.ts";
import { adminRoutes } from "./routes/admin.ts";

export { display } from "./routes/shared.ts";

export function apiRoutes(d: Lyricad): Route[] {
  const c = routeContext(d);
  return [
    ...pictureRoutes(c),
    ...skillRoutes(d, c.u),
    ...artifactRoutes(d, c.u),
    ...stateRoutes(c),
    ...userRoutes(c),
    ...endpointRoutes(c),
    ...planRoutes(c),
    ...openRouterRoutes(c),
    ...libraryRoutes(c),
    ...roleRoutes(c),
    ...workspaceRoutes(c),
    ...codexRoutes(c),
    ...gitRoutes(c),
    ...mcpRoutes(c),
    ...groupRoutes(c),
    ...shareRoutes(c),
    ...transferRoutes(c),
    ...threadRoutes(c),
    ...conversationRoutes(c),
    ...fileRoutes(c),
    ...changeRoutes(c),
    ...speechRoutes(c),
    ...sleepRoutes(c),
    ...memoryRoutes(c),
    ...adminRoutes(c),
  ];
}
