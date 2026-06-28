import { Scraper, Module } from './scraper.js';
import { Downloader, VideoDownloadError, EXPORT_RESPONSE_TIMEOUT_MS, type VideoQuality } from './downloader.js';
import { regenerateIndex } from './regenerate-index.js';
import { regenerateGroupIndex } from './regenerate-group-index.js';
import { reconcileLessonDirs, type ExpectedLesson } from './reconcile-lessons.js';
import { extractGroupSlug, reconcileGroupDir } from './reconcile-group.js';
import { createConsoleLogger, withPrefix, type Logger } from './logger.js';
import { detectDownloadableLink, describeDownloadKind } from './external-files.js';
import {
    assignResourceFileNames,
    buildVideoFileName,
    escapeHtml,
    fileHasContent,
    formatBytes,
    isLessonDirComplete,
    sanitizeName,
    writeAtomicJson,
    type CourseManifest,
    type LessonManifest
} from './shared.js';
import fs from 'fs-extra';
import path from 'path';
import pLimit from 'p-limit';

const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 16;

let activeOutputDir: string | null = null;
let activeGroupDir: string | null = null;
let shutdownHandlersRegistered = false;

function registerShutdownHandlers(logger: Logger) {
    if (shutdownHandlersRegistered) return;
    shutdownHandlersRegistered = true;

    const handleShutdown = async (signal: string) => {
        if (!activeOutputDir) {
            process.exit(0);
            return;
        }
        logger.warn(`\n🛑 Caught ${signal}. Regenerating index before exit...`);
        try {
            await regenerateIndex(activeOutputDir);
            if (activeGroupDir) {
                await regenerateGroupIndex(activeGroupDir);
            }
        } catch (err) {
            logger.error('⚠️ Failed to regenerate index during shutdown.', err);
        } finally {
            process.exit(0);
        }
    };

    process.once('SIGINT', () => { void handleShutdown('SIGINT'); });
    process.once('SIGTERM', () => { void handleShutdown('SIGTERM'); });
}

export type DownloadMode = 'auto' | 'course' | 'lesson';

export type DownloadCallbacks = {
    onCourseStart?: (info: {
        courseName: string;
        groupName: string;
        modulesCount: number;
        lessonsCount: number;
        outputDir: string;
        targetLessonId: string | null;
        lessonDestination?: {
            moduleIndex: number;
            moduleTitle: string;
            moduleDirName: string;
            lessonIndex: number;
            lessonTitle: string;
            lessonDirName: string;
            lessonOutputDir: string;
            lessonRelativePath: string;
        } | null;
    }) => void;
    onLessonStart?: (info: {
        moduleIndex: number;
        lessonIndex: number;
        lessonTitle: string;
    }) => void;
    onLessonComplete?: (info: {
        moduleIndex: number;
        lessonIndex: number;
        lessonTitle: string;
        hasVideo: boolean;
        resourcesCount: number;
    }) => void;
    onLessonError?: (info: {
        moduleIndex: number;
        lessonIndex: number;
        lessonTitle: string;
        error: unknown;
    }) => void;
    onCourseComplete?: (summary: DownloadSummary) => void;
};

export type DownloadOptions = {
    url: string;
    outputDir?: string;
    concurrency?: number;
    mode?: DownloadMode;
    lessonId?: string | null;
    logger?: Logger;
    callbacks?: DownloadCallbacks;
    suppressIndexLogs?: boolean;
    runTasks?: (tasks: LessonTask[], concurrency: number) => Promise<void>;
    /**
     * Re-scrape lessons even when their manifest says they are complete.
     * Without this, lessons whose video/resources are all on disk are
     * skipped without opening a browser page (fast resume).
     */
    force?: boolean;
    /** Max video height (default 1080) or 'best' for no cap. */
    quality?: VideoQuality;
    /**
     * Reuse an existing scraper (and its browser) instead of launching a
     * fresh Chromium per course. The caller keeps ownership: the scraper is
     * not closed when the download finishes.
     */
    scraper?: Scraper;
    /**
     * Skip regenerating the group-level index. Multi-course runs pass this
     * and regenerate the group index once at the end instead of rescanning
     * every course directory after each course.
     */
    skipGroupIndex?: boolean;
};

export type DownloadSummary = {
    courseName: string;
    groupName: string;
    outputDir: string;
    modulesCount: number;
    lessonsCount: number;
    completedLessons: number;
    failedLessons: number;
    /** Lessons skipped because they were already complete on disk. */
    skippedLessons: number;
    /** Resources that failed to download across all lessons. */
    failedResources: number;
    /**
     * Lessons whose video is missing from the backup (extraction or download
     * failed) even though the lesson itself completed.
     */
    failedVideos: number;
    /**
     * Lessons whose video is permanently gone at the source (deleted/private).
     * Recorded and shown as a gap, but not retried on subsequent runs.
     */
    unavailableVideos: number;
    /** Videos actually fetched this run (existing files don't count). */
    downloadedVideos: number;
    /** Total size in bytes of videos fetched this run. */
    downloadedVideoBytes: number;
    /** Resources actually fetched this run (existing files don't count). */
    downloadedResources: number;
    /** Folders moved to a new index-title name by the reconcile pass. */
    movedLessonDirs: number;
    /** Duplicate lesson folders removed by the reconcile pass. */
    removedDuplicateDirs: number;
    /** Folders on disk whose lesson no longer exists in the course. */
    orphanLessonDirs: number;
    targetLessonId: string | null;
};

export type LessonTask = {
    title: string;
    run: (onStatus?: (message: string) => void) => Promise<void>;
};

/**
 * Returns the file extension of a URL's pathname, falling back to `.jpg`
 * when the URL is invalid, has no extension, or the extension is
 * implausibly long (more than 5 characters including the dot).
 *
 * Exported for unit testing.
 */
export function getUrlExtension(url: string): string {
    try {
        const ext = path.extname(new URL(url).pathname);
        if (ext && ext.length <= 5) return ext;
    } catch (err) {
        // Ignore parsing errors, fallback below.
    }
    return '.jpg';
}

/**
 * Resolves the target lesson id for a download: an explicit `lessonId`
 * option wins, then the `md`/`lesson` query parameters of `url`. Returns
 * null in course mode; throws in lesson mode when no id can be found.
 *
 * Exported for unit testing.
 */
export function resolveTargetLessonId(
    url: string,
    mode: DownloadMode,
    explicitLessonId?: string | null
): string | null {
    if (mode === 'course') return null;

    let targetLessonId = explicitLessonId ?? null;
    try {
        const urlObj = new URL(url);
        if (!targetLessonId) {
            targetLessonId = urlObj.searchParams.get('md') || urlObj.searchParams.get('lesson');
        }
    } catch (err) {
        // Ignore parsing errors, caller will validate.
    }

    if (mode === 'lesson' && !targetLessonId) {
        throw new Error('Lesson mode requires a lesson id in the URL or explicit lessonId option.');
    }

    return targetLessonId;
}

function normalizeConcurrency(value: number | undefined) {
    if (!Number.isFinite(value) || value === undefined) return DEFAULT_CONCURRENCY;
    const floored = Math.floor(value);
    if (floored <= 0) return DEFAULT_CONCURRENCY;
    return Math.min(MAX_CONCURRENCY, floored);
}

async function runConcurrent(tasks: Array<() => Promise<void>>, concurrency: number) {
    if (tasks.length === 0) return;
    const limit = pLimit(Math.max(1, concurrency));
    await Promise.all(tasks.map(task => limit(task)));
}

/**
 * Returns the lesson's manifest when the lesson is verifiably complete on
 * disk (see {@link isLessonDirComplete}), so the whole lesson can be skipped
 * without opening a browser page. Manifests written before the
 * `resourceFiles` field existed cannot prove their resources are on disk,
 * so they are treated as incomplete and re-scraped once (which upgrades
 * them).
 */
async function readCompleteLessonManifest(lessonDir: string): Promise<LessonManifest | null> {
    let manifest: LessonManifest;
    try {
        manifest = await fs.readJson(path.join(lessonDir, 'lesson.json'));
    } catch {
        return null;
    }
    return isLessonDirComplete(lessonDir, manifest) ? manifest : null;
}

export async function downloadCourse(options: DownloadOptions): Promise<DownloadSummary> {
    const logger = options.logger ?? createConsoleLogger();
    const concurrency = normalizeConcurrency(options.concurrency);
    const mode = options.mode ?? 'auto';
    const inputUrl = options.url.replace(/\\/g, '');

    let classroomUrl = inputUrl;
    try {
        classroomUrl = new URL(inputUrl).toString();
    } catch (err) {
        throw new Error(`Invalid URL: ${inputUrl}`);
    }

    const targetLessonId = resolveTargetLessonId(classroomUrl, mode, options.lessonId);
    classroomUrl = classroomUrl.split('?')[0];

    const scraper = options.scraper ?? new Scraper(logger);
    const ownsScraper = !options.scraper;
    const downloader = new Downloader(logger);

    let completedLessons = 0;
    let failedLessons = 0;
    let skippedLessons = 0;
    let failedResources = 0;
    let failedVideos = 0;
    let unavailableVideos = 0;
    let downloadedVideos = 0;
    let downloadedVideoBytes = 0;
    let downloadedResources = 0;

    try {
        logger.info('🚀 Fetching course structure...');
        let { modules, courseName, groupName, courseImageUrl } = await scraper.parseClassroom(classroomUrl);

        if (modules.length === 0) {
            throw new Error('No modules found. Are you sure this is a classroom URL and you are logged in?');
        }

        if (targetLessonId) {
            logger.info(`📍 Single lesson mode: Finding lesson ${targetLessonId}...`);
            let found = false;
            for (const module of modules) {
                const lesson = module.lessons.find(l => l.id === targetLessonId);
                if (lesson) {
                    module.lessons = [lesson];
                    modules = [module];
                    found = true;
                    break;
                }
            }

            if (!found) {
                throw new Error(`Could not find lesson with ID ${targetLessonId} in this classroom.`);
            }

            logger.info(`✅ Found lesson: ${modules[0].lessons[0].title}`);
        } else {
            logger.info(`✅ Found ${modules.length} modules.`);
        }

        const sanitizedGroupName = sanitizeName(groupName);
        const sanitizedCourseName = sanitizeName(courseName);

        const defaultOutputDir = path.join(
            process.cwd(),
            'downloads',
            sanitizedGroupName,
            sanitizedCourseName
        );

        const outputOverride =
            options.outputDir && options.outputDir !== 'undefined'
                ? options.outputDir
                : undefined;
        // On the default path this tool owns the group folder layout, so a
        // group renamed on Skool (or archived under its URL slug by an older
        // version) is moved to the current display name instead of being
        // re-downloaded from scratch. An explicit outputDir is the caller's
        // layout — callers like the multi-course CLI reconcile their own root.
        if (!outputOverride) {
            await reconcileGroupDir(
                path.join(process.cwd(), 'downloads'),
                groupName,
                extractGroupSlug(classroomUrl),
                logger
            );
        }
        const baseOutputDir = outputOverride || defaultOutputDir;
        if (!baseOutputDir) {
            throw new Error('Output directory resolution failed.');
        }

        await fs.ensureDir(baseOutputDir);
        activeOutputDir = baseOutputDir;
        activeGroupDir = path.dirname(baseOutputDir);
        registerShutdownHandlers(logger);

        const courseInfo: Array<{
            title: string;
            lessons: any[];
            totalLessons: number;
            mIndex: number;
            moduleDirName: string;
        }> = modules.map(m => ({
            title: m.title,
            lessons: [] as any[],
            totalLessons: m.lessons.length,
            mIndex: m.index,
            moduleDirName: m.root ? '' : `${m.index}-${sanitizeName(m.title)}`
        }));

        let lessonDestination: {
            moduleIndex: number;
            moduleTitle: string;
            moduleDirName: string;
            lessonIndex: number;
            lessonTitle: string;
            lessonDirName: string;
            lessonOutputDir: string;
            lessonRelativePath: string;
        } | null = null;

        if (targetLessonId && modules[0]?.lessons?.length) {
            const module = modules[0];
            const lesson = module.lessons[0];
            const moduleInfo = courseInfo[0];
            const lessonIndex = lesson.index ?? 1;
            const lessonDirName = `${lessonIndex}-${sanitizeName(lesson.title)}`;
            const lessonOutputDir = path.join(baseOutputDir, moduleInfo.moduleDirName, lessonDirName);
            lessonDestination = {
                moduleIndex: moduleInfo.mIndex,
                moduleTitle: moduleInfo.title,
                moduleDirName: moduleInfo.moduleDirName,
                lessonIndex,
                lessonTitle: lesson.title,
            lessonDirName,
            lessonOutputDir,
            lessonRelativePath: moduleInfo.moduleDirName
                ? `${moduleInfo.moduleDirName}/${lessonDirName}/index.html`
                : `${lessonDirName}/index.html`
        };
    }

        const totalLessons = modules.reduce((sum, module) => sum + module.lessons.length, 0);
        options.callbacks?.onCourseStart?.({
            courseName,
            groupName,
            modulesCount: modules.length,
            lessonsCount: totalLessons,
            outputDir: baseOutputDir,
            targetLessonId,
            lessonDestination
        });

        let courseImagePath: string | undefined;
        if (courseImageUrl) {
            try {
                const assetsDir = path.join(baseOutputDir, 'assets');
                await fs.ensureDir(assetsDir);
                const ext = getUrlExtension(courseImageUrl);
                const localName = `course-cover${ext}`;
                const localPath = path.join(assetsDir, localName);
                await downloader.downloadAsset(courseImageUrl, localPath);
                courseImagePath = `assets/${localName}`;
            } catch (err) {
                logger.warn('⚠️ Failed to download course image, continuing without it.');
            }
        }

        const courseManifest: CourseManifest = {
            courseName,
            groupName,
            courseImageUrl,
            courseImagePath,
            modules: courseInfo.map(m => ({
                index: m.mIndex,
                title: m.title,
                moduleDirName: m.moduleDirName,
                root: modules.find(mod => mod.index === m.mIndex)?.root
            })),
            updatedAt: new Date().toISOString()
        };

        await writeAtomicJson(path.join(baseOutputDir, '.course.json'), courseManifest);

        // Reconcile existing folders with the fetched structure BEFORE any
        // download decision: courses that insert lessons at the top shift
        // every index, and without this rename pass each shift re-downloads
        // the entire course into duplicate folders.
        const expectedLessons: ExpectedLesson[] = modules.flatMap((module, i) => {
            const mInfo = courseInfo[i];
            return module.lessons.map(lesson => ({
                lessonId: lesson.id,
                lessonIndex: lesson.index ?? 1,
                title: lesson.title,
                moduleIndex: mInfo.mIndex,
                moduleTitle: mInfo.title,
                moduleDirName: mInfo.moduleDirName
            }));
        });
        const reconcile = await reconcileLessonDirs(baseOutputDir, expectedLessons, {
            logger,
            // Single-lesson mode only knows about one lesson; everything else
            // on disk would be falsely reported as orphaned.
            reportOrphans: !targetLessonId
        });
        if (reconcile.movedDirs > 0 || reconcile.removedDuplicates > 0) {
            logger.info(
                `🔀 Reconciled lesson folders: ${reconcile.movedDirs} moved (index shift), ` +
                `${reconcile.removedDuplicates} duplicates removed, ${reconcile.renamedVideos} videos renamed.`
            );
        }

        const tasks: LessonTask[] = [];

        for (let i = 0; i < modules.length; i++) {
            const module = modules[i];
            const mInfo = courseInfo[i];
            const moduleDir = mInfo.moduleDirName ? path.join(baseOutputDir, mInfo.moduleDirName) : baseOutputDir;
            if (mInfo.moduleDirName) {
                await fs.ensureDir(moduleDir);
            }

            for (const lesson of module.lessons) {
                const lIndex = lesson.index ?? 1;
                const taskTitle = `[${mInfo.mIndex}.${lIndex}] ${lesson.title}`;
                tasks.push({
                    title: taskTitle,
                    run: async (onStatus) => {
                        const updateStatus = (message?: string) => {
                            if (!onStatus || !message) return;
                            onStatus(message);
                        };
                        const lessonDirName = `${lIndex}-${sanitizeName(lesson.title)}`;
                        const lessonDir = path.join(moduleDir, lessonDirName);
                        const lessonTag = `[${mInfo.mIndex}.${lIndex}]`;
                        const lessonLogger = withPrefix(logger, `  ${lessonTag} `);

                        options.callbacks?.onLessonStart?.({
                            moduleIndex: mInfo.mIndex,
                            lessonIndex: lIndex,
                            lessonTitle: lesson.title
                        });

                        if (!options.force) {
                            const existingManifest = await readCompleteLessonManifest(lessonDir);
                            if (existingManifest) {
                                skippedLessons += 1;
                                completedLessons += 1;
                                logger.info(`  ⏭️  ${lessonTag} ${lesson.title} — already complete, skipping (use --force to re-download)`);
                                updateStatus('Already complete, skipped.');
                                options.callbacks?.onLessonComplete?.({
                                    moduleIndex: mInfo.mIndex,
                                    lessonIndex: lIndex,
                                    lessonTitle: lesson.title,
                                    hasVideo: existingManifest.hasVideo,
                                    resourcesCount: existingManifest.resourcesCount
                                });
                                return;
                            }
                        }

                        logger.info(`\n  📄 Processing ${lessonTag} ${lesson.title}`);

                        try {
                            updateStatus('Loading lesson data...');
                            await fs.ensureDir(lessonDir);

                            const resourcesDir = path.join(lessonDir, 'resources');
                            let existingResourceFiles = new Set<string>();
                            try {
                                existingResourceFiles = new Set(await fs.readdir(resourcesDir));
                            } catch {
                                // No resources directory yet.
                            }

                            const lessonData = await scraper.extractLessonData(lesson.url, {
                                logger: lessonLogger,
                                existingResourceFiles
                            });

                            updateStatus('Localizing images...');
                            const localizedHtml = await downloader.localizeImages(lessonData.contentHtml || '', lessonDir, lessonLogger);

                            let hasVideo = false;
                            // Extraction failure (native video, no stream URL) also
                            // counts: the manifest must not claim completeness, so
                            // the next run retries the lesson.
                            let videoFailed = Boolean(lessonData.videoExtractionFailed);
                            // Set when the source video is permanently gone (deleted/
                            // private). Recorded but, unlike videoFailed, does not keep
                            // the lesson incomplete — retrying never recovers it.
                            let videoUnavailable = false;
                            let videoUnavailableReason: string | undefined;
                            // Title-based video name; archives downloaded before this
                            // scheme keep their `video.mp4` and are never re-fetched.
                            let videoFile = buildVideoFileName(lIndex, lesson.title);
                            if (!fileHasContent(path.join(lessonDir, videoFile)) &&
                                fileHasContent(path.join(lessonDir, 'video.mp4'))) {
                                videoFile = 'video.mp4';
                            }
                            if (lessonData.videoLink) {
                                try {
                                    updateStatus('Downloading video...');
                                    const videoResult = await downloader.downloadVideo(lessonData.videoLink, lessonDir, videoFile, {
                                        logger: lessonLogger,
                                        quality: options.quality,
                                        onProgress: (progress) => {
                                            const percent = Number(progress.percent);
                                            if (!Number.isFinite(percent)) return;
                                            const speed = progress.currentSpeed ? ` @ ${progress.currentSpeed}` : '';
                                            const eta = progress.eta ? `, ETA ${progress.eta}` : '';
                                            updateStatus(`Downloading video... ${Math.floor(percent)}%${speed}${eta}`);
                                        }
                                    });
                                    hasVideo = true;
                                    if (videoResult.downloaded) {
                                        downloadedVideos += 1;
                                        downloadedVideoBytes += videoResult.bytes;
                                    }
                                } catch (err) {
                                    if (err instanceof VideoDownloadError && err.kind === 'unavailable') {
                                        videoUnavailable = true;
                                        videoUnavailableReason = err.detail;
                                        lessonLogger.warn(`    ⚠️ Video unavailable at source for ${lesson.title} — recorded; not retried.`);
                                    } else {
                                        videoFailed = true;
                                        lessonLogger.warn(`    ⚠️ Failed to download video for ${lesson.title}`);
                                    }
                                }
                            }

                            const resourcesHtml: string[] = [];
                            const resourceFiles: string[] = [];
                            let lessonResourceFailures = 0;
                            if (lessonData.resources && lessonData.resources.length > 0) {
                                await fs.ensureDir(resourcesDir);

                                // Unique local filename per resource — lessons can
                                // attach several files with the same name (e.g.
                                // multiple SKILL.md files).
                                const resourceFileNames = assignResourceFileNames(lessonData.resources);

                                const resTasks = lessonData.resources.map(async (res) => {
                                    if (res.isExternal) {
                                        const externalUrl = res.downloadUrl;
                                        if (!externalUrl) return null;

                                        // Google Docs/Sheets/Slides, Google Drive files, and
                                        // GitHub repos can be localized via their unauthenticated
                                        // download endpoints; other external hosts stay link-only.
                                        const downloadable = detectDownloadableLink(externalUrl);
                                        if (downloadable) {
                                            const baseName = sanitizeName(res.title);
                                            const ext = downloadable.extension;
                                            const safeFileName = ext
                                                ? (baseName.toLowerCase().endsWith(`.${ext}`) ? baseName : `${baseName}.${ext}`)
                                                : baseName;
                                            const resPath = path.join(resourcesDir, safeFileName);
                                            try {
                                                updateStatus('Downloading resources...');
                                                lessonLogger.info(`    ⬇️  Downloading ${describeDownloadKind(downloadable.kind)}: ${res.title}`);
                                                if (await downloader.downloadAsset(downloadable.url, resPath, {
                                                    rejectHtmlResponse: true,
                                                    responseTimeoutMs: EXPORT_RESPONSE_TIMEOUT_MS
                                                })) {
                                                    downloadedResources += 1;
                                                }
                                                resourceFiles.push(safeFileName);
                                                return `<li><a href="resources/${encodeURIComponent(safeFileName)}" target="_blank">${escapeHtml(res.title)}</a></li>`;
                                            } catch (err) {
                                                lessonLogger.warn(`    ⚠️ Could not download ${describeDownloadKind(downloadable.kind)} "${res.title}" (sign-in required or download disabled) — keeping external link; offline backup is incomplete.`);
                                            }
                                        }
                                        lessonLogger.info(`    🔗 External resource linked: ${res.title}`);
                                        return `<li><a href="${escapeHtml(externalUrl)}" target="_blank">${escapeHtml(res.title)} (External)</a></li>`;
                                    }

                                    const safeFileName = resourceFileNames.get(res)!;
                                    const resPath = path.join(resourcesDir, safeFileName);

                                    if (fileHasContent(resPath)) {
                                        lessonLogger.info(`    ⏭️  Resource already exists, skipping: ${res.title}`);
                                        resourceFiles.push(safeFileName);
                                        return `<li><a href="resources/${encodeURIComponent(safeFileName)}" target="_blank">${escapeHtml(res.title)}</a></li>`;
                                    }

                                    if (!res.downloadUrl) {
                                        lessonResourceFailures += 1;
                                        lessonLogger.warn(`    ⚠️  No download URL for resource ${res.title} — it stays missing from the offline backup.`);
                                        return `<li>${escapeHtml(res.title)} (not downloaded — no download URL)</li>`;
                                    }

                                    try {
                                        updateStatus('Downloading resources...');
                                        lessonLogger.info(`    ⬇️  Downloading resource: ${res.title}`);
                                        if (await downloader.downloadAsset(res.downloadUrl, resPath)) {
                                            downloadedResources += 1;
                                        }
                                        resourceFiles.push(safeFileName);
                                        return `<li><a href="resources/${encodeURIComponent(safeFileName)}" target="_blank">${escapeHtml(res.title)}</a></li>`;
                                    } catch (err) {
                                        lessonResourceFailures += 1;
                                        lessonLogger.warn(`    ⚠️  Failed to download resource ${res.title}: ${String(err)}`);
                                        // Keep the resource visible on the lesson page so the
                                        // gap is discoverable; re-running the download retries it.
                                        return `<li>${escapeHtml(res.title)} (download failed — re-run the downloader to retry)</li>`;
                                    }
                                });

                                const results = await Promise.all(resTasks);
                                results.forEach(r => { if (r) resourcesHtml.push(r); });
                            }

                            // Localizable files linked inline in the lesson body
                            // (Google Docs/Drive files/GitHub repos, not resource
                            // attachments) are downloaded into the same resources/
                            // folder and their links rewritten. Restricted files stay
                            // as external links. Localized files join resourceFiles so
                            // completeness verifies them.
                            updateStatus('Localizing linked files...');
                            const contentResult = await downloader.localizeContentLinks(localizedHtml, lessonDir, {
                                usedFileNames: resourceFiles,
                                logger: lessonLogger
                            });
                            downloadedResources += contentResult.downloaded;
                            for (const file of contentResult.files) {
                                if (!resourceFiles.includes(file)) resourceFiles.push(file);
                            }

                            const isRootLesson = mInfo.moduleDirName.length === 0;
                            const groupLink = isRootLesson ? '../../index.html' : '../../../index.html';
                            const courseLink = isRootLesson ? '../index.html' : '../../index.html';
                            const moduleBreadcrumb = isRootLesson
                                ? ''
                                : `<span>/</span><span>${escapeHtml(module.title)}</span>`;

                            const htmlContent = `
                            <!DOCTYPE html>
                            <html>
                            <head>
                                <meta charset="UTF-8">
                                <meta name="viewport" content="width=device-width, initial-scale=1">
                                <title>${escapeHtml(lessonData.title)}</title>
                                <style>
                                    :root {
                                        --bg: #f6f3ee;
                                        --panel: #ffffff;
                                        --panel-2: #f6f7fb;
                                        --text: #14161d;
                                        --muted: #5b6271;
                                        --accent: #3b82f6;
                                        --ring: rgba(20,22,29,0.08);
                                        --shadow: 0 16px 32px rgba(15, 23, 42, 0.12);
                                    }
                                    * { box-sizing: border-box; }
                                    body {
                                        margin: 0;
                                        font-family: "Space Grotesk", "Manrope", "Segoe UI", sans-serif;
                                        background: linear-gradient(160deg, #fdfdfd 0%, #eff2fb 100%);
                                        color: var(--text);
                                        line-height: 1.7;
                                    }
                                    .page { max-width: 980px; margin: 48px auto 80px; padding: 0 22px; }
                                    .breadcrumb {
                                        font-size: 0.95rem;
                                        color: var(--muted);
                                        margin-bottom: 16px;
                                        display: flex;
                                        flex-wrap: wrap;
                                        gap: 8px;
                                        align-items: center;
                                    }
                                    .breadcrumb a { color: var(--accent); text-decoration: none; font-weight: 600; }
                                    .breadcrumb span { color: var(--muted); }
                                    .container {
                                        background: var(--panel);
                                        padding: 34px;
                                        border-radius: 20px;
                                        border: 1px solid rgba(20,22,29,0.05);
                                        box-shadow:
                                            0 25px 45px rgba(15, 23, 42, 0.18),
                                            0 10px 20px rgba(15, 23, 42, 0.08);
                                    }
                                    h1 { margin: 0 0 16px 0; font-size: clamp(1.8rem, 3vw, 2.6rem); }
                                    video {
                                        width: 100%;
                                        border-radius: 14px;
                                        margin: 10px 0 26px;
                                        display: block;
                                        box-shadow: 0 10px 24px rgba(15, 23, 42, 0.2);
                                        background: #000;
                                    }
                                    img { max-width: 100%; border-radius: 10px; height: auto; margin: 14px 0; }
                                    .content { font-size: 1.05rem; }
                                    .content p { margin-bottom: 1.2em; }
                                    .video-missing {
                                        background: #fff4e5;
                                        border: 1px solid #f0c089;
                                        color: #7a4a00;
                                        padding: 14px 16px;
                                        border-radius: 12px;
                                        margin: 10px 0 26px;
                                        font-weight: 600;
                                    }
                                    .resources {
                                        background: var(--panel-2);
                                        padding: 18px;
                                        border-radius: 14px;
                                        border: 1px solid var(--ring);
                                        margin-top: 28px;
                                    }
                                    .resources h3 { margin: 0 0 10px 0; color: var(--accent); }
                                    .resources ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
                                    .resources a {
                                        color: #1f3d7a;
                                        font-weight: 600;
                                        display: inline-flex;
                                        align-items: center;
                                        gap: 8px;
                                        text-decoration: none;
                                    }
                                    .resources a::before { content: "📁"; }
                                    a { color: var(--accent); text-decoration: none; word-break: break-word; }
                                    a:hover { text-decoration: underline; }
                                    .nav { margin-top: 28px; padding-top: 16px; border-top: 1px solid rgba(20,22,29,0.08); }
                                </style>
                            </head>
                            <body>
                                <div class="page">
                                    <div class="breadcrumb">
                                        <a href="${groupLink}">${escapeHtml(groupName)}</a>
                                        <span>/</span>
                                        <a href="${courseLink}">${escapeHtml(courseName)}</a>
                                        ${moduleBreadcrumb}
                                        <span>/</span>
                                        <span>${escapeHtml(lessonData.title)}</span>
                                    </div>
                                    <div class="container">
                                        <h1>${escapeHtml(lessonData.title)}</h1>
                                        ${hasVideo
                                            ? `<video controls src="${encodeURIComponent(videoFile)}"></video>`
                                            : videoUnavailable
                                                ? `<p class="video-missing">⚠️ This lesson's video is no longer available at the source (removed or made private). ${escapeHtml(videoUnavailableReason ?? '')}</p>`
                                                : ''}
                                        <div class="content">
                                            ${contentResult.html}
                                        </div>
                                        ${resourcesHtml.length > 0 ? `
                                        <div class="resources">
                                            <h3>Resources / Attachments</h3>
                                            <ul>
                                                ${resourcesHtml.join('')}
                                            </ul>
                                        </div>
                                        ` : ''}
                                        <div class="nav">
                                            <a href="${courseLink}">Back to Course Index</a>
                                        </div>
                                    </div>
                                </div>
                            </body>
                            </html>
                        `;

                            await fs.writeFile(path.join(lessonDir, 'index.html'), htmlContent);

                            updateStatus('Saving metadata...');
                            const lessonManifest: LessonManifest = {
                                lessonId: lesson.id,
                                title: lesson.title,
                                moduleIndex: mInfo.mIndex,
                                moduleTitle: mInfo.title,
                                lessonIndex: lIndex,
                                moduleDirName: mInfo.moduleDirName,
                                lessonDirName,
                                relativePath: mInfo.moduleDirName
                                    ? `${mInfo.moduleDirName}/${lessonDirName}/index.html`
                                    : `${lessonDirName}/index.html`,
                                hasVideo,
                                videoFile: hasVideo ? videoFile : undefined,
                                resourcesCount: resourcesHtml.length,
                                resourceFiles,
                                videoFailed: videoFailed || undefined,
                                videoUnavailable: videoUnavailable || undefined,
                                videoUnavailableReason: videoUnavailableReason,
                                resourceFailures: lessonResourceFailures || undefined,
                                updatedAt: new Date().toISOString()
                            };

                            await writeAtomicJson(path.join(lessonDir, 'lesson.json'), lessonManifest);

                            completedLessons += 1;
                            failedResources += lessonResourceFailures;
                            if (videoFailed) failedVideos += 1;
                            if (videoUnavailable) unavailableVideos += 1;
                            options.callbacks?.onLessonComplete?.({
                                moduleIndex: mInfo.mIndex,
                                lessonIndex: lIndex,
                                lessonTitle: lesson.title,
                                hasVideo,
                                resourcesCount: resourcesHtml.length
                            });
                        } catch (err) {
                            failedLessons += 1;
                            options.callbacks?.onLessonError?.({
                                moduleIndex: mInfo.mIndex,
                                lessonIndex: lIndex,
                                lessonTitle: lesson.title,
                                error: err
                            });
                            lessonLogger.error(`    ⚠️ Error processing lesson ${lesson.title}: ${String(err)}`);
                        }
                    }
                });
            }
        }

        if (options.runTasks) {
            await options.runTasks(tasks, concurrency);
        } else {
            await runConcurrent(tasks.map(task => () => task.run()), concurrency);
        }
        // The index is regenerated once per course (plus on SIGINT/SIGTERM via
        // the shutdown handler) — not after every lesson, which rescanned the
        // whole tree N times and flooded the log.
        await regenerateIndex(baseOutputDir, { silent: options.suppressIndexLogs });
        if (!options.skipGroupIndex) {
            await regenerateGroupIndex(activeGroupDir ?? path.dirname(baseOutputDir), { silent: options.suppressIndexLogs });
        }

        const summary: DownloadSummary = {
            courseName,
            groupName,
            outputDir: baseOutputDir,
            modulesCount: modules.length,
            lessonsCount: totalLessons,
            completedLessons,
            failedLessons,
            skippedLessons,
            failedResources,
            failedVideos,
            unavailableVideos,
            downloadedVideos,
            downloadedVideoBytes,
            downloadedResources,
            movedLessonDirs: reconcile.movedDirs,
            removedDuplicateDirs: reconcile.removedDuplicates,
            orphanLessonDirs: reconcile.orphanDirs.length,
            targetLessonId
        };

        options.callbacks?.onCourseComplete?.(summary);

        logger.info('\n✨ All downloads complete!');
        if (downloadedVideos > 0 || downloadedResources > 0) {
            logger.info(`⬇️  New media: ${downloadedVideos} video${downloadedVideos === 1 ? '' : 's'} (${formatBytes(downloadedVideoBytes)}), ${downloadedResources} resource${downloadedResources === 1 ? '' : 's'}.`);
        } else if (completedLessons - skippedLessons > 0) {
            logger.info('⬇️  No new media — existing files verified.');
        }
        if (skippedLessons > 0) {
            logger.info(`⏭️  ${skippedLessons} of ${totalLessons} lessons were already complete and skipped (use --force to re-download).`);
        }
        if (failedVideos > 0) {
            logger.warn(`⚠️ ${failedVideos} video${failedVideos === 1 ? '' : 's'} missing from the backup (extraction or download failed) — re-run to retry.`);
        }
        if (unavailableVideos > 0) {
            logger.warn(`🚫 ${unavailableVideos} video${unavailableVideos === 1 ? '' : 's'} unavailable at the source (removed/private) — recorded, not retried.`);
        }
        if (failedResources > 0) {
            logger.warn(`⚠️ ${failedResources} resource${failedResources === 1 ? '' : 's'} failed to download — re-run to retry.`);
        }
        logger.info(`Check your files in: ${baseOutputDir}`);

        return summary;
    } finally {
        if (ownsScraper) {
            await scraper.close();
        }
    }
}
