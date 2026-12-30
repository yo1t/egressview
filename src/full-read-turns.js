'use strict';

// Work that reads the whole database, one job at a time.
//
// The scheduled backup (copy, then integrity_check of the copy) and the
// background database checks each read every page. On the production Hub that
// takes the disk's whole read rate for 15 to 25 minutes, and what the main
// thread then needs from the disk waits. Side by side they are far worse than
// one after the other: 5 stalls of 0.6 to 1.9 s in 12 minutes together,
// against 2 or 3 an hour for either alone, and both took a third longer
// (2026-12-30). The low disk priority the checks ask for does not help there:
// ionice is only honoured by some I/O schedulers, and that disk uses none.
//
//   - run():  a scheduled job. Waits until nothing else is reading.
//   - hold(): a job somebody is waiting for -- a backup from the settings
//             screen, a restore. Starts at once; scheduled jobs wait for it.
const defaultLogger = require('./logger');

// Longer than any run seen, and than the hour a backup copy may take. A job
// that never ends must not keep backups from being made: after this long the
// next one starts anyway.
const DEFAULT_MAX_WAIT_MS = 2 * 60 * 60 * 1000;

function createFullReadTurns({ logger = defaultLogger, maxWaitMs = DEFAULT_MAX_WAIT_MS, now = Date.now } = {}) {
  const active = new Set(); // names of the jobs reading now
  const waiting = [];       // scheduled jobs in the order they came

  function admit() {
    while (active.size === 0 && waiting.length) waiting.shift().start();
  }

  function occupy(name) {
    const entry = { name };
    active.add(entry);
    return () => { if (active.delete(entry)) admit(); };
  }

  /** Resolves with the release function once it is this job's turn. */
  function turn(name) {
    if (active.size === 0 && waiting.length === 0) return Promise.resolve(occupy(name));
    const ahead = [...active, ...waiting].map(entry => entry.name).join(', ');
    logger.info(`[disk] ${name} waits for: ${ahead}`);
    const since = now();
    return new Promise(resolve => {
      const entry = {
        name,
        start() {
          clearTimeout(timer);
          logger.info(`[disk] ${name} starts after waiting ${Math.round((now() - since) / 1000)} s`);
          // Taken here, not when the promise is picked up, so admit() cannot
          // let the next one in as well.
          resolve(occupy(name));
        },
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        logger.warn(`[disk] ${name} waited ${Math.round(maxWaitMs / 60000)} minutes for: `
          + `${[...active].map(job => job.name).join(', ')}; starting anyway`);
        entry.start();
      }, maxWaitMs);
      timer.unref?.();
      waiting.push(entry);
    });
  }

  async function run(name, job) {
    const release = await turn(name);
    try { return await job(); } finally { release(); }
  }

  async function hold(name, job) {
    const release = occupy(name);
    try { return await job(); } finally { release(); }
  }

  return { run, hold };
}

module.exports = {
  createFullReadTurns,
  DEFAULT_MAX_WAIT_MS,
  // One disk, one queue: the backup module and the server share this.
  fullReadTurns: createFullReadTurns(),
};
