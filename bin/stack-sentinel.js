#!/usr/bin/env node
import { main } from '../src/cli.js';

// process.exit() drops output still waiting for a pipe, which cut --json reports off at
// 64 KB. Exit only once stdout and stderr have taken everything written to them.
const flushed = (stream) => new Promise((done) => stream.write('', done));
const exit = async (code) => {
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
};

main(process.argv.slice(2)).then(exit, (err) => {
  console.error(`stack-sentinel: ${err.message}`);
  return exit(2);
});
