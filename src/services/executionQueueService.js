import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEMP_EXEC_DIR = path.resolve(__dirname, '../../storage/temp_executions');

const CPU_COUNT = Math.max(1, os.cpus()?.length || 2);
export const MAX_CONCURRENT_EXECUTIONS =
  Number(process.env.MAX_CONCURRENT_EXECUTIONS) || Math.max(4, Math.min(16, CPU_COUNT * 3));
export const MAX_QUEUE_DEPTH = Number(process.env.MAX_EXECUTION_QUEUE) || 150;

let activeSlots = 0;
const waitQueue = [];

/**
 * Acquire an execution concurrency slot (FIFO fair queue) so concurrent employees
 * don't overwhelm host CPU/RAM when running Python, Matplotlib, Java, pip, etc.
 */
export const acquireExecutionSlot = ({ queueTimeoutMs = 45000 } = {}) => {
  if (activeSlots < MAX_CONCURRENT_EXECUTIONS) {
    activeSlots += 1;
    let released = false;
    return Promise.resolve(() => {
      if (released) return;
      released = true;
      activeSlots = Math.max(0, activeSlots - 1);
      drainQueue();
    });
  }

  if (waitQueue.length >= MAX_QUEUE_DEPTH) {
    return Promise.reject(
      new Error('Server execution queue is currently full due to high traffic. Please retry in a few seconds.')
    );
  }

  return new Promise((resolve, reject) => {
    const entry = { resolve: null, reject, timer: null };

    entry.timer = setTimeout(() => {
      const idx = waitQueue.indexOf(entry);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(new Error('Execution timed out waiting for an available worker slot. Please retry.'));
    }, queueTimeoutMs);

    entry.resolve = () => {
      clearTimeout(entry.timer);
      activeSlots += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeSlots = Math.max(0, activeSlots - 1);
        drainQueue();
      });
    };

    waitQueue.push(entry);
  });
};

const drainQueue = () => {
  while (activeSlots < MAX_CONCURRENT_EXECUTIONS && waitQueue.length > 0) {
    const next = waitQueue.shift();
    next?.resolve();
  }
};

/**
 * Run an async task while holding a bounded execution worker slot.
 */
export const runWithExecutionSlot = async (fn, opts = {}) => {
  const release = await acquireExecutionSlot(opts);
  try {
    return await fn();
  } finally {
    release();
  }
};

export const getExecutionQueueStats = () => ({
  active: activeSlots,
  queued: waitQueue.length,
  maxConcurrent: MAX_CONCURRENT_EXECUTIONS,
  maxQueue: MAX_QUEUE_DEPTH,
});

let reaperStarted = false;

/**
 * Periodically clean stale temporary execution directories (> 15 minutes old)
 * so concurrent runs never leak disk space or inodes.
 */
export const startExecutionReaper = () => {
  if (reaperStarted) return;
  reaperStarted = true;

  const sweepStaleTempDirs = async () => {
    try {
      if (!fs.existsSync(TEMP_EXEC_DIR)) return;
      const entries = await fs.promises.readdir(TEMP_EXEC_DIR, { withFileTypes: true });
      const cutoffMs = Date.now() - 15 * 60 * 1000;
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const full = path.join(TEMP_EXEC_DIR, ent.name);
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs < cutoffMs) {
            await fs.promises.rm(full, { recursive: true, force: true });
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  };

  const timer = setInterval(sweepStaleTempDirs, 5 * 60 * 1000);
  timer.unref?.();
};
