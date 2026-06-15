/**
 * Localization of Google Docs/Sheets/Slides links embedded *inside* lesson
 * body content (TipTap link marks), as opposed to resource-panel attachments.
 *
 * Lesson content from {@link parseTipTapContent} renders link marks as plain
 * `<a href="…">` anchors. This module finds the anchors that point at
 * exportable Google editor files, groups them by document so the same file is
 * fetched once no matter how many times it is linked, assigns a stable local
 * filename per document, and rewrites the anchors to point at the local copy.
 *
 * The functions here are pure: planning (parse + dedup + name) is separate
 * from the network download, which the {@link Downloader} drives.
 */

import { buildGoogleExportInfo, type GoogleExportInfo } from './google-export.js';
import { unescapeHtml } from './html-escape.js';
import { sanitizeName } from './shared.js';

/**
 * Longest allowed stem for a localized content-document filename. The lesson
 * title already contributes to the path, so an uncapped label (these are
 * scraped link texts, occasionally whole sentences) risks Windows' 260-char
 * path limit.
 */
const DOC_STEM_MAX_LENGTH = 60;

/** Human document-kind name shown in a fallback filename, per export format. */
const KIND_BY_EXTENSION: Record<GoogleExportInfo['extension'], string> = {
    pdf: 'Google Doc',
    xlsx: 'Google Sheet',
    pptx: 'Google Slides'
};

// A link text that is itself a raw URL makes a poor filename; prefer a real
// label or the fallback instead.
const URL_LIKE = /^\s*https?:\/\//i;

/** A single Google document linked from lesson content, with its local plan. */
export interface PlannedGoogleDoc {
    /** Canonical unauthenticated export URL (one per document). */
    exportUrl: string;
    /** Exported file extension, without the leading dot. */
    extension: GoogleExportInfo['extension'];
    /** Unique local filename within the lesson's `resources/` folder. */
    file: string;
    /** Human label chosen for the document (best anchor text, or a fallback). */
    label: string;
    /**
     * Every distinct *escaped* href string (exactly as it appears in the HTML)
     * that points at this document. These are the substrings to rewrite.
     */
    hrefs: string[];
}

// Captures the href attribute and inner markup of every anchor. `href` may sit
// anywhere inside the tag (defensive — TipTap emits it first, but content can
// also be Skool-authored HTML). Inner content is non-greedy up to `</a>`.
const ANCHOR_REGEX = /<a\b[^>]*?\shref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/** `<doc kind> <short id>` — the filename label when no clean link text exists. */
function fallbackLabel(info: GoogleExportInfo): string {
    const id = info.exportUrl.match(/\/d\/([^/]+)/)?.[1] ?? 'file';
    return `${KIND_BY_EXTENSION[info.extension]} ${id.slice(0, 12)}`;
}

/**
 * Builds a unique filename `<stem>.<ext>` for a document, disambiguating
 * against `used` with a ` (2)`, ` (3)`… suffix. A label that already ends in
 * the target extension is not doubled (`report.pdf` stays `report.pdf`).
 */
function assignFileName(label: string, info: GoogleExportInfo, used: Set<string>): string {
    const ext = info.extension;
    const usable = label && !URL_LIKE.test(label) ? label : fallbackLabel(info);

    let stem = sanitizeName(usable);
    if (stem.toLowerCase().endsWith(`.${ext}`)) {
        stem = stem.slice(0, -(ext.length + 1));
    }
    if (stem.length > DOC_STEM_MAX_LENGTH) {
        stem = stem.slice(0, DOC_STEM_MAX_LENGTH).replace(/[. ]+$/, '');
    }
    if (stem.length === 0) {
        stem = sanitizeName(fallbackLabel(info));
    }

    let candidate = `${stem}.${ext}`;
    let counter = 2;
    while (used.has(candidate)) {
        candidate = `${stem} (${counter}).${ext}`;
        counter += 1;
    }
    return candidate;
}

/**
 * Scans lesson content `html` for anchors pointing at exportable Google
 * Docs/Sheets/Slides files and returns one {@link PlannedGoogleDoc} per
 * distinct document, in first-appearance order.
 *
 * Documents are keyed by their canonical export URL, so links that differ only
 * by account prefix (`/u/0/`), query (`?usp=sharing`), or hash (`#heading=…`)
 * collapse to a single planned download with all their hrefs recorded.
 *
 * `usedNames` seeds the filename uniqueness check (pass the resource-panel
 * filenames already assigned in the same lesson so content docs never collide
 * with attachments).
 */
export function planGoogleDocLocalization(
    html: string,
    usedNames: Iterable<string> = []
): PlannedGoogleDoc[] {
    // Group anchors by canonical export URL, preserving first-seen order.
    const order: string[] = [];
    const groups = new Map<string, { info: GoogleExportInfo; hrefs: Set<string>; labels: string[] }>();

    const re = new RegExp(ANCHOR_REGEX.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
        const escapedHref = match[1];
        const info = buildGoogleExportInfo(unescapeHtml(escapedHref));
        if (!info) continue;

        let group = groups.get(info.exportUrl);
        if (!group) {
            group = { info, hrefs: new Set(), labels: [] };
            groups.set(info.exportUrl, group);
            order.push(info.exportUrl);
        }
        group.hrefs.add(escapedHref);
        const label = unescapeHtml(match[2].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
        if (label) group.labels.push(label);
    }

    const used = new Set(usedNames);
    const docs: PlannedGoogleDoc[] = [];
    for (const exportUrl of order) {
        const group = groups.get(exportUrl)!;
        // Prefer a clean human label over a raw-URL link text.
        const label =
            group.labels.find(l => !URL_LIKE.test(l)) ??
            group.labels[0] ??
            fallbackLabel(group.info);
        const file = assignFileName(label, group.info, used);
        used.add(file);
        docs.push({
            exportUrl,
            extension: group.info.extension,
            file,
            label,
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
