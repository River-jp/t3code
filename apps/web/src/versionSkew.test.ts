import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);
import { manualServerUpdateCommand, resolveVersionMismatch } from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same T3 Code version.";

describe("versionSkew", () => {
  it.each([
    undefined,
    { kind: "npm-global", prefix: "/opt/node" },
    { kind: "pnpm-dlx" },
    { kind: "bunx" },
    { kind: "npx" },
  ] as const)("updates a %j install through the fork release installer only", (installation) => {
    const posix = manualServerUpdateCommand("0.0.45", installation);
    const windows = manualServerUpdateCommand("0.0.45", installation, "win32");
    expect(posix).toBe(
      "curl -fsSL https://github.com/River-jp/t3code/releases/latest/download/install.sh | T3CODE_VERSION='0.0.45' sh",
    );
    expect(windows).toBe(
      "try { $env:T3CODE_VERSION='0.0.45'; irm https://github.com/River-jp/t3code/releases/latest/download/install.ps1 | iex } finally { Remove-Item Env:T3CODE_VERSION -ErrorAction SilentlyContinue }",
    );
    for (const command of [posix, windows]) {
      expect(command).not.toMatch(
        /npx|pnpm dlx|bunx|npm install|t3\.codes|raw\.githubusercontent\.com/u,
      );
    }
  });

  it("quotes a hostile target version for each shell", () => {
    expect(manualServerUpdateCommand("1'; id; '")).toContain("T3CODE_VERSION='1'\\''; id; '\\'''");
    expect(manualServerUpdateCommand("1'; id; '", undefined, "win32")).toContain(
      "$env:T3CODE_VERSION='1''; id; '''; irm",
    );
  });

  it("updates a launcher install through the launcher and safely quotes its paths", () => {
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "t3",
        baseDir: "/home/u/.t3",
      }),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "/opt/maria's bin/t3",
        baseDir: "/data/t3 home",
      }),
    ).toBe("'/opt/maria'\\''s bin/t3' update --base-dir '/data/t3 home' 0.0.45");
  });
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it.each(["0.0.34-nightly.20260823.1124"])(
    "warns when nightly server %s is behind a nightly client on the same release",
    (serverVersion) => {
      branding.APP_VERSION = "0.0.34-nightly.20260824.1125";

      expect(resolveVersionMismatch(serverVersion)).toEqual({
        clientVersion: "0.0.34-nightly.20260824.1125",
        serverVersion,
        hint: MISMATCH_HINT,
      });
    },
  );
});
