// oxlint-disable effecttsgo/node-builtin-import -- the guard reads source files directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repoRoot = NodePath.resolve(here, "../../../..");

const telemetrySources = NodeFS.readdirSync(here)
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => NodePath.join(here, name));

const guardedFiles = [
  ...telemetrySources,
  NodePath.join(repoRoot, "packages/shared/src/relayTracing.ts"),
  NodePath.join(repoRoot, "packages/shared/src/otelEnvironment.ts"),
  NodePath.join(repoRoot, "apps/web/src/cloud/publicConfig.ts"),
  NodePath.join(repoRoot, "packages/client-runtime/src/authorization/remote.ts"),
  NodePath.join(repoRoot, "apps/web/src/connection/platform.ts"),
  NodePath.join(repoRoot, "apps/mobile/src/connection/platform.ts"),
  NodePath.join(repoRoot, "apps/mobile-nitro/src/connection/platform.ts"),
  NodePath.join(repoRoot, "apps/mobile/app.config.ts"),
  NodePath.join(repoRoot, "apps/mobile/src/features/observability/observe.ts"),
  NodePath.join(repoRoot, "apps/mobile/src/features/observability/tracing.ts"),
  NodePath.join(repoRoot, "apps/mobile/src/features/cloud/publicConfig.ts"),
  NodePath.join(repoRoot, "apps/server/src/cloud/relayTracing.ts"),
  NodePath.join(repoRoot, "apps/server/src/cloud/publicConfig.ts"),
  NodePath.join(repoRoot, "apps/desktop/src/ipc/methods/window.ts"),
  NodePath.join(repoRoot, "apps/web/src/lib/runtime.ts"),
];

const forbiddenPatterns: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["ingest.t3.codes", /ingest\.t3\.codes/u],
  ["phc_", /phc_/u],
  ["posthog", /posthog/iu],
  ["api.axiom.co", /api\.axiom\.co/u],
  ["X-Axiom-Dataset", /X-Axiom-Dataset/u],
  ["auth.json", /auth\.json/u],
  [".codex", /\.codex/u],
  [".claude.json", /\.claude\.json/u],
  ["CLOUD_LINKED_USER_ID", /CLOUD_LINKED_USER_ID/u],
  ["anonymousIdPath", /anonymousIdPath/u],
  ["t3code:analytics-device-id", /t3code:analytics-device-id/u],
  ["v1/mobile/observe", /v1\/mobile\/observe/u],
];

const analyticsCoreFiles = ["AnalyticsService.ts", "Identify.ts"].map((name) =>
  NodePath.join(here, name),
);
const forbiddenInAnalyticsCore = ["HttpClient", "FileSystem", "ServerSecretStore"];

describe("zero-telemetry source guard", () => {
  it("finds every guarded file", () => {
    expect(telemetrySources.length).toBeGreaterThan(0);
    expect(guardedFiles.filter((file) => !NodeFS.existsSync(file))).toEqual([]);
  });

  it.each(guardedFiles)("%s has no telemetry egress or identity strings", (file) => {
    const source = NodeFS.readFileSync(file, "utf8");
    const found = forbiddenPatterns.filter(([, pattern]) => pattern.test(source));
    expect(found.map(([label]) => label)).toEqual([]);
  });

  it.each(analyticsCoreFiles)("%s does not touch the network, filesystem or secrets", (file) => {
    const source = NodeFS.readFileSync(file, "utf8");
    expect(forbiddenInAnalyticsCore.filter((token) => source.includes(token))).toEqual([]);
  });
});
