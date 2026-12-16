import { isAbsolute, relative, resolve } from "node:path";

/** File-writing tools whose target can be checked against the agent cwd. */
export function toolFilePath(tool, input = null) {
  if (!["Write", "Edit", "NotebookEdit"].includes(tool)) return null;
  const value = input?.file_path ?? input?.path ?? null;
  return value ? String(value) : null;
}

/** Read-tools that can be restricted to the workspace when opted in. */
export function readToolPath(tool, input = null) {
  if (!["Read", "Glob", "Grep"].includes(tool)) return null;
  const value = input?.file_path ?? input?.path ?? null;
  return value ? String(value) : null;
}

/**
 * True/false when both paths are known; null when the check is not applicable.
 * A path equal to the workspace is allowed; `..` escapes are rejected.
 */
export function isInsideWorkspace(cwd, target) {
  if (!cwd || !target) return null;
  const root = resolve(String(cwd));
  const full = resolve(root, String(target));
  const rel = relative(root, full);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${"/"}`) && !rel.startsWith(`..${"\\"}`) && !isAbsolute(rel))
  );
}
