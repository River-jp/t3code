// oxlint-disable effecttsgo/node-builtin-import -- Synchronous SHA-256 digest and import.meta.url path resolution for sibling dev checkout.
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import type { T3FlowDaemonUnavailableReason } from "@t3tools/contracts/t3Flow";
import { applyChildCliZeroTelemetryEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

const MIN_NODE_VERSION = [24, 14, 0] as const;
const JS_ENTRYPOINT_RE = /\.(?:mjs|cjs|js)$/i;
const WINDOWS_BATCH_SHIM_RE = /\.(?:cmd|bat)$/i;

export interface T3FlowCliOverrides {
  readonly cliPath?: string | undefined;
  readonly allowDevSiblingCheckout?: boolean | undefined;
  readonly nodeVersion?: string | undefined;
  readonly wtBase?: string | undefined;
  readonly bundledResourcesDir?: string | undefined;
  readonly moduleUrl?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: NodeJS.Architecture | undefined;
  readonly isElectron?: boolean | undefined;
}

export type T3FlowCliResolution =
  | {
      readonly ok: true;
      readonly source: "explicit" | "bundled" | "dev-sibling";
      readonly cliPath: string;
      readonly command: string;
      readonly argsPrefix: readonly string[];
      readonly needsElectronRunAsNode: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: Extract<T3FlowDaemonUnavailableReason, "cli_not_found" | "node_version">;
    };

export function resolveBundledT3FlowResourcesDir(moduleUrl: string): string | undefined {
  let filePath: string;
  try {
    filePath = NodeURL.fileURLToPath(moduleUrl);
  } catch {
    return undefined;
  }
  const match = /^(.*)[\\/](?:app|server)\.asar[\\/]apps[\\/]server[\\/]dist[\\/].+$/i.exec(
    filePath,
  );
  return match?.[1] || undefined;
}

function isSupportedNodeVersion(version: string): boolean {
  const clean = version.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const parts = clean.split(".");
  if (parts.length < 3) return false;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return false;
  }
  const [minMajor, minMinor, minPatch] = MIN_NODE_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

const isExistingFile = Effect.fn("T3FlowCliResolver.isExistingFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(filePath).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

const findDevSiblingCliPath = Effect.fn("T3FlowCliResolver.findDevSiblingCliPath")(function* () {
  const path = yield* Path.Path;
  let current = path.dirname(NodeURL.fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const workspaceMarker = path.join(current, "pnpm-workspace.yaml");
    if (yield* isExistingFile(workspaceMarker)) {
      const siblingCli = path.join(path.dirname(current), "t3-flow", "dist", "cli.js");
      if (yield* isExistingFile(siblingCli)) {
        return siblingCli;
      }
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
});

export const resolveT3FlowCli = Effect.fn("T3FlowCliResolver.resolve")(function* (
  overrides?: T3FlowCliOverrides,
) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const nodeVersion = overrides?.nodeVersion ?? process.versions.node;
  if (!isSupportedNodeVersion(nodeVersion)) {
    return { ok: false, reason: "node_version" } satisfies T3FlowCliResolution;
  }

  let resolvedCliPath: string | undefined;
  let resolvedSource: "explicit" | "bundled" | "dev-sibling" | undefined;
  // Only non-empty trimmed explicit overrides take precedence; an empty override (`""`) intentionally masks env.T3_FLOW_CLI_PATH and falls through.
  const explicit = (overrides?.cliPath ?? env.T3_FLOW_CLI_PATH)?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    if (
      WINDOWS_BATCH_SHIM_RE.test(explicit) ||
      !path.isAbsolute(explicit) ||
      !(yield* isExistingFile(explicit))
    ) {
      return { ok: false, reason: "cli_not_found" } satisfies T3FlowCliResolution;
    }
    resolvedCliPath = explicit;
    resolvedSource = "explicit";
  } else {
    const platform = overrides?.platform ?? (yield* HostProcess.Platform);
    const arch = overrides?.arch ?? (yield* HostProcess.Architecture);
    const isElectron = overrides?.isElectron ?? process.versions.electron !== undefined;
    if (platform === "win32" && arch === "x64" && isElectron) {
      const resourcesDir =
        overrides?.bundledResourcesDir ??
        resolveBundledT3FlowResourcesDir(overrides?.moduleUrl ?? import.meta.url);
      if (resourcesDir !== undefined && path.isAbsolute(resourcesDir)) {
        const candidateCli = path.join(resourcesDir, "t3-flow", "t3-flow.mjs");
        const candidateJobrun = path.join(
          resourcesDir,
          "t3-flow",
          "native",
          "win32-x64",
          "t3-jobrun.exe",
        );
        const [hasCli, hasJobrun] = yield* Effect.all([
          isExistingFile(candidateCli),
          isExistingFile(candidateJobrun),
        ]);
        if (hasCli && hasJobrun) {
          resolvedCliPath = candidateCli;
          resolvedSource = "bundled";
        }
      }
    }

    if (
      resolvedCliPath === undefined &&
      (serverConfig.devUrl !== undefined || overrides?.allowDevSiblingCheckout === true)
    ) {
      const siblingCliPath = yield* findDevSiblingCliPath();
      if (siblingCliPath !== undefined) {
        resolvedCliPath = siblingCliPath;
        resolvedSource = "dev-sibling";
      }
    }
  }

  if (resolvedCliPath === undefined || resolvedSource === undefined) {
    return { ok: false, reason: "cli_not_found" } satisfies T3FlowCliResolution;
  }

  const isJsEntry = JS_ENTRYPOINT_RE.test(resolvedCliPath);
  return {
    ok: true,
    source: resolvedSource,
    cliPath: resolvedCliPath,
    command: isJsEntry ? process.execPath : resolvedCliPath,
    argsPrefix: isJsEntry ? [resolvedCliPath] : [],
    needsElectronRunAsNode: isJsEntry,
  } satisfies T3FlowCliResolution;
});

export function buildT3FlowChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  needsElectronRunAsNode: boolean,
): NodeJS.ProcessEnv {
  const isWindows = platform === "win32";
  const next = applyChildCliZeroTelemetryEnvironment(baseEnv, isWindows);
  if (needsElectronRunAsNode) {
    if (isWindows) {
      for (const key of Object.keys(next)) {
        if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete next[key];
      }
    }
    next.ELECTRON_RUN_AS_NODE = "1";
  }
  return next;
}

export const resolveT3FlowDaemonPaths = Effect.fn("T3FlowCliResolver.resolvePaths")(function* (
  overrides?: Pick<T3FlowCliOverrides, "wtBase">,
) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const homeDir = path.join(serverConfig.stateDir, "t3-flow");
  const explicitWtBase = (overrides?.wtBase ?? env.T3_FLOW_WT_BASE)?.trim();
  if (explicitWtBase !== undefined && explicitWtBase.length > 0) {
    return { homeDir, wtBase: explicitWtBase };
  }
  const stateHash = NodeCrypto.createHash("sha256")
    .update(serverConfig.stateDir, "utf8")
    .digest("hex")
    .slice(0, 8);
  return {
    homeDir,
    wtBase: path.join(homeDirectory, ".t3-wt", stateHash),
  };
});
