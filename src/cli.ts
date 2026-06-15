import { intro, outro, select, text, confirm, spinner, isCancel, cancel, log, multiselect } from '@clack/prompts';
import pc from 'picocolors';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs-extra';
import { Listr, PRESET_TIMER } from 'listr2';
import { downloadCourse, type DownloadMode, type DownloadSummary } from './index.js';
import { Downloader, type VideoQuality } from './downloader.js';
import { login, getAuthStatus } from './auth.js';
import { regenerateIndex } from './regenerate-index.js';
import { regenerateGroupIndex } from './regenerate-group-index.js';
import { migrateVideoNames } from './migrate-video-names.js';
import { Scraper, type CourseLibraryResult, type CourseListItem } from './scraper.js';
import { formatBytes, sanitizeName } from './shared.js';
import { createConsoleLogger, type Logger } from './logger.js';
import { extractGroupSlug, reconcileGroupDir } from './reconcile-group.js';

export type CliArgs = {
    command?: 'login' | 'download' | 'regenerate-index' | 'migrate-video-names' | 'list' | 'all' | 'update-ytdlp' | 'help';
    migrateDir?: string;
    url?: string;
    outputDir?: string;
    concurrency?: number;
    mode?: DownloadMode;
    lessonId?: string | null;
    regenerateDir?: string;
    force?: boolean;
    quality?: VideoQuality;
};

function showHelp() {
    console.log(`\nSkool Downloader\n\nUsage:\n  skool                          Interactive mode\n  skool login                    Log in to Skool\n  skool list                     List the communities your account belongs to\n  skool all                      Archive every community your account belongs to\n  skool <classroom-url>          Download a course\n  skool <group-classroom-url>    Download all courses in a community\n  skool <lesson-url>             Download a single lesson (URL with ?md=)\n  skool regenerate-index         Regenerate all course indexes\n  skool migrate-video-names <dir>  Rename legacy video.mp4 files to lesson-title names\n  skool update-ytdlp             Update the bundled yt-dlp binary to the latest release\n\nOptions:\n  -o, --output <dir>             Output directory (course root)\n  -c, --concurrency <number>     Lesson concurrency (default: 8)\n  -q, --quality <height|best>    Max video height, e.g. 1080 (default) or 'best'\n  --force                        Re-scrape lessons even if already complete on disk\n  --course                       Force course mode (ignore ?md=)\n  --lesson                       Force lesson mode\n  --lesson-id <id>               Explicit lesson id\n  -h, --help                     Show help\n`);
}

/**
 * Parses raw CLI arguments into a {@link CliArgs} structure.
 *
 * Pure function (aside from warning on unrecognized flags via stderr);
 * exported for unit testing.
 */
export function parseArgs(args: string[]): CliArgs {
    const parsed: CliArgs = {};

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === 'login') {
            parsed.command = 'login';
            continue;
        }
        if (arg === 'list') {
            parsed.command = 'list';
            continue;
        }
        if (arg === 'all') {
            parsed.command = 'all';
            continue;
        }
        if (arg === 'update-ytdlp') {
            parsed.command = 'update-ytdlp';
            continue;
        }
        if (arg === 'regenerate-index') {
            parsed.command = 'regenerate-index';
            if (args[i + 1] !== undefined) {
                parsed.regenerateDir = args[i + 1];
                i++;
            }
            continue;
        }
        if (arg === 'migrate-video-names') {
            parsed.command = 'migrate-video-names';
            if (args[i + 1] !== undefined) {
                parsed.migrateDir = args[i + 1];
                i++;
            }
            continue;
        }
        if (arg === '-h' || arg === '--help') {
            parsed.command = 'help';
            continue;
        }
        if (arg === '--force') {
            parsed.force = true;
            continue;
        }
        if (arg === '-q' || arg === '--quality') {
            const next = args[i + 1];
            if (next === 'best') {
                parsed.quality = 'best';
            } else {
                const height = next ? Number.parseInt(next, 10) : Number.NaN;
                if (Number.isFinite(height) && height > 0) {
                    parsed.quality = height;
                } else {
                    console.error(`Warning: invalid --quality value "${next ?? ''}" ignored (use a height like 1080, or 'best').`);
                }
            }
            i++;
            continue;
        }
        if (arg === '--course') {
            parsed.mode = 'course';
            continue;
        }
        if (arg === '--lesson') {
            parsed.mode = 'lesson';
            continue;
        }
        if (arg === '--lesson-id') {
            parsed.lessonId = args[i + 1];
            i++;
            continue;
        }
        if (arg === '-o' || arg === '--output') {
            parsed.outputDir = args[i + 1];
            i++;
            continue;
        }
        if (arg === '-c' || arg === '--concurrency') {
            const next = args[i + 1];
            parsed.concurrency = next ? Number.parseInt(next, 10) : undefined;
            i++;
            continue;
        }
        if (arg.startsWith('-')) {
            console.error(`Warning: unrecognized flag "${arg}" ignored.`);
            continue;
        }
        if (!parsed.url && arg.startsWith('http')) {
            parsed.url = arg;
            parsed.command = 'download';
            continue;
        }
    }

    return parsed;
}

function handleCancel(value: unknown) {
    if (isCancel(value)) {
        cancel('Operation cancelled.');
        process.exit(0);
    }
}

function buildInteractiveLogger(): Logger {
    return {
        info: () => {},
        debug: () => {},
        warn: (message) => log.warn(message),
        error: (message, error) => {
            if (error) {
                log.error(`${message} ${String(error)}`);
            } else {
                log.error(message);
            }
        }
    };
}

function formatExpiry(expiresAt?: Date) {
    if (!expiresAt) return 'unknown time';
    return expiresAt.toLocaleString();
}

function isClassroomRootUrl(value: string) {
    try {
        const url = new URL(value);
        const parts = url.pathname.split('/').filter(Boolean);
        const classroomIndex = parts.indexOf('classroom');
        return classroomIndex !== -1 && classroomIndex === parts.length - 1;
    } catch {
        return false;
    }
}

async function ensureLogin(): Promise<boolean> {
    const status = await getAuthStatus();
    if (status.status === 'valid') {
        if (status.expiresAt) {
            log.info(`Using saved login (expires ${formatExpiry(status.expiresAt)}).`);
        } else {
            log.info('Using saved login.');
        }
        return true;
    }

    let promptMessage = 'No saved login session found. Open a browser to log in now?';
    if (status.status === 'expired') {
        promptMessage = `Saved login expired on ${formatExpiry(status.expiresAt)}. Log in again now?`;
    } else if (status.status === 'no-expiry') {
        promptMessage = 'Saved login has no expiry info. Log in again now?';
    } else if (status.status === 'invalid') {
        promptMessage = 'Saved login could not be validated. Log in again now?';
    }

    // Without a terminal (cron, CI, piped stdin) a confirm() prompt hangs
    // forever — and the login flow needs a visible browser anyway. Fail fast
    // with instructions instead.
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        log.error(
            `${promptMessage.split('?')[0]}. ` +
            'Run `skool login` in an interactive terminal first, then retry.'
        );
        return false;
    }

    const shouldLogin = await confirm({ message: promptMessage, initialValue: true });
    handleCancel(shouldLogin);

    if (shouldLogin) {
        await login();
        return true;
    }

    log.warn('Login required to continue.');
    return false;
}

function createTaskRunner() {
    return async (tasks: { title: string; run: (onStatus?: (message: string) => void) => Promise<void> }[], concurrency: number) => {
        const list = new Listr(
            tasks.map((entry) => ({
                title: entry.title,
                task: async (_ctx, task) => {
                    task.output = 'Starting...';
                    await entry.run((message) => {
                        if (message) task.output = message;
                    });
                }
            })),
            {
                concurrent: concurrency,
                exitOnError: false,
                rendererOptions: {
                    timer: PRESET_TIMER,
                    collapseErrors: false,
                    collapseSubtasks: false
                }
            }
        );

        // Listr.run() finalizes rendering internally (renderer.end() is called
        // on both success and error paths), so no manual cleanup is needed.
        await list.run();
        process.stdout.write('\n');
        await new Promise(resolve => setTimeout(resolve, 0));
    };
}

async function fetchCourseLibrary(url: string, logger: Logger, scraper?: Scraper): Promise<CourseLibraryResult> {
    // With a caller-provided scraper the browser stays open for the course
    // downloads that follow; otherwise launch and close one here.
    if (scraper) {
        return scraper.parseCourseLibrary(url);
    }
    const ownScraper = new Scraper(logger);
    try {
        return await ownScraper.parseCourseLibrary(url);
    } finally {
        await ownScraper.close();
    }
}

/**
 * Prints a run-wide summary after a multi-course download, so per-course
 * results that scrolled past are rolled up in one place.
 */
function printRunSummary(
    summaries: DownloadSummary[],
    failedCourses: number,
    lockedCourses: number,
    print: (message: string) => void = console.log
) {
    const total = (pick: (s: DownloadSummary) => number) =>
        summaries.reduce((sum, s) => sum + pick(s), 0);

    const lessons = total(s => s.lessonsCount);
    const skipped = total(s => s.skippedLessons);
    const processed = total(s => s.completedLessons) - skipped;
    const failedLessons = total(s => s.failedLessons);
    const failedVideos = total(s => s.failedVideos);
    const unavailableVideos = total(s => s.unavailableVideos);
    const failedResources = total(s => s.failedResources);
    const newVideos = total(s => s.downloadedVideos);
    const newVideoBytes = total(s => s.downloadedVideoBytes);
    const newResources = total(s => s.downloadedResources);
    const moved = total(s => s.movedLessonDirs);
    const removedDuplicates = total(s => s.removedDuplicateDirs);
    const orphans = total(s => s.orphanLessonDirs);

    print('\n──── Run summary ────');
    print(`Courses: ${summaries.length} completed, ${failedCourses} failed, ${lockedCourses} locked (skipped)`);
    print(`Lessons: ${lessons} total — ${processed} processed, ${skipped} already complete, ${failedLessons} failed`);
    if (newVideos > 0 || newResources > 0) {
        print(`New media: ${newVideos} video${newVideos === 1 ? '' : 's'} (${formatBytes(newVideoBytes)}), ${newResources} resource${newResources === 1 ? '' : 's'}`);
    } else if (processed > 0) {
        print('New media: none — processed lessons only refreshed metadata, existing files verified.');
    }
    if (failedVideos > 0 || failedResources > 0) {
        print(`Missing from backup: ${failedVideos} videos, ${failedResources} resources — re-run to retry.`);
    }
    if (unavailableVideos > 0) {
        print(`Unavailable at source: ${unavailableVideos} video${unavailableVideos === 1 ? '' : 's'} removed/private on the host — recorded, not retried.`);
    }
    if (moved > 0 || removedDuplicates > 0) {
        print(`Reconciled: ${moved} folders renamed (index shift), ${removedDuplicates} duplicates removed.`);
    }
    if (orphans > 0) {
        print(`${orphans} folder${orphans === 1 ? '' : 's'} on disk no longer exist in their course (kept; see warnings above).`);
    }
}

function buildCourseHint(course: CourseListItem) {
    const parts: string[] = [];
    if (course.numModules) {
        parts.push(`${course.numModules} modules`);
    }
    if (course.hasAccess === false) {
        parts.push('locked');
    }
    if (course.privacy === 1) {
        parts.push('private');
    }
    return parts.length > 0 ? parts.join(' · ') : undefined;
}

function filterAccessibleCourses(courses: CourseListItem[]) {
    const isLocked = (course: CourseListItem) => course.hasAccess === false || (course.privacy ?? 0) > 0;
    const accessible = courses.filter(course => !isLocked(course));
    const locked = courses.filter(course => isLocked(course));
    return { accessible, locked };
}

function resolveCourseOutputDir(outputRoot: string, groupName: string, courseName: string) {
    return path.join(outputRoot, sanitizeName(groupName), sanitizeName(courseName));
}

async function runInteractive() {
    intro(pc.cyan('Skool Downloader'));

    const action = await select({
        message: 'What would you like to do?',
        options: [
            { value: 'download-course', label: 'Download a full course' },
            { value: 'download-multi', label: 'Download multiple courses' },
            { value: 'download-lesson', label: 'Download a single lesson' },
            { value: 'login', label: 'Log in to Skool' },
            { value: 'regenerate-index', label: 'Regenerate all course indexes' },
            { value: 'exit', label: 'Exit' }
        ]
    });
    handleCancel(action);
    const actionValue = action as 'download-course' | 'download-multi' | 'download-lesson' | 'login' | 'regenerate-index' | 'exit';

    if (actionValue === 'exit') {
        outro('See you next time.');
        return;
    }

    if (actionValue === 'login') {
        const loginSpinner = spinner();
        loginSpinner.start('Opening login browser...');
        await login();
        loginSpinner.stop('Login saved.');
        outro('Session ready for downloads.');
        return;
    }

    if (actionValue === 'regenerate-index') {
        await regenerateAllIndexes();
        outro('Indexes regenerated.');
        return;
    }

    const loggedIn = await ensureLogin();
    if (!loggedIn) {
        outro('Login required. Exiting.');
        return;
    }

    let concurrency = 8;
    if (actionValue === 'download-course' || actionValue === 'download-multi') {
        const concurrencyChoice = await select({
            message: 'Lesson concurrency',
            options: [
                { value: 2, label: '2 (gentle)' },
                { value: 4, label: '4 (steady)' },
                { value: 8, label: '8 (fast)' },
                { value: 12, label: '12 (very fast)' }
            ],
            initialValue: 8
        });
        handleCancel(concurrencyChoice);
        concurrency = Number(concurrencyChoice);
    }

    const interactiveLogger = buildInteractiveLogger();
    const runTasks = createTaskRunner();

    if (actionValue === 'download-multi') {
        const urlInput = await text({
            message: 'Community classroom URL',
            placeholder: 'https://www.skool.com/community/classroom',
            validate(value) {
                if (!value || !value.startsWith('http')) return 'Please enter a valid URL.';
                return undefined;
            }
        });
        handleCancel(urlInput);
        const url = String(urlInput);

        const outputDir = await text({
            message: 'Custom output directory (leave empty for default downloads/)',
            placeholder: path.join(process.cwd(), 'downloads')
        });
        handleCancel(outputDir);
        const outputDirValue = typeof outputDir === 'string' ? outputDir.trim() : '';
        const outputRoot = outputDirValue.length > 0 ? outputDirValue : undefined;

        // One browser for the library fetch and every selected course.
        const sharedScraper = new Scraper(interactiveLogger);
        try {
            const librarySpinner = spinner();
            librarySpinner.start('Fetching courses...');
            let library: CourseLibraryResult;
            try {
                library = await fetchCourseLibrary(url, interactiveLogger, sharedScraper);
                librarySpinner.stop(`Found ${library.courses.length} courses.`);
            } catch (err) {
                librarySpinner.stop('Failed to fetch courses.');
                log.error(`Unable to load course list: ${String(err)}`);
                outro('Could not fetch courses.');
                return;
            }

            const { accessible, locked } = filterAccessibleCourses(library.courses);
            if (accessible.length === 0) {
                log.warn('No accessible courses found to download.');
                outro('Nothing to download.');
                return;
            }

            if (locked.length > 0) {
                log.warn(`Locked courses (no access):`);
                for (const course of locked) {
                    log.warn(`  🔒 ${course.title}`);
                }
            }

            const courseOptions = accessible.map(course => ({
                value: course.key,
                label: course.title,
                hint: buildCourseHint(course)
            }));

            const accessibleKeys = new Set(accessible.map(course => course.key));

            const selection = await multiselect({
                message: 'Select courses to download',
                options: courseOptions,
                initialValues: courseOptions.map(option => option.value).filter(key => accessibleKeys.has(key))
            });
            handleCancel(selection);

            const selectedKeys = new Set(selection as string[]);
            const selectedCourses = accessible.filter(course => selectedKeys.has(course.key));

            if (selectedCourses.length === 0) {
                log.warn('No courses selected.');
                outro('Nothing to download.');
                return;
            }

            let failedCourses = 0;
            const summaries: DownloadSummary[] = [];

            if (outputRoot) {
                await reconcileGroupDir(outputRoot, library.groupName, extractGroupSlug(url), {
                    info: (message) => log.info(message),
                    warn: (message) => log.warn(message),
                    error: (message) => log.error(message),
                    debug: () => {}
                });
            }

            for (const course of selectedCourses) {
                log.info(`\n${pc.bold(course.title)} ${pc.dim(`· ${library.groupName}`)}`);
                try {
                    const summary = await downloadCourse({
                        url: course.url,
                        outputDir: outputRoot ? resolveCourseOutputDir(outputRoot, library.groupName, course.title) : undefined,
                        concurrency,
                        mode: 'course',
                        logger: interactiveLogger,
                        suppressIndexLogs: true,
                        runTasks,
                        scraper: sharedScraper,
                        skipGroupIndex: true,
                        callbacks: {
                            onCourseStart: ({ modulesCount, lessonsCount, outputDir: resolvedDir }) => {
                                log.info(`${modulesCount} modules · ${lessonsCount} lessons`);
                                log.info(`Course will save to: ${resolvedDir}`);
                            }
                        }
                    });
                    summaries.push(summary);

                    if (summary.failedLessons > 0) {
                        log.warn(`${summary.failedLessons} lessons had errors. You can rerun the download to fill gaps.`);
                    }
                } catch (err) {
                    failedCourses += 1;
                    log.error(`Failed to download course ${course.title}: ${String(err)}`);
                }
            }

            if (summaries.length > 0) {
                await regenerateGroupIndex(path.dirname(summaries[0].outputDir), { silent: true });
            }

            printRunSummary(summaries, failedCourses, locked.length, (message) => log.info(message));

            outro('All selected courses processed.');
        } finally {
            await sharedScraper.close();
        }
        return;
    }

    const urlInput = await text({
        message: actionValue === 'download-course' ? 'Course classroom URL' : 'Lesson URL (with ?md=...)',
        placeholder: 'https://www.skool.com/community/classroom/abcdef',
        validate(value) {
            if (!value || !value.startsWith('http')) return 'Please enter a valid URL.';
            return undefined;
        }
    });
    handleCancel(urlInput);
    const url = String(urlInput);

    const outputDir = await text({
        message: 'Custom output directory (leave empty for default)',
        placeholder: path.join(process.cwd(), 'downloads')
    });
    handleCancel(outputDir);

    const lessonId: string | null = null;
    const outputDirValue = typeof outputDir === 'string' ? outputDir.trim() : '';

    const summary = await downloadCourse({
        url: url.trim(),
        outputDir: outputDirValue.length > 0 ? outputDirValue : undefined,
        concurrency: actionValue === 'download-lesson' ? 1 : concurrency,
        mode: actionValue === 'download-lesson' ? 'lesson' : 'course',
        lessonId,
        logger: interactiveLogger,
        suppressIndexLogs: true,
        runTasks,
        callbacks: {
            onCourseStart: ({ courseName, groupName, modulesCount, lessonsCount, outputDir: resolvedDir, targetLessonId, lessonDestination }) => {
                log.info(`${pc.bold(courseName)} ${groupName ? pc.dim(`· ${groupName}`) : ''}`);
                log.info(`${modulesCount} modules · ${lessonsCount} lessons`);
                if (targetLessonId) {
                    log.info(`Single lesson id: ${targetLessonId}`);
                }
                log.info(`Course will save to: ${resolvedDir}`);
                if (lessonDestination) {
                    log.info(`Lesson folder: ${lessonDestination.lessonOutputDir}`);
                    log.info(`Lesson page: ${path.join(lessonDestination.lessonOutputDir, 'index.html')}`);
                    log.info('Lesson assets: "<lesson title>.mp4" video (if present) and resources/ folder');
                }
            }
        }
    });

    if (summary.failedLessons > 0) {
        log.warn(`${summary.failedLessons} lessons had errors. You can rerun the download to fill gaps.`);
    }

    outro('All set!');
    console.log(`Files are ready at:\n${summary.outputDir}`);
}

async function regenerateAllIndexes() {
    const downloadsRoot = path.join(process.cwd(), 'downloads');
    const rootExists = await fs.pathExists(downloadsRoot);
    if (!rootExists) {
        console.log(`Downloads folder not found: ${downloadsRoot}`);
        return;
    }

    const groupEntries = await fs.readdir(downloadsRoot, { withFileTypes: true });
    const groupDirs = groupEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));

    if (groupDirs.length === 0) {
        console.log('No group folders found to regenerate.');
        return;
    }

    let regeneratedCourses = 0;
    let regeneratedGroups = 0;

    for (const groupDir of groupDirs) {
        const groupPath = path.join(downloadsRoot, groupDir.name);
        const courseEntries = await fs.readdir(groupPath, { withFileTypes: true });
        const courseDirs = courseEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));

        if (courseDirs.length === 0) continue;

        for (const courseDir of courseDirs) {
            const coursePath = path.join(groupPath, courseDir.name);
            await regenerateIndex(coursePath, { silent: true });
            regeneratedCourses += 1;
        }

        await regenerateGroupIndex(groupPath, { silent: true });
        regeneratedGroups += 1;
    }

    console.log(`Regenerated ${regeneratedCourses} course indexes across ${regeneratedGroups} groups.`);
}

async function runWithArgs(args: CliArgs) {
    if (args.command === 'help') {
        showHelp();
        return;
    }

    if (args.command === 'login') {
        await login();
        return;
    }

    if (args.command === 'update-ytdlp') {
        await new Downloader(createConsoleLogger()).updateBinary();
        return;
    }

    if (args.command === 'list') {
        const loggedIn = await ensureLogin();
        if (!loggedIn) {
            console.log('Login required. Exiting.');
            process.exitCode = 1;
            return;
        }
        const scraper = new Scraper(createConsoleLogger({ silent: true }));
        try {
            const memberships = await scraper.listMemberships();
            console.log(`\nYour communities (${memberships.length}):\n`);
            const nameWidth = Math.max(...memberships.map(m => m.displayName.length));
            for (const membership of memberships) {
                console.log(`  ${membership.displayName.padEnd(nameWidth)}  ${membership.classroomUrl}`);
            }
            console.log('\nPass any classroom URL to `skool <url>` to archive that community,');
            console.log('or run `skool all` to archive every one of them.');
        } finally {
            await scraper.close();
        }
        return;
    }

    if (args.command === 'regenerate-index') {
        if (!args.regenerateDir) {
            await regenerateAllIndexes();
            return;
        }

        await regenerateIndex(args.regenerateDir);
        await regenerateGroupIndex(path.dirname(args.regenerateDir));
        return;
    }

    if (args.command === 'migrate-video-names') {
        const rootDir = args.migrateDir || path.join(process.cwd(), 'downloads');
        await migrateVideoNames(rootDir);
        return;
    }

    if (args.command === 'all') {
        const loggedIn = await ensureLogin();
        if (!loggedIn) {
            console.log('Login required. Exiting.');
            process.exitCode = 1;
            return;
        }
        const sharedScraper = new Scraper(createConsoleLogger());
        try {
            const memberships = await sharedScraper.listMemberships();
            console.log(`Archiving ${memberships.length} communities from your account...`);

            const summaries: DownloadSummary[] = [];
            let failedCourses = 0;
            let lockedCourses = 0;
            for (const membership of memberships) {
                console.log(pc.bold(`\n════ ${membership.displayName} ════`));
                try {
                    const result = await downloadCommunityCourses(membership.classroomUrl, args, sharedScraper);
                    summaries.push(...result.summaries);
                    failedCourses += result.failedCourses;
                    lockedCourses += result.lockedCourses;
                } catch (err) {
                    failedCourses += 1;
                    console.error(`Failed to archive community ${membership.displayName}: ${String(err)}`);
                }
            }

            printRunSummary(summaries, failedCourses, lockedCourses);
            if (failedCourses > 0) {
                process.exitCode = 1;
            }
        } finally {
            await sharedScraper.close();
        }
        return;
    }

    if (args.command === 'download' && args.url) {
        const loggedIn = await ensureLogin();
        if (!loggedIn) {
            console.log('Login required. Exiting.');
            // Non-zero so schedulers see "nothing was archived" as a failure
            // instead of a silent success.
            process.exitCode = 1;
            return;
        }
        if (isClassroomRootUrl(args.url)) {
            // One browser for the whole run: the library fetch and every
            // course download share it instead of relaunching Chromium per
            // course. A console logger (not the quiet clack one) keeps the
            // scraper's per-course lines ("Navigating to...", "Course
            // detected: ...") in this flow's plain-console output.
            const sharedScraper = new Scraper(createConsoleLogger());
            try {
                const result = await downloadCommunityCourses(args.url, args, sharedScraper);
                printRunSummary(result.summaries, result.failedCourses, result.lockedCourses);
                if (result.failedCourses > 0) {
                    process.exitCode = 1;
                }
            } finally {
                await sharedScraper.close();
            }
            return;
        }

        await downloadCourse({
            url: args.url,
            outputDir: args.outputDir,
            concurrency: args.concurrency,
            mode: args.mode,
            lessonId: args.lessonId,
            force: args.force,
            quality: args.quality
        });
        return;
    }

    await runInteractive();
}

/**
 * Downloads every accessible course of one community, sharing `scraper`'s
 * browser. Used by the classroom-root URL flow and by `skool all`.
 */
async function downloadCommunityCourses(
    classroomUrl: string,
    args: CliArgs,
    scraper: Scraper
): Promise<{ summaries: DownloadSummary[]; failedCourses: number; lockedCourses: number }> {
    const library = await fetchCourseLibrary(classroomUrl, buildInteractiveLogger(), scraper);
    const outputRoot = args.outputDir && args.outputDir !== 'undefined' ? args.outputDir : undefined;
    let failedCourses = 0;
    const summaries: DownloadSummary[] = [];
    const { accessible, locked } = filterAccessibleCourses(library.courses);

    if (locked.length > 0) {
        console.warn(`Skipping ${locked.length} locked course${locked.length === 1 ? '' : 's'} (no access):`);
        for (const course of locked) {
            console.warn(`  🔒 ${course.title}`);
        }
    }

    if (accessible.length === 0) {
        console.warn('No accessible courses found to download.');
        return { summaries, failedCourses, lockedCourses: locked.length };
    }

    // A group renamed on Skool (or archived under its URL slug by an older
    // version) gets its existing folder renamed here instead of the whole
    // community re-downloading into a new one.
    if (outputRoot) {
        await reconcileGroupDir(outputRoot, library.groupName, extractGroupSlug(classroomUrl), createConsoleLogger());
    }

    for (const course of accessible) {
        console.log(pc.bold(`\n📘 ${course.title}`));
        try {
            const summary = await downloadCourse({
                url: course.url,
                outputDir: outputRoot ? resolveCourseOutputDir(outputRoot, library.groupName, course.title) : undefined,
                concurrency: args.concurrency,
                mode: 'course',
                force: args.force,
                quality: args.quality,
                scraper,
                // Regenerated once after the loop instead of rescanning
                // every course directory per course.
                skipGroupIndex: true
            });
            summaries.push(summary);
        } catch (err) {
            failedCourses += 1;
            console.error(`Failed to download course ${course.title}: ${String(err)}`);
        }
    }

    if (summaries.length > 0) {
        await regenerateGroupIndex(path.dirname(summaries[0].outputDir));
    }

    return { summaries, failedCourses, lockedCourses: locked.length };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    await runWithArgs(args);
}

// Only run the CLI when this module is the entrypoint (direct `tsx src/cli.ts`
// or via bin/skool.js). Importing it — e.g. from tests — must not start
// prompts or downloads.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    // A crash must never be silent: without these handlers an uncaught
    // exception or rejection from deep inside Playwright/yt-dlp can kill the
    // process with nothing in the log but a truncated line.
    process.on('uncaughtException', (error) => {
        console.error('❌ Fatal uncaught exception:', error);
        process.exit(1);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('❌ Fatal unhandled rejection:', reason);
        process.exit(1);
    });

    main().catch((error) => {
        console.error('❌ An error occurred:', error);
        process.exit(1);
    });
}
