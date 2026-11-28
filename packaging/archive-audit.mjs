import { execFileSync } from "node:child_process";
import { basename } from "node:path";

/** Keep archive paths relative so Windows tar does not treat `C:` as a remote host. */
export function archiveListingCommand(asset) {
  const file = basename(asset);
  return asset.endsWith(".zip")
    ? { command: "unzip", args: ["-Z1", file] }
    : { command: "tar", args: ["-tzf", file] };
}

export function listArchiveEntries(asset, { cwd, exec = execFileSync } = {}) {
  const { command, args } = archiveListingCommand(asset);
  return exec(command, args, { cwd, encoding: "utf8" });
}

export function listTarModes(asset, { cwd, exec = execFileSync } = {}) {
  return exec("tar", ["-tvzf", basename(asset)], { cwd, encoding: "utf8" });
}
