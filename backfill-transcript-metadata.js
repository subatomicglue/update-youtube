#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { findConfigPath, loadConfig } = require('./lib/config');
const { archiveDirectories } = require('./lib/archive-directories');
const { isSrtJsonCompanion, transcriptVideoMatches } = require('./lib/subtitles');
const { BACKENDS } = require('./lib/transcript');
const { transcriptAssetIndex } = require('./lib/archive');
const { parseTranscriptRecord, sourceMetadata, transcriptSourceType, writeTranscriptRecord } = require('./lib/transcript-record');

function transcriptType(name) {
  return transcriptSourceType(name, BACKENDS);
}

function backfill(config, apply, log = console) {
  const seen = new Set();
  let failures = 0;
  for (const { directory, entries } of archiveDirectories(config, { warn: message => log.log(message) })) {
    const videos = entries.filter(entry => !entry.name.startsWith('._') && /\.mp4$/i.test(entry.name));
    let indexedVideos;
    for (const entry of entries) {
      if (!entry.name.endsWith('.srt.json') || entry.name.startsWith('._') ||
          (!entry.isFile() && !entry.isSymbolicLink())) continue;
      const filename = path.join(directory, entry.name);
      try {
        const source = fs.realpathSync(filename);
        if (seen.has(source)) continue;
        const original = fs.readFileSync(source, 'utf8');
        const { metadata, captions } = parseTranscriptRecord(original);
        if (metadata) continue;
        let matches = videos.filter(video => isSrtJsonCompanion(entry.name, path.parse(video.name).name))
          .map(video => path.join(directory, video.name));
        if (!matches.length) {
          if (!indexedVideos) {
            const assetIndex = transcriptAssetIndex(directory);
            const ids = new Map();
            for (const [id, candidates] of assetIndex.videosById) {
              for (const candidate of candidates) ids.set(candidate, id);
            }
            indexedVideos = videos.map(entry => {
              const video = path.join(directory, entry.name);
              return { video, stem: path.parse(entry.name).name, id: ids.get(video) };
            });
          }
          matches = transcriptVideoMatches(entry.name, indexedVideos).map(match => match.video);
        }
        if (matches.length !== 1) throw new Error('expected one matching MP4, found ' + matches.length);
        const video = matches[0];
        const infoPath = path.join(directory, path.parse(video).name + '.info.json');
        const info = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, 'utf8')) : null;
        const details = sourceMetadata(transcriptType(entry.name), { info, video, source });
        log.log(filename + ': ' + details.sourceType + ' ' + (details.sourceTimestamp || 'unknown') +
          ' (' + details.dateOrigin + (details.dateUncertain ? ', uncertain' : '') + ')');
        if (apply) {
          if (fs.readFileSync(source, 'utf8') !== original) throw new Error('file changed during backfill');
          writeTranscriptRecord(source, { metadata: details, captions });
        }
        seen.add(source);
      } catch (error) {
        failures++;
        log.error(filename + ': ' + error.message);
      }
    }
  }
  return failures;
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: {
      config: { type: 'string' },
      apply: { type: 'boolean' },
      help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log('./backfill-transcript-metadata.js [--apply] [--config <path>]');
    } else {
      if (!values.apply) console.log('Preview only. Pass --apply to write metadata.');
      const configPath = findConfigPath(values.config, [process.cwd(), __dirname, path.dirname(process.execPath)]);
      const failures = backfill(loadConfig(configPath), values.apply);
      if (failures) {
        console.error('[backfill-transcript-metadata] Finished with ' + failures + ' file error(s). Exiting with code 1.');
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error('[backfill-transcript-metadata] Fatal error: ' + error.message);
    console.error('[backfill-transcript-metadata] Exiting now because of this fatal error (exit code 1).');
    process.exitCode = 1;
  }
}

module.exports = { backfill, transcriptType };
