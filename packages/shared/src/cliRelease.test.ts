// oxlint-disable effecttsgo/node-builtin-import -- the installer guard reads the repo's scripts directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  CLI_INSTALL_PS1_COMMAND,
  desktopDownloadPage,
  CLI_INSTALL_PS1_URL,
  CLI_INSTALL_SH_COMMAND,
  CLI_INSTALL_SH_URL,
  cliArchiveTarCommand,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
const FORBIDDEN_INSTALL_REFERENCES = [
  "raw.githubusercontent.com",
  "/main/",
  "pingdotgg",
  "t3.codes",
  "npx",
];

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("installs from the fork's release assets, never upstream, raw main, or npx", () => {
    expect(CLI_INSTALL_SH_URL).toBe(
      "https://github.com/River-jp/t3code/releases/latest/download/install.sh",
    );
    expect(CLI_INSTALL_PS1_URL).toBe(
      "https://github.com/River-jp/t3code/releases/latest/download/install.ps1",
    );
    expect(CLI_INSTALL_SH_COMMAND).toBe(
      "curl -fsSL https://github.com/River-jp/t3code/releases/latest/download/install.sh | sh",
    );
    expect(CLI_INSTALL_PS1_COMMAND).toBe(
      "irm https://github.com/River-jp/t3code/releases/latest/download/install.ps1 | iex",
    );
    for (const value of [
      CLI_INSTALL_SH_URL,
      CLI_INSTALL_PS1_URL,
      CLI_INSTALL_SH_COMMAND,
      CLI_INSTALL_PS1_COMMAND,
      desktopDownloadPage("latest"),
      desktopDownloadPage("nightly"),
    ]) {
      expect(value).toContain("https://github.com/River-jp/t3code/releases");
      for (const forbidden of FORBIDDEN_INSTALL_REFERENCES) {
        expect(value).not.toContain(forbidden);
      }
    }
  });

  it.each(["install.sh", "install.ps1"])(
    "%s targets this fork and not the upstream installer",
    (name) => {
      const script = NodeFS.readFileSync(NodePath.join(repoRoot, "scripts", name), "utf8");
      expect(script).toContain("River-jp/t3code");
      expect(script).not.toContain("pingdotgg/t3code");
      expect(script).not.toContain("t3.codes/install");
      expect(script).not.toContain("t3.codes/download");
      expect(script).toContain(
        `https://github.com/River-jp/t3code/releases/latest/download/${name}`,
      );
    },
  );
});
