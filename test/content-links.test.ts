import { describe, expect, it } from 'vitest';

import { planContentDownloads, applyContentLinkRewrites } from '../src/content-links.js';
import { escapeHtml } from '../src/html-escape.js';

describe('planContentDownloads', () => {
    it('plans a Doc link, naming the file from the anchor label', () => {
        const html = '<p>See the <a href="https://docs.google.com/document/d/DOC1/edit?usp=sharing">Onboarding Guide</a>.</p>';
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({
            url: 'https://docs.google.com/document/d/DOC1/export?format=pdf',
            extension: 'pdf',
            file: 'Onboarding Guide.pdf',
            label: 'Onboarding Guide',
            kind: 'google-editor',
            hrefs: ['https://docs.google.com/document/d/DOC1/edit?usp=sharing']
        });
    });

    it('names a Sheet .xlsx and a Slides .pptx from their labels', () => {
        const html = [
            '<a href="https://docs.google.com/spreadsheets/d/SH1/edit#gid=0">Budget</a>',
            '<a href="https://docs.google.com/presentation/d/PR1/edit">Deck</a>'
        ].join('');
        const docs = planContentDownloads(html);
        expect(docs.map(d => d.file)).toEqual(['Budget.xlsx', 'Deck.pptx']);
    });

    it('plans a GitHub repo link as a .zip of the default-branch archive', () => {
        const html = '<a href="https://github.com/octocat/Hello-World/tree/main/src">the starter repo</a>';
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({
            url: 'https://github.com/octocat/Hello-World/archive/HEAD.zip',
            extension: 'zip',
            file: 'the starter repo.zip',
            kind: 'github-repo'
        });
    });

    it('plans a Google Drive file link with no forced extension', () => {
        const html = '<a href="https://drive.google.com/file/d/FILE1/view?usp=sharing">Workbook</a>';
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0]).toMatchObject({
            url: 'https://drive.google.com/uc?export=download&id=FILE1&confirm=t',
            extension: null,
            // No extension is forced — the label has none, so the file keeps it.
            file: 'Workbook',
            kind: 'google-drive'
        });
    });

    it('collapses the same document across /u/N/, query, and hash variants into one plan with all hrefs', () => {
        const html = [
            '<a href="https://docs.google.com/document/d/DOC1/edit?usp=sharing">A</a>',
            '<a href="https://docs.google.com/document/d/DOC1/edit#heading=h.x">B</a>',
            '<a href="https://docs.google.com/document/u/0/d/DOC1/edit">C</a>'
        ].join('');
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0].url).toBe('https://docs.google.com/document/d/DOC1/export?format=pdf');
        expect(docs[0].hrefs).toEqual([
            'https://docs.google.com/document/d/DOC1/edit?usp=sharing',
            'https://docs.google.com/document/d/DOC1/edit#heading=h.x',
            'https://docs.google.com/document/u/0/d/DOC1/edit'
        ]);
        // The first clean label wins.
        expect(docs[0].file).toBe('A.pdf');
    });

    it('collapses GitHub deep links to the same repo into one .zip plan', () => {
        const html = [
            '<a href="https://github.com/octocat/Hello-World">repo</a>',
            '<a href="https://github.com/octocat/Hello-World/blob/main/README.md">readme</a>'
        ].join('');
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0].url).toBe('https://github.com/octocat/Hello-World/archive/HEAD.zip');
        expect(docs[0].file).toBe('repo.zip');
    });

    it('prefers a clean label over a raw-URL link text for the same document', () => {
        const html = [
            '<a href="https://docs.google.com/document/d/DOC1/edit">https://docs.google.com/document/d/DOC1/edit</a>',
            '<a href="https://docs.google.com/document/d/DOC1/edit?usp=sharing">SEO Checklist</a>'
        ].join('');
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0].file).toBe('SEO Checklist.pdf');
    });

    it('falls back to "<kind> <short id>" when every label is a raw URL', () => {
        const html = '<a href="https://docs.google.com/spreadsheets/d/ABCDEFGHIJKLMNOP/edit">https://docs.google.com/spreadsheets/d/ABCDEFGHIJKLMNOP/edit</a>';
        const docs = planContentDownloads(html);
        expect(docs[0].file).toBe('Google Sheet ABCDEFGHIJKL.xlsx');
    });

    it('falls back to "<owner>-<repo>" for a bare-URL GitHub link', () => {
        const html = '<a href="https://github.com/octocat/Hello-World">https://github.com/octocat/Hello-World</a>';
        expect(planContentDownloads(html)[0].file).toBe('octocat-Hello-World.zip');
    });

    it('decodes HTML-escaped hrefs before parsing and preserves the escaped key for rewriting', () => {
        const rawUrl = 'https://docs.google.com/spreadsheets/d/SH1/edit?a=1&b=2';
        const html = `<a href="${escapeHtml(rawUrl)}">Data &amp; Numbers</a>`;
        const docs = planContentDownloads(html);
        expect(docs).toHaveLength(1);
        expect(docs[0].extension).toBe('xlsx');
        // The href recorded for rewriting is the escaped form as it appears in HTML.
        expect(docs[0].hrefs[0]).toBe(escapeHtml(rawUrl));
        // The label is decoded.
        expect(docs[0].label).toBe('Data & Numbers');
        expect(docs[0].file).toBe('Data & Numbers.xlsx');
    });

    it('disambiguates filenames against used names and other content docs', () => {
        const html = [
            '<a href="https://docs.google.com/document/d/DOC1/edit">Notes</a>',
            '<a href="https://docs.google.com/document/d/DOC2/edit">Notes</a>'
        ].join('');
        const docs = planContentDownloads(html, ['Notes.pdf']);
        // First content doc collides with the seeded attachment name, second with the first.
        expect(docs.map(d => d.file)).toEqual(['Notes (2).pdf', 'Notes (3).pdf']);
    });

    it('does not double an extension already present in the label', () => {
        const html = '<a href="https://docs.google.com/document/d/DOC1/edit">Report.pdf</a>';
        expect(planContentDownloads(html)[0].file).toBe('Report.pdf');
    });

    it('ignores published, forms, and plain external links', () => {
        const html = [
            '<a href="https://docs.google.com/forms/d/X/viewform">Form</a>',
            '<a href="https://docs.google.com/document/d/e/2PACX-tok/pub">Published</a>',
            '<a href="https://github.com/features/copilot">Feature page</a>',
            '<a href="https://example.com/page">External</a>'
        ].join('');
        expect(planContentDownloads(html)).toEqual([]);
    });

    it('returns an empty plan for content without anchors', () => {
        expect(planContentDownloads('<p>Just text, no links.</p>')).toEqual([]);
    });
});

describe('applyContentLinkRewrites', () => {
    it('rewrites only the mapped hrefs, leaving others untouched', () => {
        const html = [
            '<a href="https://docs.google.com/document/d/DOC1/edit">A</a>',
            '<a href="https://example.com/keep">Keep</a>'
        ].join('');
        const rewrites = new Map([
            ['https://docs.google.com/document/d/DOC1/edit', 'resources/A.pdf']
        ]);
        const out = applyContentLinkRewrites(html, rewrites);
        expect(out).toContain('<a href="resources/A.pdf">A</a>');
        expect(out).toContain('<a href="https://example.com/keep">Keep</a>');
    });

    it('rewrites every occurrence of a repeated href', () => {
        const html = [
            '<a href="u">one</a>',
            '<p>mid</p>',
            '<a href="u">two</a>'
        ].join('');
        const out = applyContentLinkRewrites(html, new Map([['u', 'resources/x.pdf']]));
        expect(out).toBe('<a href="resources/x.pdf">one</a><p>mid</p><a href="resources/x.pdf">two</a>');
    });

    it('plan + rewrite round-trip localizes a deduped document in place', () => {
        const html = [
            '<a href="https://docs.google.com/spreadsheets/d/SH1/edit#gid=0">Sheet</a>',
            '<a href="https://docs.google.com/spreadsheets/d/SH1/edit?usp=sharing">Same sheet</a>'
        ].join('');
        const [doc] = planContentDownloads(html);
        const rewrites = new Map(doc.hrefs.map(h => [h, `resources/${encodeURIComponent(doc.file)}`]));
        const out = applyContentLinkRewrites(html, rewrites);
        expect(out).toBe([
            '<a href="resources/Sheet.xlsx">Sheet</a>',
            '<a href="resources/Sheet.xlsx">Same sheet</a>'
        ].join(''));
    });
});
