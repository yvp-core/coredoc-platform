/**
 * Ends what a session left running. Its processes inherit its environment, whose `HOME` is the turn's
 * own directory: a daemon that detached has left the session's process group and belongs to PID 1, so
 * that variable is what still names it. A process that replaced its environment is not found.
 * Reads `/proc`, so it does nothing where there is none (macOS).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

function startedWith(home: string): number[] {
  const marker = `\0HOME=${home}\0`;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  return entries
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => {
      if (pid === 1 || pid === process.pid) return false;
      try {
        // Empty for a process that has exited and is not reaped yet.
        return `\0${readFileSync(`/proc/${pid}/environ`, 'latin1')}`.includes(marker);
      } catch {
        return false;
      }
    });
}

function signal(pids: number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // Gone since it was listed.
    }
  }
}

export async function endLeftoverProcesses(home: string, graceMs = 2_000): Promise<void> {
  signal(startedWith(home), 'SIGTERM');
  for (const until = Date.now() + graceMs; Date.now() < until && startedWith(home).length > 0; ) await delay(100);
  signal(startedWith(home), 'SIGKILL');
}
