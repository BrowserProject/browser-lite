import fs from 'node:fs';

// Follow only descendants of this process. The relay and site server are separate processes.
function threadTimes(stack) {
  const times = new Map();
  const visit = (pid) => {
    if (+pid === stack.pageServer.pid || +pid === stack.relay.pid) return;
    const tasks = '/proc/' + pid + '/task';
    let ids;
    try {
      ids = fs.readdirSync(tasks);
    } catch {
      return;
    }
    for (const id of ids) {
      const dir = tasks + '/' + id;
      try {
        if (+pid !== process.pid)
          times.set(id, Number(fs.readFileSync(dir + '/schedstat', 'utf8').split(' ')[0]) / 1e6);
        for (const child of fs
          .readFileSync(dir + '/children', 'utf8')
          .trim()
          .split(' '))
          if (child) visit(child);
      } catch {} // Thread exited
    }
  };
  visit(process.pid);
  return times;
}

/**
 * Start measuring the busiest browser thread on Linux. Call the returned function at the end
 * for CPU milliseconds, or null if the thread clocks are unavailable. Threads that exited
 * before the second reading are missed. The worker doing the measured work must stay alive.
 */
export function browserCpu(stack) {
  const before = threadTimes(stack);
  return () => {
    if (!before.size) return null;
    let peak = 0;
    for (const [id, ms] of threadTimes(stack)) peak = Math.max(peak, ms - (before.get(id) ?? 0));
    return peak || null;
  };
}
