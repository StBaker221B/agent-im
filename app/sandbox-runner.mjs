/**
 * Build a locked-down `docker run` argv for one agent turn.
 * The container gets the workspace as the only writable bind mount, no
 * network, no host env inheritance, and bounded CPU/memory/PIDs.
 */
export function buildDockerArgs({
  image,
  workspace,
  command,
  args = [],
  env = {},
  cpus = 2,
  memoryMb = 2048,
  pids = 256,
} = {}) {
  if (!image) throw new Error("image is required");
  if (!workspace) throw new Error("workspace is required");
  if (!command) throw new Error("command is required");
  const argv = [
    "run",
    "--rm",
    "-i",
    "--network=none",
    `--cpus=${Math.max(1, Number(cpus) || 2)}`,
    `--memory=${Math.max(256, Number(memoryMb) || 2048)}m`,
    `--pids-limit=${Math.max(32, Number(pids) || 256)}`,
    "--read-only",
    "--security-opt=no-new-privileges",
    "-v",
    `${workspace}:/workspace`,
    "-w",
    "/workspace",
  ];
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`bad env key: ${key}`);
    argv.push("-e", `${key}=${value ?? ""}`);
  }
  argv.push(image, command, ...args.map(String));
  return argv;
}
