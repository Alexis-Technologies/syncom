'use strict';

// Preloaded into every test file's process (`node --require ./tests/utils/whole-report.js --test …`, the scripts of
// package.json): the file's report arrives whole.
//
// The runner starts a process a file and reads its results from the process's stdout, a pipe. Under
// `--test-force-exit` that process calls `process.exit()` as soon as the reporter has handed its last result to
// stdout, and what the pipe has not taken yet — up to 64 KB where the runner is busy with the other files — goes with
// it (Node.js 24.14.1, 24.22.3 and 26.13.1, measured). The exit code stays right, the rest does not: tests are missing
// from the total of a green run, a red one may not name what failed, and a report cut in the middle of a message left
// the runner of 24.14.1 spinning for good.
//
// So the exit waits for stdout to be empty. A test file's own process alone: a process a test forks and a worker
// inherit the flag, and exit as they always did.

const { isMainThread } = require('node:worker_threads');

if (isMainThread && process.env.NODE_TEST_CONTEXT !== undefined && /\.test\.js$/.test(process.argv[1] ?? '')) {
  const exit = process.exit;
  // The arguments as they came: `exit(undefined)` is not `exit()` — it takes back the exit code the runner set for a
  // test that failed, and the file ended 0.
  process.exit = (...args) => {
    if (process.stdout.writableLength === 0) return exit.apply(process, args);
    if (args.length > 0) process.exitCode = args[0];
    // Called once everything written before it went, or once the pipe broke: the runner is gone, and so is this.
    process.stdout.write('', () => exit.call(process));
    return undefined;
  };
}
