import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { endLeftoverProcesses } from './leftover-processes.js';

/** Started by a shell that exits at once, as a daemon is: no parent of ours, and not a child we could wait for. */
function daemon(home: string): number {
  return Number(
    execFileSync('/bin/sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], {
      env: { PATH: process.env.PATH, HOME: home },
      encoding: 'utf8',
    }),
  );
}

/** A killed process stays listed until its parent collects it. */
function running(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

// The cleanup reads /proc and does nothing where there is none.
describe.skipIf(process.platform !== 'linux')('what a session left running', () => {
  it('is ended, also when it ignores the request to stop, and nothing started elsewhere is', async () => {
    const home = '/scratch/turns/turn-1/home';
    const left = daemon(home);
    const other = daemon(`${home}-of-another-turn`);
    const deaf = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log(); setInterval(() => {}, 1000)"],
      {
        env: { HOME: home },
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    try {
      await once(deaf.stdout, 'data');
      expect([left, deaf.pid!, other].map(running)).toEqual([true, true, true]);

      await endLeftoverProcesses(home, 300);
      if (deaf.exitCode === null && deaf.signalCode === null) await once(deaf, 'exit');

      expect([left, deaf.pid!, other].map(running)).toEqual([false, false, true]);
      expect(deaf.signalCode).toBe('SIGKILL');
    } finally {
      for (const pid of [left, deaf.pid!, other]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already ended.
        }
      }
    }
  });
});
