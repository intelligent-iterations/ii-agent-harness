export interface LaunchdJobSpec {
  label: string;
  workingDirectory: string;
  command: string[];
  stdoutPath: string;
  stderrPath: string;
  startInterval?: number;
  startCalendarInterval?: {
    Hour: number;
    Minute: number;
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderStringArray(values: string[]): string {
  return values.map((value) => `    <string>${xmlEscape(value)}</string>`).join("\n");
}

export function renderLaunchdPlist(spec: LaunchdJobSpec): string {
  const schedule = spec.startInterval
    ? `  <key>StartInterval</key>\n  <integer>${spec.startInterval}</integer>`
    : spec.startCalendarInterval
      ? [
          "  <key>StartCalendarInterval</key>",
          "  <dict>",
          `    <key>Hour</key>\n    <integer>${spec.startCalendarInterval.Hour}</integer>`,
          `    <key>Minute</key>\n    <integer>${spec.startCalendarInterval.Minute}</integer>`,
          "  </dict>"
        ].join("\n")
      : "";

  return [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
    "<plist version=\"1.0\">",
    "<dict>",
    `  <key>Label</key>\n  <string>${xmlEscape(spec.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    renderStringArray(spec.command),
    "  </array>",
    `  <key>WorkingDirectory</key>\n  <string>${xmlEscape(spec.workingDirectory)}</string>`,
    "  <key>RunAtLoad</key>\n  <true/>",
    schedule,
    `  <key>StandardOutPath</key>\n  <string>${xmlEscape(spec.stdoutPath)}</string>`,
    `  <key>StandardErrorPath</key>\n  <string>${xmlEscape(spec.stderrPath)}</string>`,
    "</dict>",
    "</plist>"
  ]
    .filter(Boolean)
    .join("\n");
}

export function createSupervisorLaunchdSpec(rootDir: string): LaunchdJobSpec {
  return {
    label: "com.tmux-slack-hero.supervisor",
    workingDirectory: rootDir,
    command: ["npm", "run", "supervisor"],
    stdoutPath: `${rootDir}/tmux-slack-hero/logs/supervisor.stdout.log`,
    stderrPath: `${rootDir}/tmux-slack-hero/logs/supervisor.stderr.log`,
    startInterval: 60
  };
}
