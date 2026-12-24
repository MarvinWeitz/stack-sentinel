import { fitBody } from './plan.js';

/**
 * Pull requests in Azure Repos, through its REST API alone: commits are made with the pushes
 * API, so no git client is needed. Azure Repos gives a pipeline no force push by default, so
 * a branch with an open pull request gets a new commit on top instead of being rebuilt.
 * https://learn.microsoft.com/en-us/rest/api/azure/devops/git/
 */
const ZERO = '0'.repeat(40);
const VERSION = 'api-version=7.1';

export function azureProvider({ collectionUri, project, repositoryId, token, timeoutSeconds = 30, fetchImpl = fetch, workItemType = 'Task' }) {
  const projectApi = `${collectionUri.replace(/\/*$/, '/')}${encodeURIComponent(project)}/_apis/wit`;
  const base = `${collectionUri.replace(/\/*$/, '/')}${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}`;
  const heads = (branch) => `refs/heads/${branch}`;
  const projectRoot = `${collectionUri.replace(/\/*$/, '/')}${encodeURIComponent(project)}/_apis`;
  // $(System.AccessToken) is a JWT and goes as Bearer; a personal access token goes as Basic
  // with an empty user name, as Microsoft documents it
  const authorization = /^eyJ[\w-]*\.[\w-]*\.[\w-]*$/.test(token) ? `Bearer ${token}` : `Basic ${Buffer.from(`:${token}`).toString('base64')}`;

  async function call(method, path, body, { allow404 = false, root = base, contentType = 'application/json' } = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetchImpl(`${root}${path}${sep}${VERSION}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization,
        ...(body ? { 'content-type': contentType } : {}),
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
      const hint = (res.status === 401 || res.status === 403) && root === projectApi
        ? ' The dashboard needs the project\'s build service to have "Edit work items in this node" on the area path (Project settings -> Project configuration -> Areas).'
        : res.status === 401 || res.status === 403
          ? ' Pass $(System.AccessToken) as SYSTEM_ACCESSTOKEN, and give the project\'s build service "Contribute" and "Contribute to pull requests" on the repository.'
          : '';
      throw Object.assign(new Error(`Azure DevOps answered ${method} ${path.split('?')[0] || '/'} with HTTP ${res.status}${detail ? `: ${detail}` : ''}.${hint}`), { status: res.status });
    }
    return res.status === 204 ? null : res.json();
  }

  /** The commit a branch points at, or null. The refs filter matches by prefix, so the name is compared in full. */
  async function headOf(branch) {
    const refs = await call('GET', `/refs?filter=${encodeURIComponent(`heads/${branch}`)}`);
    return refs.value.find((r) => r.name === heads(branch))?.objectId ?? null;
  }

  async function readFile(branch, path) {
    const item = await call('GET', `/items?path=${encodeURIComponent(`/${path}`)}&versionDescriptor.version=${encodeURIComponent(branch)}`
      + '&versionDescriptor.versionType=branch&includeContent=true&$format=json', undefined, { allow404: true });
    return item?.content ?? null;
  }

  const state = (pr) => (pr.status === 'active' ? 'open' : pr.status === 'completed' ? 'merged' : 'closed');
  let repository;
  const repo = async () => (repository ??= await call('GET', ''));
  const webUrl = async (id) => `${(await repo()).webUrl}/pullrequest/${id}`;
  // descriptions are limited to 4000 characters; the marker lines at the end must stay
  const fit = (body) => fitBody(body, 4000);

  return {
    platform: 'azure-devops',
    maxBody: 4000,

    async defaultBranch() {
      return (await repo()).defaultBranch.replace(/^refs\/heads\//, '');
    },

    readFile,

    /** The active pull requests whose branch starts with `prefix`, and all of `branches`, asked for by branch. */
    async findPullRequests(prefix, branches = []) {
      const found = new Map();
      const add = (prs) => {
        for (const pr of prs) if (pr.sourceRefName.startsWith(heads(prefix))) found.set(pr.pullRequestId, pr);
      };
      for (let page = 0; page < 20; page++) {
        const prs = (await call('GET', `/pullrequests?searchCriteria.status=active&$top=100&$skip=${page * 100}`)).value;
        add(prs);
        if (prs.length < 100) break;
      }
      for (const branch of branches) {
        add((await call('GET', `/pullrequests?searchCriteria.status=all&searchCriteria.sourceRefName=${encodeURIComponent(heads(branch))}&$top=100`)).value);
      }
      return Promise.all([...found.values()]
        .map(async (pr) => ({
          id: pr.pullRequestId, branch: pr.sourceRefName.replace(/^refs\/heads\//, ''), state: state(pr),
          title: pr.title, body: pr.description ?? '', url: await webUrl(pr.pullRequestId),
        })));
    },

    /**
     * Gives `branch` the files' content. A branch left over from a closed pull request is
     * started again from `baseBranch`; an open one gets a commit on top, unless it already
     * holds exactly that content ('unchanged').
     */
    async writeBranch(branch, baseBranch, files, message, { open = false } = {}) {
      let current = await headOf(branch);
      if (current && open) {
        const same = await Promise.all([...files].map(async ([path, content]) => (await readFile(branch, path)) === content));
        if (same.every(Boolean)) return 'unchanged';
      } else if (current) {
        await call('POST', '/refs', [{ name: heads(branch), oldObjectId: current, newObjectId: ZERO }]);
        current = null;
      }
      const parent = current ?? await headOf(baseBranch);
      await call('POST', '/pushes', {
        refUpdates: [{ name: heads(branch), oldObjectId: current ?? ZERO }],
        commits: [{
          comment: message,
          parents: [parent],
          changes: [...files].map(([path, content]) => ({ changeType: 'edit', item: { path: `/${path}` }, newContent: { content, contentType: 'rawtext' } })),
        }],
      });
      return current ? 'updated' : 'created';
    },

    async createPullRequest({ branch, baseBranch, title, body, draft = false }) {
      const pr = await call('POST', '/pullrequests', { sourceRefName: heads(branch), targetRefName: heads(baseBranch), title, description: fit(body), isDraft: draft });
      return { id: pr.pullRequestId, url: await webUrl(pr.pullRequestId) };
    },

    /**
     * Sets the pull request to complete by itself once its branch policies pass. Without a
     * blocking policy on the target branch it would complete at once, so it is refused then,
     * as GitHub refuses auto-merge without required checks.
     */
    async enableAutoMerge(pr) {
      const target = (await repo()).defaultBranch;
      const policies = await call('GET', `/git/policy/configurations?repositoryId=${encodeURIComponent(repositoryId)}&refName=${encodeURIComponent(target)}`, undefined, { root: projectRoot });
      if (!(policies.value ?? []).some((p) => p.isEnabled && p.isBlocking && !p.isDeleted)) {
        throw new Error(`auto-complete needs a required branch policy, such as build validation, on ${target.replace(/^refs\/heads\//, '')}; without one the pull request would complete at once`);
      }
      const res = await fetchImpl(`${collectionUri.replace(/\/*$/, '/')}_apis/connectionData`, {
        headers: { accept: 'application/json', authorization },
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
      if (!res.ok) throw new Error(`Azure DevOps answered GET /_apis/connectionData with HTTP ${res.status}`);
      const me = (await res.json()).authenticatedUser?.id;
      if (!me) throw new Error('Azure DevOps did not say who the token belongs to');
      await call('PATCH', `/pullrequests/${pr.id}`, { autoCompleteSetBy: { id: me }, completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: true } });
    },

    /** Takes the pull request's auto-complete away again. */
    async disableAutoMerge(pr) {
      await call('PATCH', `/pullrequests/${pr.id}`, { autoCompleteSetBy: { id: '00000000-0000-0000-0000-000000000000' } });
    },

    async updatePullRequest(pr, { title, body }) {
      await call('PATCH', `/pullrequests/${pr.id}`, { title, description: fit(body) });
    },

    /**
     * The dashboard work item: tagged `label`, with the dashboard's title, in any state but
     * Removed. Work items belong to the project, not the repository, so the title (which names
     * the project scanned by default) tells repositories apart.
     */
    async findDashboard({ title, label }) {
      const quote = (text) => `'${text.replace(/'/g, "''")}'`;
      const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS ${quote(label)} `
        + `AND [System.Title] = ${quote(title)} AND [System.State] <> 'Removed' ORDER BY [System.ChangedDate] DESC`;
      const found = await call('POST', '/wiql', { query }, { root: projectApi });
      const id = found.workItems?.[0]?.id;
      if (!id) return null;
      const item = await call('GET', `/workitems/${id}?fields=System.Title,System.Description`, undefined, { root: projectApi });
      return { id, title: item.fields['System.Title'], body: item.fields['System.Description'] ?? '', url: item._links?.html?.href ?? `${collectionUri.replace(/\/*$/, '/')}${encodeURIComponent(project)}/_workitems/edit/${id}` };
    },

    async createDashboard({ title, body, label }) {
      const item = await call('POST', `/workitems/$${encodeURIComponent(workItemType)}`, [
        { op: 'add', path: '/fields/System.Title', value: title },
        { op: 'add', path: '/fields/System.Description', value: body },
        { op: 'add', path: '/fields/System.Tags', value: label },
      ], { root: projectApi, contentType: 'application/json-patch+json' });
      return { id: item.id, url: item._links?.html?.href ?? `${collectionUri.replace(/\/*$/, '/')}${encodeURIComponent(project)}/_workitems/edit/${item.id}` };
    },

    async updateDashboard(item, { title, body }) {
      await call('PATCH', `/workitems/${item.id}`, [
        { op: 'add', path: '/fields/System.Title', value: title },
        { op: 'add', path: '/fields/System.Description', value: body },
      ], { root: projectApi, contentType: 'application/json-patch+json' });
    },

    async closePullRequest(pr, comment) {
      await call('POST', `/pullrequests/${pr.id}/threads`, { comments: [{ content: comment, commentType: 'text' }], status: 'closed' });
      await call('PATCH', `/pullrequests/${pr.id}`, { status: 'abandoned' });
    },
  };
}
