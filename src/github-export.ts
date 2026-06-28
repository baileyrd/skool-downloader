/**
 * Detection of GitHub repository URLs and the branch-agnostic source archive
 * they can be downloaded from, so a repo linked from a lesson is backed up as a
 * `.zip` of its code instead of staying an external link.
 *
 * Only repository URLs are handled; gists (`gist.github.com`) and raw file
 * hosts (`raw.githubusercontent.com`) live on other hostnames and are left
 * external.
 */

export interface GithubRepoInfo {
    /** Repository owner (user or org). */
    owner: string;
    /** Repository name (without any `.git` suffix). */
    repo: string;
    /**
     * Source archive of the repository's default branch.
     *
     * `archive/HEAD.zip` is served straight from codeload — no API call, so no
     * 60-request/hour unauthenticated rate limit — and `HEAD` resolves to
     * whatever the default branch is, so the branch name never has to be known.
     * Invalid/private repos answer 404 (the download then fails cleanly and the
     * link is kept) rather than a misleading HTML 200 page.
     */
    archiveUrl: string;
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

// First path segment values that are GitHub *site* routes, not account names.
// `github.com/features/copilot` has an owner-shaped first segment but is not a
// repository, so these are rejected before an archive URL is built.
const RESERVED_OWNERS = new Set([
    'about', 'pricing', 'features', 'topics', 'collections', 'trending',
    'marketplace', 'sponsors', 'settings', 'notifications', 'explore', 'new',
    'login', 'logout', 'join', 'signup', 'organizations', 'orgs', 'apps',
    'security', 'sessions', 'search', 'dashboard', 'account', 'codespaces',
    'customer-stories', 'readme', 'contact', 'site', 'enterprise', 'education',
    'nonprofit', 'mobile', 'git-guides', 'pulls', 'issues', 'watching', 'users',
]);

// Second path segment values that are owner-scoped site routes rather than
// repositories (`github.com/<owner>/sponsors`, `.../followers`, …).
const RESERVED_REPOS = new Set([
    'sponsors', 'followers', 'following', 'repositories', 'projects',
    'packages', 'stars',
]);

// GitHub account names are alphanumeric with internal hyphens; repository names
// also allow dots and underscores.
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * If `url` points at a GitHub repository (in any of its forms — the repo root,
 * a `/tree/…` or `/blob/…` deep link, a releases page, or a `.git` clone URL),
 * return the owner, repo, and default-branch archive URL; otherwise `null`.
 *
 * Deep links collapse to the repository root: the whole default branch is
 * archived, which is the useful offline artifact regardless of which page of
 * the repo was linked.
 */
export function buildGithubRepoInfo(url: string): GithubRepoInfo | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    if (!GITHUB_HOSTS.has(parsed.hostname)) {
        return null;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length < 2) {
        return null;
    }

    const owner = segments[0];
    let repo = segments[1];
    // A clone URL carries the repo name with a `.git` suffix; drop it.
    if (repo.toLowerCase().endsWith('.git')) {
        repo = repo.slice(0, -4);
    }

    if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
    if (RESERVED_REPOS.has(repo.toLowerCase())) return null;
    if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return null;
    // A name made only of dots is a path-traversal hazard and not a valid repo.
    if (/^\.+$/.test(repo)) return null;

    return {
        owner,
        repo,
        archiveUrl: `https://github.com/${owner}/${repo}/archive/HEAD.zip`,
    };
}
