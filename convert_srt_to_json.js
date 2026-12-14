#!/usr/bin/env node

const { convertSrtFile } = require('./lib/subtitles');
const { BACKENDS } = require('./lib/transcript');
const { sourceMetadata, transcriptSourceType } = require('./lib/transcript-record');

// get srt filename from arguments
const srtFile = process.argv[2];
if (!srtFile) {
  console.error("Usage: node convert_srt_to_json.js input.srt");
  process.exit(1);
}

try {
  const metadata = sourceMetadata(transcriptSourceType(srtFile, BACKENDS), { source: srtFile });
  console.log(`Wrote ${convertSrtFile(srtFile, metadata)}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
