/**
 * Detection and rewriting of Google Docs/Sheets/Slides URLs to their
 * unauthenticated export endpoints, so link-shared Google files can be
 * downloaded into the offline backup instead of staying external links.
 *
 * Only the three editor types are handled. Published-to-web URLs
 * (`/d/e/<token>/pub`) and Drive file links use different endpoints and are
 * intentionally left external.
 */

export interface GoogleExportInfo {
    /** Unauthenticated export URL (works for "anyone with the link" sharing). */
    exportUrl: string;
    /** File extension of the exported format, without the leading dot. */
    extension: 'pdf' | 'xlsx' | 'pptx';
}

const GOOGLE_DOC_TYPES: Record<string, GoogleExportInfo['extension']> = {
    document: 'pdf',
    spreadsheets: 'xlsx',
    presentation: 'pptx',
};

/**
 * If `url` is a Google Docs/Sheets/Slides link, return its export endpoint
 * and target extension; otherwise return `null`.
 *
 * - Docs → `/export?format=pdf` (PDF preserves layout regardless of fonts).
 * - Sheets → `/export?format=xlsx`.
 * - Slides → `/export/pptx` (Slides uses a path segment, not a query param).
 */
export function buildGoogleExportInfo(url: string): GoogleExportInfo | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    if (parsed.hostname !== 'docs.google.com') {
        return null;
    }

    // Tolerate an optional `/u/<N>/` account-index segment (e.g.
    // `/spreadsheets/u/0/d/<id>`), which Google inserts when a link is copied
    // from the address bar while signed in. The export endpoint works on the
    // canonical `/<type>/d/<id>` form rebuilt below, so the prefix is dropped.
    const match = parsed.pathname.match(/^\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/);
    if (!match) {
        return null;
    }

    const [, docType, id] = match;
    // `/d/e/<token>` is a published-to-web URL; its token is not a document ID
    // and the /export endpoints do not accept it.
    if (id === 'e') {
        return null;
    }

    const extension = GOOGLE_DOC_TYPES[docType];
    const base = `https://docs.google.com/${docType}/d/${id}`;
    const exportUrl = docType === 'presentation'
        ? `${base}/export/pptx`
        : `${base}/export?format=${extension}`;

    return { exportUrl, extension };
}

export interface GoogleDriveInfo {
    /** The Drive file ID. */
    id: string;
    /**
     * Unauthenticated direct-download URL. Works for files shared "anyone with
     * the link". The file's real type is only known once the bytes arrive
     * (Drive hosts PDFs, zips, images, …), so callers name it from its label
     * rather than a fixed extension.
     */
    downloadUrl: string;
}

/**
 * If `url` is a Google Drive *file* link (not an editor doc — those are handled
 * by {@link buildGoogleExportInfo}), return its ID and direct-download URL;
 * otherwise `null`.
 *
 * Recognizes the two shapes that carry a file ID:
 * - `drive.google.com/file/d/<id>/view`
 * - `drive.google.com/open?id=<id>` and the `/uc?id=<id>` variants (on either
 *   `drive.google.com` or `docs.google.com`).
 */
export function buildGoogleDriveInfo(url: string): GoogleDriveInfo | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    if (parsed.hostname !== 'drive.google.com' && parsed.hostname !== 'docs.google.com') {
        return null;
    }

    let id: string | null = null;
    const pathMatch = parsed.pathname.match(/^\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (pathMatch) {
        id = pathMatch[1];
    } else if (parsed.pathname === '/open' || parsed.pathname === '/uc') {
        id = parsed.searchParams.get('id');
    }

    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
        return null;
    }

    return {
        id,
        // `confirm=t` bypasses the "can't scan this file for viruses"
        // interstitial Drive serves for larger files; small files ignore it.
        downloadUrl: `https://drive.google.com/uc?export=download&id=${id}&confirm=t`,
    };
}
