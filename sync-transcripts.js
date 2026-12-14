#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const { findConfigPath, loadConfig, resolveArchive } = require('./lib/config');
const { archiveDirectories } = require('./lib/archive-directories');
const { transcriptVideoMatches } = require('./lib/subtitles');
const { BACKENDS } = require('./lib/transcript');
const { parseTranscriptRecord, writeTranscriptRecord } = require('./lib/transcript-record');
const { transcriptPreferenceRank, transcriptVariant, transcriptGenerationSettings, youtubeIdFromFilename } = require('./lib/archive');

const identity = (videoId, language) => videoId + ':' + language.toLowerCase();
const sameStatus = (left, right) => left?.revision === right?.revision &&
  left?.date === right?.date && left?.type === right?.type;
const editorial = type => type === 'somalibrary-edit';
const curatedFilename = name => /\.(somalib-edit|soma-library)\.srt\.json$/i.test(name);
const machine = type => Object.hasOwn(BACKENDS, type);

const candidateRules = [
  {
    description: 'For a new transcript, submit the preferred local candidate.',
    applies: current => !current,
    choose: candidates => candidates[0],
  },
  {
    description: 'For an existing transcript, try the preferred local candidate if it is newer, has a known date, and is not the same listed revision.',
    applies: current => Boolean(current),
    choose: (candidates, eligible) => candidates[0] && eligible(candidates[0]) ? candidates[0] : undefined,
  },
  {
    description: 'Otherwise try a newer candidate from the current source, a newer machine transcript, or newer YouTube captions over a SomaLibrary edit.',
    applies: current => Boolean(current),
    choose: (candidates, eligible, current) => candidates.find(item => eligible(item) &&
      (current.type === item.metadata.sourceType || machine(item.metadata.sourceType) ||
        (editorial(current.type) && item.metadata.sourceType === 'youtube'))),
  },
];

function printRules() {
  console.log([
    'Transcript selection',
    '  Prefer a local SomaLibrary-curated copy. Then use the updater ranking: proven manual YouTube captions, configured machine backend, other machine backends, English YouTube variants, other candidates.',
    ...candidateRules.map(rule => '  ' + rule.description),
    '',
    'SomaLibrary replacement rules (enforced by the server)',
    '  Missing: create. Identical captions: no change. Older, equal-date, or undated replacements: skip or flag for review.',
    '  Newer, same source, current revision unedited: replace automatically.',
    '  Newer faster-whisper over unedited YouTube: replace automatically.',
    '  Current revision hand-edited, or other source change: ask for approval before replacing.',
    '  Every replacement archives the prior revision. A changed date, type, or revision invalidates the submission.',
    '  If SomaLibrary has a newer date than every local copy, download to .somalib-edit.srt.json and preserve the original source type.',
    '  Refresh .somalib-current.srt.json from the published revision if it already exists or a local hand edit needs a published mirror. Never upload the mirror.',
    '',
    'Verified localhost test cases (SomaLibrary/serv/transcript-api.test.js)',
    '  Empty store seeds revision 1 without a prompt or backup.',
    '  Populated store: change one YouTube file, rerun sync, and update only that transcript automatically.',
    '  Newer YouTube and faster-whisper each prompt before replacing a SomaLibrary edit.',
    '  Newer faster-whisper replaces unedited YouTube automatically.',
    '  Pull a newer SomaLibrary hand edit; declining a replacement keeps the production edit; approval archives it.',
    '  Equal-date Whisper skips the download; newer server Whisper downloads as a curated copy without changing the local Whisper file.',
    '  Dry run writes nothing; an unchanged rerun only fetches the listing.',
    '  Stale browser save, upload, and download are rejected; concurrent first uploads create only once.',
    '  Older, equal-date, undated, and identical candidates add no revisions.',
    '  Wrong API key is rejected; authorized transcript requests bypass the limiter.',
  ].join('\n'));
}

function scanArchive(config, log) {
  const groups = new Map();
  const archive = resolveArchive(config);
  const preferredBackend = transcriptGenerationSettings(config, {}).backend;
  for (const { directory, entries } of archiveDirectories(config, log)) {
    const names = entries.filter(entry => (entry.isFile() || entry.isSymbolicLink()) &&
      !entry.name.startsWith('._')).map(entry => entry.name);
    const videos = names.filter(name => /\.mp4$/i.test(name)).map(name => {
      const stem = path.parse(name).name;
      const video = path.join(directory, name);
      const infoPath = path.join(directory, stem + '.info.json');
      const info = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, 'utf8')) : null;
      const id = config.transcriptSync?.videoIds?.[path.relative(archive, video)] ||
        info?.id || youtubeIdFromFilename(name);
      return { stem, video, info, id, companions: [] };
    });
    for (const name of names) {
      if (!name.endsWith('.srt.json') || name.endsWith('.somalib-current.srt.json')) continue;
      const matches = transcriptVideoMatches(name, videos);
      if (matches.length === 1) matches[0].companions.push(name);
      if (matches.length > 1) log.warn('[skipping] ambiguous MP4: ' + path.join(directory, name));
    }
    for (const { stem, video, info, id, companions } of videos) {
      const inferredIds = new Set(companions.map(name => transcriptVariant(name).youtubeId).filter(Boolean));
      const videoId = id || (inferredIds.size === 1 ? [...inferredIds][0] : null);
      if (!videoId || !/^[-\w]{11}$/.test(videoId)) {
        if (companions.length) log.warn('[skipping] no identity: ' + video);
        continue;
      }
      const title = stem.endsWith('-' + videoId) ? stem : stem + '-' + videoId;
      const key = identity(videoId, 'en');
      const group = groups.get(key) || { video, name: title + '.en', candidates: [] };
      groups.set(key, group);
      for (const candidate of companions) {
        const filename = path.join(directory, candidate);
        const realpath = fs.realpathSync(filename);
        if (group.candidates.some(item => item.realpath === realpath)) continue;
        const { metadata, captions } = parseTranscriptRecord(fs.readFileSync(filename, 'utf8'));
        if (!metadata) {
          const error = new Error('Transcript metadata is missing: ' + filename);
          error.code = 'TRANSCRIPT_METADATA_MISSING';
          throw error;
        }
        const variant = transcriptVariant(candidate);
        // SomaLibrary currently supports two-letter language filenames.
        const language = curatedFilename(candidate) ? 'en' : variant.language || 'en';
        const languageGroup = /^en(?:[-_].+)?$/i.test(language) ? group : null;
        if (!languageGroup) {
          log.warn('[skipping] unsupported language: ' + filename);
          continue;
        }
        const rank = curatedFilename(candidate) || editorial(metadata.sourceType) ? -1 : transcriptPreferenceRank({
          source: filename.slice(0, -5),
          youtube: metadata.sourceType === 'youtube',
          backend: variant.backend,
          language,
        }, info, preferredBackend);
        languageGroup.candidates.push({ filename, realpath, metadata, captions, rank });
      }
    }
  }
  for (const group of groups.values()) {
    group.candidates.sort((a, b) => a.rank - b.rank || a.filename.localeCompare(b.filename));
    const edits = group.candidates.filter(item => curatedFilename(item.filename) || editorial(item.metadata.sourceType));
    if (edits.some(item => !isDeepStrictEqual(item.captions, edits[0].captions))) {
      throw new Error('Conflicting SomaLibrary edit copies: ' + edits.map(item => item.filename).join(', '));
    }
  }
  return groups;
}

function createClient(config, fetchRequest = fetch) {
  const { apiUrl, apiKey } = config.transcriptSync || {};
  const base = new URL(apiUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
      typeof apiKey !== 'string' || !apiKey) {
    throw new Error('Set transcriptSync.apiUrl to the HTTPS wiki URL and transcriptSync.apiKey in config.json.');
  }
  return async (route, { body, query } = {}) => {
    const url = new URL(base.href.replace(/\/$/, '') + route);
    if (query) url.search = new URLSearchParams(query);
    const method = body ? 'PUT' : 'GET';
    const headers = { Authorization: 'Bearer ' + apiKey };
    if (body) headers['Content-Type'] = 'application/json';
    // The synchronous archive scan can outlast the server's keep-alive timeout.
    if (route === '/transcript/api/list') headers.Connection = 'close';
    let response;
    try {
      response = await fetchRequest(url, {
        method, headers, body: body && JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new Error(method + ' ' + route + ' failed', { cause: error.cause || error });
    }
    if (!response.ok && response.status !== 409) throw new Error(route + ' returned HTTP ' + response.status);
    return { status: response.status, data: await response.json() };
  };
}

async function sync(config, {
  dryRun = false, verbose = false, confirm = async () => false, log = console, request = createClient(config),
} = {}) {
  const listing = (await request('/transcript/api/list')).data;
  const catalog = new Map();
  const duplicates = new Map();
  for (const status of listing) {
    const key = identity(status.videoId, status.language);
    if (duplicates.has(key)) {
      duplicates.get(key).push(status.name);
    } else if (catalog.has(key)) {
      duplicates.set(key, [catalog.get(key).name, status.name]);
      catalog.delete(key);
    } else {
      catalog.set(key, status);
    }
  }
  for (const [key, names] of duplicates) {
    if (verbose) log.warn('[skipping] duplicate ' + key + ': ' + names.join(', '));
  }
  const groups = scanArchive(config, { warn: message => {
    if (verbose) log.warn(message);
  } });
  for (const key of duplicates.keys()) groups.delete(key);
  let plannedDownloads = 0;
  let plannedUploads = 0;
  async function mirrorPublished(group, current) {
    const filename = path.join(path.dirname(group.video), path.parse(group.video).name + '.somalib-current.srt.json');
    const snapshot = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null;
    if (!current.type || (snapshot === null && (!group.hasEditorialCopy || editorial(current.type)))) return;
    const local = snapshot === null ? null : parseTranscriptRecord(snapshot).metadata;
    if (current.revision === local?.revision && current.date === local?.sourceTimestamp &&
        current.type === local?.sourceType) return;
    if (dryRun) {
      plannedDownloads++;
      log.log('Would refresh published copy ' + filename);
      return;
    }
    const result = await request('/transcript/api/download/' + encodeURIComponent(current.name), {
      query: { date: current.date ?? '', type: current.type ?? '', revision: current.revision },
    });
    if (result.status === 409 || (fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null) !== snapshot) {
      log.warn('Published copy changed during sync; will retry next run: ' + filename);
      return;
    }
    writeTranscriptRecord(filename, { metadata: result.data.metadata, captions: result.data.captions });
    log.log('Refreshed published copy ' + filename);
  }
  for (const [key, group] of groups) {
    const current = catalog.get(key);
    const filename = path.join(path.dirname(group.video), path.parse(group.video).name + '.somalib-edit.srt.json');
    group.hasEditorialCopy = group.candidates.some(item => editorial(item.metadata.sourceType));
    const serverDate = Date.parse(current?.date);
    if (!current?.type || !Number.isFinite(serverDate) ||
        group.candidates.some(item => Date.parse(item.metadata.sourceTimestamp) >= serverDate)) continue;
    const snapshot = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null;
    const local = snapshot === null ? null : parseTranscriptRecord(snapshot);
    if (local?.metadata && sameStatus(current, {
      revision: local.metadata.revision, date: local.metadata.sourceTimestamp, type: local.metadata.sourceType,
    })) continue;
    if (local?.metadata?.revision > current.revision) {
      log.warn('[skipping] newer archive copy: ' + filename);
      group.blocked = true;
      continue;
    }
    if (dryRun) {
      plannedDownloads++;
      log.log('Would download ' + current.name + ' to ' + filename + (local ? ' (may require approval)' : ''));
      group.blocked = true;
      continue;
    }
    const result = await request('/transcript/api/download/' + encodeURIComponent(current.name), {
      query: { date: current.date ?? '', type: current.type, revision: current.revision },
    });
    if (result.status === 409) {
      log.warn('[skipping] production changed: ' + current.name);
      group.blocked = true;
      continue;
    }
    if (local && !isDeepStrictEqual(local.captions, result.data.captions) &&
        !(await confirm('Replace archive copy ' + filename + ' with production v' + current.revision + '?'))) {
      group.blocked = true;
      continue;
    }
    if ((fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null) !== snapshot) {
      log.warn('[skipping] archive copy changed: ' + filename);
      group.blocked = true;
      continue;
    }
    writeTranscriptRecord(filename, { metadata: result.data.metadata, captions: result.data.captions });
    group.hasEditorialCopy ||= editorial(current.type);
    log.log('Downloaded ' + filename);
  }

  for (const [key, group] of groups) {
    const current = catalog.get(key);
    if (current) await mirrorPublished(group, current);
    const eligible = item =>
      Date.parse(item.metadata.sourceTimestamp) > Date.parse(current?.date) &&
      !sameStatus(current, { revision: item.metadata.revision, date: item.metadata.sourceTimestamp, type: item.metadata.sourceType });
    let candidate;
    for (const rule of candidateRules) {
      if (!rule.applies(current)) continue;
      candidate = rule.choose(group.candidates, eligible, current);
      if (candidate) break;
    }
    if (!candidate) {
      if (verbose && current && group.candidates.length) log.log('[skipping] exists: ' + current.name);
      continue;
    }
    if (group.blocked) {
      log.log('[skipping] production edit not preserved: ' + candidate.filename);
      continue;
    }
    if (dryRun) {
      plannedUploads++;
      log.log('Would ' + (current ? 'review replacement from ' : 'upload ') + candidate.filename);
      continue;
    }
    const body = {
      name: current?.name || group.name,
      expected: current ? { type: current.type, date: current.date, revision: current.revision } : { missing: true },
      metadata: candidate.metadata,
      captions: candidate.captions,
    };
    let result = await request('/save-transcript', { body });
    if (result.data.code === 'approval_required') {
      log.log(candidate.filename + ' (' + candidate.metadata.sourceType + ', ' +
        candidate.metadata.sourceTimestamp + ', ' + candidate.metadata.dateOrigin + ')');
      for (const version of [...result.data.history, result.data.current]) {
        log.log('  v' + version.revision + ' ' + (version.type || 'unknown') + ' ' + (version.date || 'unknown'));
      }
      const prior = result.data.captions;
      const changed = prior.filter((cue, index) => !isDeepStrictEqual(cue, body.captions[index])).length;
      log.log(changed + ' existing cues differ. Cue count: ' + prior.length + ' → ' + body.captions.length);
      if (!(await confirm('Replace production transcript ' + body.name + '?'))) continue;
      result = await request('/save-transcript', { body: { ...body, force: true } });
    }
    log.log(body.name + ': ' + (result.data.code || result.data.message));
    if ((result.status === 200 || result.status === 201) && !result.data.code && result.data.current) {
      await mirrorPublished(group, result.data.current);
    }
  }
  if (dryRun) {
    const checked = [...groups.values()].filter(group => group.candidates.length || group.hasEditorialCopy).length;
    log.log('[dry-run] Checked ' + checked + ' archive entries against ' + listing.length +
      ' SomaLibrary transcripts. ' + plannedDownloads + ' download(s), ' + plannedUploads + ' upload(s) planned.');
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help-rules')) {
    printRules();
    return;
  }
  if (args.includes('--help')) {
    console.log('./sync-transcripts.js [--config <path>] [--dry-run] [--non-interactive] [--verbose] [--help] [--help-rules]');
    console.log('  --verbose  Show skipped duplicates, missing directories, and other archive scan details.');
    console.log('  --config   Override config.json lookup (current directory, script directory, then Node executable directory).');
    console.log('Use --help-rules for transcript precedence and tested cases. Sync requires Node.js 22 or newer.');
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new Error('Sync requires Node.js 22 or newer. Found ' + process.version + ' on PATH.');
  }
  const { values } = parseArgs({ options: {
    config: { type: 'string' },
    'dry-run': { type: 'boolean' },
    'non-interactive': { type: 'boolean' },
    verbose: { type: 'boolean' },
  } });
  if (process.platform === 'darwin' && !process.execArgv.includes('--use-system-ca')) {
    if (!process.allowedNodeEnvironmentFlags.has('--use-system-ca')) {
      throw new Error('This Node version cannot use macOS certificate trust. Run nvm use in update-youtube to select Node 24.');
    }
    const child = spawnSync(process.execPath, [...process.execArgv, '--use-system-ca', __filename, ...args], {
      stdio: 'inherit',
    });
    if (child.error) throw child.error;
    if (child.signal) throw new Error('Sync subprocess stopped by ' + child.signal);
    process.exitCode = child.status ?? 1;
    return;
  }
  const configPath = findConfigPath(values.config, [process.cwd(), __dirname, path.dirname(process.execPath)]);
  const config = loadConfig(configPath);
  const apiUrl = new URL(config.transcriptSync?.apiUrl);
  console.log('[sync-transcripts] SomaLibrary API: ' + apiUrl.origin + apiUrl.pathname);
  const interactive = !values['dry-run'] && !values['non-interactive'] && process.stdin.isTTY && process.stdout.isTTY;
  const rl = interactive ? require('node:readline/promises').createInterface({
    input: process.stdin, output: process.stdout,
  }) : null;
  try {
    await sync(config, {
      dryRun: values['dry-run'],
      verbose: values.verbose,
      confirm: async message => rl ? /^y(?:es)?$/i.test((await rl.question(message + ' [y/N] ')).trim()) : false,
    });
  } catch (error) {
    if (error.code === 'TRANSCRIPT_METADATA_MISSING') {
      error.instructions = [
        '',
        'This transcript has captions but no embedded metadata. Backfill it before syncing.',
        'Preview: ./backfill-transcript-metadata.js',
        'Apply:   ./backfill-transcript-metadata.js --apply',
      ].join('\n');
    }
    throw error;
  } finally {
    rl?.close();
  }
}

if (require.main === module) main().catch(error => {
  const detail = error.cause?.message ? error.message + ': ' + error.cause.message : error.message;
  console.error('[sync-transcripts] Fatal error: ' + detail);
  if (error.instructions) console.error(error.instructions);
  console.error('[sync-transcripts] Exiting now because of this fatal error (exit code 1).');
  process.exitCode = 1;
});

module.exports = { createClient, scanArchive, sync };
