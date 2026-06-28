/**
 * Unified detection of external links that can be turned into a local file:
 * Google Docs/Sheets/Slides (export endpoints), Google Drive files (direct
 * download), and GitHub repositories (default-branch source archive).
 *
 * Both the resource-panel flow and the inline lesson-body link localizer use
 * {@link detectDownloadableLink} so the three sources are handled identically
 * wherever a link appears. Hosts that aren't downloadable (Notion, Dropbox,
 * plain external pages, …) return `null` and stay external links.
 */

import { buildGoogleExportInfo, buildGoogleDriveInfo } from './google-export.js';
import { buildGithubRepoInfo } from './github-export.js';

export type DownloadableKind = 'google-editor' | 'google-drive' | 'github-repo';

export interface DownloadableLink {
    /** Unauthenticated URL the file/archive is fetched from. */
    url: string;
    /**
     * Forced file extension for naming (no leading dot), or `null` to keep the
     * label's own extension — Drive files have an unknown type until fetched.
     */
    extension: string | null;
    /** Stable identity for deduping the same source across URL variants. */
    key: string;
    /** Human label used when an anchor's text is itself a bare URL. */
    defaultLabel: string;
    /** Source class, used for log messages. */
    kind: DownloadableKind;
}

/** Short ID fragment for a fallback label (`Google Doc 1AbC_dEf-12`). */
function shortId(id: string): string {
    return id.slice(0, 12);
}

/**
 * If `url` can be localized to a file, return how to fetch and name it;
 * otherwise `null`. Editor docs are tried first, then Drive files, then GitHub
 * repos — the three detectors key off different hosts, so the order only
 * matters for documents reachable via more than one shape.
 */
export function detectDownloadableLink(url: string): DownloadableLink | null {
    const editor = buildGoogleExportInfo(url);
    if (editor) {
        const id = editor.exportUrl.match(/\/d\/([^/]+)/)?.[1] ?? 'file';
        const kindName = editor.extension === 'pdf'
            ? 'Google Doc'
            : editor.extension === 'xlsx'
                ? 'Google Sheet'
                : 'Google Slides';
        return {
            url: editor.exportUrl,
            extension: editor.extension,
            key: editor.exportUrl,
            defaultLabel: `${kindName} ${shortId(id)}`,
            kind: 'google-editor',
        };
    }

    const drive = buildGoogleDriveInfo(url);
    if (drive) {
        return {
            url: drive.downloadUrl,
            extension: null,
            key: `drive:${drive.id}`,
            defaultLabel: `Google Drive file ${shortId(drive.id)}`,
            kind: 'google-drive',
        };
    }

    const repo = buildGithubRepoInfo(url);
    if (repo) {
        return {
            url: repo.archiveUrl,
            extension: 'zip',
            key: `github:${repo.owner}/${repo.repo}`,
            defaultLabel: `${repo.owner}-${repo.repo}`,
            kind: 'github-repo',
        };
    }

    return null;
}

/** Human phrase for a download kind, used in progress and warning lines. */
export function describeDownloadKind(kind: DownloadableKind): string {
    switch (kind) {
        case 'google-editor':
            return 'Google document';
        case 'google-drive':
            return 'Google Drive file';
        case 'github-repo':
            return 'GitHub repository';
    }
}
