# Skool Downloader — Backlog

Derived from `docs/ASSESSMENT.md` (2026-06-10). Items are ordered for sequential
execution; each item includes design, implementation, and testing. Update status as
work proceeds.

| ID | Title | Priority | Status |
|----|-------|----------|--------|
| B1 | Tooling foundation: fix tsc errors, add typecheck/test scripts, vitest setup, dep cleanup | P0 | done |
| B2 | Fix image filename collision + harden `localizeImages` rewriting | P0 | done |
| B3 | Harden `downloadAsset`: stream error handling + atomic temp-file writes | P0 | done |
| B4 | Fix packaging/publish: tsx runtime dep or dist build, `main`, ffmpeg story, browser install | P1 | done |
| B5 | HTML escaping at all template interpolation points | P1 | done |
| B6 | Scraper robustness: page try/finally, replace fixed sleeps, drop `--no-check-certificates` | P1 | done |
| B7 | DRY cleanup: shared helpers/types/templates, arg parser fixes, pure-function tests | P2 | done |
| B8 | Download Google Docs/Sheets/Slides resources via export URLs instead of leaving external links | P2 | done |
| B9 | Fix resource filename collisions (same `file_name` in one lesson destroyed all copies) + unique temp-file suffix in `downloadAsset` | P0 | done |
| B10 | Surface failed resource downloads on the lesson page and in the run summary instead of dropping them silently | P1 | done |
| B11 | Cap video quality at 1080p H.264/AAC by default (was uncapped `--prefer-free-formats` → 4K VP9/Opus in .mp4); add `--quality` flag | P1 | done |
| B12 | Fast resume: skip lessons proven complete by `lesson.json` (`resourceFiles` field) without opening a browser page; add `--force` | P1 | done |
| B13 | Regenerate course index once per course instead of after every lesson (was an unawaited floating promise, 280 regens per run) | P2 | done |
| B14 | Log hygiene: per-lesson `[m.l]` prefixes for interleaved concurrent output, redact signed tokens from stream URLs, list locked course names; vitest config excludes Playwright `tests/`; auth expiry reads the `auth_token` cookie | P2 | done |
| B15 | Localize Google Docs/Sheets/Slides linked *inline* in lesson body content (B8 covered only resource-panel attachments); dedupe per document; normalize `/u/<N>/` account-prefixed export URLs | P2 | done |
| B16 | Video download robustness: `--socket-timeout` + no-output stall watchdog so a hung yt-dlp can't freeze a whole `skool all` run; classify permanently-unavailable source videos (deleted/private) so they're recorded once and not re-scraped every run; clean single-line error reason; same stall watchdog added to `downloadAsset` | P1 | done |
| B17 | Keep `bin/yt-dlp` fresh (a long-running nightly eventually hits YouTube extraction breakage only a yt-dlp update fixes; binary was downloaded once and never refreshed). Added `skool update-ytdlp` command (`Downloader.updateBinary`). Optional best-effort auto-refresh-on-age left out by choice (a bad release could break working downloads — the nightly can call `update-ytdlp` on its own cadence) | P2 | done |
| B18 | Extend external-file localization (B8/B15) beyond Google editor docs: download Google Drive files (`drive.google.com/file/d/…`, `open?id=`, `uc?id=`) and GitHub repositories (default-branch `archive/HEAD.zip`); unify detection across the resource-panel and inline-content flows; raise `downloadAsset`'s response timeout for slow on-the-fly export/archive generation | P2 | done |

---

## B1 — Tooling foundation (P0)

**Why first:** every later item needs a green type check and a test runner to verify
against.

- Fix `src/auth.ts:34` implicit-any (TS7006).
- Fix `src/cli.ts:178-179` access to private `Listr.renderer` (TS2341) — find a public
  API or drop the workaround.
- Add `"typecheck": "tsc --noEmit"` script.
- Add vitest: devDependency, `"test": "vitest run"` script, a first smoke test.
- Remove `@types/axios` (axios ships its own types) and unused `ts-node`.

**Done when:** `npm run typecheck` and `npm test` both pass.

## B2 — Image filename collision (P0)

`src/downloader.ts:118-147` (`localizeImages`).

- Replace `Buffer.from(url).toString('base64').substring(0, 10)` with a real hash of
  the full URL (e.g. sha1 hex, first 10 chars).
- Dedupe image URLs into a Map before scheduling downloads (prevents two concurrent
  writes to the same path).
- Replace `String.replace(url, ...)` with a global, prefix-safe rewrite (e.g. replace
  within the matched `src="..."` attributes only).
- Backward compatibility note: previously downloaded assets keep old names; new runs
  re-download under new names — acceptable.

**Done when:** unit tests cover collision (two URLs, same basename), duplicate URLs,
URL-is-prefix-of-another, multiple occurrences of same URL; typecheck + tests green.

## B3 — `downloadAsset` hardening (P0)

`src/downloader.ts:86-116`.

- Use `stream.pipeline` (or equivalent) so response-stream errors reject the promise
  instead of hanging.
- Write to `<path>.tmp` and rename on success, so interrupted downloads never leave a
  partial file that passes the size>0 "already exists" skip check.
- Clean up stray `.tmp` on failure.

**Done when:** unit tests (mock/local HTTP) cover success, response-stream error,
and interrupted-write leaves no poisoned file; typecheck + tests green.

## B4 — Packaging & publish path (P1)

`package.json`, `bin/skool.js`, README.

- Make `npx skool-downloader` actually work: move `tsx` to `dependencies` (simplest)
  OR add a `build` script emitting `dist/` and point `bin` at compiled JS. Pick one,
  document the choice.
- Fix `main` (point at a real file or remove).
- Resolve the ffmpeg claim: either add a managed ffmpeg binary (e.g.
  `@ffmpeg-installer/ffmpeg` wired into yt-dlp args) or correct README and add a
  startup detection/warning when ffmpeg is missing.
- Document/handle Playwright browser install (postinstall note or runtime check with
  a helpful message).
- Fix README duplicated paragraph and duplicate "### 3." section numbering.

**Done when:** a clean `npm pack` + install of the tarball in a temp dir runs
`skool --help` successfully; README accurate.

## B5 — HTML escaping (P1)

`src/index.ts` lesson template, `src/regenerate-index.ts`,
`src/regenerate-group-index.ts`, `src/scraper.ts` (`parseTipTap` text/href/alt).

- Add a single `escapeHtml()` (and `escapeAttr()` if needed) in a shared module.
- Apply at every interpolation of scraped data (titles, names, resource titles,
  hrefs, alt text). Do NOT escape `contentHtml`/`localizedHtml` (it is intentional
  HTML) — document that boundary.

**Done when:** unit tests cover `<`, `&`, quotes in titles/resource names rendering
escaped; generated pages remain valid; typecheck + tests green.

## B6 — Scraper robustness & politeness (P1)

`src/scraper.ts`, `src/downloader.ts:64`.

- Wrap `extractLessonData` page usage in `try/finally` so pages always close.
- Replace `waitForTimeout(5000)`/`waitForTimeout(2000)` with
  `page.waitForSelector('#__NEXT_DATA__', ...)` (keep a small bounded fallback wait
  only where genuinely needed, e.g. Mux play-button polling).
- Remove `--no-check-certificates` from yt-dlp args.

**Done when:** typecheck + tests green; lesson extraction logic unchanged otherwise
(no behavioral regression in parsing).

## B7 — DRY cleanup & test seed (P2)

- New `src/shared.ts` (or similar): `sanitizeName` (single copy; also strip Windows
  trailing dots/spaces and reserved device names), `escapeHtml` (from B5),
  `writeAtomicJson`/`writeAtomicHtml`, `CourseManifest`/`LessonManifest` types.
- Update `cli.ts`, `index.ts`, `regenerate-index.ts`, `regenerate-group-index.ts` to
  import from it.
- Fix arg parser: advance `i` after `regenerate-index <dir>`; warn on unknown flags.
- Remove `runConcurrent` in favor of the existing `p-limit` dependency (or vice
  versa — one mechanism).
- Add unit tests for `sanitizeName`, `parseArgs`, `resolveTargetLessonId`,
  `parseTipTap`, `resolveClassroomRootUrl`, `getUrlExtension`.

**Done when:** no duplicated helper/type definitions remain; typecheck + tests green.

## B8 — Localize Google Docs/Sheets/Slides resources (P2)

`src/index.ts` (external-resource branch, ~line 405), `src/downloader.ts`
(`downloadAsset`), `src/scraper.ts` (resource extraction).

**Gap:** resources are classified by host, not file type (`src/scraper.ts`
`isExternal` check). Native Skool attachments of any type (PPTX, XLSX, …) are
downloaded, but Google Docs/Sheets/Slides are inherently links to
`docs.google.com`, so they stay external-link-only. The README's offline-backup
promise silently excludes them, and the links are fragile (sharing revoked, doc
deleted, community shut down).

- Detect Google Docs/Sheets/Slides URLs among `isExternal` resources and rewrite
  to the unauthenticated export endpoints (work for "anyone with the link"
  sharing, no API key/OAuth):
  - `docs.google.com/document/d/<ID>/export?format=pdf` (or `docx`)
  - `docs.google.com/spreadsheets/d/<ID>/export?format=xlsx`
  - `docs.google.com/presentation/d/<ID>/export/pptx`
- Download the export into the lesson's `resources/` folder via the existing
  `downloadAsset` plumbing; link the local copy from the lesson page.
- On export failure (sign-in required, download disabled), fall back to the
  current external-link behavior and log a visible warning that the backup is
  incomplete.
- Out of scope (note for later): other external hosts (Dropbox, Notion, Loom)
  remain link-only.

**Done when:** unit tests cover URL detection/rewriting for all three Google
types and the fallback path; a lesson with a link-shared Google Doc resource
ends up with a local file in `resources/`; typecheck + tests green.

## B15 — Localize inline Google Docs/Sheets/Slides links (P2)

`src/content-links.ts` (new), `src/downloader.ts` (`localizeContentLinks`),
`src/index.ts` (lesson flow), `src/google-export.ts` (`/u/<N>/` normalization),
`src/html-escape.ts` (`unescapeHtml`).

B8 localized only resource-panel attachments. The common case in real courses
is a Google Doc/Sheet linked *inside the lesson body* (a TipTap link mark),
which `parseTipTapContent` renders as a plain `<a href>` and which the exporter
never saw — so those Docs/Sheets stayed external. (Live check, AI Money Lab: of
the inline `docs.google.com` links sampled, all were exportable yet none were
localized.)

- Detect exportable Google links among content anchors, dedupe by canonical
  export URL so a document linked many times is fetched once, and rewrite the
  inline anchors in place to the local `resources/` copy.
- Filenames come from the link text (capped, extension-corrected), falling back
  to `<kind> <id>`, disambiguated against the lesson's attachment filenames.
- Localized files join `resourceFiles` so completeness verifies them; inline
  export failures stay external links and do not fail the lesson.
- `buildGoogleExportInfo` now normalizes `/<type>/u/<N>/d/<id>` address-bar
  links to the canonical document before export.

**Done when:** unit tests cover anchor extraction, per-document dedupe across
`/u/N/`/query/hash variants, label/fallback naming, collision disambiguation,
escaped-href decode/round-trip, and the rewrite; a real lesson with an inline
link-shared Google Sheet ends up with a local `resources/*.xlsx` and a
rewritten anchor; typecheck + tests green.

## B16 — Video download robustness (P1)

`src/downloader.ts` (`buildVideoArgs`, `downloadVideo`, `classifyVideoError`,
`VideoDownloadError`), `src/index.ts` (video flow, manifest, summary),
`src/shared.ts` (`LessonManifest`), `src/cli.ts` (`printRunSummary`).

Surfaced by running `skool all`: `downloadVideo` awaited yt-dlp with no timeout,
so a hung process (the wrapper never emits `close`/`error`) would stall the
whole archive; and 9 lessons whose YouTube source had been deleted/made private
failed every run, stayed permanently incomplete, and were re-scraped + re-tried
each night while the summary misleadingly said "re-run to retry".

- `buildVideoArgs` adds `--socket-timeout 30` so a dead connection is retried,
  not blocked on.
- `downloadVideo` runs the yt-dlp exec under a no-output stall watchdog
  (`VIDEO_STALL_TIMEOUT_MS`, re-armed on every `progress`/`ytDlpEvent`); on
  true silence it aborts via the exec's `AbortSignal` (yt-dlp-wrap `taskkill`s
  the tree on Windows) and rejects. Slow-but-alive downloads never trip it.
- `classifyVideoError` splits yt-dlp failures into `unavailable` (permanent:
  deleted/private/removed/terminated/blocked) vs `failed` (transient, retried).
  Permanent failures set `videoUnavailable` + reason in `lesson.json`, show a
  notice on the lesson page, count under "Unavailable at source" in the
  summary, and — unlike `videoFailed` — do not keep the lesson incomplete, so
  the nightly stops re-attempting dead videos (`--force` still re-checks).
- The logged error is now the single yt-dlp `ERROR:` line, not the raw blob.
- Same hang class fixed for `downloadAsset` (images / resources / Google
  exports): axios's `timeout` only bounds time-to-response, so a CDN that stops
  sending mid-body would hang `pipeline` forever. A bytes-written stall watchdog
  (`ASSET_STALL_TIMEOUT_MS`, polled so it never flips the source stream to
  flowing mode) aborts the request via an `AbortSignal` and rejects.

**Done when:** unit tests cover `--socket-timeout` and the permanent/transient
classifier; a full `skool all` records the 9 dead videos as unavailable, the
next run skips them (0 processed), and a forced single-lesson download still
completes through the watchdog path; typecheck + tests green.

## B18 — Google Drive + GitHub file localization (P2)

`src/github-export.ts` (new), `src/google-export.ts` (`buildGoogleDriveInfo`),
`src/external-files.ts` (new — unified detector), `src/content-links.ts`
(generalized planner), `src/downloader.ts` (`downloadAsset` response timeout,
`localizeContentLinks`), `src/index.ts` (resource-panel flow).

B8/B15 localized only Google *editor* docs. Two common real-world cases were
still left as bare external links: files hosted on **Google Drive**
(`drive.google.com/file/d/<id>/view`, the type of which isn't an editor doc)
and **GitHub repositories** linked from a lesson. Editor-doc exports also
sometimes "only captured the link" because Google generates large PDF/PPTX
exports on the fly and `downloadAsset`'s hardcoded 10s response timeout aborted
before the first byte.

- `detectDownloadableLink` unifies the three sources behind one entry point so
  the resource-panel and inline-content flows handle them identically:
  - Google editor docs → existing `/export` endpoints (pdf/xlsx/pptx).
  - Google Drive files → `uc?export=download&id=<id>&confirm=t` (the
    `confirm=t` skips the virus-scan interstitial for larger files); the file's
    real type is unknown until fetched, so it's named from its label with no
    forced extension.
  - GitHub repos → `archive/HEAD.zip` (branch-agnostic, served by codeload with
    no API rate limit; deep `/tree`, `/blob`, `.git` links collapse to the repo
    root). Reserved site routes (`/features/…`, `/sponsors/…`) are rejected.
- `content-links.ts` is generalized from `planGoogleDocLocalization` to
  `planContentDownloads`, deduping per source key across URL variants and
  naming/disambiguating files exactly as before (now also handling a `null`
  extension for Drive files).
- `downloadAsset` gains a `responseTimeoutMs` option; export/archive downloads
  pass `EXPORT_RESPONSE_TIMEOUT_MS` (60s) so slow on-the-fly generation no
  longer times out. Restricted files still fall back to the external link
  (HTML-response guard), so there is no regression.

**Done when:** unit tests cover GitHub repo detection (deep links, `.git`,
reserved routes, gist/raw hosts), Google Drive ID extraction (path/`open`/`uc`
forms), the unified detector, and inline planning/naming/dedupe for all three
kinds; the GitHub `archive/HEAD.zip` endpoint is verified to return a real
`application/zip` for valid repos and 404 for invalid ones; typecheck + tests
green.
