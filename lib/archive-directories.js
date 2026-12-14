'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveArchive } = require('./config');

function* archiveDirectories(config, log = console) {
  const pending = (config.transcriptDirectories || []).map(directory => resolveArchive(config, directory));
  const seen = new Set();
  while (pending.length) {
    const requested = pending.pop();
    let directory;
    let entries;
    try {
      directory = fs.realpathSync(requested);
      if (seen.has(directory)) continue;
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      log.warn('[skipping] missing directory: ' + requested);
      continue;
    }
    seen.add(directory);
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
    }
    yield { directory, entries };
  }
}

module.exports = { archiveDirectories };
