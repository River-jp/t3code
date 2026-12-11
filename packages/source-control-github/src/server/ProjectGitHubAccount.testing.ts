import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectGitHubAccountResolver } from "./ProjectGitHubAccount.ts";

export const layerFixed = (account: string | null = null) =>
  Layer.succeed(
    ProjectGitHubAccountResolver,
    ProjectGitHubAccountResolver.of({
      resolve: Effect.fn("ProjectGitHubAccountResolver.resolve")(() => Effect.succeed(account)),
      invalidateAll: Effect.void,
    }),
  );
