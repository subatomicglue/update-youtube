'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { findConfigPath, mergeConfig, resolveArchive } = require('../lib/config');
const { groupSources, injectSources, sourceOutputTemplate } = require('../lib/sources');
const { resolutionAtLeast } = require('../compare');
const {
  applyLinkRules, backfillInfo, collectTranscripts, outputFormat, repairArchivedVideos, videoFormat, _test: archiveTest
} = require('../lib/archive');
const {
  canonicalSrtJson, convertSrtText, isSrtCompanion, isSrtJsonCompanion
} = require('../lib/subtitles');
const { handleMigrations, _test: migrateTest } = require('../lib/migrate');
const { colorErrorLines, errorText, formatProcessError, ProcessError, run } = require('../lib/process');
const { meetsRequirements, parseArguments: parseVideoCheckArguments } = require('../check-video-resolution');
const { focusConfig, parseArguments: parseArchiveArguments } = require('../update-youtube');
const { backupDirectory, compareQuality, selectedStreams, _test: qualityTest } = require('../lib/quality');
const {
  assetDetailLabel, assetDetails, assetsInGroup, configuredGroups,
  formatDetailedRow, humanFileSize, selectGroups, updateDetailWidths
} = require('../lib/list-assets');
const { displayAsset, validateGroup } = require('../lib/validate');
const { generateTranscriptMarkdown } = require('../lib/transcript-markdown');
const { sourceMetadata } = require('../lib/transcript-record');

const {
  assertAudioStream, BACKENDS: transcriptBackends, DEFAULT_BACKEND: defaultTranscriptBackend,
  installOutput: installTranscriptOutput, parseArguments: parseTranscriptArguments,
  main: transcriptMain, materializeAdapter, mediaInputs: transcriptMediaInputs, NoTranscriptTextError, srtText,
  transcriptOutput
} = require('../generate-transcript');

let failures = 0;
function test(name, callback) {
  try {
    callback();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}\n${error.stack}`);
  }
}

test('transcript metadata uses the best available date without treating file times as certain', () => {
  const source = __filename;
  const fileDate = fs.statSync(source).mtime.toISOString();
  for (const info of [undefined, { upload_date: '20990101' }]) {
    assert.deepStrictEqual(sourceMetadata('faster-whisper', { source, info }), {
      sourceType: 'faster-whisper',
      sourceTimestamp: fileDate,
      dateOrigin: 'transcript-mtime',
      dateUncertain: true,
    });
  }
  assert.strictEqual(sourceMetadata('youtube', { source, info: { upload_date: '20250101' } }).dateOrigin,
    'video-metadata');
  assert.strictEqual(sourceMetadata('youtube', { source, video: source }).dateOrigin, 'video-mtime');
  assert.strictEqual(sourceMetadata('youtube', { source }).dateOrigin, 'transcript-mtime');
  assert.strictEqual(sourceMetadata('hand-edited', { source }).sourceTimestamp, null);
});

test('custom targets and post-steps append while settings override', () => {
  const result = mergeConfig(
    { applicationDirectory: '.update-youtube', targets: [{ url: 'a' }], postSteps: [], cookies: { macos: 'safari', windows: 'edge' } },
    { applicationDirectory: '/cache', targets: [{ url: 'b' }], postSteps: [{ command: 'x' }], cookies: { windows: 'chrome' } }
  );
  assert.strictEqual(result.applicationDirectory, '/cache');
  assert.deepStrictEqual(result.targets.map((item) => item.url), ['a', 'b']);
  assert.strictEqual(result.postSteps.length, 1);
  assert.deepStrictEqual(result.cookies, { macos: 'safari', windows: 'chrome' });
});

test('named video entries are injected into the shared target pipeline', () => {
  const config = injectSources({
    targets: [{ directory: 'OneOffs', url: [
      'https://example.test/playlist',
        { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Special_Episode' },
        { url: 'https://youtu.be/abcdefghijk', name: 'Another_Episode', enable: 0 }
    ] }]
  });
  assert.strictEqual(config.targets.length, 3);
  assert.strictEqual(config.targets[0].sourceKind, 'playlist');
  assert.deepStrictEqual(config.targets[1], {
    archive: 'Special_Episode.archive.txt', directory: 'OneOffs',
    name: 'Special_Episode', sourceKind: 'video',
    url: 'https://youtu.be/BQ2SAA08k7k'
  });
  assert.strictEqual(config.targets[2].enable, 0);
});

test('named video entries cannot escape their configured directory', () => {
  for (const name of ['../escape', 'nested/name', 'video.mp4', '', ' spaced ']) {
    assert.throws(() => injectSources({
      targets: [{ directory: 'OneOffs', url: [{ url: 'https://youtu.be/BQ2SAA08k7k', name }] }]
    }), /name/u);
  }
});

test('named video names are unique per directory', () => {
  assert.throws(() => injectSources({ targets: [{ directory: 'OneOffs', url: [
    { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Episode' },
    { url: 'https://youtu.be/abcdefghijk', name: 'Episode' }
  ] }] }), /duplicate name/u);
});

test('named videos do not inherit a playlist archive ledger', () => {
  const config = injectSources({ targets: [{
    archive: 'playlist-archive.txt', directory: 'Shared', url: [
      'https://example.test/playlist',
      { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Episode' }
    ]
  }] });
  assert.strictEqual(config.targets[0].archive, 'playlist-archive.txt');
  assert.strictEqual(config.targets[1].archive, 'Episode.archive.txt');
});

test('playlist and named video URLs form one source list when sharing a directory', () => {
  const config = injectSources({
    targets: [{ directory: 'Shared', url: [
      'https://example.test/playlist',
      { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Episode' }
    ] }]
  });
  assert.deepStrictEqual(config.targets.map(({ directory, sourceKind }) => ({ directory, sourceKind })), [
    { directory: 'Shared', sourceKind: 'playlist' },
    { directory: 'Shared', sourceKind: 'video' }
  ]);
  const groups = groupSources(config);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].directory, 'Shared');
  assert.deepStrictEqual(groups[0].sources.map((source) => source.url), [
    'https://example.test/playlist', 'https://youtu.be/BQ2SAA08k7k'
  ]);
});

test('source URLs must be unique within a shared directory', () => {
  assert.throws(() => groupSources({ targets: [
    { directory: 'Shared', url: 'https://youtu.be/BQ2SAA08k7k' },
    { directory: 'Shared', url: 'https://youtu.be/BQ2SAA08k7k', sourceKind: 'video' }
  ] }), /Duplicate source URL/u);
});

test('shared-directory source ownership follows each archive ledger', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'source-ownership-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube playlist01\n');
    fs.writeFileSync(path.join(temporary, 'Episode.archive.txt'), 'youtube BQ2SAA08k7k\n');
    const playlist = { directory: temporary, sourceKind: 'playlist' };
    const single = {
      archive: 'Episode.archive.txt', directory: temporary, name: 'Episode', sourceKind: 'video'
    };
    const config = { archiveDirectory: '.', targets: [playlist, single], workingDirectory: '/' };
    const playlistOwnership = archiveTest.directorySourceOwnership(config, temporary, playlist);
    const singleOwnership = archiveTest.directorySourceOwnership(config, temporary, single);
    assert.deepStrictEqual([...playlistOwnership.claimed].sort(), ['BQ2SAA08k7k', 'playlist01']);
    assert.strictEqual(playlistOwnership.first, true);
    assert.strictEqual(singleOwnership.first, false);
    assert.deepStrictEqual(archiveTest.sourceArchiveIds(temporary, single), ['BQ2SAA08k7k']);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('shared-directory validation includes every source archive ledger', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'source-validation-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube playlist01\n');
    fs.writeFileSync(path.join(temporary, 'Episode.archive.txt'), 'youtube BQ2SAA08k7k\n');
    const config = { archiveDirectory: '.', workingDirectory: '/', targets: [
      { directory: temporary, sourceKind: 'playlist' },
      { archive: 'Episode.archive.txt', directory: temporary, sourceKind: 'video' }
    ] };
    assert.deepStrictEqual(validateGroup(config, temporary), [
      ['archive ID BQ2SAA08k7k', ['.mp4', '.info.json', '.srt']],
      ['archive ID playlist01', ['.mp4', '.info.json', '.srt']]
    ]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('named videos use fixed video and ID-bearing subtitle templates', () => {
  const target = injectSources({ targets: [{ directory: 'OneOffs', url: [
    { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Special_Episode' }
  ] }] }).targets[0];
  assert.strictEqual(archiveTest.targetOutputFormat({}, target), 'Special_Episode.%(ext)s');
  assert.strictEqual(archiveTest.targetOutputFormat({}, target, true), 'Special_Episode-%(id)s.%(ext)s');
  const args = archiveTest.targetDownloadArgs({}, {
    ffmpeg: '/ffmpeg', jsRuntime: { name: 'deno', command: '/deno' }
  }, target, { simulate: false });
  assert(args.includes('--no-playlist'));
  assert(!args.includes('--yes-playlist'));
  assert.strictEqual(args[args.indexOf('--output') + 1], 'Special_Episode.%(ext)s');
  assert.strictEqual(args[args.length - 1], 'https://youtu.be/BQ2SAA08k7k');
});

test('named videos substitute their manual name into naming profiles', () => {
  const config = injectSources({
    namingProfiles: {
      dated: {
        video: '%(upload_date)s-%(title)s.%(ext)s',
        subtitle: '%(upload_date)s-%(title)s-%(id)s.%(ext)s'
      }
    },
    targets: [{ directory: 'OneOffs', url: [{
      url: 'https://youtu.be/BQ2SAA08k7k',
      name: 'Interview with Maddalena - num 4', namingProfile: 'dated'
    }] }]
  });
  const target = config.targets[0];
  assert.strictEqual(archiveTest.targetOutputFormat(config, target),
    '%(upload_date)s-Interview with Maddalena - num 4.%(ext)s');
  assert.strictEqual(archiveTest.targetOutputFormat(config, target, true),
    '%(upload_date)s-Interview with Maddalena - num 4-%(id)s.%(ext)s');
});

test('named videos inherit or override naming and migration profiles per URL entry', () => {
  const config = injectSources({
    namingProfiles: {
      title: { video: '%(title)s.%(ext)s', subtitle: '%(title)s-%(id)s.%(ext)s' },
      dated: { video: '%(upload_date)s-%(title)s.%(ext)s', subtitle: '%(upload_date)s-%(title)s-%(id)s.%(ext)s' },
      'dated-with-id': { video: '%(upload_date)s-%(title)s [%(id)s].%(ext)s' }
    },
    targets: [{
      directory: 'Shared', namingProfile: 'dated', migrateFrom: 'title', url: [
        { url: 'https://youtu.be/BQ2SAA08k7k', name: 'Inherited' },
        { url: 'https://youtu.be/abcdefghijk', name: 'Overridden', namingProfile: 'dated-with-id', migrateFrom: 'dated' }
      ]
    }]
  });
  const [inherited, overridden] = config.targets;
  assert.strictEqual(inherited.namingProfile, 'dated');
  assert.strictEqual(inherited.migrateFrom, 'title');
  assert.strictEqual(overridden.namingProfile, 'dated-with-id');
  assert.strictEqual(overridden.migrateFrom, 'dated');
  assert.strictEqual(migrateTest.sourceProfile(config, inherited).video,
    '%(upload_date)s-Inherited.%(ext)s');
  assert.strictEqual(migrateTest.sourceProfile(config, inherited, inherited.migrateFrom).video,
    'Inherited.%(ext)s');
  assert.strictEqual(migrateTest.sourceProfile(config, overridden).video,
    '%(upload_date)s-Overridden [%(id)s].%(ext)s');
  assert.strictEqual(migrateTest.sourceProfile(config, overridden, overridden.migrateFrom).video,
    '%(upload_date)s-Overridden.%(ext)s');
  assert.strictEqual(sourceOutputTemplate(inherited, '%(title)s-%(id)s.%(ext)s'),
    'Inherited-%(id)s.%(ext)s');
});

test('naming migration recognizes YouTube and locally generated transcript companions', () => {
  const suffix = migrateTest.migrationCompanionSuffix;
  assert.strictEqual(suffix('Old-BQ2SAA08k7k.en.srt', 'BQ2SAA08k7k', 'Old'), '.en.srt');
  assert.strictEqual(suffix('Old-BQ2SAA08k7k.en.srt.json', 'BQ2SAA08k7k', 'Old'), '.en.srt.json');
  assert.strictEqual(suffix('Old-BQ2SAA08k7k.en.md', 'BQ2SAA08k7k', 'Old'), '.en.md');
  assert.strictEqual(suffix('Old.faster-whisper.srt', 'BQ2SAA08k7k', 'Old'), '.faster-whisper.srt');
  assert.strictEqual(suffix('Old.faster-whisper.srt.json', 'BQ2SAA08k7k', 'Old'), '.faster-whisper.srt.json');
  assert.strictEqual(suffix('Old.faster-whisper.md', 'BQ2SAA08k7k', 'Old'), '.faster-whisper.md');
  assert.strictEqual(suffix('Other.faster-whisper.md', 'BQ2SAA08k7k', 'Old'), null);
});

test('focused groups retain every source in the selected directory', () => {
  const focused = focusConfig({
    targets: [
      { directory: 'Shared', url: 'playlist', enable: 0 },
      { directory: 'Shared', url: 'single', sourceKind: 'video', enabled: false },
      { directory: 'Other', url: 'other' }
    ],
    linkRules: [], transcriptDirectories: []
  }, 'Shared');
  assert.deepStrictEqual(focused.targets.map((target) => target.url), ['playlist', 'single']);
  assert(focused.targets.every((target) => target.enable === 1 && target.enabled === true));
});

test('transcript Markdown uses filename metadata when info JSON is missing', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-markdown-'));
  try {
    const transcript = path.join(temporary, 'Fallback_Title-BQ2SAA08k7k.en.srt.json');
    const template = path.join(temporary, 'template-transcript.md');
    fs.writeFileSync(transcript, JSON.stringify([{ text: 'First line.' }, { text: 'Second line.' }]));
    fs.writeFileSync(template, '# {%title%}\n{%youtubeID%}\n{%transcript%}\n');
    const output = generateTranscriptMarkdown(transcript, template);
    assert.strictEqual(output, path.join(temporary, 'Fallback_Title-BQ2SAA08k7k.en.md'));
    assert.strictEqual(fs.readFileSync(output, 'utf8'),
      '# Fallback Title\nBQ2SAA08k7k\nFirst line. Second line.\n');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('simulation reports missing transcript Markdown without writing it', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-markdown-plan-'));
  const id = 'BQ2SAA08k7k';
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), `youtube ${id}\n`);
    fs.writeFileSync(path.join(temporary, 'Lesson.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'Lesson.info.json'), JSON.stringify({ id, title: 'Lesson' }));
    fs.writeFileSync(path.join(temporary, `Lesson-${id}.en.srt`), '1\n00:00:00,000 --> 00:00:01,000\nText\n');
    fs.writeFileSync(path.join(temporary, `Lesson-${id}.en.srt.json`), JSON.stringify([{ text: 'Text' }]));
    const messages = [];
    const originalLog = console.log;
    console.log = (message) => messages.push(String(message));
    try {
      archiveTest.fetchSubtitles({
        configDirectory: path.resolve(__dirname, '..'), cookies: {}
      }, {}, temporary, { directory: 'Lesson', archive: 'archive.txt' }, { simulate: true });
    } finally {
      console.log = originalLog;
    }
    assert(messages.some((message) => message === `[transcript] markdown Lesson-${id}.en.md`));
    assert(!fs.existsSync(path.join(temporary, `Lesson-${id}.en.md`)));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('archive paths resolve beneath archiveDirectory', () => {
  const config = { configDirectory: '/config', workingDirectory: '/work', archiveDirectory: 'archive' };
  assert.strictEqual(resolveArchive(config), path.resolve('/work/archive'));
  assert.strictEqual(resolveArchive(config, 'ExampleChannel/LiveStreams'), path.resolve('/work/archive/ExampleChannel/LiveStreams'));
  assert.strictEqual(resolveArchive(config, '/absolute/videos'), path.resolve('/absolute/videos'));
});

test('config lookup falls back from current directory to script directory', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-config-'));
  try {
    const current = path.join(temporary, 'current');
    const script = path.join(temporary, 'script');
    fs.mkdirSync(current);
    fs.mkdirSync(script);
    fs.writeFileSync(path.join(script, 'config.json'), '{}');
    assert.strictEqual(findConfigPath(null, [current, script]), path.join(script, 'config.json'));
    fs.writeFileSync(path.join(current, 'config.json'), '{}');
    assert.strictEqual(findConfigPath(null, [current, script]), path.join(current, 'config.json'));
    assert.strictEqual(findConfigPath(path.join(script, 'explicit.json'), [current, script]), path.join(script, 'explicit.json'));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('subtitle detection only accepts companions beside the active MP4', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-subtitles-'));
  try {
    const legacy = path.join(temporary, '720p');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'Old-title-video123.en.srt'), 'legacy');
    fs.writeFileSync(path.join(temporary, '._Current_title-video123.en.srt'), 'AppleDouble');
    const predicate = (name) => name.includes('video123') && name.endsWith('.srt');
    assert.strictEqual(archiveTest.findMatchingFile(temporary, predicate), null);

    const active = path.join(temporary, 'Current_title-video123.en.srt');
    fs.writeFileSync(active, 'current');
    assert.strictEqual(archiveTest.findMatchingFile(temporary, predicate), active);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('subtitle detection accepts a language suffix without a YouTube ID', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-language-subtitle-'));
  try {
    const video = path.join(temporary, 'Recruitment.mp4');
    const subtitle = path.join(temporary, 'Recruitment.en.srt');
    fs.writeFileSync(video, 'video');
    fs.writeFileSync(subtitle, 'subtitle');
    assert.strictEqual(archiveTest.subtitleForVideo(video), subtitle);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('subtitle companion matching covers languages and backends without prefix collisions', () => {
  const stem = 'Lesson';
  for (const name of [
    'Lesson.srt', 'Lesson.en.srt', 'Lesson.en-orig.srt', 'Lesson.en-US.srt',
    'Lesson.en-GB.srt', 'Lesson.faster-whisper.srt', 'Lesson.qwen3-asr.srt',
    'Lesson.omnilingual-asr.srt', 'Lesson-BQ2SAA08k7k.en-AU.srt'
  ]) assert.strictEqual(isSrtCompanion(name, stem), true, name);
  for (const name of [
    '._Lesson.en.srt', 'Lesson-Part.en.srt', 'Lesson-BQ2SAA08k7.en.srt',
    'Other.en.srt', 'Lesson.en.vtt'
  ]) assert.strictEqual(isSrtCompanion(name, stem), false, name);
  assert.strictEqual(isSrtJsonCompanion('Lesson.en-orig.srt.json', stem), true);
  assert.strictEqual(isSrtJsonCompanion('Lesson.qwen3-asr.srt.json', stem), true);
  assert.strictEqual(isSrtJsonCompanion('._Lesson.en.srt.json', stem), false);
});

test('canonical transcript JSON ignores AppleDouble metadata', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-appledouble-'));
  try {
    const video = path.join(temporary, 'Lesson.mp4');
    const subtitle = path.join(temporary, 'Lesson.en.srt');
    fs.writeFileSync(video, 'video');
    fs.writeFileSync(subtitle, 'subtitle');
    fs.writeFileSync(path.join(temporary, '._Lesson.en.srt.json'), 'AppleDouble');
    assert.strictEqual(canonicalSrtJson(video, subtitle), `${subtitle}.json`);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('subtitle rate limits are recognized for fallback selection', () => {
  assert.strictEqual(archiveTest.isRateLimitError({ stderr: "HTTP Error 429: Too Many Requests" }), true);
  assert.strictEqual(archiveTest.isRateLimitError({ stderr: 'Video unavailable' }), false);
});

test('subtitle downloads use the token-free embedded client with browser impersonation', () => {
  const key = process.platform === 'darwin' ? 'macos' : (process.platform === 'win32' ? 'windows' : 'linux');
  assert.deepStrictEqual(archiveTest.subtitleClientArgs({ cookies: { [key]: 'safari' } }), [
    '--extractor-args', 'youtube:player_client=web_embedded', '--impersonate', 'safari'
  ]);
});

test('English subtitle fallbacks prefer manual, standard, original, and regional tracks', () => {
  const attempts = archiveTest.subtitleAttempts({ subtitleLanguage: 'en' }, {}, {
    subtitles: { en: [], 'en-US': [], 'en-GB': [], 'en-CA': [], mystery: [] },
    automatic_captions: { en: [], 'en-orig': [], 'en-US': [], 'en-GB': [], 'en-AU': [], 'xx-orig': [], translated: [] }
  });
  assert.deepStrictEqual(attempts.map(({ language, automatic }) => [language, automatic]), [
    ['en', false], ['en', true], ['en-orig', true],
    ['en-US', false], ['en-US', true], ['en-GB', false], ['en-GB', true],
    ['en-CA', false], ['en-AU', true]
  ]);
  assert.strictEqual(archiveTest.isTranscriptJsonName('Title-video123.en.srt.json'), true);
  assert.strictEqual(archiveTest.isTranscriptJsonName('Title-video123.en-orig.srt.json'), true);
  assert.strictEqual(archiveTest.isTranscriptJsonName('Title-video123.en-US.srt.json'), true);
  assert.strictEqual(archiveTest.isTranscriptJsonName('Title.srt.json'), true);
  assert.strictEqual(archiveTest.isTranscriptJsonName('._Title-video123.en.srt.json'), false);
});

test('manually authored YouTube subtitles are distinguished from automatic tracks', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-priority-'));
  try {
    const video = path.join(temporary, 'Lesson.mp4');
    const youtube = path.join(temporary, 'Lesson-video123.en.srt');
    const generated = path.join(temporary, 'Lesson.faster-whisper.srt');
    fs.writeFileSync(video, 'video');
    fs.writeFileSync(youtube, 'youtube');
    fs.writeFileSync(generated, 'generated');
    const manual = { subtitles: { en: [] }, automatic_captions: { en: [] } };
    const automatic = { subtitles: {}, automatic_captions: { en: [] } };
    assert.strictEqual(archiveTest.isManualYoutubeSubtitle(youtube, manual), true);
    assert.strictEqual(archiveTest.selectedTranscriptSource(video, youtube, manual), youtube);
    assert.strictEqual(archiveTest.isManualYoutubeSubtitle(youtube, automatic), false);
    assert.strictEqual(archiveTest.selectedTranscriptSource(video, youtube, automatic), generated);
    assert.strictEqual(archiveTest.isManualYoutubeSubtitle(generated, manual), false);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript collection rebuilds staging and prefers the configured backend without metadata', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-collect-no-metadata-'));
  try {
    const source = path.join(temporary, 'Source');
    const destination = path.join(temporary, 'Transcripts-YouTube');
    fs.mkdirSync(source);
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(source, 'Lesson-BQ2SAA08k7k.en.srt.json'), 'youtube');
    fs.writeFileSync(path.join(source, 'Lesson.faster-whisper.srt.json'), 'whisper');
    fs.writeFileSync(path.join(destination, 'stale.srt.json'), 'stale');
    const errors = collectTranscripts({
      archiveDirectory: temporary,
      configDirectory: temporary,
      transcriptDestination: 'Transcripts-YouTube',
      transcriptDirectories: ['Source']
    }, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(fs.readdirSync(destination), ['Lesson.faster-whisper.srt.json']);
    assert.strictEqual(fs.readFileSync(path.join(destination, 'Lesson.faster-whisper.srt.json'), 'utf8'), 'whisper');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript collection prefers a proven manual YouTube transcript', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-collect-manual-'));
  try {
    const source = path.join(temporary, 'Source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'Lesson-BQ2SAA08k7k.en.srt.json'), 'manual');
    fs.writeFileSync(path.join(source, 'Lesson.faster-whisper.srt.json'), 'whisper');
    fs.writeFileSync(path.join(source, 'Lesson.info.json'), JSON.stringify({
      id: 'BQ2SAA08k7k', subtitles: { en: [] }, automatic_captions: { en: [] }
    }));
    const errors = collectTranscripts({
      archiveDirectory: temporary,
      configDirectory: temporary,
      transcriptDestination: 'Transcripts-YouTube',
      transcriptDirectories: ['Source']
    }, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(fs.readdirSync(path.join(temporary, 'Transcripts-YouTube')),
      ['Lesson-BQ2SAA08k7k.en.srt.json']);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('simulated transcript collection leaves existing staging untouched', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-collect-simulate-'));
  try {
    const source = path.join(temporary, 'Source');
    const destination = path.join(temporary, 'Transcripts-YouTube');
    fs.mkdirSync(source);
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(source, 'Lesson.en.srt.json'), 'source');
    fs.writeFileSync(path.join(destination, 'stale.srt.json'), 'stale');
    collectTranscripts({
      archiveDirectory: temporary,
      configDirectory: temporary,
      transcriptDestination: 'Transcripts-YouTube',
      transcriptDirectories: ['Source']
    }, { simulate: true });
    assert.deepStrictEqual(fs.readdirSync(destination), ['stale.srt.json']);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript adapter is materialized from embedded source', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-adapter-'));
  try {
    const adapter = materializeAdapter(temporary);
    assert.strictEqual(fs.existsSync(adapter), true);
    assert.match(fs.readFileSync(adapter, 'utf8'), /from faster_whisper import WhisperModel/u);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('local transcript fallback defaults to only faster-whisper', () => {
  assert.deepStrictEqual(archiveTest.transcriptGenerationSettings({}, {}), {
    enabled: true, backend: 'faster-whisper', language: 'en', chunkSeconds: 20
  });
  assert.strictEqual(
    archiveTest.transcriptGenerationSettings({ transcriptGeneration: { enabled: false } }, {}).enabled,
    false
  );
});

test('missing YouTube subtitles fall back to the shared local transcript generator', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'local-transcript-fallback-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube BQ2SAA08k7k\n');
    fs.writeFileSync(path.join(temporary, 'Lesson.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'Lesson.info.json'), JSON.stringify({
      id: 'BQ2SAA08k7k', subtitles: {}, automatic_captions: {}
    }));
    let invocation = null;
    const errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
      directory: 'videos', archive: 'archive.txt'
    }, {
      simulate: false,
      generateTranscript(options) {
        invocation = options;
        const output = path.join(temporary, 'Lesson.srt');
        fs.writeFileSync(output, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
        return output;
      }
    });
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(invocation.backend, 'faster-whisper');
    assert.strictEqual(invocation.video, path.join(temporary, 'Lesson.mp4'));
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Lesson.srt.json')), true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('MP4 files without YouTube metadata or archive IDs fall back to local transcription', () => {
  for (const withArchive of [false, true]) {
    const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'local-transcript-unassociated-'));
    try {
      if (withArchive) fs.writeFileSync(path.join(temporary, 'archive.txt'), '');
      const video = path.join(temporary, 'Locally Split Part01.mp4');
      fs.writeFileSync(video, 'video');
      let invocations = 0;
      const errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
        directory: 'videos', archive: 'archive.txt'
      }, {
        simulate: false,
        generateTranscript(options) {
          invocations += 1;
          assert.strictEqual(options.video, video);
          const output = path.join(temporary, 'Locally Split Part01.faster-whisper.srt');
          fs.writeFileSync(output, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
          return output;
        }
      });
      assert.deepStrictEqual(errors, []);
      assert.strictEqual(invocations, 1);
      assert.strictEqual(fs.existsSync(path.join(temporary, 'Locally Split Part01.faster-whisper.srt.json')), true);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
});

test('existing transcript JSON prevents Whisper with or without YouTube metadata', () => {
  for (const withMetadata of [false, true]) {
    const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-json-existing-'));
    try {
      const stem = withMetadata ? 'Known Video' : 'Local Video';
      const id = 'BQ2SAA08k7k';
      fs.writeFileSync(path.join(temporary, 'archive.txt'), withMetadata ? `youtube ${id}\n` : '');
      fs.writeFileSync(path.join(temporary, `${stem}.mp4`), 'video');
      if (withMetadata) fs.writeFileSync(path.join(temporary, `${stem}.info.json`), JSON.stringify({ id }));
      const json = path.join(temporary, withMetadata ? `${stem}-${id}.en.srt.json` : `${stem}.faster-whisper.srt.json`);
      fs.writeFileSync(json, JSON.stringify([{ text: 'Existing transcript' }]));
      fs.writeFileSync(path.join(temporary, 'template-transcript.md'), '{%transcript%}\n');
      let invocations = 0;
      const errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
        directory: 'videos', archive: 'archive.txt'
      }, {
        simulate: false,
        generateTranscript() { invocations += 1; }
      });
      assert.deepStrictEqual(errors, []);
      assert.strictEqual(invocations, 0);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
});

test('restricted YouTube subtitles cover every legacy MP4 name sharing their metadata ID', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-legacy-name-'));
  const id = '_TCcDV_vAnU';
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), `youtube ${id}\n`);
    for (const stem of ["20250909-Savior's Strings", "20250912-Savior's Strings"]) {
      fs.writeFileSync(path.join(temporary, `${stem}.mp4`), 'video');
      fs.writeFileSync(path.join(temporary, `${stem}.info.json`), JSON.stringify({
        id, subtitles: {}, automatic_captions: { en: [] }
      }));
    }
    const subtitle = path.join(temporary, `20250912-Savior_s_Strings-${id}.en.srt`);
    fs.writeFileSync(subtitle, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
    fs.writeFileSync(`${subtitle}.json`, JSON.stringify([{ text: 'Hello' }]));
    fs.writeFileSync(path.join(temporary, `20250912-Savior_s_Strings-${id}.en.md`), 'existing markdown');
    fs.writeFileSync(path.join(temporary, 'template-transcript.md'), '{%transcript%}\n');
    let invocations = 0;
    const messages = [];
    const originalLog = console.log;
    let errors;
    console.log = (message) => messages.push(String(message));
    try {
      errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
        directory: 'videos', archive: 'archive.txt'
      }, {
        simulate: false,
        generateTranscript() {
          invocations += 1;
          throw new Error('Whisper must not run for an ID with an existing YouTube subtitle');
        }
      });
    } finally {
      console.log = originalLog;
    }
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(invocations, 0);
    assert.strictEqual(fs.readdirSync(temporary).some((name) => name.includes('faster-whisper')), false);
    assert(messages.some((message) => message.includes(
      `[${id}] videos/20250909-Savior's Strings.mp4 (+1 filename variant) (1/1)`
    )));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('archive runs treat a valid empty transcript as no speech instead of failure', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'local-transcript-empty-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube BQ2SAA08k7k\n');
    fs.writeFileSync(path.join(temporary, 'Music.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'Music.info.json'), JSON.stringify({
      id: 'BQ2SAA08k7k', subtitles: {}, automatic_captions: {}
    }));
    const errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
      directory: 'videos', archive: 'archive.txt'
    }, {
      simulate: false,
      generateTranscript() {
        throw new NoTranscriptTextError();
      }
    });
    assert.deepStrictEqual(errors, []);
    assert(!fs.existsSync(path.join(temporary, 'Music.faster-whisper.srt')));
    const marker = path.join(temporary, 'Music.faster-whisper.srt.json');
    const record = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.deepStrictEqual(record.captions, []);
    assert.strictEqual(record.metadata.sourceType, 'faster-whisper');
    assert.strictEqual(record.metadata.dateOrigin, 'generation');
    assert(Number.isFinite(Date.parse(record.metadata.sourceTimestamp)));
    let retries = 0;
    const retryErrors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
      directory: 'videos', archive: 'archive.txt'
    }, {
      simulate: false,
      generateTranscript() {
        retries += 1;
        throw new Error('must not retry a no-speech marker');
      }
    });
    assert.deepStrictEqual(retryErrors, []);
    assert.strictEqual(retries, 0);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('normal archive runs reuse an existing generated transcript without invoking its backend', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'local-transcript-existing-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube BQ2SAA08k7k\n');
    fs.writeFileSync(path.join(temporary, 'Lesson.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'Lesson.info.json'), JSON.stringify({
      id: 'BQ2SAA08k7k', subtitles: {}, automatic_captions: {}
    }));
    fs.writeFileSync(path.join(temporary, 'Lesson.faster-whisper.srt'),
      '1\n00:00:00,000 --> 00:00:01,000\nGenerated transcript\n');
    let invocations = 0;
    const errors = archiveTest.fetchSubtitles({ configDirectory: temporary, cookies: {} }, {}, temporary, {
      directory: 'videos', archive: 'archive.txt'
    }, {
      simulate: false,
      generateTranscript() {
        invocations += 1;
        throw new Error('generator must not run');
      }
    });
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(invocations, 0);
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Lesson.faster-whisper.srt.json')), true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('normal runs never regenerate an existing transcript JSON', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-source-revert-'));
  try {
    const video = path.join(temporary, 'Lesson.mp4');
    const generated = path.join(temporary, 'Lesson.faster-whisper.srt');
    fs.writeFileSync(path.join(temporary, 'archive.txt'), 'youtube BQ2SAA08k7k\n');
    fs.writeFileSync(video, 'video');
    fs.writeFileSync(path.join(temporary, 'Lesson.info.json'), JSON.stringify({ id: 'BQ2SAA08k7k' }));
    fs.writeFileSync(path.join(temporary, 'Lesson-BQ2SAA08k7k.en.srt'),
      '1\n00:00:00,000 --> 00:00:01,000\nYouTube source\n');
    fs.writeFileSync(generated, '1\n00:00:00,000 --> 00:00:01,000\nGenerated source\n');
    const config = { configDirectory: temporary, cookies: {} };
    const target = { directory: 'videos', archive: 'archive.txt' };
    archiveTest.fetchSubtitles(config, {}, temporary, target, { simulate: false });
    const canonical = path.join(temporary, 'Lesson.faster-whisper.srt.json');
    assert.match(fs.readFileSync(canonical, 'utf8'), /Generated source/u);
    fs.unlinkSync(generated);
    archiveTest.fetchSubtitles(config, {}, temporary, target, { simulate: false });
    assert.match(fs.readFileSync(canonical, 'utf8'), /Generated source/u);
    fs.unlinkSync(canonical);
    archiveTest.fetchSubtitles(config, {}, temporary, target, { simulate: false });
    assert.match(fs.readFileSync(path.join(temporary, 'Lesson-BQ2SAA08k7k.en.srt.json'), 'utf8'), /YouTube source/u);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('captured tool output supports metadata larger than the Node default buffer', () => {
  const result = run(process.execPath, ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"], {
    capture: true,
    quiet: true
  });
  assert.strictEqual(result.stdout.length, 2 * 1024 * 1024);
});

test('video resolution checks support independent minimum dimensions', () => {
  assert.deepStrictEqual(
    parseVideoCheckArguments(['--width', '1920', '--height', '1080', 'one.mp4']).files,
    ['one.mp4']
  );
  assert(meetsRequirements({ width: 1920, height: 1080 }, { width: 1920, height: 1080 }));
  assert(!meetsRequirements({ width: 1280, height: 1080 }, { width: 1920, height: 1080 }));
  assert(meetsRequirements({ width: 640, height: 1080 }, { width: null, height: 1080 }));
});

test('directory comparison accepts equal or greater candidate resolution', () => {
  assert(resolutionAtLeast({ width: 1280, height: 720 }, { width: 1280, height: 720 }));
  assert(resolutionAtLeast({ width: 1280, height: 720 }, { width: 1920, height: 1080 }));
  assert(!resolutionAtLeast({ width: 1920, height: 1080 }, { width: 1280, height: 720 }));
  assert(!resolutionAtLeast({ width: 1920, height: 1080 }, { width: 2560, height: 720 }));
});

test('transcript generation exposes all backends and safe defaults', () => {
  assert.deepStrictEqual(Object.keys(transcriptBackends), [
    'faster-whisper', 'qwen3-asr', 'omnilingual-asr'
  ]);
  assert.strictEqual(defaultTranscriptBackend, 'faster-whisper');
  assert.strictEqual(transcriptBackends['faster-whisper'].model, 'Systran/faster-whisper-large-v3');
  assert.deepStrictEqual(parseTranscriptArguments(['lesson.mp4']), {
    backend: 'faster-whisper', model: null, language: 'en', chunkSeconds: 20,
    force: false, simulate: false, help: false, video: 'lesson.mp4'
  });
  assert.strictEqual(
    parseTranscriptArguments(['--backend', 'omnilingual-asr', '--language', 'grc', 'lesson.mp4']).language,
    'grc'
  );
  assert.throws(() => parseTranscriptArguments(['--backend', 'unknown', 'lesson.mp4']), /Unknown backend/u);
  assert.strictEqual(path.basename(transcriptOutput('lesson.mp4', 'faster-whisper')), 'lesson.faster-whisper.srt');
  assert.strictEqual(path.basename(transcriptOutput('lesson.mp4', 'qwen3-asr')), 'lesson.qwen3-asr.srt');
  assert.strictEqual(path.basename(transcriptOutput('lesson.mp4', 'omnilingual-asr')), 'lesson.omnilingual-asr.srt');
});

test('transcript generation reuses the one existing YouTube JSON', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-json-reuse-'));
  try {
    const video = path.join(temporary, 'Lesson.mp4');
    const generated = path.join(temporary, 'Lesson.faster-whisper.srt');
    const youtubeJson = path.join(temporary, 'Lesson-BQ2SAA08k7k.en.srt.json');
    fs.writeFileSync(video, 'video');
    fs.writeFileSync(generated, 'generated');
    fs.writeFileSync(path.join(temporary, 'Lesson-BQ2SAA08k7k.en.srt'), 'youtube');
    fs.writeFileSync(youtubeJson, '[]');
    assert.strictEqual(canonicalSrtJson(video, generated, 'BQ2SAA08k7k'), youtubeJson);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript generation formats SRT and protects existing output', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'generate-transcript-test-'));
  try {
    const output = path.join(temporary, 'lesson.srt');
    const first = srtText([{ start: 1.25, end: 3.5, text: 'Hello' }]);
    assert.match(first, /00:00:01,250 --> 00:00:03,500/u);
    installTranscriptOutput(output, first, false);
    assert.throws(() => installTranscriptOutput(output, 'replacement', false), /already exists/u);
    assert.strictEqual(fs.readFileSync(output, 'utf8'), first);
    installTranscriptOutput(output, 'replacement', true);
    assert.strictEqual(fs.readFileSync(output, 'utf8'), 'replacement');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript generation rejects video-only media before invoking a backend', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'transcript-no-audio-'));
  try {
    const fakeProbe = path.join(temporary, 'ffprobe');
    fs.writeFileSync(fakeProbe, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(fakeProbe, 0o755);
    assert.throws(() => assertAudioStream('/video-only.mp4', fakeProbe), /no audio stream/u);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript directory input finds supported top-level media files', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'generate-transcript-inputs-'));
  try {
    fs.writeFileSync(path.join(temporary, 'B.MP3'), 'audio');
    fs.writeFileSync(path.join(temporary, 'a.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'c.m4a'), 'audio');
    fs.writeFileSync(path.join(temporary, 'ignore.txt'), 'text');
    fs.mkdirSync(path.join(temporary, 'nested'));
    fs.writeFileSync(path.join(temporary, 'nested', 'nested.mov'), 'video');
    assert.deepStrictEqual(
      transcriptMediaInputs(temporary).map((filename) => path.basename(filename)),
      ['a.mp4', 'B.MP3', 'c.m4a']
    );
    assert.deepStrictEqual(transcriptMediaInputs(path.join(temporary, 'B.MP3')), [path.join(temporary, 'B.MP3')]);
    assert.throws(() => transcriptMediaInputs(path.join(temporary, 'ignore.txt')), /Unsupported media/u);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('transcript directory mode skips an existing backend transcript', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'generate-transcript-skip-'));
  try {
    fs.writeFileSync(path.join(temporary, 'lesson.mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'lesson.faster-whisper.srt'), 'existing');
    assert.strictEqual(transcriptMain([temporary]), 0);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('quality migration flags are isolated and audit implies simulation', () => {
  const audit = parseArchiveArguments(['--migrate-quality-audit']);
  assert.strictEqual(audit.migrateQuality, true);
  assert.strictEqual(audit.simulate, true);
  assert.strictEqual(parseArchiveArguments(['--migrate-quality', '--dry-run']).simulate, true);
  assert.strictEqual(parseArchiveArguments(['--migrate-quality-revert']).migrateQualityRevert, true);
  assert.throws(() => parseArchiveArguments(['--migrate-quality-restore']), /Unknown argument/u);
  assert.throws(
    () => parseArchiveArguments(['--migrate-quality', '--migrate-quality-revert']),
    /mutually exclusive/u
  );
});

test('post-steps-only is parsed and cannot be combined with a focused group', () => {
  assert.strictEqual(parseArchiveArguments(['--post-steps-only']).postStepsOnly, true);
  assert.strictEqual(parseArchiveArguments(['--post-steps-only', '--dry-run']).simulate, true);
  assert.throws(
    () => parseArchiveArguments(['DrawingDownTheDragon', '--post-steps-only']),
    /cannot be combined/u
  );
});

test('list flags support all groups or one exact group', () => {
  assert.strictEqual(parseArchiveArguments(['--list']).list, true);
  assert.strictEqual(parseArchiveArguments(['--list', 'Example Channel/Videos']).listGroup, 'Example Channel/Videos');
  assert.strictEqual(parseArchiveArguments(['--list=ExampleChannel/Videos']).listGroup, 'ExampleChannel/Videos');
  assert.strictEqual(parseArchiveArguments(['--list-groups']).listGroups, true);
  assert.strictEqual(parseArchiveArguments(['--list-details', 'ExampleChannel/Videos']).listDetails, true);
  assert.strictEqual(parseArchiveArguments(['--list-details=ExampleChannel/Videos']).listGroup, 'ExampleChannel/Videos');
  assert.strictEqual(parseArchiveArguments(['--validate']).validate, true);
  assert.strictEqual(parseArchiveArguments(['--validate', 'ExampleChannel/Videos']).listGroup, 'ExampleChannel/Videos');
  assert.throws(() => parseArchiveArguments(['--listm']), /Unknown argument/u);
  assert.throws(() => parseArchiveArguments(['--list', '--list-groups']), /mutually exclusive/u);
});

test('a positional group focuses a normal run and overrides its enable setting', () => {
  assert.strictEqual(parseArchiveArguments(['DrawingDownTheDragon']).runGroup, 'DrawingDownTheDragon');
  assert.throws(() => parseArchiveArguments(['one', 'two']), /Unknown argument/u);
  const config = {
    targets: [
      { directory: 'Other', enable: 1 },
      { directory: 'DrawingDownTheDragon', enable: 0 }
    ],
    linkRules: [
      { sourceDirectory: 'Other' },
      { sourceDirectory: 'DrawingDownTheDragon' }
    ],
    transcriptDirectories: ['Other', 'DrawingDownTheDragon'],
    postSteps: [{ command: 'global-step' }]
  };
  const focused = focusConfig(config, 'DrawingDownTheDragon');
  assert.deepStrictEqual(focused.targets, [{ directory: 'DrawingDownTheDragon', enable: 1, enabled: true }]);
  assert.deepStrictEqual(focused.linkRules, [{ sourceDirectory: 'DrawingDownTheDragon' }]);
  assert.deepStrictEqual(focused.transcriptDirectories, ['DrawingDownTheDragon']);
  assert.deepStrictEqual(focused.postSteps, []);
  assert.throws(() => focusConfig(config, 'Missing'), /Unknown group/u);
});

test('archive validation reports only incomplete top-level companion sets', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-validate-'));
  try {
    const group = 'Example/Videos';
    const directory = path.join(temporary, group);
    fs.mkdirSync(path.join(directory, '720p'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'archive.txt'), 'youtube complete123\nyoutube generated12\nyoutube renamed1234\nyoutube bracket1234\nyoutube missing456\n');
    fs.writeFileSync(path.join(directory, 'Complete.mp4'), 'video');
    fs.writeFileSync(path.join(directory, 'Complete.info.json'), JSON.stringify({ id: 'complete123' }));
    fs.writeFileSync(path.join(directory, 'Complete-complete123.en.srt'), 'subtitle');
    fs.writeFileSync(path.join(directory, 'Complete.srt.json'), '[]');
    fs.writeFileSync(path.join(directory, 'Generated.mp4'), 'video');
    fs.writeFileSync(path.join(directory, 'Generated.info.json'), JSON.stringify({ id: 'generated12' }));
    fs.writeFileSync(path.join(directory, 'Generated.faster-whisper.srt'), 'generated subtitle');
    fs.writeFileSync(path.join(directory, 'Generated.faster-whisper.srt.json'), '[]');
    fs.writeFileSync(path.join(directory, 'Needs_assets.mp4'), 'video');
    fs.writeFileSync(path.join(directory, '720p', 'Needs assets-oldid.en.srt'), 'legacy subtitle');
    fs.writeFileSync(path.join(directory, 'Renamed_video.mp4'), 'video');
    fs.writeFileSync(path.join(directory, 'Renamed_video-renamed1234.en.srt'), 'subtitle');
    fs.writeFileSync(path.join(directory, 'Renamed_video.srt.json'), '[]');
    fs.writeFileSync(path.join(directory, '20230804-Bracketed video [bracket1234].mp4'), 'video');
    fs.writeFileSync(path.join(directory, 'Metadata_only.info.json'), JSON.stringify({ id: 'metadata789' }));
    fs.writeFileSync(path.join(directory, 'Playlist.info.json'), JSON.stringify({ id: 'playlist123', _type: 'playlist' }));
    const config = {
      archiveDirectory: temporary, workingDirectory: temporary,
      targets: [{ directory: group }]
    };
    assert.deepStrictEqual(validateGroup(config, group), [
      ['20230804-Bracketed video [bracket1234].mp4', ['.srt', '.info.json']],
      ['archive ID missing456', ['.mp4', '.info.json', '.srt']],
      ['Metadata_only.mp4', ['.mp4', '.srt']],
      ['Needs_assets.mp4', ['.srt', '.info.json']],
      ['Renamed_video.mp4', ['.info.json']]
    ]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('archive validation displays quoted titles without the MP4 suffix', () => {
  assert.strictEqual(displayAsset('Explicit Information.mp4'), '"Explicit Information"');
  assert.strictEqual(displayAsset('archive ID abc123'), 'archive ID abc123');
});

test('detailed asset labels show codecs and align filenames', () => {
  const av1 = assetDetails({ streams: [
    { codec_type: 'video', codec_name: 'av1', width: 1280, height: 720 },
    { codec_type: 'audio', codec_name: 'aac' }
  ] });
  const h264 = assetDetails({ streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
    { codec_type: 'audio', codec_name: 'aac' }
  ] });
  const widths = { resolution: 0, videoCodec: 0, audioCodec: 0 };
  updateDetailWidths(widths, av1);
  assert.strictEqual(assetDetailLabel(av1, widths), '[1280x720:av1:aac]');
  updateDetailWidths(widths, h264);
  assert.strictEqual(formatDetailedRow('later-av1.mp4', av1, widths, 3 * 1024 * 1024), '[1280x720 :av1 :aac]  later-av1.mp4  [3.00M]');
  assert.strictEqual(formatDetailedRow('h264.mp4', h264, widths, 6 * 1024 * 1024 * 1024), '[1920x1080:h264:aac]  h264.mp4  [6.00G]');
  assert.strictEqual(humanFileSize(1024), '1.00k');
  assert.strictEqual(humanFileSize(1536), '1.50k');
});

test('asset listing deduplicates configured groups and recursively lists MP4 files', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-list-'));
  try {
    const group = path.join(temporary, 'ExampleChannel', 'Videos');
    fs.mkdirSync(path.join(group, 'Season 2'), { recursive: true });
    fs.writeFileSync(path.join(group, 'Second.mp4'), 'video');
    fs.writeFileSync(path.join(group, 'First.info.json'), '{}');
    fs.writeFileSync(path.join(group, 'Season 2', 'First.MP4'), 'video');
    const config = {
      workingDirectory: temporary,
      archiveDirectory: '.',
      targets: [
        { directory: 'ExampleChannel/Videos' },
        { directory: 'ExampleChannel/Videos' },
        { directory: 'ExampleChannel/Streams', enable: 0 }
      ]
    };
    assert.deepStrictEqual(configuredGroups(config), ['ExampleChannel/Videos', 'ExampleChannel/Streams']);
    assert.deepStrictEqual(assetsInGroup(config, 'ExampleChannel/Videos'), [path.join('Season 2', 'First.MP4'), 'Second.mp4']);
    assert.deepStrictEqual(selectGroups(config, 'ExampleChannel/Streams'), ['ExampleChannel/Streams']);
    assert.throws(() => selectGroups(config, 'Unknown'), /Unknown group/u);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('quality backups use cwd state and preserve the target hierarchy', () => {
  const config = { workingDirectory: '/archive', archiveDirectory: '.', configDirectory: '/config' };
  const tools = { appDirectory: '/config/.update-youtube', stateDirectory: '/archive/.update-youtube' };
  assert.strictEqual(
    backupDirectory(config, tools, { directory: 'ExampleChannel/Videos' }),
    path.resolve('/archive/.update-youtube/backups/ExampleChannel/Videos')
  );
});

test('quality comparison prefers resolution before codec and parses selected formats', () => {
  const existing = { width: 1280, height: 720, videoCodec: 'h264', fps: 30, videoBitrate: 1, audioCodec: 'aac', audioBitrate: 1 };
  const candidate = selectedStreams({
    duration: 10,
    requested_formats: [
      { width: 1920, height: 1080, fps: 30, vcodec: 'av01.0.08M.08', acodec: 'none', vbr: 1000, ext: 'mp4' },
      { vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a' }
    ]
  });
  assert.strictEqual(candidate.videoCodec, 'av1');
  assert.strictEqual(candidate.audioCodec, 'aac');
  assert.match(compareQuality(existing, candidate), /^resolution/u);
  assert.strictEqual(compareQuality({ ...existing, width: 1920, height: 1080 }, { ...candidate, width: 1280, height: 720 }), null);
});

test('quality replacement keeps a durable transaction and installs both files', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-quality-install-'));
  try {
    const stateDirectory = path.join(temporary, '.update-youtube');
    const pair = {
      id: 'video123',
      video: path.join(temporary, 'Archived.mp4'),
      info: path.join(temporary, 'Archived.info.json')
    };
    const candidateVideo = path.join(temporary, 'candidate.mp4');
    const candidateInfo = path.join(temporary, 'candidate.info.json');
    fs.writeFileSync(pair.video, 'old video');
    fs.writeFileSync(pair.info, 'old info');
    fs.writeFileSync(candidateVideo, 'new video');
    fs.writeFileSync(candidateInfo, 'new info');
    qualityTest.installPair({ stateDirectory }, pair, candidateVideo, candidateInfo, 'test');
    assert.strictEqual(fs.readFileSync(pair.video, 'utf8'), 'new video');
    assert.strictEqual(fs.readFileSync(pair.info, 'utf8'), 'new info');
    const transactions = fs.readdirSync(path.join(stateDirectory, 'quality-transactions'));
    assert.strictEqual(transactions.length, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(stateDirectory, 'quality-transactions', transactions[0]))).status, 'complete');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('quality recovery restores originals after an interrupted replacement', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-quality-recovery-'));
  try {
    const stateDirectory = path.join(temporary, '.update-youtube');
    const transactions = path.join(stateDirectory, 'quality-transactions');
    const pair = { id: 'video123', video: path.join(temporary, 'Archived.mp4'), info: path.join(temporary, 'Archived.info.json') };
    const oldVideo = `${pair.video}.quality-old`;
    const oldInfo = `${pair.info}.quality-old`;
    const newVideo = `${pair.video}.quality-new`;
    const newInfo = `${pair.info}.quality-new`;
    fs.mkdirSync(transactions, { recursive: true });
    fs.writeFileSync(pair.video, 'partially installed video');
    fs.writeFileSync(pair.info, 'partially installed info');
    fs.writeFileSync(oldVideo, 'original video');
    fs.writeFileSync(oldInfo, 'original info');
    fs.writeFileSync(newVideo, 'unused candidate video');
    fs.writeFileSync(newInfo, 'unused candidate info');
    fs.writeFileSync(path.join(transactions, 'pending.json'), JSON.stringify({
      operation: 'test', status: 'installed', pair, oldVideo, oldInfo, newVideo, newInfo
    }));
    qualityTest.recoverTransactions({ stateDirectory });
    assert.strictEqual(fs.readFileSync(pair.video, 'utf8'), 'original video');
    assert.strictEqual(fs.readFileSync(pair.info, 'utf8'), 'original info');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(transactions, 'pending.json'))).status, 'rolled-back');
    const recovered = path.join(stateDirectory, 'quality-recovery');
    assert(fs.existsSync(recovered));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('process failures retain structured stderr without leaking executable paths', () => {
  let failure;
  try {
    run(process.execPath, ['-e', "process.stderr.write('clean failure'); process.exit(7)"], {
      capture: true,
      quiet: true,
      errorLabel: 'test tool'
    });
  } catch (error) {
    failure = error;
  }
  assert(failure instanceof ProcessError);
  assert.strictEqual(failure.message, 'test tool exited with status 7');
  assert.strictEqual(formatProcessError(failure), 'clean failure');
  assert.strictEqual(failure.outputDisplayed, false);
});

test('streamed commands can retain stderr for failure classification', () => {
  let failure;
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    run(process.execPath, ['-e', "process.stderr.write('HTTP Error 429: Too Many Requests'); process.exit(1)"], {
      captureStderr: true, quiet: true, errorLabel: 'test command'
    });
  } catch (error) {
    failure = error;
  } finally {
    process.stderr.write = originalWrite;
  }
  assert(failure instanceof ProcessError);
  assert.match(failure.stderr, /429/u);
  assert.strictEqual(failure.outputDisplayed, true);
});

test('terminal errors are red while redirected output remains plain', () => {
  assert.strictEqual(errorText('[ERROR] failed', false), '[ERROR] failed');
  assert.strictEqual(errorText('[ERROR] failed', true), '\u001b[31;1m[ERROR] failed\u001b[0m');
  assert.strictEqual(
    colorErrorLines('before\nERROR: Too Many Requests\nafter\n', true),
    'before\n\u001b[31;1mERROR: Too Many Requests\u001b[0m\nafter\n'
  );
});

test('naming modes preserve Bash output formats', () => {
  assert.strictEqual(outputFormat(0), '%(title)s.%(ext)s');
  assert.strictEqual(outputFormat(1), '%(upload_date)s-%(title)s.%(ext)s');
  assert.strictEqual(outputFormat(0, true), '%(title)s-%(id)s.%(ext)s');
  assert.strictEqual(outputFormat(1, true), '%(upload_date)s-%(title)s-%(id)s.%(ext)s');
  assert.strictEqual(outputFormat(2, true), null);
});

test('video quality format comes from config with a backward-compatible default', () => {
  const legacy = videoFormat({});
  assert(legacy.includes('height<=1080'));
  assert.strictEqual(videoFormat({ quality: { videoFormat: 'custom-format' } }), 'custom-format');
});

test('example naming profiles preserve supported formats', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'example.config.json'), 'utf8'));
  assert.strictEqual(config.namingProfiles.title.video, '%(title)s.%(ext)s');
  assert.strictEqual(config.namingProfiles.dated.video, '%(upload_date)s-%(title)s.%(ext)s');
  assert.strictEqual(config.namingProfiles['title-with-id'].video, '%(title)s [%(id)s].%(ext)s');
  assert.strictEqual(config.namingProfiles['dated-with-id'].video, '%(upload_date)s-%(title)s [%(id)s].%(ext)s');
  assert(config.targets.every((target) => target.namingProfile));
  assert(config.targets.every((target) => target.enable === 0 || target.enable === 1));
});

test('SRT conversion preserves expected schema and handles CRLF', () => {
  const result = convertSrtText('1\r\n00:00:01,000 --> 00:00:02,000\r\nHello world\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nHello world again\r\n');
  assert.deepStrictEqual(result, [
    { start: '00:00:01,000', end: '00:00:02,000', text: 'Hello world' },
    { start: '00:00:02,000', end: '00:00:03,000', text: 'again' }
  ]);
});

test('missing info JSON is backfilled from an archived video ID', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-backfill-'));
  try {
    const targetDirectory = path.join(temporary, 'videos');
    const fakeYtDlp = path.join(temporary, 'fake-yt-dlp');
    fs.mkdirSync(targetDirectory);
    fs.writeFileSync(path.join(targetDirectory, 'Legacy Title.mp4'), 'video');
    fs.writeFileSync(path.join(targetDirectory, 'Manual Video [BQ2SAA08k7k].mp4'), 'video');
    fs.writeFileSync(path.join(targetDirectory, '._Legacy Title.info.json'), 'AppleDouble');
    fs.writeFileSync(path.join(targetDirectory, 'archive.txt'), 'youtube abc123\n');
    fs.writeFileSync(fakeYtDlp, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--dump-single-json')) {
  const standalone = args.some((value) => value.includes('BQ2SAA08k7k'));
  process.stdout.write(JSON.stringify(standalone
    ? { id: 'BQ2SAA08k7k', title: 'Current YouTube Title', ext: 'mp4' }
    : { id: 'abc123', title: 'Legacy Title', ext: 'mp4' }));
} else if (args.includes('--load-info-json')) {
  process.stdout.write(args.includes('--restrict-filenames') ? 'Legacy_Title.mp4\\n' : 'Legacy Title.mp4\\n');
} else process.exitCode = 2;
`);
    fs.chmodSync(fakeYtDlp, 0o755);
    const config = {
      configDirectory: temporary,
      workingDirectory: temporary,
      archiveDirectory: '.',
      cookies: {},
      namingProfiles: { title: { video: '%(title)s.%(ext)s' } },
      targets: [{ enable: 1, directory: 'videos', namingProfile: 'title', url: 'unused' }]
    };
    backfillInfo(config, {
      ytDlp: fakeYtDlp,
      ffmpeg: '/unused/ffmpeg',
      jsRuntime: { name: 'deno', command: '/unused/deno' },
      appDirectory: temporary
    }, { simulate: false, skipInfoBackfill: false });
    const metadata = JSON.parse(fs.readFileSync(path.join(targetDirectory, 'Legacy Title.info.json'), 'utf8'));
    assert.strictEqual(metadata.id, 'abc123');
    const standalone = JSON.parse(fs.readFileSync(path.join(targetDirectory, 'Manual Video [BQ2SAA08k7k].info.json'), 'utf8'));
    assert.strictEqual(standalone.id, 'BQ2SAA08k7k');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('YouTube IDs are recognized only in supported filename suffixes', () => {
  assert.strictEqual(archiveTest.youtubeIdFromFilename('Title [BQ2SAA08k7k].mp4'), 'BQ2SAA08k7k');
  assert.strictEqual(archiveTest.youtubeIdFromFilename('Title-BQ2SAA08k7k.mp4'), 'BQ2SAA08k7k');
  assert.strictEqual(archiveTest.youtubeIdFromFilename('BQ2SAA08k7k appears in title.mp4'), null);
});

test('standalone ID subtitles are renamed beside the exact MP4 stem', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-standalone-subtitle-'));
  try {
    fs.writeFileSync(path.join(temporary, 'archive.txt'), '');
    fs.writeFileSync(path.join(temporary, 'Manual Name [BQ2SAA08k7k].mp4'), 'video');
    fs.writeFileSync(path.join(temporary, 'Current_YouTube_Title-BQ2SAA08k7k.en.srt'), 'subtitle');
    fs.writeFileSync(path.join(temporary, 'Current_YouTube_Title-BQ2SAA08k7k.en.srt.json'), '[]');
    archiveTest.fetchSubtitles({ cookies: {} }, {}, temporary, {
      directory: 'videos', archive: 'archive.txt'
    }, { simulate: false });
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Manual Name [BQ2SAA08k7k].en.srt')), true);
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Manual Name [BQ2SAA08k7k].en.srt.json')), true);
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Manual Name [BQ2SAA08k7k].srt.json')), false);
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Current_YouTube_Title-BQ2SAA08k7k.en.srt')), false);
    assert.strictEqual(fs.existsSync(path.join(temporary, 'Current_YouTube_Title-BQ2SAA08k7k.en.srt.json')), false);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('archived IDs with missing files are explicitly refetched', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-repair-'));
  try {
    const targetDirectory = path.join(temporary, 'videos');
    const fakeYtDlp = path.join(temporary, 'fake-yt-dlp');
    fs.mkdirSync(targetDirectory);
    fs.writeFileSync(path.join(targetDirectory, 'archive.txt'), 'youtube missing123\n');
    fs.writeFileSync(fakeYtDlp, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync('Recovered.mp4', 'video');
fs.writeFileSync('Recovered.info.json', JSON.stringify({ id: 'missing123' }));
`);
    fs.chmodSync(fakeYtDlp, 0o755);
    const config = {
      configDirectory: temporary,
      workingDirectory: temporary,
      archiveDirectory: '.',
      cookies: {},
      namingProfiles: { title: { video: '%(title)s.%(ext)s' } },
      targets: [{ enable: 1, directory: 'videos', namingProfile: 'title', url: 'unused' }]
    };
    repairArchivedVideos(config, {
      ytDlp: fakeYtDlp,
      ffmpeg: '/unused/ffmpeg',
      jsRuntime: { name: 'deno', command: '/unused/deno' },
      appDirectory: temporary
    }, { simulate: false, skipInfoBackfill: false });
    assert(fs.existsSync(path.join(targetDirectory, 'Recovered.mp4')));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(targetDirectory, 'Recovered.info.json'))).id, 'missing123');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('example link rules produce curated names', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'example.config.json'), 'utf8'));
  const episode = config.linkRules[0];
  const source = '.ExampleChannel/.Incoming/Episode 3 - Sample.mp4';
  assert.strictEqual(
    source.replace(new RegExp(episode.pattern, episode.flags || 'u'), episode.replacement),
    'ExampleChannel/Organized/Episode 03 - Sample.mp4'
  );
});

test('link rules replace macOS network placeholders with absolute symlinks', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-links-'));
  try {
    const sourceDirectory = path.join(temporary, '.Incoming');
    const targetDirectory = path.join(temporary, 'Curated');
    const source = path.join(sourceDirectory, 'Episode 7.mp4');
    const target = path.join(targetDirectory, 'S1E7.mp4');
    fs.mkdirSync(sourceDirectory);
    fs.mkdirSync(targetDirectory);
    fs.writeFileSync(source, 'video');
    fs.writeFileSync(target, 'XSym\n0161\nplaceholder\n/old/mount/Episode 7.mp4\n');
    const config = {
      archiveDirectory: temporary,
      configDirectory: temporary,
      workingDirectory: temporary,
      linkRules: [{
        sourceDirectory: '.Incoming', extensions: ['.mp4'],
        pattern: '^\\.Incoming/Episode ([0-9]+)\\.mp4$', replacement: 'Curated/S1E$1.mp4'
      }]
    };
    const errors = applyLinkRules(config, temporary, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert(fs.lstatSync(target).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(target), fs.realpathSync(source));
    assert.strictEqual(fs.realpathSync(target), fs.realpathSync(source));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('link rules never overwrite an existing real file', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-link-collision-'));
  try {
    fs.mkdirSync(path.join(temporary, '.Incoming'));
    fs.mkdirSync(path.join(temporary, 'Curated'));
    fs.writeFileSync(path.join(temporary, '.Incoming', 'Episode 7.mp4'), 'source video');
    const target = path.join(temporary, 'Curated', 'S1E7.mp4');
    fs.writeFileSync(target, 'existing real video');
    const errors = applyLinkRules({
      archiveDirectory: temporary,
      configDirectory: temporary,
      workingDirectory: temporary,
      linkRules: [{
        sourceDirectory: '.Incoming', extensions: ['.mp4'],
        pattern: '^\\.Incoming/Episode ([0-9]+)\\.mp4$', replacement: 'Curated/S1E$1.mp4'
      }]
    }, temporary, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'existing real video');
    assert(!fs.lstatSync(target).isSymbolicLink());
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('link rules use the first matching rule for each source asset', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-link-precedence-'));
  try {
    fs.mkdirSync(path.join(temporary, '.Incoming'));
    fs.writeFileSync(path.join(temporary, '.Incoming', 'Lesson_1.mp4'), 'video');
    const shared = { sourceDirectory: '.Incoming', extensions: ['.mp4'], decodeRestrictedTitle: true };
    const errors = applyLinkRules({
      archiveDirectory: temporary,
      configDirectory: temporary,
      workingDirectory: temporary,
      linkRules: [
        { ...shared, pattern: '^\\.Incoming/Lesson ([0-9]+)\\.mp4$', replacement: 'Curated/Lesson 0$1.mp4' },
        { ...shared, pattern: '^\\.Incoming/(.*)\\.mp4$', replacement: 'Curated/Fallback - $1.mp4' }
      ]
    }, temporary, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert(fs.lstatSync(path.join(temporary, 'Curated', 'Lesson 01.mp4')).isSymbolicLink());
    assert(!fs.existsSync(path.join(temporary, 'Curated', 'Fallback - Lesson 1.mp4')));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('link rules ignore macOS AppleDouble metadata files', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-link-appledouble-'));
  try {
    fs.mkdirSync(path.join(temporary, '.Incoming'));
    fs.writeFileSync(path.join(temporary, '.Incoming', '._Episode 7.info.json'), 'metadata');
    const errors = applyLinkRules({
      archiveDirectory: temporary,
      configDirectory: temporary,
      workingDirectory: temporary,
      linkRules: [{
        sourceDirectory: '.Incoming', extensions: ['.info.json'],
        pattern: '^\\.Incoming/\\._Episode ([0-9]+)\\.info\\.json$', replacement: 'Curated/S1E$1.info.json'
      }]
    }, temporary, { simulate: false });
    assert.deepStrictEqual(errors, []);
    assert(!fs.existsSync(path.join(temporary, 'Curated')));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('link rules decode restricted titles without changing video IDs', () => {
  const source = '.LadyBabylon/.Academy/Ancient_Greek_Lesson_4-a_b-cD12_34.en.srt.json';
  assert.strictEqual(
    archiveTest.decodeRestrictedLinkSource(source),
    '.LadyBabylon/.Academy/Ancient Greek Lesson 4-a_b-cD12_34.en.srt.json'
  );
  assert.strictEqual(
    archiveTest.decodeRestrictedLinkSource('.LadyBabylon/.Academy/Ancient_Greek_Lesson_4.mp4'),
    '.LadyBabylon/.Academy/Ancient Greek Lesson 4.mp4'
  );
  assert.strictEqual(
    archiveTest.decodeRestrictedLinkSource('.LadyBabylon/.Academy/Ancient_Greek_Lesson_4.info.json'),
    '.LadyBabylon/.Academy/Ancient Greek Lesson 4.info.json'
  );
});

test('Academy link rules cover every legacy naming form after restricted-title decoding', () => {
  const suffix = '(?:\\.mp4|\\.info\\.json|-[A-Za-z0-9_-]{11}\\.[^.]+\\.(?:srt(?:\\.json)?|md))';
  const prefix = '^\\.LadyBabylon/\\.TheAcademyOfAmmonU/';
  const rules = [
    {
      pattern: `${prefix}Ammon U *(?::|：|-) +Basic Training +- +Ancient Greek Lesson ([0-9])([^0-9.]*)(${suffix})$`,
      replacement: 'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - 0$1 - Ancient Greek Lesson$2$3',
      transforms: [{ pattern: '@auld boy', replacement: '@auld_boy' }]
    },
    {
      pattern: `${prefix}Ammon U *(?::|：|-) +Basic Training +- +Ancient Greek Lesson ([0-9]{2})([^0-9.]*)(${suffix})$`,
      replacement: 'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - $1 - Ancient Greek Lesson$2$3'
    },
    {
      pattern: `${prefix}(.*?) *(?::|：|-) +Basic +Training +AU-([0-9]+)(${suffix})$`,
      replacement: 'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - $2 - $1$3'
    },
    {
      pattern: `${prefix}(.*?\\S) +- +(\\S.*?)(${suffix})$`,
      replacement: 'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - $1 - $2$3'
    }
  ];
  const rename = (source) => {
    const decoded = archiveTest.decodeRestrictedLinkSource(source);
    for (const rule of rules) {
      const pattern = new RegExp(rule.pattern, rule.flags || 'u');
      if (pattern.test(decoded)) {
        let target = decoded.replace(pattern, rule.replacement);
        for (const transform of rule.transforms || []) {
          target = target.replace(new RegExp(transform.pattern, transform.flags || 'g'), transform.replacement);
        }
        return target;
      }
    }
    return null;
  };
  assert.strictEqual(rename('.LadyBabylon/.TheAcademyOfAmmonU/Ammon_U_-_Basic_Training_-_Ancient_Greek_Lesson_4_with_@auld_boy.mp4'),
    'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - 04 - Ancient Greek Lesson with @auld_boy.mp4');
  assert.strictEqual(rename('.LadyBabylon/.TheAcademyOfAmmonU/Ammon_U_-_Basic_Training_-_Ancient_Greek_Lesson_11_with_@GnosticInformant-ihwOihghXTw.en.srt.json'),
    'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - 11 - Ancient Greek Lesson with @GnosticInformant-ihwOihghXTw.en.srt.json');
  assert.strictEqual(rename('.LadyBabylon/.TheAcademyOfAmmonU/Ithyphallic_Song_-_Basic_Training_AU-15-i6XKQYloiH8.en.md'),
    'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - 15 - Ithyphallic Song-i6XKQYloiH8.en.md');
  assert.strictEqual(rename('.LadyBabylon/.TheAcademyOfAmmonU/Jesus_Sells_Thomas_-_Extra_Material.mp4'),
    'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - Jesus Sells Thomas - Extra Material.mp4');
  assert.strictEqual(rename('.LadyBabylon/.TheAcademyOfAmmonU/Jesus_Sells_Thomas_-_Extra_Material.info.json'),
    'LadyBabylon/TheAcademyOfAmmonU/Ammon U - Basic Training - Jesus Sells Thomas - Extra Material.info.json');
});

test('link rules preserve literal underscores in legacy filenames', () => {
  assert.strictEqual(
    archiveTest.decodeRestrictedLinkSource('.Academy/Ancient Greek Lesson 4 with @auld_boy： Course.mp4'),
    '.Academy/Ancient Greek Lesson 4 with @auld_boy： Course.mp4'
  );
});

test('Sybil link rule supports legacy and restricted filenames for every asset suffix', () => {
  const rule = {
    decodeRestrictedTitle: true,
    pattern: '^\\.LadyBabylon/\\.SelectionsOfTheSybil/(.*?) *(?::|：|-) +(.*?) +Season *([0-9]+) +- +(?:Episode +)?([IVX0-9]+)((?:\\.mp4|\\.info\\.json|-[A-Za-z0-9_-]{11}\\.[^.]+\\.(?:srt(?:\\.json)?|md)))$',
    replacement: 'LadyBabylon/SelectionsOfTheSybil/S$3E$4 - $2 - $1$5',
    transforms: [
      { pattern: 'E(VII|7) ', replacement: 'E7 ' },
      { pattern: 'E(VI|6) ', replacement: 'E6 ' },
      { pattern: 'E(V|5) ', replacement: 'E5 ' },
      { pattern: 'E(IV|4) ', replacement: 'E4 ' },
      { pattern: 'E(III|3) ', replacement: 'E3 ' },
      { pattern: 'E(II|2) ', replacement: 'E2 ' },
      { pattern: 'E(I|1) ', replacement: 'E1 ' }
    ]
  };
  const rename = (source) => {
    const decoded = rule.decodeRestrictedTitle ? archiveTest.decodeRestrictedLinkSource(source) : source;
    let target = decoded.replace(new RegExp(rule.pattern, rule.flags || 'u'), rule.replacement);
    for (const transform of rule.transforms || []) {
      target = target.replace(new RegExp(transform.pattern, transform.flags || 'g'), transform.replacement);
    }
    return target;
  };
  assert.strictEqual(
    rename('.LadyBabylon/.SelectionsOfTheSybil/Eternal_Life_-_Satanic_Initiation_Season_5_-_Episode_IV.mp4'),
    'LadyBabylon/SelectionsOfTheSybil/S5E4 - Satanic Initiation - Eternal Life.mp4'
  );
  assert.strictEqual(
    rename('.LadyBabylon/.SelectionsOfTheSybil/Jesus Necromancer： Wednesday Night Bible Studies Season 7 - III.info.json'),
    'LadyBabylon/SelectionsOfTheSybil/S7E3 - Wednesday Night Bible Studies - Jesus Necromancer.info.json'
  );
  assert.strictEqual(
    rename('.LadyBabylon/.SelectionsOfTheSybil/Eternal_Life_-_Satanic_Initiation_Season_5_-_Episode_VII-a_b-cD12_34.en.srt.json'),
    'LadyBabylon/SelectionsOfTheSybil/S5E7 - Satanic Initiation - Eternal Life-a_b-cD12_34.en.srt.json'
  );
  assert.strictEqual(
    rename('.LadyBabylon/.SelectionsOfTheSybil/Eternal_Life_-_Satanic_Initiation_Season_5_-_Episode_VII-a_b-cD12_34.en.md'),
    'LadyBabylon/SelectionsOfTheSybil/S5E7 - Satanic Initiation - Eternal Life-a_b-cD12_34.en.md'
  );
});

test('pending migrations resume safely after an interrupted move', () => {
  const temporary = fs.mkdtempSync(path.join(require('os').tmpdir(), 'video-archiver-migration-'));
  try {
    const appDirectory = path.join(temporary, 'shared-tools');
    const stateDirectory = path.join(temporary, '.update-youtube');
    const migrations = path.join(stateDirectory, 'migrations');
    const sourceOne = path.join(temporary, 'old-one.mp4');
    const destinationOne = path.join(temporary, 'new-one.mp4');
    const sourceTwo = path.join(temporary, 'old-two.json');
    const destinationTwo = path.join(temporary, 'new-two.json');
    fs.mkdirSync(migrations, { recursive: true });
    fs.writeFileSync(sourceOne, 'video');
    fs.writeFileSync(destinationTwo, 'metadata');
    const manifest = path.join(migrations, 'pending.json');
    fs.writeFileSync(manifest, `${JSON.stringify({
      createdAt: new Date().toISOString(),
      status: 'pending',
      moves: [
        { source: sourceOne, destination: destinationOne, description: 'video', status: 'pending' },
        { source: sourceTwo, destination: destinationTwo, description: 'metadata', status: 'pending' }
      ]
    })}\n`);
    const result = handleMigrations(
      { configDirectory: temporary, workingDirectory: temporary, archiveDirectory: '.', targets: [] },
      { appDirectory, stateDirectory },
      { apply: true, simulate: false }
    );
    assert.deepStrictEqual(result, { required: true, applied: true });
    assert.strictEqual(fs.readFileSync(destinationOne, 'utf8'), 'video');
    const completed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.strictEqual(completed.status, 'complete');
    assert(completed.moves.every((move) => move.status === 'complete'));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

if (failures) process.exitCode = 1;
else console.log('All tests passed.');
