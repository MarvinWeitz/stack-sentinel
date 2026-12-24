import { decodeText, readFolder } from './plan.js';

/**
 * Pull requests on GitHub, through the REST API alone: commits are made with the Git data
 * API, so no git client and no checkout of the branch is needed.
 * https://docs.github.com/en/rest/git
 */
/** The line that marks the commits this tool makes, so it can tell them from other people's. */
export const TRAILER = 'Made-by: stack-sentinel';
/** Pages of 100 open pull requests read at most: 2000 is more than any repository keeps open. */
const MAX_PAGES = 20;

export function githubProvider({ apiUrl = 'https://api.github.com', repository, token, timeoutSeconds = 30, fetchImpl = fetch }) {
  const [owner, repo] = repository.split('/');
  const api = apiUrl.replace(/\/+$/, '');
  const base = `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  // GitHub Enterprise Server serves REST under /api/v3 and GraphQL under /api/graphql
  const graphqlUrl = /\/api\/v3$/.test(api) ? api.replace(/\/v3$/, '/graphql') : `${api}/graphql`;
  const refPath = (branch) => branch.split('/').map(encodeURIComponent).join('/');

  async function call(method, path, body, { allow404 = false } = {}) {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json()).message ?? '';
      } catch { /* no JSON body */ }
      const hint = res.status === 403 && method === 'POST' && path === '/pulls'
        ? ' Allow it under Settings -> Actions -> General -> "Allow GitHub Actions to create and approve pull requests", or set SENTINEL_FIX_TOKEN.'
        : res.status === 403 || res.status === 404
          ? path.startsWith('/issues') && !/\/comments$/.test(path)
            ? ' The dashboard needs "issues: write" in the permissions block of the workflow, or, when SENTINEL_FIX_TOKEN is set, "Issues" write access for that token.'
              + ' The pipeline example grants it only when the variable SENTINEL_DASHBOARD_ENABLED is true.'
            : ' The token needs "contents: write" and "pull-requests: write" in the permissions block of the workflow, or, when SENTINEL_FIX_TOKEN is set, "Contents" and "Pull requests" write access for that token.'
              + ' The pipeline example grants them only when the variable SENTINEL_FIX_MODE is pr or SENTINEL_DASHBOARD_ENABLED is true.'
          : '';
      throw Object.assign(new Error(`GitHub answered ${method} ${path} with HTTP ${res.status}${detail ? `: ${detail}` : ''}.${hint}`), { status: res.status });
    }
    return res.status === 204 ? null : res.json();
  }

  /** Runs a GraphQL mutation; returns the error it gave, or null. */
  async function graphql(query, variables) {
    const res = await fetchImpl(graphqlUrl, {
      method: 'POST',
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    const json = await res.json().catch(() => ({}));
    return json.errors?.[0]?.message ?? (res.ok ? null : `HTTP ${res.status}`);
  }

  let info;
  const repoInfo = async () => (info ??= await call('GET', ''));
  const headOf = async (branch) => (await call('GET', `/git/ref/heads/${refPath(branch)}`, undefined, { allow404: true }))?.object.sha ?? null;
  const state = (pr) => (pr.state === 'open' ? 'open' : pr.merged_at ? 'merged' : 'closed');

  /**
   * Does the branch at `head` hold commits that are not on `base` and that this tool did not
   * make? Its own commits carry TRAILER; a branch made before the trailer existed holds a
   * single commit. Merge commits, such as GitHub's "Update branch", only bring in the base.
   */
  async function othersCommits(base, head) {
    const diff = await call('GET', `/compare/${base}...${head}`);
    const commits = diff.commits ?? [];
    if ((diff.ahead_by ?? commits.length) > commits.length) return true;
    const own = commits.filter((c) => (c.parents?.length ?? 1) < 2);
    if (own.length === 1 && commits.every((c) => !c.commit.message.includes(TRAILER))) return false;
    return own.some((c) => !c.commit.message.includes(TRAILER));
  }

  return {
    platform: 'github',
    /** The longest description or issue text GitHub takes. */
    maxBody: 65536,

    async defaultBranch() {
      return (await repoInfo()).default_branch;
    },

    /** A file's text, NOT_UTF8 (plan.js), or null. Files over 1 MB come without content, so they are read as blobs (up to 100 MB). */
    async readFile(branch, path) {
      const file = await call('GET', `/contents/${refPath(path)}?ref=${encodeURIComponent(branch)}`, undefined, { allow404: true });
      if (!file || Array.isArray(file) || file.type !== 'file') return null;
      const content = file.encoding === 'none' || (!file.content && file.size > 0) ? (await call('GET', `/git/blobs/${file.sha}`)).content : file.content;
      return decodeText(Buffer.from(content, 'base64'));
    },

    /**
     * The open pull requests whose branch starts with `prefix`, however many there are, and
     * the closed ones of `branches`: asked for by branch, so a busy repository cannot push
     * them out of the list.
     */
    async findPullRequests(prefix, branches = []) {
      const found = new Map();
      const add = (prs) => {
        for (const pr of prs) if (pr.head?.ref?.startsWith(prefix) && pr.head.repo?.full_name === `${owner}/${repo}`) found.set(pr.number, pr);
      };
      for (let page = 1; page <= MAX_PAGES; page++) {
        const prs = await call('GET', `/pulls?state=open&per_page=100&page=${page}`);
        add(prs);
        if (prs.length < 100) break;
      }
      for (const branch of branches) add(await call('GET', `/pulls?state=closed&head=${encodeURIComponent(`${owner}:${branch}`)}&sort=updated&direction=desc&per_page=100`));
      return [...found.values()].map((pr) => ({ id: pr.number, nodeId: pr.node_id, branch: pr.head.ref, state: state(pr), title: pr.title, body: pr.body ?? '', url: pr.html_url }));
    },

    /**
     * Makes `branch` one commit on top of `baseBranch` with `files` changed, replacing what it
     * held before. Returns 'created', 'updated', or 'unchanged' when it already held exactly that.
     * The branch of an open pull request that holds someone else's commits is left as it is
     * ('kept'), as rebuilding it would throw their work away.
     */
    async writeBranch(branch, baseBranch, files, message, { open = false } = {}) {
      const baseSha = await headOf(baseBranch);
      const baseCommit = await call('GET', `/git/commits/${baseSha}`);
      const tree = await call('POST', '/git/trees', {
        base_tree: baseCommit.tree.sha,
        tree: [...files].map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })),
      });
      const current = await headOf(branch);
      if (current) {
        const commit = await call('GET', `/git/commits/${current}`);
        if (commit.tree.sha === tree.sha) return 'unchanged';
        if (open && await othersCommits(baseSha, current)) return 'kept';
      }
      const commit = await call('POST', '/git/commits', { message: `${message}\n\n${TRAILER}`, tree: tree.sha, parents: [baseSha] });
      if (current) await call('PATCH', `/git/refs/heads/${refPath(branch)}`, { sha: commit.sha, force: true });
      else await call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
      return current ? 'updated' : 'created';
    },

    async createPullRequest({ branch, baseBranch, title, body, draft = false }) {
      const pr = await call('POST', '/pulls', { title, body, head: branch, base: baseBranch, draft });
      return { id: pr.number, nodeId: pr.node_id, url: pr.html_url };
    },

    /**
     * Turns on auto-merge, so GitHub merges the pull request once its required checks pass.
     * It never merges right away: a branch without required checks gets an error instead.
     */
    async enableAutoMerge(pr) {
      const settings = await repoInfo();
      if (settings.allow_auto_merge === false) throw new Error('auto-merge is turned off for the repository (Settings -> General -> "Allow auto-merge")');
      const method = settings.allow_squash_merge !== false ? 'SQUASH' : settings.allow_merge_commit !== false ? 'MERGE' : 'REBASE';
      const error = await graphql('mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }',
        { id: pr.nodeId, method });
      if (!error || /already/i.test(error)) return;
      throw new Error(/clean status|protected branch/i.test(error)
        ? `${error}: auto-merge needs a branch protection rule with required checks on the default branch`
        : error);
    },

    /** Turns auto-merge off again; one that is already off is fine. */
    async disableAutoMerge(pr) {
      const error = await graphql('mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id: pr.nodeId });
      if (error && !/not enabled|already|disabled/i.test(error)) throw new Error(`auto-merge could not be turned off: ${error}`);
    },

    async updatePullRequest(pr, { title, body }) {
      await call('PATCH', `/pulls/${pr.id}`, { title, body });
    },

    /**
     * The open dashboard issue: labelled `label`, with the dashboard's marker in its text, and
     * of the scan of `folder`; one from before the folder line counts when there is no other.
     */
    async findDashboard({ label, folder }) {
      const issues = await call('GET', `/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`);
      const dashboards = issues.filter((i) => !i.pull_request && (i.body ?? '').includes('<!-- stack-sentinel-dashboard -->'));
      const found = folder === undefined ? dashboards[0]
        : dashboards.find((i) => readFolder(i.body) === (folder || '.')) ?? dashboards.find((i) => readFolder(i.body) === null);
      return found ? { id: found.number, title: found.title, body: found.body, url: found.html_url } : null;
    },

    async createDashboard({ title, body, label }) {
      const issue = await call('POST', '/issues', { title, body, labels: [label] });
      return { id: issue.number, url: issue.html_url };
    },

    async updateDashboard(issue, { title, body }) {
      await call('PATCH', `/issues/${issue.id}`, { title, body });
    },

    /** Closes it and deletes its branch, unless the branch holds someone else's commits. */
    async closePullRequest(pr, comment) {
      await call('POST', `/issues/${pr.id}/comments`, { body: comment });
      await call('PATCH', `/pulls/${pr.id}`, { state: 'closed' });
      const [base, head] = [await headOf((await repoInfo()).default_branch), await headOf(pr.branch)];
      if (head && !(await othersCommits(base, head))) await call('DELETE', `/git/refs/heads/${refPath(pr.branch)}`, undefined, { allow404: true });
    },
  };
}
