import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

// How the backends start a long-lived child (claude -p, hc events).
export interface AgentProcess {
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): void; // kills the whole process group
  once(event: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', cb: (err: Error) => void): void;
}

export type SpawnAgent = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; stdin?: string },
) => AgentProcess;

// Real SpawnAgent: no shell, own process group (so kill reaches claude's children too),
// stdout and stderr kept as separate pipes. With `stdin` the string is piped to the child's
// stdin instead of travelling in argv: Linux caps a single argv element at 128 KiB
// (MAX_ARG_STRLEN), so a big prompt in argv fails with E2BIG. Without it, stdin is ignored,
// as before.
export const spawnAgent: SpawnAgent = (cmd, args, opts) => {
  const base = { cwd: opts.cwd, env: opts.env, detached: true };
  const child =
    opts.stdin === undefined
      ? spawn(cmd, args, { ...base, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(cmd, args, { ...base, stdio: ['pipe', 'pipe', 'pipe'] });
  if (opts.stdin !== undefined && child.stdin !== null) {
    // The child may exit before reading it all (EPIPE): its own 'close' ends the run, so a
    // write error here has nowhere useful to go.
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.stdin);
  }
  function once(
    event: 'close',
    cb: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  function once(event: 'error', cb: (err: Error) => void): void;
  function once(
    event: 'close' | 'error',
    cb: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((err: Error) => void),
  ): void {
    child.once(event, cb);
  }
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    kill(signal = 'SIGTERM') {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    },
    once,
  };
};
