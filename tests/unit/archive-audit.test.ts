import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain ESM packaging module
import { archiveListingCommand, listArchiveEntries, listTarModes } from "../../packaging/archive-audit.mjs";

describe("archive audit commands", () => {
  it("passes only the relative asset name to tar with the download directory as cwd", () => {
    const cwd = join(tmpdir(), "supply-chain-assets");
    const asset = join(cwd, "search-hub-v0.1.18-linux-x64.tar.gz");
    const exec = vi.fn(() => "bin/search-hub\n");

    expect(listArchiveEntries(asset, { cwd, exec })).toBe("bin/search-hub\n");
    expect(exec).toHaveBeenCalledWith("tar", ["-tzf", basename(asset)], { cwd, encoding: "utf8" });
  });

  it("uses the same relative-path contract for zip listings and verbose tar modes", () => {
    const cwd = join(tmpdir(), "supply-chain-assets");
    const zip = join(cwd, "shub-v0.1.18-windows-x64.zip");
    const tar = join(cwd, "shub-v0.1.18-linux-x64.tar.gz");
    const exec = vi.fn(() => "-rwxr-xr-x ./shub\n");

    expect(archiveListingCommand(zip)).toEqual({ command: "unzip", args: ["-Z1", basename(zip)] });
    expect(listTarModes(tar, { cwd, exec })).toBe("-rwxr-xr-x ./shub\n");
    expect(exec).toHaveBeenCalledWith("tar", ["-tvzf", basename(tar)], { cwd, encoding: "utf8" });
  });
});
