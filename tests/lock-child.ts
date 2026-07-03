/**
 * Test helper: acquire a lock, print a marker with our PID + token, then
 * either release cleanly or sit and wait for a signal, depending on args.
 *
 * Invoked from real-child-process tests. Never imported.
 *
 * Args:
 *   --path <p>          target path to lock
 *   --lock-root <dir>   lock root
 *   --hold-ms <n>       how long to hold (default 200)
 *   --exit-with <sig>   exit path: "release" | "kill" | "abandon"
 *   --marker <text>     text to print to stdout after acquire
 */
import { acquire } from '../src/lock.ts';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const get = (name: string, def?: string): string => {
    const idx = argv.indexOf(`--${name}`);
    if (idx === -1) {
      if (def !== undefined) return def;
      throw new Error(`missing --${name}`);
    }
    return argv[idx + 1] ?? '';
  };

  const path = get('path');
  const lockRoot = get('lock-root');
  const holdMs = Number(get('hold-ms', '200'));
  const exitWith = get('exit-with', 'release');
  const marker = get('marker', 'CHILD_HELD');
  const timeoutMs = Number(get('timeout-ms', '10000'));
  const heartbeatMs = Number(get('heartbeat-ms', '250'));
  const staleMs = Number(get('stale-ms', '30000'));

  const lease = await acquire(path, { lockRoot, timeoutMs, heartbeatMs, staleMs });
  // Signal to parent that we hold the lock.
  process.stdout.write(`${marker} ${lease.token}\n`);

  if (exitWith === 'kill') {
    // Sit forever; the parent will SIGKILL us.
    await new Promise(() => {});
    return;
  }
  if (exitWith === 'abandon') {
    // Simulate a crash: exit without releasing.
    setTimeout(() => process.exit(1), holdMs);
    return;
  }
  await new Promise((r) => setTimeout(r, holdMs));
  await lease.release();
  process.stdout.write('CHILD_DONE\n');
}

main().catch((err) => {
  console.error('child failed', err);
  process.exit(2);
});
