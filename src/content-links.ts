/**
 * Localization of downloadable links embedded *inside* lesson body content
 * (TipTap link marks), as opposed to resource-panel attachments.
 *
 * Lesson content from {@link parseTipTapContent} renders link marks as plain
 * `<a href="…">` anchors. This module finds the anchors that point at a
 * localizable source — Google Docs/Sheets/Slides, Google Drive files, or
 * GitHub repositories (see {@link detectDownloadableLink}) — groups them by
 * source so the same file is fetched once no matter how many times it is
 * linked, assigns a stable local filename, and rewrites the anchors to point
 * at the local copy.
 *
 * The functions here are pure: planning (parse + dedup + name) is separate
 * from the network download, which the {@link Downloader} drives.
 */

import { detectDownloadableLink, type DownloadableKind, type DownloadableLink } from './external-files.js';
import { unescapeHtml } from './html-escape.js';
import { sanitizeName } from './shared.js';

/**
 * Longest allowed stem for a localized content-file filename. The lesson title
 * already contributes to the path, so an uncapped label (these are scraped
 * link texts, occasionally whole sentences) risks Windows' 260-char path
 * limit.
 */
const DOC_STEM_MAX_LENGTH = 60;

// A link text that is itself a raw URL makes a poor filename; prefer a real
// label or the fallback instead.
const URL_LIKE = /^\s*https?:\/\//i;

/** A single localizable source linked from lesson content, with its local plan. */
export interface PlannedContentDownload {
    /** URL the file/archive is fetched from (one per source). */
    url: string;
    /** Forced file extension (no leading dot), or `null` to keep the label's. */
    extension: string | null;
    /** Unique local filename within the lesson's `resources/` folder. */
    file: string;
    /** Human label chosen for the source (best anchor text, or a fallback). */
    label: string;
    /** Source class, used for log messages. */
    kind: DownloadableKind;
    /**
     * Every distinct *escaped* href string (exactly as it appears in the HTML)
     * that points at this source. These are the substrings to rewrite.
     */
    hrefs: string[];
}

// Captures the href attribute and inner markup of every anchor. `href` may sit
// anywhere inside the tag (defensive — TipTap emits it first, but content can
// also be Skool-authored HTML). Inner content is non-greedy up to `</a>`.
const ANCHOR_REGEX = /<a\b[^>]*?\shref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/**
 * Builds a unique filename for a source, disambiguating against `used` with a
 * ` (2)`, ` (3)`… suffix. A label that already ends in the target extension is
 * not doubled (`report.pdf` stays `report.pdf`); a source with no fixed
 * extension (a Drive file) keeps whatever extension its label carries.
 */
function assignFileName(label: string, link: DownloadableLink, used: Set<string>): string {
    const ext = link.extension;
    const usable = label && !URL_LIKE.test(label) ? label : link.defaultLabel;

    let stem = sanitizeName(usable);
    if (ext && stem.toLowerCase().endsWith(`.${ext}`)) {
        stem = stem.slice(0, -(ext.length + 1));
    }
    if (stem.length > DOC_STEM_MAX_LENGTH) {
        stem = stem.slice(0, DOC_STEM_MAX_LENGTH).replace(/[. ]+$/, '');
    }
    if (stem.length === 0) {
        stem = sanitizeName(link.defaultLabel);
    }

    const suffix = ext ? `.${ext}` : '';
    let candidate = `${stem}${suffix}`;
    let counter = 2;
    while (used.has(candidate)) {
        candidate = `${stem} (${counter})${suffix}`;
        counter += 1;
    }
    return candidate;
}

/**
 * Scans lesson content `html` for anchors pointing at a localizable source
 * (Google Docs/Sheets/Slides, Google Drive files, or GitHub repos) and returns
 * one {@link PlannedContentDownload} per distinct source, in first-appearance
 * order.
 *
 * Sources are keyed by their canonical identity, so links that differ only by
 * account prefix (`/u/0/`), query (`?usp=sharing`), or hash (`#heading=…`)
 * collapse to a single planned download with all their hrefs recorded.
 *
 * `usedNames` seeds the filename uniqueness check (pass the resource-panel
 * filenames already assigned in the same lesson so content downloads never
 * collide with attachments).
 */
export function planContentDownloads(
    html: string,
    usedNames: Iterable<string> = []
): PlannedContentDownload[] {
    // Group anchors by canonical source key, preserving first-seen order.
    const order: string[] = [];
    const groups = new Map<string, { link: DownloadableLink; hrefs: Set<string>; labels: string[] }>();

    const re = new RegExp(ANCHOR_REGEX.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
        const escapedHref = match[1];
        const link = detectDownloadableLink(unescapeHtml(escapedHref));
        if (!link) continue;

        let group = groups.get(link.key);
        if (!group) {
            group = { link, hrefs: new Set(), labels: [] };
            groups.set(link.key, group);
            order.push(link.key);
        }
        group.hrefs.add(escapedHref);
        const label = unescapeHtml(match[2].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
        if (label) group.labels.push(label);
    }

    const used = new Set(usedNames);
    const docs: PlannedContentDownload[] = [];
    for (const key of order) {
        const group = groups.get(key)!;
        // Prefer a clean human label over a raw-URL link text.
        const label =
            group.labels.find(l => !URL_LIKE.test(l)) ??
            group.labels[0] ??
            group.link.defaultLabel;
        const file = assignFileName(label, group.link, used);
        used.add(file);
        docs.push({
            url: group.link.url,
            extension: group.link.extension,
            file,
            label,
            kind: group.link.kind,
            hrefs: [...group.hrefs]
        });
    }
    return docs;
}

/**
 * Rewrites lesson content `html`, replacing each escaped href (key) with its
 * local replacement (value). Keys are the exact `href` attribute values as
 * they appear in the HTML, so the match is unambiguous (hrefs never contain a
 * literal `"`). Hrefs absent from the map are left untouched.
 */
export function applyContentLinkRewrites(html: string, rewrites: Map<string, string>): string {
    let out = html;
    for (const [escapedHref, local] of rewrites) {
        out = out.split(`href="${escapedHref}"`).join(`href="${local}"`);
    }
    return out;
}
