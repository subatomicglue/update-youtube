'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

function parseTranscriptRecord(source) {
  const data = JSON.parse(source);
  const record = Array.isArray(data) ? { captions: data, metadata: null } : data;
  if (!record || !Array.isArray(record.captions) || (record.metadata !== null &&
      (!record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata)))) {
    throw new Error('Invalid transcript JSON');
  }
  return record;
}

function writeTranscriptRecord(filename, record) {
  const source = JSON.stringify(record, null, 2) + '\n';
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, source, { flag: 'wx' });
    fs.renameSync(temporary, filename);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    throw error;
  }
}

function videoDate(info) {
  if (Number.isFinite(info?.timestamp)) {
    const timestamp = new Date(info.timestamp * 1000);
    if (Number.isFinite(timestamp.getTime())) return timestamp.toISOString();
  }
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(info?.upload_date || '');
  if (!date) return null;
  const iso = date.slice(1).join('-') + 'T00:00:00.000Z';
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

function sourceMetadata(sourceType, { info, video, source, generatedAt } = {}) {
  let sourceTimestamp = null;
  let dateOrigin = 'unknown';
  let dateUncertain = false;
  const recordedVideoDate = videoDate(info);
  if (generatedAt) {
    sourceTimestamp = generatedAt;
    dateOrigin = 'generation';
  } else if (sourceType === 'youtube' && recordedVideoDate) {
    sourceTimestamp = recordedVideoDate;
    dateOrigin = 'video-metadata';
  } else if (sourceType === 'youtube' && video && fs.existsSync(video)) {
    sourceTimestamp = fs.statSync(video).mtime.toISOString();
    dateOrigin = 'video-mtime';
    dateUncertain = true;
  } else if (sourceType !== 'hand-edited' && sourceType !== 'somalibrary-edit' &&
      source && fs.existsSync(source)) {
    sourceTimestamp = fs.statSync(source).mtime.toISOString();
    dateOrigin = 'transcript-mtime';
    dateUncertain = true;
  }
  return { sourceType, sourceTimestamp, dateOrigin, dateUncertain };
}

function transcriptSourceType(filename, backends) {
  const name = filename.replace(/\.json$/i, '');
  if (/\.(somalib-edit|soma-library)\.srt$/i.test(name)) return 'somalibrary-edit';
  if (/\.(manual|hand-edited)\.srt$/i.test(name)) return 'hand-edited';
  return Object.keys(backends).find(backend => name.endsWith('.' + backend + '.srt')) || 'youtube';
}

module.exports = { parseTranscriptRecord, sourceMetadata, transcriptSourceType, writeTranscriptRecord };
