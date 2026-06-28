import { describe, expect, it } from 'vitest';

import { detectDownloadableLink, describeDownloadKind } from '../src/external-files.js';

describe('detectDownloadableLink', () => {
    it('detects a Google editor doc as a PDF export', () => {
        expect(detectDownloadableLink('https://docs.google.com/document/d/DOC1/edit')).toMatchObject({
            url: 'https://docs.google.com/document/d/DOC1/export?format=pdf',
            extension: 'pdf',
            kind: 'google-editor',
            key: 'https://docs.google.com/document/d/DOC1/export?format=pdf'
        });
    });

    it('detects a Google Drive file with an unknown (null) extension', () => {
        expect(detectDownloadableLink('https://drive.google.com/file/d/FILE1/view')).toMatchObject({
            url: 'https://drive.google.com/uc?export=download&id=FILE1&confirm=t',
            extension: null,
            kind: 'google-drive',
            key: 'drive:FILE1'
        });
    });

    it('detects a GitHub repo as a zip archive', () => {
        expect(detectDownloadableLink('https://github.com/octocat/Hello-World/tree/main')).toMatchObject({
            url: 'https://github.com/octocat/Hello-World/archive/HEAD.zip',
            extension: 'zip',
            kind: 'github-repo',
            key: 'github:octocat/Hello-World',
            defaultLabel: 'octocat-Hello-World'
        });
    });

    it('returns null for links that cannot be localized', () => {
        expect(detectDownloadableLink('https://notion.so/page-123')).toBeNull();
        expect(detectDownloadableLink('https://github.com/features/copilot')).toBeNull();
        expect(detectDownloadableLink('not a url')).toBeNull();
    });
});

describe('describeDownloadKind', () => {
    it('maps each kind to a human phrase', () => {
        expect(describeDownloadKind('google-editor')).toBe('Google document');
        expect(describeDownloadKind('google-drive')).toBe('Google Drive file');
        expect(describeDownloadKind('github-repo')).toBe('GitHub repository');
    });
});
