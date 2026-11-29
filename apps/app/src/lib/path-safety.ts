import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export function assertPathInside(
  root: string,
  target: string,
  label: string,
  rawValue: string,
): void {
  if (!isPathInside(root, target)) {
    throw new Error(
      `${label} "${rawValue}" resolves outside the repository; it must be a path inside the repo`,
    );
  }
  if (existsSync(target)) {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    if (!isPathInside(realRoot, realTarget)) {
      throw new Error(
        `${label} "${rawValue}" resolves outside the repository (via symlink)`,
      );
    }
  }
}
