export const RUNTIME_LABELS = {
  claude: "Claude",
  codex: "Codex",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  dsh: "DeepSeek Harness",
  script: "测试脚本",
};

export const RUNTIME_OPTIONS = [
  { id: "claude", label: "Claude（真实）" },
  { id: "codex", label: "Codex（真实）" },
  { id: "hermes", label: "Hermes（真实）" },
  { id: "openclaw", label: "OpenClaw（真实）" },
  { id: "dsh", label: "DeepSeek Harness（真实）" },
  { id: "script", label: "测试脚本（不花钱）" },
];

export function runtimeLabel(runtime) {
  return RUNTIME_LABELS[runtime] ?? runtime ?? "未知";
}
