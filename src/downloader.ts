import YTDlpWrapPkg from 'yt-dlp-wrap';
import ffmpegStaticPkg from 'ffmpeg-static';
import path from 'path';
import fs from 'fs-extra';
import axios from 'axios';
import pLimit from 'p-limit';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'stream';
import { pipeline } from 'node:stream/promises';
import { createConsoleLogger, type Logger } from './logger.js';
import { COOKIES_TXT_PATH } from './auth.js';
import { PACKAGE_ROOT } from './shared.js';
import { planContentDownloads, applyContentLinkRewrites } from './content-links.js';
import { describeDownloadKind } from './external-files.js';

const YTDlpWrap = (YTDlpWrapPkg as any).default || YTDlpWrapPkg;

// ffmpeg-static is CJS whose typings confuse NodeNext interop; at runtime the
// default import is the binary path string, or null on unsupported platforms.
const ffmpegPath = ((ffmpegStaticPkg as any).default ?? ffmpegStaticPkg) as string | null;

// Anchored to the checkout (see PACKAGE_ROOT): a scheduler invoking the CLI
// from another working directory must reuse the managed yt-dlp binary, not
// try to download a fresh one into its own cwd.
const BIN_DIR = path.join(PACKAGE_ROOT, 'bin');
const YTDLP_PATH = path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

const IMG_SRC_REGEX = /(<img[^>]+src=")([^">]+)(")/g;

/** Video quality cap: a max height in pixels, or 'best' for no cap. */
export type VideoQuality = number | 'best';

export const DEFAULT_VIDEO_QUALITY: VideoQuality = 1080;

/** Progress snapshot emitted by yt-dlp while a video downloads. */
export type VideoProgress = {
    percent?: number;
    totalSize?: string;
    currentSpeed?: string;
    eta?: string;
};

// At the default lesson concurrency of 8, each yt-dlp process fetching 8
// fragments (-N 8) means up to 64 simultaneous connections to one video
// host — well into throttling territory. YouTube bot-detects it and Loom
// has answered it with sustained HTTP 500s, so the cap applies to every
// yt-dlp download regardless of host.
const videoProcessLimit = pLimit(3);

// Wall-clock stall watchdog for a single yt-dlp process: if it emits no
// output at all (no progress line, no yt-dlp event) for this long, it is
// treated as hung and killed so one dead download cannot stall the whole
// archive run. Reset on every event, so a slow-but-alive download (a large
// file mid-fragment, or a long exponential-backoff retry sleep) is never
// killed — only true silence trips it.
const VIDEO_STALL_TIMEOUT_MS = 180_000;

// Stall watchdog for a single asset (image / resource / Google export) stream.
// axios's `timeout` only bounds time-to-response; once bytes are flowing a CDN
// that stops sending mid-body would hang the pipeline forever. If no bytes are
// written for this long the request is aborted so the run keeps moving.
const ASSET_STALL_TIMEOUT_MS = 60_000;

// Time-to-first-response budget for export/archive downloads. Google generates
// PDF/XLSX/PPTX exports on the fly and GitHub assembles a source archive on
// request, so the first byte can take far longer than for a static CDN asset —
// the default 10s response timeout aborts large exports before they even
// begin. Once bytes flow, ASSET_STALL_TIMEOUT_MS governs.
export const EXPORT_RESPONSE_TIMEOUT_MS = 60_000;

/**
 * Strips the query string and hash from a URL for logging. Skool's HLS
 * stream URLs carry signed auth tokens in the query string; those must not
 * land in console output or logs.
 */
export function redactUrlForLog(url: string): string {
    try {
        const parsed = new URL(url);
        const hasQuery = parsed.search.length > 0 || parsed.hash.length > 0;
        return `${parsed.origin}${parsed.pathname}${hasQuery ? '?…' : ''}`;
    } catch {
        // Not parseable as a URL — truncate rather than risk echoing a token.
        return url.length > 100 ? `${url.substring(0, 97)}...` : url;
    }
}

/**
 * Build a collision-resistant local filename for a remote image URL.
 *
 * The name is `img_<first 10 hex chars of sha1(url)>_<sanitized basename>`,
 * so two different URLs sharing a basename never map to the same file.
 *
 * @param url - The remote image URL (must be http/https).
 * @returns The local filename, or `null` if the URL cannot be parsed.
 */
export function buildImageFilename(url: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    const hash = createHash('sha1').update(url).digest('hex').substring(0, 10);

    let basename = path.basename(parsed.pathname);
    // Strip anything unsafe for filesystems; keep alphanumerics, dot, dash, underscore.
    basename = basename.replace(/[^a-zA-Z0-9._-]/g, '_');
    // Guard against empty or dot-only basenames (e.g. URL path "/" or "/..").
    if (!basename || /^\.+$/.test(basename)) {
        basename = 'image';
    }

    return `img_${hash}_${basename}`;
}

/**
 * Rewrite every `<img src="...">` occurrence whose URL appears in the map.
 *
 * Replacement happens only within matched `src` attributes, so a URL that is
 * a prefix of another URL (or appears in surrounding text) is never corrupted.
 *
 * @param html - The HTML to rewrite.
 * @param urlToLocalPath - Map from remote URL to local relative path.
 * @returns The rewritten HTML.
 */
export function rewriteImageSrcs(html: string, urlToLocalPath: Map<string, string>): string {
    return html.replace(IMG_SRC_REGEX, (match, prefix: string, src: string, suffix: string) => {
        const localPath = urlToLocalPath.get(src);
        if (localPath === undefined) return match;
        return `${prefix}${localPath}${suffix}`;
    });
}
/**
 * Build the yt-dlp argument list for a single video download.
 *
 * Exported as a pure function so the argument wiring (notably
 * `--ffmpeg-location`) can be unit tested without spawning yt-dlp.
 *
 * @param url - The video URL to download.
 * @param outputPath - Absolute path of the target .mp4 file.
 * @param options - Optional paths discovered at runtime.
 * @param options.ffmpegLocation - Path to a managed ffmpeg binary
 *   (from `ffmpeg-static`), or `null` if none is available for this
 *   platform. When `null`, yt-dlp falls back to a system ffmpeg.
 * @param options.cookiesPath - Path to a Netscape cookies.txt file,
 *   or `null` to omit cookies.
 * @param options.quality - Max video height in pixels (default 1080), or
 *   'best' for the highest available. Numeric caps also prefer H.264/AAC so
 *   the resulting .mp4 plays everywhere; uncapped 'best' takes whatever
 *   codec is highest quality (e.g. 4K VP9 — huge files, patchy player
 *   support in an .mp4 container).
 * @returns The argument array to pass to yt-dlp.
 */
export function buildVideoArgs(
    url: string,
    outputPath: string,
    options: {
        ffmpegLocation?: string | null;
        cookiesPath?: string | null;
        quality?: VideoQuality;
    } = {}
): string[] {
    const quality = options.quality ?? DEFAULT_VIDEO_QUALITY;
    const args = [
        url,
        '-o', outputPath,
        '--add-header', 'Referer:https://www.skool.com/',
        '--add-header', 'User-Agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
        '--merge-output-format', 'mp4',
        '-N', '8',
        // Abort a dead connection instead of blocking forever: a fragment
        // socket that stops sending data is retried (per --retry-sleep) rather
        // than hanging the whole download. The wall-clock stall watchdog in
        // downloadVideo backstops cases yt-dlp's own timeout does not catch.
        '--socket-timeout', '30',
        // Throttling hosts (Loom returns sustained HTTP 500s) burn the
        // default instant retries in seconds; exponential backoff up to 30s
        // gives the host time to stop refusing.
        '--retry-sleep', 'fragment:exp=1:30',
        '--retry-sleep', 'http:exp=1:30',
        '--postprocessor-args', 'ffmpeg:-movflags +faststart'
    ];

    if (typeof quality === 'number') {
        args.push('-S', `res:${quality},vcodec:h264,acodec:m4a`);
    }

    if (options.ffmpegLocation) {
        args.push('--ffmpeg-location', options.ffmpegLocation);
    }

    if (options.cookiesPath) {
        args.push('--cookies', options.cookiesPath);
    }

    return args;
}

// yt-dlp errors that mean the source video is permanently gone (deleted, made
// private, channel terminated, region/ToS blocked) — retrying every run will
// never recover them, so the lesson is recorded as "unavailable at source"
// instead of being re-scraped forever. Kept deliberately narrow: anything not
// matched here (network errors, throttling, format issues, sign-in walls) is
// treated as transient and retried.
const PERMANENT_VIDEO_ERROR = /video unavailable|has been removed|removed by the uploader|this video is private|private video|no longer available|account (?:has been |associated with this video has been )?terminated|violat(?:ing|ion)|removed for violating/i;

/** Outcome class for a failed yt-dlp download: permanent vs worth retrying. */
export type VideoErrorKind = 'unavailable' | 'failed';

/**
 * Classifies raw yt-dlp error output as a permanent source-side failure
 * (`'unavailable'`) or a transient one worth retrying (`'failed'`).
 */
export function classifyVideoError(raw: string): VideoErrorKind {
    return PERMANENT_VIDEO_ERROR.test(raw) ? 'unavailable' : 'failed';
}

/**
 * Error thrown by {@link Downloader.downloadVideo} on a failed download.
 * `kind` drives the caller's policy: `'unavailable'` lessons are recorded and
 * not retried; `'failed'` lessons are marked for retry on the next run.
 * `detail` is the cleaned single-line yt-dlp reason.
 */
export class VideoDownloadError extends Error {
    constructor(readonly kind: VideoErrorKind, readonly detail: string) {
        super(detail);
        this.name = 'VideoDownloadError';
    }
}

export class Downloader {
    private ytDlp: any = null;
    private initPromise: Promise<void> | null = null;
    private logger: Logger;

    constructor(logger: Logger = createConsoleLogger()) {
        this.logger = logger;
    }

    async init() {
        if (this.initPromise) return this.initPromise;
        
        this.initPromise = (async () => {
            if (!fs.existsSync(BIN_DIR)) {
                await fs.ensureDir(BIN_DIR);
            }

            if (!fs.existsSync(YTDLP_PATH)) {
                this.logger.info('Downloading yt-dlp binary locally...');
                await YTDlpWrap.downloadFromGithub(YTDLP_PATH);
                if (process.platform !== 'win32') {
                    await fs.chmod(YTDLP_PATH, 0o755);
                }
            }
            this.ytDlp = new YTDlpWrap(YTDLP_PATH);
        })();

        return this.initPromise;
    }

    /**
     * Force-refreshes the managed yt-dlp binary to the latest GitHub release,
     * overwriting `bin/yt-dlp`. Fixes the recurring real-world failure where an
     * aging yt-dlp can no longer extract YouTube (the host changes faster than
     * a pinned binary). Returns the resolved binary path.
     */
    async updateBinary(): Promise<string> {
        if (!fs.existsSync(BIN_DIR)) await fs.ensureDir(BIN_DIR);
        this.logger.info('Updating yt-dlp to the latest GitHub release...');
        await YTDlpWrap.downloadFromGithub(YTDLP_PATH);
        if (process.platform !== 'win32') {
            await fs.chmod(YTDLP_PATH, 0o755);
        }
        this.ytDlp = new YTDlpWrap(YTDLP_PATH);
        const version = String(await this.ytDlp.getVersion().catch(() => 'unknown')).trim();
        this.logger.info(`✅ yt-dlp updated (version ${version}) at ${YTDLP_PATH}`);
        return YTDLP_PATH;
    }

    /**
     * Download a video via yt-dlp. Returns whether bytes were actually
     * fetched (`downloaded: false` means a non-empty file already existed),
     * so callers can report new media instead of conflating fetches with
     * skips.
     */
    async downloadVideo(
        url: string,
        outputDir: string,
        fileName: string,
        options: {
            logger?: Logger;
            quality?: VideoQuality;
            /** Called with each yt-dlp progress line (percent, speed, ETA). */
            onProgress?: (progress: VideoProgress) => void;
        } = {}
    ): Promise<{ downloaded: boolean; bytes: number }> {
        if (!this.ytDlp) await this.init();
        const logger = options.logger ?? this.logger;

        await fs.ensureDir(outputDir);
        const outputPath = path.join(outputDir, fileName);

        // Skip if video already exists
        if (fs.existsSync(outputPath)) {
            const stats = fs.statSync(outputPath);
            if (stats.size > 0) {
                logger.info(`    ⏭️  Video already exists, skipping download (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
                return { downloaded: false, bytes: stats.size };
            }
        }

        logger.info(`    ⬇️  Downloading video from ${redactUrlForLog(url)}`);

        // ffmpeg-static resolves to a bundled static ffmpeg binary, or null
        // on platforms it does not ship binaries for. Without ffmpeg, yt-dlp
        // cannot merge separate audio/video streams or apply +faststart.
        if (!ffmpegPath) {
            logger.warn(
                '    ⚠️ No bundled ffmpeg available for this platform. ' +
                'Stream merging requires ffmpeg — install it system-wide ' +
                'and ensure it is on your PATH.'
            );
        }

        const args = buildVideoArgs(url, outputPath, {
            ffmpegLocation: ffmpegPath,
            cookiesPath: fs.existsSync(COOKIES_TXT_PATH) ? COOKIES_TXT_PATH : null,
            quality: options.quality
        });

        // exec (vs execPromise) exposes yt-dlp's progress lines as events, so
        // long downloads are no longer silent for minutes. The wrapper emits
        // exactly one of 'close' (exit 0) or 'error' per process.
        const execWithProgress = () => new Promise<void>((resolve, reject) => {
            let lastLoggedQuarter = 0;
            let settled = false;
            const controller = new AbortController();
            let stallTimer: ReturnType<typeof setTimeout>;

            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(stallTimer);
                fn();
            };
            // Re-armed on every yt-dlp event; only true silence (a hung
            // process) lets it fire, which aborts the child via the signal.
            const armStall = () => {
                clearTimeout(stallTimer);
                stallTimer = setTimeout(() => finish(() => {
                    controller.abort();
                    reject(new Error(`Video download stalled (no output for ${VIDEO_STALL_TIMEOUT_MS / 1000}s): ${redactUrlForLog(url)}`));
                }), VIDEO_STALL_TIMEOUT_MS);
            };
            armStall();

            this.ytDlp!.exec(args, undefined, controller.signal)
                .on('ytDlpEvent', () => armStall())
                .on('progress', (progress: VideoProgress) => {
                    armStall();
                    options.onProgress?.(progress);
                    const percent = Number(progress.percent);
                    if (!Number.isFinite(percent)) return;
                    // Keep console noise low: one line at 25/50/75%.
                    const quarter = Math.floor(percent / 25);
                    if (quarter > lastLoggedQuarter && quarter < 4) {
                        lastLoggedQuarter = quarter;
                        const speed = progress.currentSpeed ? ` @ ${progress.currentSpeed}` : '';
                        const eta = progress.eta ? `, ETA ${progress.eta}` : '';
                        logger.info(`    … ${quarter * 25}%${speed}${eta}`);
                    }
                })
                .on('error', (error: Error) => finish(() => reject(error)))
                .on('close', () => finish(() => resolve()));
        });

        try {
            await videoProcessLimit(execWithProgress);
            logger.info(`    ✅ Video downloaded to ${outputDir}`);
            const stats = await fs.stat(outputPath).catch(() => null);
            return { downloaded: true, bytes: stats?.size ?? 0 };
        } catch (error) {
            // yt-dlp's message is multi-line ("Error code: 1\n\nStderr:\nERROR:
            // …"); surface the single ERROR line (or the last non-empty line)
            // instead of the raw blob, and classify it for the caller's policy.
            const raw = String((error as Error)?.message ?? error);
            const reason = (raw.match(/^ERROR:.*$/m)?.[0]
                ?? raw.split('\n').map(s => s.trim()).filter(Boolean).pop()
                ?? 'unknown error').trim();
            const kind = classifyVideoError(raw);
            if (kind === 'unavailable') {
                logger.warn(`    ⚠️ Video unavailable at source: ${reason}`);
            } else {
                logger.error(`    ⚠️ Error downloading video: ${reason}`);
            }
            throw new VideoDownloadError(kind, reason);
        }
    }

    /**
     * Download a single asset to `outputPath`.
     *
     * The body is streamed to `<outputPath>.tmp` and renamed onto the final
     * path only after the download completes, so an interrupted download never
     * leaves a partial file at the final path. Errors from either the response
     * stream or the file writer reject the returned promise.
     *
     * Resolves immediately (without contacting the server) if a non-empty file
     * already exists at the final path.
     *
     * Returns `true` when bytes were fetched, `false` when an existing file
     * made the download unnecessary.
     *
     * @param url - The asset URL to download.
     * @param outputPath - Absolute path the asset should land at.
     * @param options.rejectHtmlResponse - Throw if the server responds with
     *   `text/html`. Use for endpoints that serve a sign-in or error page
     *   with HTTP 200 instead of the expected file (e.g. Google's export
     *   URLs when sharing is restricted).
     * @param options.stallTimeoutMs - Abort the download if no bytes are
     *   written for this long (default {@link ASSET_STALL_TIMEOUT_MS}); guards
     *   against a CDN that stops sending mid-body. Exposed for tests.
     * @param options.responseTimeoutMs - Time-to-first-response budget (default
     *   10s). Raise it for export/archive endpoints (Google exports, GitHub
     *   source archives) that generate the file on the fly and are slow to
     *   start; see {@link EXPORT_RESPONSE_TIMEOUT_MS}.
     */
    async downloadAsset(
        url: string,
        outputPath: string,
        options: { rejectHtmlResponse?: boolean; stallTimeoutMs?: number; responseTimeoutMs?: number } = {}
    ): Promise<boolean> {
        await fs.ensureDir(path.dirname(outputPath));

        // Skip if asset already exists. Sound because partial downloads only
        // ever live at the .tmp path, never at the final path.
        if (fs.existsSync(outputPath)) {
            const stats = fs.statSync(outputPath);
            if (stats.size > 0) {
                return false; // Silently skip, caller will handle messaging
            }
        }

        // Abort handle for the stall watchdog below; also bounds time-to-response.
        const controller = new AbortController();
        // axios rejects on non-2xx status by default, so HTTP errors throw here.
        const response = await axios({
            url,
            method: 'GET',
            responseType: 'stream',
            headers: {
                'Referer': 'https://www.skool.com/',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
            },
            timeout: options.responseTimeoutMs ?? 10000,
            signal: controller.signal
        });

        if (options.rejectHtmlResponse) {
            const contentType = String(response.headers['content-type'] ?? '');
            if (contentType.startsWith('text/html')) {
                (response.data as Readable).destroy();
                throw new Error(
                    `Server returned an HTML page instead of a file (sign-in required or download disabled): ${url}`
                );
            }
        }

        // Unique per-call suffix: if two concurrent downloads ever target the
        // same final path, they must not race on a shared temp file (last
        // rename wins instead of ENOENT crashes).
        const tmpPath = `${outputPath}.${randomUUID().slice(0, 8)}.tmp`;
        const writeStream = fs.createWriteStream(tmpPath);

        // Stall watchdog: poll bytes written rather than listen on the source
        // stream (a 'data' listener would flip it to flowing mode and race
        // pipeline's own consumer). If the file stops growing for the timeout,
        // abort the request so the pipeline rejects instead of hanging.
        const stallMs = options.stallTimeoutMs ?? ASSET_STALL_TIMEOUT_MS;
        let lastBytes = 0;
        let lastProgress = Date.now();
        let stalled = false;
        const tick = setInterval(() => {
            if (writeStream.bytesWritten > lastBytes) {
                lastBytes = writeStream.bytesWritten;
                lastProgress = Date.now();
            } else if (Date.now() - lastProgress >= stallMs) {
                stalled = true;
                controller.abort();
            }
        }, Math.max(50, Math.min(1000, Math.floor(stallMs / 4))));

        try {
            // pipeline propagates errors from both the response stream and the
            // writer, and destroys both streams on failure.
            await pipeline(response.data as Readable, writeStream);
            try {
                await fs.move(tmpPath, outputPath, { overwrite: true });
            } catch (moveError) {
                // Windows fails a rename with EPERM/EBUSY while a concurrent
                // rename onto the same destination is in flight. If content
                // landed at the destination (someone else won), that IS the
                // requested outcome — clean up our copy and succeed.
                await new Promise(resolve => setTimeout(resolve, 100));
                const stats = await fs.stat(outputPath).catch(() => null);
                if (!stats || stats.size === 0) throw moveError;
                await fs.remove(tmpPath).catch(() => undefined);
            }
        } catch (error) {
            // Best-effort cleanup of the partial temp file; the original
            // download error is what the caller needs to see.
            await fs.remove(tmpPath).catch(() => undefined);
            if (stalled) {
                throw new Error(`Asset download stalled (no data for ${stallMs / 1000}s): ${url}`);
            }
            throw error;
        } finally {
            clearInterval(tick);
        }
        return true;
    }

    async localizeImages(html: string, outputDir: string, logger?: Logger): Promise<string> {
        const log = logger ?? this.logger;
        const assetsDir = path.join(outputDir, 'assets');
        const urlToLocalPath = new Map<string, string>();
        const tasks: { url: string; outputPath: string }[] = [];

        let match;
        const imgRegex = new RegExp(IMG_SRC_REGEX.source, 'g');
        while ((match = imgRegex.exec(html)) !== null) {
            const url = match[2];
            if (!url) continue;
            if (!url.startsWith('http')) continue;
            if (urlToLocalPath.has(url)) continue;

            const filename = buildImageFilename(url);
            if (filename === null) {
                log.warn(`      ⚠️ Skipping unparseable image URL: ${url}`);
                continue;
            }

            urlToLocalPath.set(url, `assets/${filename}`);
            tasks.push({ url, outputPath: path.join(assetsDir, filename) });
        }

        const processedHtml = rewriteImageSrcs(html, urlToLocalPath);

        if (tasks.length > 0) {
            log.info(`      🖼️  Localizing ${tasks.length} images...`);
            await Promise.all(tasks.map(task =>
                this.downloadAsset(task.url, task.outputPath).catch(() =>
                    log.warn(`      ⚠️ Failed to localize image: ${task.url}`)
                )
            ));
        }

        return processedHtml;
    }

    /**
     * Downloads localizable files *linked from lesson content* (not
     * resource-panel attachments) into `<outputDir>/resources/` and rewrites
     * their anchors to the local copies. Handles Google Docs/Sheets/Slides,
     * Google Drive files, and GitHub repositories (see
     * {@link detectDownloadableLink}).
     *
     * Each distinct source is fetched once even when linked many times; a
     * restricted file (export/download returns a sign-in page) is left as its
     * original external link rather than failing the lesson — these are
     * best-effort, exactly like external resources.
     *
     * `options.usedFileNames` are filenames already taken in the lesson's
     * `resources/` folder (the attachment names), so localized files never
     * collide with them.
     *
     * Returns the rewritten HTML, the local filenames created (for the lesson
     * manifest), and counts of newly fetched files and failures.
     */
    async localizeContentLinks(
        html: string,
        outputDir: string,
        options: { usedFileNames?: Iterable<string>; logger?: Logger } = {}
    ): Promise<{ html: string; files: string[]; downloaded: number; failures: number }> {
        const log = options.logger ?? this.logger;
        const docs = planContentDownloads(html, options.usedFileNames);
        if (docs.length === 0) {
            return { html, files: [], downloaded: 0, failures: 0 };
        }

        const resourcesDir = path.join(outputDir, 'resources');
        log.info(`      🔗 Localizing ${docs.length} linked file${docs.length === 1 ? '' : 's'}...`);

        const rewrites = new Map<string, string>();
        const files: string[] = [];
        let downloaded = 0;
        let failures = 0;

        await Promise.all(docs.map(async (doc) => {
            const outputPath = path.join(resourcesDir, doc.file);
            try {
                if (await this.downloadAsset(doc.url, outputPath, {
                    rejectHtmlResponse: true,
                    responseTimeoutMs: EXPORT_RESPONSE_TIMEOUT_MS
                })) {
                    downloaded += 1;
                }
                files.push(doc.file);
                const local = `resources/${encodeURIComponent(doc.file)}`;
                for (const href of doc.hrefs) rewrites.set(href, local);
            } catch {
                failures += 1;
                log.warn(`      ⚠️ Could not download linked ${describeDownloadKind(doc.kind)} "${doc.label}" (sign-in required or download disabled) — keeping external link.`);
            }
        }));

        return { html: applyContentLinkRewrites(html, rewrites), files, downloaded, failures };
    }
}
