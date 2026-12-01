'use strict';
// Minimal worker_threads pool: runs fn(args) from `modulePath` for each task, `threads` at a time.
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os');

const DEFAULT_THREADS = Math.max(1, os.cpus().length - 1);

function runTasks(modulePath, fnName, tasks, threads = DEFAULT_THREADS) {
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let next = 0, done = 0, failed = false;
    const n = Math.min(threads, tasks.length);
    if (!n) return resolve(results);
    for (let w = 0; w < n; w++) {
      const worker = new Worker(__filename, { workerData: { modulePath, fnName } });
      const feed = () => {
        if (next >= tasks.length) { worker.terminate(); return; }
        const id = next++;
        worker.postMessage({ id, args: tasks[id] });
      };
      worker.on('message', ({ id, result, error }) => {
        if (error) { if (!failed) { failed = true; reject(new Error(error)); } return; }
        results[id] = result;
        if (++done === tasks.length) resolve(results);
        feed();
      });
      worker.on('error', (e) => { if (!failed) { failed = true; reject(e); } });
      feed();
    }
  });
}

if (!isMainThread && workerData && workerData.modulePath) {
  const mod = require(workerData.modulePath);
  parentPort.on('message', ({ id, args }) => {
    try { parentPort.postMessage({ id, result: mod[workerData.fnName](args) }); }
    catch (e) { parentPort.postMessage({ id, error: String(e && e.stack || e) }); }
  });
}

module.exports = { runTasks, DEFAULT_THREADS };
