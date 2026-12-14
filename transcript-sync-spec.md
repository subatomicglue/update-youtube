# `sync-transcripts.js`

Proposed location: `~/src/update-youtube/sync-transcripts.js`. Run it directly or as an `update-youtube` post-step. It imports new transcripts into SomaLibrary, asks before replacing existing revisions, and pulls production edits back beside their MP4s.

## Usage and options

```text
node sync-transcripts.js [options]
```

| Option | Behavior |
| --- | --- |
| `--config <path>` | defaults to ./config.json; Read the archive directories, SomaLibrary API URL, SomaLibrary API key. |
| `--dry-run` | Report planned uploads, pulls, conflicts, and skips without writing files or submitting transcripts. |
| `--non-interactive` | Skip decisions that require confirmation. This also applies automatically when there is no terminal. |
| `--help` | Print usage and exit. |


## Command-line functions

A normal run
- pulls status listing from SomaLibrary API
- scans the local update-youtube archive, based on the SomaLibrary listing:
  - note eligible transcripts to pull from SomaLibrary API 
  - note eligible transcripts to submit to SomaLibrary API 
- pulls downloads
- submits uploads with the expected production date, type, and revision from the original status listing, or an explicit expectation that the transcript is missing (new entry being uploaded)
- SomaLibrary checks that expectation before writing. If production changed, the upload is stale. Report the current status and require a fresh decision before retrying.

switches:
- `--config <path>` defaults to ./config.json; or overrides config.json path. It supplies the archive directories, API URL, and API key.
- `--dry-run` scans and compares against the production catalog, then reports what would be uploaded, pulled, skipped, or sent for review. It performs no uploads or local writes and requires no confirmations.
- `--non-interactive` performs automatic actions, including new imports and pulls that create a local copy. It skips replacements that require approval. This mode also applies when there is no terminal.
- `--help` prints usage and exits before reading config, scanning files, or contacting SomaLibrary.

## Implementation details

The CLI lives in sync-transcripts.js and reuses shared code with update-youtube. 
SomaLibrary owns the upload/download/listing APIs.

## Identity and storage

- Walk the configured archive directories for each mp4, and identify the transcript candidates for each MP4. Choosing the "best" transcript from the available transcripts, when multiple exist next to that mp4.
- Submit to SomaLibrary the canonical filename root and transcript data. SomaLibrary stores to it's destination, using a canonical `.srt.json` filename. SomaLibrary transcript storage data lives in e.g. `./youtube/` on the server (whatever is configured by soma-serv.json) and revision history in e.g. `./youtube/versions/`.
- Store captions and metadata together in one JSON file in both SomaLibrary and the update-youtube archive: `{ "metadata": { … }, "captions": [ … ] }`. SomaLibrary uses this format for current files and archived revisions. Update all SomaLibrary readers and writers before the fisrt initial clean ingest. The downloader and sync script also read existing bare caption arrays in the update-youtube archive. Pulled editorial copies use `<video-root>.somalib-edit.srt.json`.
- Every transcript JSON records who or what produced it (YouTube, a person, a machine generator such as Whisper, or a SomaLibrary edit), when it was produced or edited, where that date came from. SomaLibrary also records the revision number (in the versions/ directory), when it saved that revision, and whether it was an upload, a browser edit, or a rollback (actually: rollback just gets the old date and the old type). Keep the SomaLibrary source details when downloading a transcript into update-youtube archive.
- if a transcript json doesnt have the metadata, then abort.  update youtube needs to backfill them in.
- The archive date backfills below lists the fallback for each type. 
  - If the date comes from a file's last-modified time, save it in the JSON so copying the file won't change it. Compare the stored dates in UTC.

## SomaLibrary APIs

All three APIs require a scoped key over HTTPS. Authenticated requests bypass the public rate limiter. if the wrong or missing API key, then somalibrary returns cryptically with no information. The sync script reads the API key from the update-youtube config.json.

- **Listing:** Return one row per current transcript with its identity, filename root, type, transcript date, production revision. the sync script uses this listing to decide what to pull and submit. The listing contains no captions.
- **Download:** the sync script uses the listing to choose which transcripts to download. It sends the canonical name and the expected date, type, and revision from the listing. SomaLibrary returns the current captions and metadata if those fields match. If they changed, SomaLibrary returns the updated status so the sync script can reconsider the download.
- **Upload:** Upload a new transcript.   The sync script sends the canonical filename root, captions, and transcript metadata. For a new transcript, it explicitly says it expects the transcript to be missing. For an existing transcript, it sends the type, date, and revision from the listing. If that state has changed, SomaLibrary rejects the upload and returns the current status. If the upload has newer, different captions and qualifies to replace the existing transcript, SomaLibrary returns its revision history for review. After the operator says yes, the sync script resubmits with force and the same expected state. SomaLibrary checks that state again before saving.

### What happens on upload

SomaLibrary handles one save at a time for each transcript. It checks the expected date, type, and revision immediately before saving. If another save changed any of those fields, SomaLibrary returns the current status and rejects the upload. The revision catches edits with the same date and type. For a first upload, SomaLibrary checks that the transcript is still missing.

If the expected state matches, SomaLibrary handles the submission as follows:

- Missing transcript: create it.
- Same captions as production: report no change.
- Older source date: skip it.
- Equal or missing date with different captions: skip it in normal sync.
- Newer source date with different captions: automatically replace an unedited current transcript if the source type stays the same or changes from YouTube to faster-whisper. Ask for approval if the current transcript is hand-edited or the source change has no automatic rule. Both paths archive the prior revision.

When a replacement needs approval, the sync script shows the full local filename, source type, source date and where it came from, the server revision dates, and a caption diff or summary of changed cues and timings. On yes, it resubmits with `force`, the expected production state, and the exact captions shown for approval. If either side changes during review, ask again. After a stale response, reconsider whether the newly current production edit needs to be pulled before offering another upload.

### How SomaLibrary saves revisions

Use the existing `PUT /wiki/save-transcript` endpoint for browser saves and API-key uploads. Both use today's transcript versioning. Browser saves change caption text and mark the revision as a SomaLibrary edit. Uploads can replace the full cue array, including timestamps and cue count.

Allow the API key only on the exact listing, download, and save methods and paths. The key grants access to those transcript operations. It does not create a browser session or inherit a user's permissions. Keep browser authorization intact and exempt authenticated API-key calls from the public rate limiter.

The writer archives the previous JSON file and atomically replaces the current JSON file, then invalidates transcript search caches and records the ChangeLog. A rollback saves a new production revision with the restored transcript's original date and type. The curated download still compares stored dates. An existing published mirror follows the production revision.

## How the sync script chooses files

Keep the pulled curated copy in `.somalib-edit.srt.json`. After a successful upload that replaces an archived hand edit, download the published revision as `.somalib-current.srt.json`. Refresh the mirror by revision. The mirror is never an upload candidate.

- **Downloads:** Pull the current SomaLibrary transcript beside the MP4 as `.somalib-edit.srt.json` when its date is newer than every dated local candidate, or when there is no dated local candidate. Equal dates do not trigger a pull. Preserve the actual source type, date, and production revision. Ask before replacing different captions in an existing curated copy.
- **Uploads:** Prefer the SomaLibrary edit for local use, then follow the downloader's existing source order. Also check newer machine output separately so the local edited copy cannot hide it. Use the source date to decide whether a candidate can advance production. A pulled edit keeps its original revision so it does not generate a round-trip revision.
- Match one transcript per MP4 and language using the existing downloader rules. Use the video ID and language to find the same production transcript if the title or archive path changes. Report ambiguous local or split-video matches for review. Keep existing topic links when the canonical name changes.
- Use `.somalib-edit.srt.json` for new archive downloads. If the archive contains the earlier proposed `.soma-library.srt.json` spelling, recognize it as a SomaLibrary edit and report a conflict if both spellings contain different captions.
- Keep the source date and type in the transcript JSON. Use the backfill rules below when an older file is missing its date.
- **Run modes:** Dry runs show what would happen and perform no writes. Non-interactive runs skip actions that require approval. Report creations, replacements, downloads, no-ops, skips, and failures.

## Cutover and tests

### Static export

- `build_static.js` exports three files for each published transcript: the final transcript document, the transcript data document, and the transcript data JSON.
- The final transcript document links to the transcript data document. The transcript data document links to the transcript data JSON for download. Use these links on both the live and static sites.
- Only the final transcript document goes in the sitemap. Serve the transcript data JSON as JSON.

### Archive metadata backfill

Update `update-youtube.js` to write embedded metadata whenever it creates a transcript JSON file. Provide an explicit backfill command in the update-youtube project for existing bare caption arrays. Both paths use the same metadata helper. During the transition, the sync script reads bare arrays and reports missing metadata.

- YouTube captions use the video date from `.info.json`, then the MP4's last-modified time, then the caption file's last-modified time if no MP4 is available at creation. Mark filesystem dates uncertain.
- Machine transcripts use the recorded generation time when available. Otherwise backfill saves the transcript file's last-modified time. Sync compares the dates stored in the JSON regardless of their origin.
- Hand-edited transcripts keep their known edit date. Pulled SomaLibrary edits keep the production metadata. If the edit date is unknown, record it as unknown and exclude it from date-based promotion.

The backfill previews the chosen type, date, and date origin for each file. On apply, it wraps the existing captions in place, verifies that the caption data stays the same, and skips files that already have metadata.

### Production cutover

The localhost sync tests cover these replacement rules:

- Newer YouTube captions replace unedited YouTube captions automatically.
- Newer YouTube captions require approval when the current revision is a SomaLibrary edit.
- Newer faster-whisper captions require approval when the current revision is a SomaLibrary edit.
- Newer faster-whisper captions replace unedited YouTube captions automatically.

1. Test against a clean transcript store. Verify automatic import, zero writes on an identical rerun, pull into one archive file, approved and declined replacements, and rollback. Test browser edits during approval, concurrent first creation, and changed local candidates. Interrupt saves and simulate a lost response to verify complete files and no duplicate committed revisions.
2. Before the production reset, verify a recoverable backup of the current transcripts and revision history. Pull production hand edits into the archive, preview and apply the archive metadata backfill, and verify the reingest will select the hand edits. Review duplicate identities, ambiguous matches, and unresolved pulls before proceeding.
3. Disable the legacy SCP push and rsync transcript post-step. Pause transcript writes during cutover, clear the configured production transcript store and its versions, then reingest from the archive through the API. This starts fresh production revision history. The backup retains the prior history.
4. Verify that the new listing matches the reingest inventory, hand edits are present, existing topic links resolve, and a second sync proposes zero writes.

## Open implementation decisions

- TODO: Test a failed or interrupted save after the version copy succeeds and before the current file is replaced. The current file stays intact, but the version copy remains. Make sure a retry does not add a duplicate history entry for the same old file.

- Choose the API paths, request and response fields, and status codes.
- Confirm the downloader's exact suffix ranking and how to map legacy, local, and split videos.
- Choose the production commit and recovery mechanism. Decide whether to offer a separate manual action for equal-date or undated candidates.
