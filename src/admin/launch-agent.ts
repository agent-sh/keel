import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeOwnFile } from "../core/ownfile.ts";
import { serviceArgv, type ServiceCommand } from "./unit.ts";

const label = "sh.agent.keel";
const throttle = 1;
const gcTimer = "1";

// Use the system plist reader for both XML and binary files and for quoting
// paths. All edits happen in memory before one atomic replacement on disk.
function plutil(input: Uint8Array | string, ...args: string[]): string {
  const r = Bun.spawnSync(["/usr/bin/plutil", ...args, "-o", "-", "--", "-"], {
    stdin: typeof input === "string" ? Buffer.from(input) : input, stdout: "pipe", stderr: "pipe",
  });
  if (!r.success) throw new Error(`launch agent plist: ${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
  return r.stdout.toString();
}

export function launchAgent(action: "install" | "update", options: ServiceCommand, home: string, print: boolean): void {
  const path = join(home, "Library", "LaunchAgents", `${label}.plist`);
  let text: string;
  if (action === "install") {
    text = plutil(JSON.stringify({
      Label: label,
      ProgramArguments: serviceArgv(options),
      WorkingDirectory: home,
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false },
      ThrottleInterval: throttle,
      ExitTimeOut: 660,
      EnvironmentVariables: {
        KEEL_SUPERVISED: "launchd", KEEL_DRAIN_MS: "600000", BUN_GC_TIMER_DISABLE: gcTimer,
        PATH: `${join(home, ".local/bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      },
    }), "-convert", "xml1");
  } else {
    if (!existsSync(path)) throw new Error(`no launch agent at ${path}: keel service install writes one`);
    const original = plutil(readFileSync(path), "-convert", "xml1");
    if (plutil(original, "-extract", "Label", "raw", "-expect", "string").trimEnd() !== label)
      throw new Error(`expected launch agent ${label} at ${path}`);
    text = plutil(original, "-replace", "ThrottleInterval", "-integer", String(throttle));
    // Add a missing dictionary and preserve every existing environment entry.
    // A malformed dictionary fails the nested replacement and stays on disk.
    try { plutil(original, "-extract", "EnvironmentVariables", "xml1"); } catch {
      text = plutil(text, "-replace", "EnvironmentVariables", "-dictionary");
    }
    text = plutil(text, "-replace", "EnvironmentVariables.BUN_GC_TIMER_DISABLE", "-string", gcTimer);
    if (!print && text === original) {
      console.log(`${path} is up to date with this build`);
      return;
    }
  }
  if (print) {
    process.stdout.write(text);
    return;
  }
  writeOwnFile(path, text, { mode: 0o600 });
  const bootstrap = `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/${label}.plist"`;
  console.log(action === "install" ? `wrote ${path}\nto use it: ${bootstrap}` :
    `updated ${path} (previous file: ${path}.prev)\nto reload a running agent: launchctl bootout "gui/$(id -u)/${label}" && ${bootstrap}`);
}
