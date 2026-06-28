import { describe, expect, it } from 'vitest';

import { buildGithubRepoInfo } from '../src/github-export.js';

describe('buildGithubRepoInfo', () => {
    it('builds the default-branch archive URL from a repo root link', () => {
        expect(buildGithubRepoInfo('https://github.com/octocat/Hello-World')).toEqual({
            owner: 'octocat',
            repo: 'Hello-World',
            archiveUrl: 'https://github.com/octocat/Hello-World/archive/HEAD.zip'
        });
    });

    it('collapses a /tree/<branch>/<path> deep link to the repo archive', () => {
        const info = buildGithubRepoInfo('https://github.com/octocat/Hello-World/tree/main/src/lib');
        expect(info?.archiveUrl).toBe('https://github.com/octocat/Hello-World/archive/HEAD.zip');
    });

    it('collapses a /blob/<branch>/<file> deep link to the repo archive', () => {
        const info = buildGithubRepoInfo('https://github.com/octocat/Hello-World/blob/main/README.md');
        expect(info?.repo).toBe('Hello-World');
    });

    it('strips a .git clone suffix from the repo name', () => {
        const info = buildGithubRepoInfo('https://github.com/octocat/Hello-World.git');
        expect(info).toEqual({
            owner: 'octocat',
            repo: 'Hello-World',
            archiveUrl: 'https://github.com/octocat/Hello-World/archive/HEAD.zip'
        });
    });

    it('accepts the www. host', () => {
        expect(buildGithubRepoInfo('https://www.github.com/octocat/Hello-World')?.owner).toBe('octocat');
    });

    it('keeps dots, dashes, and underscores in repo names', () => {
        expect(buildGithubRepoInfo('https://github.com/foo/bar.baz_qux-1')?.repo).toBe('bar.baz_qux-1');
    });

    it('returns null for a user profile (no repo segment)', () => {
        expect(buildGithubRepoInfo('https://github.com/octocat')).toBeNull();
    });

    it('returns null for GitHub site routes that look like an owner', () => {
        expect(buildGithubRepoInfo('https://github.com/features/copilot')).toBeNull();
        expect(buildGithubRepoInfo('https://github.com/topics/javascript')).toBeNull();
        expect(buildGithubRepoInfo('https://github.com/sponsors/octocat')).toBeNull();
        expect(buildGithubRepoInfo('https://github.com/orgs/github/repositories')).toBeNull();
    });

    it('returns null for owner-scoped routes in the repo position', () => {
        expect(buildGithubRepoInfo('https://github.com/octocat/followers')).toBeNull();
        expect(buildGithubRepoInfo('https://github.com/octocat/sponsors')).toBeNull();
    });

    it('returns null for gists and raw hosts (different hostnames)', () => {
        expect(buildGithubRepoInfo('https://gist.github.com/octocat/abc123')).toBeNull();
        expect(buildGithubRepoInfo('https://raw.githubusercontent.com/octocat/Hello-World/main/a.txt')).toBeNull();
    });

    it('returns null for non-GitHub and unparseable URLs', () => {
        expect(buildGithubRepoInfo('https://gitlab.com/octocat/Hello-World')).toBeNull();
        expect(buildGithubRepoInfo('not a url')).toBeNull();
    });

    it('returns null for a dots-only repo name (path-traversal guard)', () => {
        expect(buildGithubRepoInfo('https://github.com/octocat/..')).toBeNull();
    });
});
