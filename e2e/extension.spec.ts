import { importPlannerOwners, plannerOwners } from '../src/services/PlannerAssignee';
import { legacyPlannerDescription, plannerFile } from '../src/services/PlannerTransfer';
import { chromium, expect, test, type Route } from '@playwright/test';
import { join, resolve } from 'node:path';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const build = resolve('build');
const cloud = 'https://toolkit-fixture.atlassian.net';
const dataCenter = 'https://confluence-fixture.example';
const stored = (value: string) => ({ storage: { value } });

async function openExtension(...origins: string[]) {
  // Grant only the fixture origin in a disposable copy. The production build's
  // site access prompt is exercised separately in signed-in Chrome.
  const directory = await mkdtemp(join(tmpdir(), 'confluence-extension-'));
  await cp(build, directory, { recursive: true });
  const manifestPath = join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions = origins.map(origin => origin + '/*');
  await writeFile(manifestPath, JSON.stringify(manifest));
  try {
    const browser = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      executablePath: process.env.PW_CHROMIUM_EXECUTABLE || undefined,
      ignoreDefaultArgs: ['--disable-extensions'],
      headless: true,
      args: [`--disable-extensions-except=${directory}`, `--load-extension=${directory}`],
    });
    const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
    const extensionId = new URL(worker.url()).host;
    const close = async () => {
      await browser.close();
      await rm(directory, { recursive: true, force: true });
    };
    return { browser, close, uiUrl: `chrome-extension://${extensionId}` };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const json = (route: Route, data: unknown, status = 200) => route.fulfill({ json: data, status });
const blank = (route: Route) => route.fulfill({ status: 204 });

test('Cloud workspace covers signed-in search, paging, versioned edits, and page tools', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  try {
    await browser.addCookies([{ url: cloud, name: 'fixture-session', value: 'signed-in', httpOnly: true, secure: true }]);
    const tab = await browser.newPage();
    let activePage = { id: '42', title: 'Test guide', spaceId: '10', version: { number: 3 }, body: stored('<p>Original</p>'),
      _links: { edituiv2: '/spaces/TEST/pages/edit-v2/42' } };
    let created: typeof activePage | undefined;
    let upload = false;
    let uploadRequest = '';
    let uploadOrigin = '';
    let label = 'existing';
    let comment = '';
    let putCount = 0;
    let conflict = false;
    let trash = false;

    await browser.route(cloud + '/wiki/spaces/TEST/pages/edit-v2/42', route => route.fulfill({
      contentType: 'text/html',
      body: `<div class="ProseMirror" contenteditable="true">Fixture editor</div>
        <input type="file" data-testid="media-picker-file-input" hidden>
        <script>document.querySelector('input').addEventListener('change', event => {
          const form = new FormData();
          form.append('file', event.target.files[0]);
          void fetch('/wiki/fixture-editor-upload', { method: 'POST', body: form });
        });</script>`,
    }));
    await browser.route(cloud + '/wiki/fixture-editor-upload', async route => {
      uploadRequest = route.request().postData() ?? '';
      uploadOrigin = (await route.request().allHeaders()).origin ?? '';
      upload = true;
      await json(route, { ok: true });
    });

    await tab.route(cloud + '/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const method = request.method();
      if (pathname === '/wiki/home') return route.fulfill({ body: '<title>Test Confluence</title>', contentType: 'text/html' });
      const headers = await request.allHeaders();
      if (!headers.cookie?.includes('fixture-session=signed-in')) return json(route, {}, 401);
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'fixture-account', displayName: 'Test user' });
      if (pathname === '/wiki/rest/api/search') {
        const cursor = searchParams.get('cursor');
        const cql = searchParams.get('cql');
        if (cql !== 'type = page AND text ~ "guide"' && cql !== 'type = page') return json(route, {}, 400);
        return json(route, cursor
          ? { results: [{ title: 'Another guide', content: { id: '43', type: 'page' } }] }
          : { results: [{ title: 'Test guide', content: { id: '42', type: 'page' } }],
              _links: { next: '/rest/api/search?cursor=fixture-cursor' } });
      }
      if (pathname === '/wiki/api/v2/spaces') return json(route, { results: [{ id: '10', key: 'TEST', name: 'Test Space' }] });
      if (pathname === '/wiki/api/v2/pages/42' && method === 'GET') return json(route, activePage);
      if (pathname === '/wiki/api/v2/pages/42' && method === 'PUT') {
        putCount++;
        const update = request.postDataJSON();
        if (conflict || update.version.number !== activePage.version.number + 1) return json(route, { message: 'Version number mismatch' }, 400);
        activePage = { ...activePage, ...update, body: stored(update.body.value) };
        return json(route, activePage);
      }
      if (pathname === '/wiki/api/v2/pages/42/direct-children') return json(route, { results: [{ id: '43', type: 'page', title: 'Child guide' }] });
      if (pathname === '/wiki/api/v2/pages/42/footer-comments') return json(route, { results: comment ? [{ id: '15', body: stored(comment) }] : [] });
      if (pathname === '/wiki/api/v2/footer-comments' && method === 'POST') {
        const data = request.postDataJSON();
        if (data.pageId !== '42' || data.body.representation !== 'storage') return json(route, {}, 400);
        comment = data.body.value;
        return json(route, { id: '15' });
      }
      if (pathname === '/wiki/api/v2/pages/42/attachments') return json(route, {
        results: upload ? [{ id: 'att17', title: 'fixture.txt', downloadLink: '/download/attachments/42/fixture.txt' }] : [],
      });
      if (pathname === '/wiki/api/v2/pages/42/labels') return json(route, { results: label ? [{ id: '1', name: label, prefix: 'global' }] : [] });
      if (pathname === '/wiki/rest/api/content/42/label' && method === 'POST') {
        label = request.postDataJSON()[0].name;
        return json(route, { results: [{ name: label }] });
      }
      if (pathname === '/wiki/rest/api/content/42/label' && method === 'DELETE' && searchParams.get('name') === label) {
        label = '';
        return blank(route);
      }
      if (pathname === '/wiki/api/v2/pages' && method === 'POST') {
        const data = request.postDataJSON();
        if (data.spaceId !== '10' || data.parentId !== '42') return json(route, {}, 400);
        created = { ...data, id: '43', _links: { edituiv2: '/spaces/TEST/pages/edit-v2/43' }, version: { number: 1 }, body: stored(data.body.value) };
        return json(route, created);
      }
      if (pathname === '/wiki/api/v2/pages/43' && created && method === 'GET') return json(route, created);
      if (pathname === '/wiki/api/v2/pages/43' && created && method === 'DELETE') {
        trash = true;
        return blank(route);
      }
      return json(route, {}, 404);
    });

    await tab.goto(cloud + '/wiki/home');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/workspace.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Test user')).toBeVisible();
    await ui.getByRole('button', { name: 'List spaces' }).click();
    await expect(ui.getByText('Test Space', { exact: true })).toBeVisible();
    await ui.getByRole('searchbox').fill('guide');
    await ui.getByRole('button', { name: 'Search', exact: true }).click();
    await ui.getByRole('button', { name: 'Next results' }).click();
    await expect(ui.getByRole('button', { name: 'Another guide' })).toBeVisible();
    await ui.getByLabel('Query type').selectOption('cql');
    await ui.getByRole('searchbox').fill('type = page');
    await ui.getByRole('button', { name: 'Search', exact: true }).click();
    await ui.getByRole('button', { name: 'Test guide', exact: true }).click();
    await expect(ui.getByText('<p>Original</p>', { exact: true })).toBeVisible();

    await ui.getByRole('button', { name: 'Edit page' }).click();
    await ui.getByLabel('Storage markup').fill('<p>Updated</p>');
    await ui.getByRole('button', { name: 'Save changes' }).click();
    await expect(ui.getByText('Page 42 · Version 4')).toBeVisible();
    await expect(ui.getByText('<p>Updated</p>', { exact: true })).toBeVisible();
    conflict = true;
    await ui.getByRole('button', { name: 'Edit page' }).click();
    await ui.getByLabel('Storage markup').fill('<p>Stale change</p>');
    await ui.getByRole('button', { name: 'Save changes' }).click();
    await expect(ui.getByRole('alert')).toContainText('version conflict');
    expect(putCount).toBe(2);
    await ui.getByRole('button', { name: 'Cancel', exact: true }).click();

    await ui.getByRole('button', { name: 'Children', exact: true }).click();
    await expect(ui.getByRole('button', { name: 'Child guide' })).toBeVisible();
    await ui.getByRole('button', { name: 'Comments', exact: true }).click();
    await ui.getByLabel('Comment storage markup').fill('<p>A fixture comment</p>');
    await ui.getByRole('button', { name: 'Add comment' }).click();
    await expect(ui.getByText('<p>A fixture comment</p>', { exact: true })).toBeVisible();

    await ui.getByRole('button', { name: 'Attachments', exact: true }).click();
    await ui.getByLabel('Attachment (up to 512 KiB)').setInputFiles({
      name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture upload'),
    });
    const editor = browser.waitForEvent('page');
    await ui.getByRole('button', { name: 'Upload attachment' }).click();
    const editorPage = await editor;
    // Chrome opened the editor tab itself, before Playwright attached per-page
    // request routing. Navigate once on the attached page to serve the fixture.
    await editorPage.goto(cloud + '/wiki/spaces/TEST/pages/edit-v2/42');
    await expect(editorPage.locator('.ProseMirror')).toBeVisible({ timeout: 12000 });
    await expect(ui.getByRole('link', { name: 'fixture.txt' })).toHaveAttribute('href', cloud + '/wiki/download/attachments/42/fixture.txt', { timeout: 12000 });
    expect(uploadRequest).toContain('filename="fixture.txt"');
    expect(uploadRequest).toContain('fixture upload');
    expect(uploadOrigin).toBe(cloud);

    await ui.getByRole('button', { name: 'Labels', exact: true }).click();
    await ui.getByLabel('Label name').fill('verified-label');
    await ui.getByRole('button', { name: 'Add label' }).click();
    await expect(ui.getByText('verified-label', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Remove', exact: true }).click();
    await ui.getByRole('button', { name: 'Confirm removal' }).click();
    await expect(ui.getByText('No labels on this page.')).toBeVisible();

    await ui.getByRole('button', { name: 'Page', exact: true }).click();
    await ui.getByRole('button', { name: 'Create child' }).click();
    await expect(ui.getByLabel('Parent page ID (optional)')).toHaveValue('42');
    await ui.getByLabel('Page title').fill('New fixture page');
    await ui.getByLabel('Storage markup').fill('<p>Fixture</p>');
    await ui.getByRole('button', { name: 'Publish page' }).click();
    await expect(ui.getByRole('heading', { name: 'New fixture page' })).toBeVisible();
    await ui.getByRole('button', { name: 'Move to trash' }).click();
    expect(trash).toBe(false);
    await ui.getByRole('button', { name: 'Confirm trash' }).click();
    await expect(ui.getByText('Page moved to trash.')).toBeVisible();
    expect(trash).toBe(true);

    await tab.reload();
    await expect(ui.getByRole('button', { name: 'Connect tab' })).toBeVisible();
  } finally { await close(); }
});

test('Data Center uses the selected context, offset pagination and v1 request bodies', async () => {
  const { browser, close, uiUrl } = await openExtension(dataCenter);
  try {
    const tab = await browser.newPage();
    await tab.route(dataCenter + '/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (pathname === '/company/confluence/dashboard') return route.fulfill({ body: '<title>Data Center fixture</title>', contentType: 'text/html' });
      if (pathname === '/company/confluence/rest/api/user/current') return json(route, { userKey: 'fixture', displayName: 'Data Center user' });
      if (pathname === '/company/confluence/rest/api/space') return json(route, searchParams.has('start')
        ? { results: [{ id: 22, key: 'DOCS', name: 'Documentation' }] }
        : { results: [{ id: 11, key: 'FIRST', name: 'First space' }], _links: { next: '?start=25' } });
      if (pathname === '/company/confluence/rest/api/content' && request.method() === 'POST') {
        const data = request.postDataJSON();
        if (data.space?.key === 'DOCS' && data.type === 'page' && data.body?.storage?.value === '<p>DC</p>') {
          return json(route, { id: '50' });
        }
        return json(route, {}, 400);
      }
      if (pathname === '/company/confluence/rest/api/content/50') return json(route, {
        id: '50', title: 'DC page', space: { key: 'DOCS' }, type: 'page', version: { number: 1 }, body: stored('<p>DC</p>'),
      });
      return json(route, {}, 404);
    });
    await tab.goto(dataCenter + '/company/confluence/dashboard');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByLabel('Deployment').selectOption('data-center');
    await ui.getByLabel('Context path').fill('/company/confluence');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Data Center user')).toBeVisible();
    await ui.getByRole('button', { name: 'List spaces' }).click();
    await ui.getByRole('button', { name: 'Next spaces' }).click();
    await expect(ui.getByText('Documentation', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'New page in this space' }).click();
    await expect(ui.getByLabel('Space key')).toHaveValue('DOCS');
    await ui.getByLabel('Page title').fill('DC page');
    await ui.getByLabel('Storage markup').fill('<p>DC</p>');
    await ui.getByRole('button', { name: 'Publish page' }).click();
    await expect(ui.getByRole('heading', { name: 'DC page' })).toBeVisible();
  } finally { await close(); }
});

test('Sidebar runs versioned scripts with activity logs and keeps Jira bound independently', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const { browser, close, uiUrl } = await openExtension(cloud, jira);
  try {
    const confluence = await browser.newPage();
    let page = { id: '42', title: 'Original title', version: { number: 1 }, body: stored('<p>old old</p>') };
    await confluence.route(cloud + '/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/wiki/home') return route.fulfill({ body: '<title>Confluence fixture</title>', contentType: 'text/html' });
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'cf-signed-in', displayName: 'Confluence user' });
      if (pathname === '/wiki/rest/api/search') return json(route, { results: [{ title: page.title, content: { id: page.id, type: 'page' } }] });
      if (pathname === '/wiki/api/v2/pages/42') {
        if (route.request().method() === 'PUT') {
          const data = route.request().postDataJSON();
          if (data.version.number !== page.version.number + 1) return json(route, {}, 409);
          page = { ...page, title: data.title, version: data.version, body: stored(data.body.value) };
        }
        return json(route, page);
      }
      return json(route, {}, 404);
    });
    const jiraTab = await browser.newPage();
    let jiraComment: unknown;
    await jiraTab.route(jira + '/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/jira/projects') return route.fulfill({ body: '<title>Jira fixture</title>', contentType: 'text/html' });
      if (url.pathname === '/rest/api/3/myself') return json(route, { accountId: 'jira-signed-in', displayName: 'Jira user' });
      if (url.pathname === '/rest/api/3/search/jql') {
        expect(url.searchParams.get('jql')).toBe('project = TEST');
        expect(url.searchParams.get('fields')).toBe('summary,timeoriginalestimate,timespent,customfield_321');
        return json(route, { issues: [{ key: 'TEST-1', fields: { summary: 'Fixture issue' } }], isLast: true });
      }
      if (url.pathname === '/rest/api/3/issue/TEST-1/comment') {
        jiraComment = route.request().postDataJSON();
        return json(route, { id: '7' }, 201);
      }
      return json(route, {}, 404);
    });
    await confluence.goto(cloud + '/wiki/home');
    await jiraTab.goto(jira + '/jira/projects');

    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Confluence user')).toBeVisible();
    await ui.getByRole('button', { name: 'Scripts', exact: true }).click();
    await ui.getByRole('textbox', { name: 'Keyword', exact: true }).fill('fixture');
    await ui.getByRole('button', { name: 'Run query' }).click();
    await ui.getByRole('button', { name: 'Original title', exact: true }).click();
    await expect(ui.getByRole('log')).toContainText('Selected page 42, version 1.');
    await ui.getByRole('button', { name: 'Open in Change' }).click();
    await ui.getByLabel('Page title').fill('Edited from sidebar');
    await ui.getByRole('button', { name: 'Run change' }).click();
    await expect(ui.getByRole('log')).toContainText('Saved page 42, version 2.');
    await ui.getByRole('button', { name: 'Replace', exact: true }).click();
    await ui.getByLabel('Find exact text').fill('old');
    await ui.getByLabel('Replace with').fill('new');
    await ui.getByRole('button', { name: 'Preview replacement' }).click();
    await expect(ui.getByText('Page 42, version 2 · 2 matches')).toBeVisible();
    expect(page.body.storage.value).toBe('<p>old old</p>');
    await ui.getByRole('button', { name: 'Apply replacement' }).click();
    await expect(ui.getByRole('log')).toContainText('Updated 1 of 1 planned pages.');
    expect(page.body.storage.value).toBe('<p>new new</p>');

    await ui.getByRole('button', { name: 'Jira', exact: true }).click();
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Jira user', { exact: true })).toBeVisible();
    await ui.getByLabel('Inputs as JSON').fill(JSON.stringify({jql:'project = TEST',
      fields:['summary','timeoriginalestimate','timespent','customfield_321']}));
    await ui.getByRole('button', { name: 'Run tool' }).click();
    await expect(ui.getByLabel('Tool result')).toContainText('TEST-1');
    await ui.getByLabel('Tool', { exact: true }).selectOption('jira_add_comment');
    await ui.getByLabel('Inputs as JSON').fill('{"issue":"TEST-1","text":"Sidebar comment"}');
    await ui.getByRole('button', { name: 'Run tool' }).click();
    await expect(ui.getByLabel('Tool result')).toContainText('"id": "7"');
    expect(jiraComment).toEqual({ body: { version: 1, type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Sidebar comment' }] },
    ] } });
    await ui.getByRole('button', { name: 'Scripts', exact: true }).click();
    await expect(ui.getByText('Confluence user')).toBeVisible();
    await expect(ui.getByRole('log')).toContainText('Updated 1 of 1 planned pages.');
    await ui.getByText('Run script from JSON', { exact: true }).click();
    await ui.getByLabel('Script JSON').fill('{"command":"select","pageId":"42"}');
    await ui.getByRole('button', { name: 'Run JSON script' }).click();
    await expect(ui.getByRole('log')).toContainText('Selected page 42, version 3.');
  } finally { await close(); }
});

test('Audit runs from sidebar filters and JSON and distinguishes broken links, images, and unchecked hosts', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  try {
    const tab = await browser.newPage();
    const cqls: string[] = [];
    await tab.route(cloud + '/**', async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const method = route.request().method();
      if (pathname === '/wiki/home') return route.fulfill({ body: '<title>Audit fixture</title>', contentType: 'text/html' });
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'audit-fixture', displayName: 'Audit user' });
      if (pathname === '/wiki/api/v2/spaces') return json(route, { results: [{ id: '10', key: 'DOCS', name: 'Documentation' }] });
      if (pathname === '/wiki/rest/api/search') {
        cqls.push(searchParams.get('cql') ?? '');
        return json(route, { results: [{ title: 'Audit fixture', content: { type: 'page', id: '42' } }] });
      }
      if (pathname === '/wiki/api/v2/pages/42') return json(route, {
        id: '42', title: 'Audit fixture', version: { number: 1 }, _links: { webui: '/spaces/DOCS/pages/42/Audit' },
        body: stored(
          '<h2>Setup</h2><a href="https://docs.example.org/guide">Docs</a><a href="https://docs.example.org/guide">Again</a>'
          + '<a href="/wiki/pages/viewpage.action?pageId=99">Missing page</a><ac:image><ri:attachment ri:filename="missing.png" /></ac:image>'
          + '<img src="/wiki/images/logo.png" alt="Working logo" /><a href="#duplicate"></a>'
          + '<span id="duplicate"></span><span id="duplicate"></span>'
          + '<h2>Footer</h2><a href="https://example.net/unrelated">Footer website</a>',
        ),
      });
      if (pathname === '/wiki/api/v2/pages/42/attachments') {
        expect(searchParams.get('filename')).toBe('missing.png');
        return json(route, { results: [] });
      }
      if (pathname === '/wiki/images/logo.png' && method === 'HEAD') return route.fulfill({ status: 200, contentType: 'image/png' });
      return json(route, {}, 404);
    });
    await tab.goto(cloud + '/wiki/home');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Audit user', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Search & Audit', exact: true }).click();
    await ui.getByRole('button', { name: 'Load spaces', exact: true }).click();
    await expect(ui.locator('datalist option')).toHaveCount(1);
    await ui.getByLabel('Space key').fill('DOCS');
    await ui.getByLabel('Branch page ID').fill('42');
    await ui.getByLabel('Section heading').fill('Setup');
    await ui.getByRole('button', { name: 'Run audit', exact: true }).click();
    await expect(ui.getByRole('region', { name: 'Audit totals' }).getByText('1 / 1')).toBeVisible();
    await expect(ui.getByRole('region', { name: 'Audit results' }).getByText('Missing page', { exact: true })).toBeVisible();
    expect(cqls[0]).toContain('space = "DOCS" AND (id = 42 OR ancestor = 42)');
    await expect(ui.getByRole('region', { name: 'Audit results' })).not.toContainText('Footer website');
    await ui.getByLabel('Status filter').selectOption('broken');
    await expect(ui.getByRole('list', { name: 'Reference findings' })).toContainText('missing.png');
    await expect(ui.getByRole('list', { name: 'Reference findings' })).not.toContainText('Working logo');
    await ui.getByText('Content checks (3)', { exact: true }).click();
    await expect(ui.getByText('Duplicate anchor', { exact: true })).toBeVisible();
    await ui.getByText('Repeated destinations (1)', { exact: true }).click();
    await expect(ui.getByText('2 references across 1 page', { exact: true })).toBeVisible();

    await ui.getByRole('button', { name: 'JSON', exact: true }).click();
    await ui.getByLabel('Audit JSON').fill(JSON.stringify({
      scope: { pageId: '42' }, find: { domain: 'example.org', type: 'links' }, checks: { enabled: false, contentQuality: false },
    }));
    await ui.getByRole('button', { name: 'Run audit', exact: true }).click();
    const findings = ui.getByRole('list', { name: 'Reference findings' });
    await expect(findings).toContainText('Docs');
    await expect(findings).toContainText('Unchecked');
    await expect(findings).not.toContainText('Footer website');
    await expect(ui.getByRole('region', { name: 'Audit results' }).getByRole('button', { name: 'Download JSON' })).toBeVisible();
  } finally { await close(); }
});

test('Whole-space audit loads batches, exports reports, and applies only reviewed link repairs', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  try {
    const sourceUrl = cloud + '/wiki/spaces/DOCS/pages/42/Setup';
    const tab = await browser.newPage();
    const old = '/wiki/pages/viewpage.action?pageId=99';
    const original = `<h2>Setup</h2><p>=plain text ${old}</p><a title="Keep" href="${old}">=Broken</a>`;
    const pages = new Map([
      ['42', { id: '42', title: 'Setup', version: { number: 3 }, body: stored(original) }],
      ['43', { id: '43', title: 'Details', version: { number: 5 }, body: stored(original) }],
    ]);
    let writes = 0;

    await tab.route(cloud + '/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (request.url() === sourceUrl) return route.fulfill({ body: '<title>Setup - Fixture</title>', contentType: 'text/html' });
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'workspace-user', displayName: 'Workspace user' });
      if (pathname === '/wiki/api/v2/spaces') return json(route, { results: [{ id: '10', key: 'DOCS', name: 'Documentation' }] });
      if (pathname === '/wiki/api/v2/spaces/10/pages') return json(route, searchParams.has('cursor')
        ? { results: [pages.get('43')] }
        : { results: [pages.get('42')], _links: { next: '/wiki/api/v2/spaces/10/pages?cursor=second' } });
      const id = pathname.match(/^\/wiki\/api\/v2\/pages\/(\d+)$/)?.[1];
      const page = id ? pages.get(id) : undefined;
      if (!page || !id) return json(route, {}, 404);
      if (request.method() === 'PUT') {
        writes++;
        const update = request.postDataJSON();
        if (update.version.number !== page.version.number + 1) return json(route, {}, 409);
        pages.set(id, { ...page, version: update.version, body: stored(update.body.value) });
        return json(route, pages.get(id));
      }
      return json(route, page);
    });
    await tab.goto(sourceUrl);
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Workspace user', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Search & Audit', exact: true }).click();
    await expect(ui.getByRole('button', { name: 'Use current page · 42' })).toBeVisible();
    await ui.getByRole('button', { name: 'Load spaces', exact: true }).click();
    await expect(ui.locator('#audit-spaces option')).toHaveCount(1);
    await ui.getByLabel('Space key').fill('DOCS');
    await ui.getByText('Query and select pages', { exact: true }).click();
    await ui.getByRole('button', { name: 'Load matching pages' }).click();
    await expect(ui.getByText('2 pages loaded · 0 selected')).toBeVisible();
    await ui.getByLabel(/Audit all matching pages/).check();
    await ui.getByRole('button', { name: 'Run audit', exact: true }).click();
    const results = ui.getByRole('region', { name: 'Audit results' });
    await expect(results).toContainText('2 / 2');
    await expect(results).toContainText('2 unique page connections');
    const jsonDownload = ui.waitForEvent('download');
    await ui.getByRole('button', { name: 'Download JSON' }).click();
    const report = JSON.parse(await readFile((await (await jsonDownload).path())!, 'utf8'));
    expect(report.counts.broken).toBe(2);
    expect(report.limited).toBe(false);
    const csvDownload = ui.waitForEvent('download');
    await ui.getByRole('button', { name: 'Download CSV' }).click();
    expect(await readFile((await (await csvDownload).path())!, 'utf8')).toContain('"\'=Broken"');

    await ui.getByText('Bulk link repair', { exact: true }).click();
    await ui.getByLabel('Replacement URL').fill('/wiki/guide?a=1&b=2');
    await ui.getByRole('button', { name: 'Preview repairs' }).click();
    await expect(ui.getByRole('heading', { name: 'Repair preview' })).toBeVisible();
    await expect(ui.locator('.repair-diff del')).toHaveCount(2);
    expect(writes).toBe(0);
    const stale = pages.get('43')!;
    pages.set('43', { ...stale, version: { number: 6 } });
    await ui.getByRole('button', { name: 'Apply to 2 selected pages' }).click();
    await expect(ui.getByRole('region', { name: 'Repair results' })).toContainText('1 page updated');
    await expect(ui.getByRole('region', { name: 'Repair results' })).toContainText('Page version changed since preview.');
    expect(writes).toBe(1);
    expect(pages.get('42')!.body.storage.value).toBe(`<h2>Setup</h2><p>=plain text ${old}</p><a title="Keep" href="/wiki/guide?a=1&amp;b=2">=Broken</a>`);
    expect(pages.get('43')!.body.storage.value).toBe(original);
  } finally { await close(); }
});

test('Planner conversion previews cards, reuses template steps, and downloads a Jira hierarchy', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  try {
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/workspace.html');
    await ui.getByRole('button', { name: 'Planner conversion' }).click();
    const input = ui.getByLabel('Planner export JSON');
    const tasks = [
      { title: 'Implementation template', checklist: [{ title: 'Confirm scope' }, { title: 'Review reporting', isChecked: true }] },
      { title: 'Example, "clinic"', id: 'card-2', bucket: 'Blocked', labels: ['Implementation'], dueDateTime: '2027-01-15T12:00:00Z',
        percentComplete: 50, description: 'Note one\nNote two', checklist: [{ title: 'Confirm scope', isChecked: true }] },
    ];
    await input.setInputFiles({ name: 'plan.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ plan: { title: 'Example' }, tasks })) });
    await ui.getByLabel('Standard checklist for cards labeled Implementation').selectOption('0');
    await expect(ui.getByRole('status')).toContainText('1 card and 2 checklist subtasks');
    await ui.getByText('Preview work items', { exact: true }).click();
    await expect(ui.getByRole('listitem').filter({ hasText: 'Example, "clinic"' })).toContainText('Due 2027-01-15');
    await expect(ui.locator('li time')).toHaveCount(1);
    const pending = ui.waitForEvent('download');
    await ui.getByRole('button', { name: 'Download Jira CSV' }).click();
    const download = await pending;
    const csv = await readFile((await download.path())!, 'utf8');
    expect(csv).not.toContain('bucket-Blocked');
    expect(csv).not.toContain('planner-card');
    expect(csv).toContain('"1","","Task","Example, ""clinic"""');
    expect(csv).toContain('Note one\nNote two');
    expect(csv).toContain('"In Progress","","","2027-01-15","Implementation"');
    expect(csv).toContain('"2","1","Sub-task","Confirm scope"');
    expect(csv).toContain('"Done","","","",""');
    expect(csv).toContain('"3","1","Sub-task","Review reporting"');
    expect(csv).toContain('"To Do","","","",""');
    await input.setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"plan":{},"tasks":[{}]}') });
    await expect(ui.getByRole('alert')).toContainText('tasks.0.title');
    await expect(ui.getByRole('button', { name: 'Download Jira CSV' })).toHaveCount(0);
  } finally { await close(); }
});

test('Planner heading export follows Jira pagination and carries current summaries and links', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const { browser, close, uiUrl } = await openExtension(jira);
  try {
    const tab = await browser.newPage();
    await tab.route(jira + '/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/jira/projects') return route.fulfill({ contentType: 'text/html', body: '<title>Test Jira</title>' });
      if (url.pathname === '/rest/api/3/myself') return json(route, { accountId: 'user', displayName: 'Test user' });
      if (url.pathname === '/rest/api/3/project/TEST') return json(route, {id:'100',key:'TEST',name:'Test Planner transfer'});
      if (url.pathname === '/rest/api/3/field') return json(route, [
        {id:'customfield_123',name:'Category',schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category'}},
        {id:'customfield_124',name:'EMR',scope:{type:'PROJECT',project:{id:'100'}}},
      ]);
      if (url.pathname === '/rest/api/3/search/jql') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON();
          expect(body.jql).toBe('project = 100 ORDER BY key');
          expect(body.properties).toEqual(['plannerSource']);
          const next = body.nextPageToken === 'next-sync';
          return json(route, {issues:[{id:next?'201':'200',key:next?'TEST-2':'TEST-1',
            properties:next?{plannerSource:'planner-src-fixture'}:{},
            fields:{summary:'Current Jira task',project:{id:'100'},labels:[],issuetype:{subtask:false},
              updated:'2026-11-30T12:00:00Z',status:{name:'Paused',statusCategory:{key:'new'}},
              customfield_123:{value:'Implementation'},customfield_124:['MOIS']}}],
            ...(next?{}:{nextPageToken:'next-sync'})});
        }
        expect(url.searchParams.get('jql')).toContain('project = "TEST" ORDER BY key');
        const next = url.searchParams.get('nextPageToken');
        const key = next ? 'TEST-2' : 'TEST-1';
        return json(route, { issues: [{ key, properties: next ? {plannerSource:'planner-src-fixture'} : {}, fields: { labels:next ? [] : ['planner-card'], issuetype:{subtask:false}, summary: 'Current ' + key, status: { name: 'Done' } } }],
          ...(next ? { isLast: true } : { nextPageToken: 'next' }) });
      }
      return json(route, {}, 404);
    });
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/workspace.html');
    await ui.getByRole('button', { name: 'Jira', exact: true }).click();
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Test user', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Planner conversion' }).click();
    await ui.getByLabel('Jira project key').fill('test');
    const pending = ui.waitForEvent('download');
    await ui.getByRole('button', { name: 'Download Planner CSV' }).click();
    const csv = await readFile((await (await pending).path())!, 'utf8');
    expect(csv).toContain('"OutlineNumber","Title","Bucket","Description"');
    expect(csv).toContain('"2","Current TEST-2","Done","' + jira + '/browse/TEST-2');
    await expect(ui.getByRole('status')).toContainText('Exported 2 Jira headings.');
    const sync = ui.waitForEvent('download');
    await ui.getByRole('button', { name: 'Download Planner sync JSON' }).click();
    const payload = JSON.parse(await readFile((await (await sync).path())!, 'utf8'));
    expect(payload).toMatchObject({format:'jira-planner-sync/v1',source:{origin:jira,projectId:'100',projectKey:'TEST'},
      tasks:[{issueId:'201',key:'TEST-2',bucket:'Paused',category:'Implementation',emr:['MOIS'],subtask:false}]});
    expect(payload.tasks).toHaveLength(1);
  } finally { await close(); }
});

test('direct Planner transfer adopts a CSV parent, creates a child, resumes and preserves subsequent Jira changes', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const { browser, close, uiUrl } = await openExtension(jira);
  type Fields = {project:{key:string}; summary:string; labels:string[]; issuetype:{id:string;subtask:boolean};
    status:{name:string}; description: unknown; parent?:{key:string}; start?:string; duedate?:string};
  const issues = new Map<string,Fields>([['TEST-5',{project:{key:'TEST'}, summary:'Pilot', labels:['planner-card'],
    issuetype:{id:'10',subtask:false},status:{name:'To Do'},description:'Original notes\nid: c-1'}]]);
  const properties = new Map<string,Record<string,string>>();
  const links = new Map<string,string>();
  const categoryOptions = new Map([['Active','110']]);
  let interrupted = true;
  try {
    const tab = await browser.newPage();
    await tab.route(jira+'/**', async route=>{
      const url = new URL(route.request().url());
      const method=route.request().method();
      const path=url.pathname.replace('/rest/api/3/','');
      if(path==='/jira/projects') return route.fulfill({contentType:'text/html',body:'<title>Test Jira</title>'});
      if(path==='myself') return json(route,{accountId:'user',displayName:'Test user'});
      if(path==='project/TEST') return json(route,{id:'100',key:'TEST',issueTypes:[{id:'10',name:'Task',subtask:false},{id:'11',name:'Sub-task',subtask:true}]});
      if(path.startsWith('issue/createmeta/TEST/issuetypes/')) return json(route,{total:2,fields:[{fieldId:'priority',allowedValues:[{name:'Urgent'}]},{
        fieldId:'category',schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category'},
        allowedValues:[...categoryOptions].map(([value,id])=>({id,value})),
      }]});
      if(url.pathname==='/rest/gira/1/'){
        const body=route.request().postDataJSON();
        expect(body.operationName).toBe('JwmCreateCategory');expect(body.variables.input.projectId).toBe('100');
        const {value}=body.variables.input;expect(value).toBe('Empty bucket');expect(categoryOptions.has(value)).toBe(false);
        categoryOptions.set(value,'111');
        return json(route,{data:{createJwmCategory:{success:true,category:{option:{value,optionId:'111'}}}}});
      }
      if(path==='user/assignable/search') {
        expect(url.searchParams.get('project')).toBe('TEST');
        return json(route,[{accountId:'pilot-owner',displayName:'Pilot in Jira',emailAddress:'pilot@example.org',active:true},{accountId:'other',displayName:'Pilot owner',emailAddress:'other@example.org',active:true}]);
      }
      if(path==='search/jql') return json(route,{issues:[...issues].map(([key,fields])=>({key,fields,properties:properties.get(key)}))});
      if(path==='issue' && method==='POST'){
        const f=route.request().postDataJSON().fields;
        const key='TEST-'+(issues.size+5);
        properties.set(key,{plannerSource:route.request().postDataJSON().properties[0].value});
        issues.set(key,{...f,project:{key:'TEST'},issuetype:{...f.issuetype,subtask:!!f.parent},status:{name:'To Do'}});
        return json(route,{key},201);
      }
      const [,key,op]=path.split('/');
      const issue=issues.get(key);
      if(!issue)return json(route,{},404);
      if(op==='editmeta') return json(route,{fields:{
        customfield_88:{name:'Planner owners',schema:{type:'array',items:'user'}},
        start:{name:'Start date',schema:{type:'date'}},timetracking:{name:'Time tracking'},
        ...Object.fromEntries(['Readiness Assessment','Complexity Score','Ticket #'].map((name,index) =>
          ['customfield_'+index,{name,schema:{type:'string',custom:'com.atlassian.jira.plugin.system.customfieldtypes:textfield'}}])),
      }});
      if(op==='remotelink') {
        if(method==='GET') return json(route,[...links.values()].map(url=>({object:{url}})));
        const link=route.request().postDataJSON();
        links.set(link.globalId,link.object.url);
        return json(route,{id:links.size});
      }
      if(op==='transitions'){
        if(method==='GET')return json(route,{transitions:[{id:'1',to:{name:'Done'}}]});
        if(interrupted){interrupted=false;return json(route,{},429);}
        issue.status={name:'Done'};return blank(route);
      }
      if(method==='PUT'){
        const body=route.request().postDataJSON();
        if(op==='assignee'){expect(body.accountId).toBe('pilot-owner');Object.assign(issue,{assignee:{accountId:body.accountId,displayName:'Pilot owner'}});return blank(route);}
        if(body.properties) properties.set(key,{plannerSource:body.properties[0].value});
        const update=body.fields;
        if(update.description===null) update.description={type:'doc',version:1,content:[]};
        if(update.timetracking) {
          expect(update.timetracking).toEqual({originalEstimate:'120m',remainingEstimate:'90m'});
          update.timetracking={originalEstimateSeconds:7200,remainingEstimateSeconds:5400};
        }
        Object.assign(issue,update);return blank(route);
      }
      return json(route,{key,fields:issue,properties:properties.get(key)});
    });
    await tab.goto(jira+'/jira/projects');
    const popup=await browser.newPage();
    await popup.goto(uiUrl+'/index.html');
    const opened=browser.waitForEvent('page');
    await popup.getByRole('button',{name:'Open Planner importer'}).click();
    const ui=await opened;
    await ui.waitForURL('**/workspace.html#planner');
    await ui.getByRole('button',{name:'Connect tab'}).click();
    await expect(ui.getByText('Test user',{exact:true})).toBeVisible();
    const input={source:'planner-browser',plan:{id:'plan',title:'Original',url:'https://planner.cloud.microsoft/sample'},plannerRecords:{resources:[{id:'r1',name:'Pilot owner',userPrincipalName:'pilot@example.org'}],assignments:[{taskId:'c-1',resourceId:'r1'}],buckets:[{id:'b1',name:'Active'},{id:'b2',name:'Empty bucket'}]},tasks:[
      {id:'c-1',title:'Pilot',bucket:'Active',assignedTo:['Pilot owner'],priority:'Medium',labels:['pilot'],duration:3600,work:7200,actualWork:1800,remainingWork:5400,description:'Confirm&#160;decision &#128522;',
       percentComplete:0,conversationReferences:[{teamsConversationId:'example-thread'}],
       history:{state:'complete',events:[{editType:'TaskCreated',timestamp:'2026-10-10T00:00:00Z'}]},
       customFields:{'Readiness Assessment':'Ready','Complexity Score':'Not complex','Ticket #':'SCTASK01 A2'},
       startDateTime:'2026-11-23',dueDateTime:'2027-12-31',attachments:[{name:'Document',uri:'https://example.org/document'}],
        checklist:[{id:'i-1',title:'Review',isChecked:true}]},
    ]};
    const parsed = plannerFile.parse(input);
    const parentIssue = issues.get('TEST-5')!;
    parentIssue.description = legacyPlannerDescription(parsed,parsed.tasks[0]);
    parentIssue.start = '2026-11-23';
    parentIssue.duedate = '2027-12-31';
    await ui.getByLabel('Planner export JSON').setInputFiles({name:'pilot.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(input))});
    await ui.getByLabel('Jira project key').fill('TEST');
    const run=ui.getByRole('button',{name:'Import directly into TEST'});
    await ui.getByLabel('Match existing Jira work items only').check();
    await run.click();
    await expect(ui.getByText(/No existing Jira match for Review/)).toBeVisible();
    expect(issues.size).toBe(1);
    expect(parentIssue.start).toBe('2026-11-23');
    expect(parentIssue.duedate).toBe('2027-12-31');
    expect(parentIssue.description).toMatchObject({type:'doc',content:expect.arrayContaining([
      expect.objectContaining({type:'heading',content:[{type:'text',text:'Attachments'}]}),
      {type:'paragraph',content:[{type:'text',text:'Confirm\u00a0decision 😊'}]},
    ])});
    const currentDescription = () => JSON.stringify(parentIssue.description);
    for(const omitted of ['Change history','Working duration','Total effort','Completed effort','Remaining effort','Planner owners:','Bucket:','Labels:','Schedule','Planner source','Planner card ID:','Plan: Original','Priority: Medium','Progress','Related work','example-thread']) {
      expect(currentDescription()).not.toContain(omitted);
    }
    expect(parentIssue).toMatchObject({customfield_0:'Ready',customfield_1:'Not complex',customfield_2:'SCTASK01 A2'});
    const rerun = async () => {
      await run.click();
      await expect(ui.getByText(/No existing Jira match for Review/)).toBeVisible();
    };
    expect(parentIssue.labels).toEqual(['pilot']);
    expect(parentIssue).toHaveProperty('assignee.accountId','pilot-owner');
    expect(parentIssue).toHaveProperty('customfield_88',[{accountId:'pilot-owner'}]);
    const copyPlan=ui.getByLabel(/Include Planner source details/);
    const copyPriority=ui.getByLabel('Include Planner priority in the description');
    const progressText=ui.getByLabel('Include Planner progress and status in the description');
    const scheduleText=ui.getByLabel('Include Planner start and finish in the description');
    const conversations=ui.getByLabel('Include Teams conversation references in the description');
    for (const option of [progressText,scheduleText,conversations,copyPriority,copyPlan]) await expect(option).not.toBeChecked();
    await progressText.check();await rerun();
    expect(currentDescription()).toContain('Progress: 0%');expect(currentDescription()).not.toContain('Priority: Medium');
    await progressText.uncheck();await scheduleText.check();await rerun();
    expect(currentDescription()).toContain('Start: 2026-11-23');expect(currentDescription()).toContain('Finish: 2027-12-31');
    expect(currentDescription()).not.toContain('Progress:');
    await scheduleText.uncheck();await conversations.check();await rerun();
    expect(currentDescription()).toContain('example-thread');expect(currentDescription()).not.toContain('Schedule');
    await conversations.uncheck();
    await copyPlan.check();await rerun();
    expect(currentDescription()).not.toContain('example-thread');
    expect(currentDescription()).toContain('Plan: Original');
    expect(currentDescription()).toContain('Planner card ID: c-1');
    await copyPlan.uncheck();await copyPriority.check();await rerun();
    expect(currentDescription()).toContain('Priority: Medium');expect(currentDescription()).not.toContain('Plan: Original');
    await copyPriority.uncheck();
    const copyHistory=ui.getByLabel('Include Planner change history in the description');
    const copyEffort=ui.getByLabel('Include Planner duration and effort in the description');
    const copyEstimates=ui.getByLabel(/Copy total and remaining effort/);
    for(const option of [copyHistory,copyEffort,copyEstimates])await expect(option).not.toBeChecked();
    await copyHistory.check();await rerun();
    expect(currentDescription()).toContain('Change history');expect(currentDescription()).not.toContain('Working duration');
    await copyHistory.uncheck();await copyEffort.check();await rerun();
    expect(currentDescription()).toContain('Working duration: 1 hours');expect(currentDescription()).not.toContain('Change history');
    expect(parentIssue).not.toHaveProperty('timetracking');
    await copyEffort.uncheck();await copyEstimates.check();await rerun();
    expect(parentIssue).toHaveProperty('timetracking.originalEstimateSeconds',7200);
    expect(currentDescription()).not.toContain('Working duration');
    parentIssue.description='Edited by a Jira user';
    await ui.getByLabel('Match existing Jira work items only').uncheck();
    await run.click();
    await expect(ui.getByText(/rate limiting requests/)).toBeVisible();
    expect(issues.size).toBe(2);
    await run.click();
    await expect(ui.getByText(/Verified 2 work items in TEST/)).toBeVisible();
    expect(issues.get('TEST-5')?.start).toBe('2026-11-23');
    expect(issues.get('TEST-6')?.status.name).toBe('Done');
    expect(issues.get('TEST-6')?.parent?.key).toBe('TEST-5');
    expect(links.size).toBe(2);
    expect(parentIssue.description).toBe('Edited by a Jira user');
    expect(categoryOptions.size).toBe(2);
    expect(issues.get('TEST-5')).toHaveProperty('category.id','110');
    expect(issues.get('TEST-6')).toHaveProperty('category.id','110');
    await ui.evaluate(() => chrome.storage.local.clear());
    Object.assign(parentIssue,{summary:'Renamed in Jira',assignee:{accountId:'editor',displayName:'Editor'}});
    await run.click();
    await expect(ui.getByText(/Created 0, reused 2/)).toBeVisible();
    expect(parentIssue).toHaveProperty('assignee.accountId','editor');
    expect(issues.get('TEST-6')!.labels).toEqual([]);
    issues.get('TEST-6')!.status={name:'In Progress'};
    await run.click();
    await expect(ui.getByText(/Created 0, reused 2/)).toBeVisible();
    expect(issues.get('TEST-6')?.status.name).toBe('In Progress');
    expect(issues.size).toBe(2);
    parentIssue.description='Planner source\nPlanner card ID: c-1';
    await ui.getByLabel('Planner export JSON').setInputFiles({name:'empty.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({plan:input.plan,tasks:[{id:'c-1',title:'Pilot'}]}))});
    await run.click();
    await expect(ui.getByText(/Verified 1 work item in TEST/)).toBeVisible();
    expect(parentIssue.description).toEqual({type:'doc',version:1,content:[]});
    await ui.getByLabel('Planner export JSON').setInputFiles({name:'urgent.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({plan:input.plan,tasks:[{id:'urgent',title:'Urgent card',priority:'Urgent'}]}))});
    await run.click();
    await expect(ui.getByText(/Created 1, reused 0/)).toBeVisible();
    expect(issues.get('TEST-7')).toHaveProperty('priority.name','Urgent');
    const shared = {id:'shared',title:'Shared card',assignedTo:['Missing owner','Pilot in Jira']};
    await ui.getByLabel('Planner export JSON').setInputFiles({name:'shared.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({plan:input.plan,tasks:[shared]}))});
    await run.click();
    await expect(ui.getByText(/Created 1, reused 0/)).toBeVisible();
    expect(issues.get('TEST-8')).toMatchObject({assignee:null,customfield_88:[{accountId:'pilot-owner'}]});
    Object.assign(issues.get('TEST-8')!,{assignee:{accountId:'team-lead'}});
    await run.click();
    await expect(ui.getByText(/Created 0, reused 1/)).toBeVisible();
    expect(issues.get('TEST-8')).toHaveProperty('assignee.accountId','team-lead');
  } finally {await close();}
});


test('shared cards keep the primary available, sort the configured owner last and report ambiguous accounts', async () => {
  const card = {title:'Shared',assignedTo:['Fixture Manager','Alex Smith','Other Owner']};
  const warnings = new Set<string>();
  const users = [{accountId:'manager',displayName:'Fixture Manager'},{accountId:'other',displayName:'Other Owner'},
    {accountId:'first',displayName:'Alex Smith'},{accountId:'second',displayName:'Alex Smith'}];
  const fields = {customfield_88:[] as {accountId:string}[],assignee:null};
  let writes = 0;
  async function run<T>(tool:string,input:Record<string,unknown>):Promise<T> {
    if (tool==='jira_search_users') return {results:users} as T;
    if (tool==='jira_update_issue') {
      writes++;
      Object.assign(fields,input.fields);
      return {} as T;
    }
    expect(tool).toBe('jira_get_issue');
    return {fields} as T;
  }
  const cache = new Map<string,string[]>();
  expect(plannerOwners(card,'')).toEqual(card.assignedTo);
  expect(plannerOwners(card,'fixture manager')).toEqual(['Alex Smith','Other Owner','Fixture Manager']);
  for (let i=0;i<2;i++) {
    const result = await importPlannerOwners(run,'TEST','TEST-5',card,fields,true,'customfield_88',undefined,cache,warnings,'Fixture Manager');
    expect(result.unmatched).toEqual(['Alex Smith']);
    expect(result.assignee).toBe('');
  }
  expect(writes).toBe(1);
  expect(fields.customfield_88).toEqual([{accountId:'other'},{accountId:'manager'}]);
  expect([...warnings].join(' ')).toContain('2 exact matches');
});

test('Planner board rules preview live differences before applying selected, unchanged matches', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const { browser, close, uiUrl } = await openExtension(jira);
  const categories = [{ id: '110', value: 'Blocked' }, { id: '111', value: 'Zombie' },
    { id: '112', value: 'Templates' }, { id: '113', value: 'Backlog needs assignment' }];
  const writes: string[] = [];
  const makeIssue = (key: string, card: string, summary: string, category: typeof categories[number], parent?: string) => ({
    key, fields: { project: { key: 'TEST' }, summary, category: category as typeof category | null, labels: ['keep'],
      status: { name: 'To Do' }, issuetype: { id: parent ? '11' : '10', subtask: !!parent },
      description: parent ? card + '\nstep-a' : 'Planner card ID: ' + card, ...(parent ? { parent: { key: parent } } : {}) },
  });
  const issues = [
    makeIssue('TEST-1', 'a', 'Implementation task', categories[0]),
    makeIssue('TEST-2', 'b', 'Deferred task', categories[1]),
    makeIssue('TEST-3', 'c', 'Sample template', categories[2]),
    makeIssue('TEST-4', 'd', 'Queue for assignment', categories[3]),
    makeIssue('TEST-5', 'a', 'Checklist step', categories[0], 'TEST-1'),
  ];
  try {
    const tab = await browser.newPage();
    await tab.route(jira + '/**', route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();
      if (method !== 'GET') writes.push(method + ' ' + path);
      if (path === '/jira/projects') return route.fulfill({ contentType: 'text/html', body: '<title>Test Jira</title>' });
      if (path === '/rest/api/3/myself') return json(route, { accountId: 'user', displayName: 'Test user' });
      if (path === '/rest/api/3/project/TEST') return json(route, { id: '100', key: 'TEST' });
      if (path === '/rest/api/3/search/jql') return json(route, { issues });
      if (path.includes('/createmeta/')) return json(route, { total: 1, fields: [
        { fieldId: 'category', schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category' }, allowedValues: categories },
      ] });
      if (path === '/rest/gira/1/' && method === 'POST') {
        const value = route.request().postDataJSON().variables.input.value;
        expect(value).toBe('Implementation');
        categories.push({ id: '114', value });
        return json(route, { data: { createJwmCategory: { success: true, category: { option: { optionId: '114', value } } } } });
      }
      const issue = issues.find(item => path.startsWith('/rest/api/3/issue/' + item.key));
      if (!issue) return json(route, {}, 404);
      if (path.endsWith('/transitions')) {
        if (method === 'GET') return json(route, { transitions: issue.key === 'TEST-1' ? [{ id: '7', to: { name: 'Blocked' } }] : [] });
        expect(route.request().postDataJSON().transition.id).toBe('7');
        issue.fields.status.name = 'Blocked';
        return blank(route);
      }
      if (method === 'PUT') {
        const fields = route.request().postDataJSON().fields;
        issue.fields.category = categories.find(option => option.id === fields.category?.id) ?? null;
        if (fields.labels) issue.fields.labels = fields.labels;
        return blank(route);
      }
      return json(route, issue);
    });
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.setViewportSize({ width: 500, height: 1000 });
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Jira', exact: true }).click();
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Test user', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Planner conversion' }).click();
    await ui.getByLabel('Jira project key').fill('TEST');
    const input = { plan: { id: 'fixture', title: 'Sample board' }, tasks: [
      { id: 'a', title: 'Implementation task', bucket: 'Blocked', labels: ['Implementation'], checklist: [{ id: 'step-a', title: 'Checklist step' }] },
      { id: 'b', title: 'Deferred task', bucket: 'Zombie' },
      { id: 'c', title: 'Sample template', bucket: 'Templates' },
      { id: 'd', title: 'Queue for assignment', bucket: 'Backlog needs assignment' },
    ] };
    const rules = { rules: [
      { match: { bucket: 'Blocked' }, status: 'Blocked', category: null, addLabels: ['workflow-review'] },
      { match: { label: 'Implementation' }, category: 'Implementation' },
      { match: { bucket: 'Zombie' }, status: 'Frozen', category: null },
      { match: { bucket: 'Templates' }, review: 'Review whether to retire the template card.' },
      { match: { bucket: 'Backlog needs assignment' }, category: null },
    ] };
    await ui.getByLabel('Planner export JSON').setInputFiles({ name: 'pilot.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(input)) });
    const panel = ui.locator('details').filter({ has: ui.getByText('Transform an existing Jira board', { exact: true }) });
    await panel.locator('summary').first().click();
    await panel.getByLabel('Board rules JSON').fill('{}');
    await expect(panel.getByRole('alert')).toBeVisible();
    await panel.getByLabel('Board rules file').setInputFiles({ name: 'rules.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(rules, null, 2)) });
    await panel.getByRole('button', { name: 'Preview Jira changes' }).click();
    await expect(panel.getByText('3 ready to apply · 2 to review · 5 matched Planner rows')).toBeVisible();
    await expect(panel.getByText('Status · To Do → Blocked')).toBeVisible();
    await expect(panel.getByText('Jira needs a single available transition to Frozen without extra required input.')).toBeVisible();
    await expect(panel.getByText('Review · Review whether to retire the template card.')).toBeVisible();
    expect(writes).toEqual([]);
    await expect(panel.getByRole('button', { name: 'Apply 0 selected Jira changes' })).toBeDisabled();
    if (process.env.PLANNER_BOARD_SCREENSHOT) await panel.screenshot({ path: process.env.PLANNER_BOARD_SCREENSHOT });
    const download = ui.waitForEvent('download');
    await panel.getByRole('button', { name: 'Download board report JSON' }).click();
    const report = JSON.parse(await readFile((await (await download).path())!, 'utf8'));
    expect(report.rows.find((row: {key: string}) => row.key === 'TEST-1').changes)
      .toEqual({ status: 'Blocked', category: 'Implementation', labels: ['keep', 'workflow-review'] });
    expect(report.rows.find((row: {key: string}) => row.key === 'TEST-5').changes).toEqual({ category: 'Implementation' });
    await panel.getByLabel('Select all ready changes').check();
    issues[3].fields.labels.push('concurrent-edit');
    await panel.getByRole('button', { name: 'Apply 3 selected Jira changes' }).click();
    await expect(panel.getByRole('status')).toContainText('Verified 2 of 3 selected Jira changes');
    await expect(panel.getByText('TEST-4 · Jira changed since the preview. Refresh the preview.')).toBeVisible();
    expect(writes).toEqual(['POST /rest/gira/1/', 'PUT /rest/api/3/issue/TEST-1', 'POST /rest/api/3/issue/TEST-1/transitions',
      'PUT /rest/api/3/issue/TEST-5']);
    expect(issues[0].fields.labels).toEqual(['keep', 'workflow-review']);
    expect(issues[0].fields.status.name).toBe('Blocked');
    expect(issues[3].fields.category?.value).toBe('Backlog needs assignment');
    expect(issues[4].fields.status.name).toBe('To Do');
    await panel.getByRole('button', { name: 'Preview Jira changes' }).click();
    await expect(panel.getByText('1 ready to apply · 2 to review · 5 matched Planner rows')).toBeVisible();
  } finally { await close(); }
});

test('Jira admin tools keep workflow changes scoped, filters private, and new rules disabled', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const cloudId = '182b9218-d56a-453d-9659-3f29ea2aa7eb';
  const ruleId = '0192e5ac-0e25-71de-ba7b-d972e6a2049a';
  const ruleScope = 'ari:cloud:jira:' + cloudId + ':project/100';
  const { browser, close, uiUrl } = await openExtension(jira);
  const originalStatus = { id: '20', name: 'To Do', statusReference: '20', statusCategory: 'TODO' };
  const originalTransition = { id: '10', name: 'To Do', type: 'GLOBAL', toStatusReference: '20', actions: [{ ruleKey: 'keep-this' }] };
  let statuses: ({id?: string; name: string; statusReference: string; statusCategory: string})[] = [originalStatus];
  let workflow = {
    id: 'wf', name: 'Project tasks', isEditable: true, scope: { type: 'PROJECT', project: { id: '100' } },
    version: { id: 'v1', versionNumber: 0 }, statuses: [{ statusReference: '20', properties: {} }], transitions: [originalTransition],
  };
  let sharedWorkflow = true;
  let updateCount = 0;
  let validateCount = 0;
  let publicFilterDefault = true;
  let createdFilters = 0;
  let createdRules = 0;
  let ruleState = 'DISABLED';
  let associated = false;
  let archiveRequests = 0;
  let categoryLabels = ['Implementation', 'paused'];
  let removedCategoryLabels = 0;
  try {
    const tab = await browser.newPage();
    await tab.route(jira + '/**', route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/jira/projects') return route.fulfill({ contentType: 'text/html', body: '<title>Test Jira</title>' });
      if (path === '/rest/api/3/myself') return json(route, { accountId: 'user', displayName: 'Test user' });
      if (path === '/rest/api/3/workflows') {
        expect(route.request().postDataJSON()).toEqual({projectAndIssueTypes: [{projectId: '100', issueTypeId: '10'}]});
        return json(route, {workflows:[workflow], statuses});
      }
      if (path.endsWith('/issueTypeUsages')) return json(route, {workflowId:'wf',projectId:'100',
        issueTypes:{values:[{id:'10'}, ...(sharedWorkflow ? [{id:'11'}] : [])]}});
      if (path === '/rest/api/3/workflows/update/validation') {
        validateCount++;
        expect(route.request().postDataJSON().payload.workflows[0].transitions[0]).toEqual(originalTransition);
        return json(route, {errors: []});
      }
      if (path === '/rest/api/3/workflows/update') {
        updateCount++;
        const body = route.request().postDataJSON();
        expect(body.workflows[0].transitions[0]).toEqual(originalTransition);
        expect(body.workflows[0].transitions[1]).toMatchObject({name:'Blocked',type:'GLOBAL'});
        expect(body.workflows[0].version.versionNumber).toBe(0);
        statuses = body.statuses;
        workflow = { ...workflow, ...body.workflows[0], version: { id:'v2', versionNumber:2 } };
        return json(route, {taskId:null});
      }
      if (path === '/rest/api/3/project/100') return json(route, {id:'100',style:'next-gen',issueTypes:[{id:'10',name:'Task'}]});
      if (path === '/rest/gira/1/') {
        expect(route.request().postDataJSON()).toMatchObject({operationName:'ToolkitReadFieldLayout',variables:{projectId:'100',issueTypeId:'10'}});
        return json(route, {data:{issueLayoutConfiguration:{
          issueLayoutResult:{id:'layout-1',containers:[{containerType:'PRIMARY',items:{nodes:[{fieldItemId:'field-1',containerPosition:3}]}}]},
          metadata:{configuration:{items:{nodes:[{key:'customfield_123',fieldItemId:'field-1',name:'EMR',
            availability:{context:{id:'context-1',layoutOwnerIds:['10']},isHiddenByAppAccessRules:false}}]}}},
        }}});
      }
      if (path === '/rest/api/3/issue/TEST-2') return json(route, {id:'220',key:'TEST-2',fields:{
        project:{key:'TEST'},issuetype:{subtask:false},subtasks:[{key:'TEST-3'}],
      }});
      if (path === '/rest/api/3/issue/TEST-6/editmeta') return json(route, {fields:{
        customfield_124:{schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category'}},
        labels:{operations:['set','remove']},
      }});
      if (path === '/rest/api/3/issue/TEST-6') {
        if (route.request().method() === 'PUT') {
          expect(url.searchParams.get('notifyUsers')).toBe('false');
          const expected = removedCategoryLabels === 0 ? 'Implementation' : 'paused';
          expect(route.request().postDataJSON()).toEqual({update:{labels:[{remove:expected}]}});
          categoryLabels = categoryLabels.filter(label => label !== expected);
          removedCategoryLabels++;
          return blank(route);
        }
        return json(route, {id:'226',key:'TEST-6',fields:{project:{id:'100'}, labels:categoryLabels,
          status:{id:'40',name:'Paused'},
          customfield_124:{id:'30',value:'Implementation'}}});
      }
      if (path === '/rest/api/3/issue/archive') {
        archiveRequests++;
        expect(route.request().method()).toBe('PUT');
        expect(route.request().postDataJSON()).toEqual({issueIdsOrKeys:['220']});
        return json(route, {numberOfIssuesUpdated:2,errors:{}});
      }
      if (path === '/rest/api/3/field') return json(route, [{id:'customfield_123',scope:{type:'PROJECT',project:{id:'100'}}}]);
      if (path === '/rest/api/3/field/association') {
        expect(route.request().postDataJSON()).toEqual({associationContexts:[{type:'PROJECT_ID',identifier:100}],
          fields:[{type:'FIELD_ID',identifier:'customfield_123'}]});
        associated = true;
        return blank(route);
      }
      if (path === '/rest/api/3/filter/defaultShareScope') return json(route, {scope: publicFilterDefault?'AUTHENTICATED':'PRIVATE'});
      if (path === '/rest/api/3/filter') {
        createdFilters++;
        expect(route.request().postDataJSON()).toEqual({ name:'My work', jql:'project = TEST', sharePermissions:[], editPermissions:[] });
        return json(route, {id:'88', sharePermissions:[], editPermissions:[]});
      }
      const automation = '/gateway/api/automation/public/jira/' + cloudId + '/rest/v1/rule';
      if (path === automation) {
        createdRules++;
        const {rule} = route.request().postDataJSON();
        expect(rule).toMatchObject({ state:'DISABLED', actor:{ type:'ACCOUNT_ID', actor:'user' }, ruleScopeARIs:[ruleScope] });
        return json(route, {ruleUuid:ruleId}, 201);
      }
      if (path === automation + '/' + ruleId) {
        expect(url.searchParams.get('redactSensitiveFields')).toBe('true');
        return json(route, {rule:{name:'Demo',state:ruleState,ruleScopeARIs:[ruleScope]}});
      }
      if (path === automation + '/' + ruleId + '/state') {
        ruleState = route.request().postDataJSON().value;
        return route.fulfill({status:200,body:''});
      }
      return json(route, {}, 404);
    });
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button',{name:'Jira',exact:true}).click();
    await ui.getByRole('button',{name:'Connect tab'}).click();
    await expect(ui.getByText('Test user',{exact:true})).toBeVisible();
    async function tool(name: string, input: object) {
      await ui.getByLabel('Tool',{exact:true}).selectOption(name);
      await ui.getByLabel('Inputs as JSON').fill(JSON.stringify(input));
      await ui.getByRole('button',{name:'Run tool',exact:true}).click();
    }
    const proposal = {projectId:'100',issueTypeId:'10',expectedVersion:0,statuses:[{name:'Blocked',category:'IN_PROGRESS'}]};
    await tool('jira_add_workflow_statuses', proposal);
    await expect(ui.getByRole('alert')).toContainText('only the specified work type');
    expect(validateCount).toBe(0);
    sharedWorkflow = false;
    await tool('jira_preview_workflow_statuses', proposal);
    await expect(ui.getByLabel('Tool result')).toContainText('"ready": true');
    expect(updateCount).toBe(0);
    await tool('jira_add_workflow_statuses', proposal);
    await expect(ui.getByLabel('Tool result')).toContainText('"verified": true');
    expect(updateCount).toBe(1);
    await tool('jira_add_workflow_statuses', proposal);
    await expect(ui.getByRole('alert')).toContainText('Read its current version');
    expect(updateCount).toBe(1);
    await tool('jira_create_private_filter', {name:'My work',jql:'project = TEST'});
    await expect(ui.getByRole('alert')).toContainText('default sharing to Private');
    expect(createdFilters).toBe(0);
    publicFilterDefault = false;
    await tool('jira_create_private_filter', {name:'My work',jql:'project = TEST'});
    await expect(ui.getByLabel('Tool result')).toContainText('"id": "88"');
    expect(createdFilters).toBe(1);
    await tool('jira_create_automation_draft', {cloudId,projectId:'100',name:'Demo',trigger:{type:'example'},components:[]});
    await expect(ui.getByLabel('Tool result')).toContainText('"state": "DISABLED"');
    expect(createdRules).toBe(1);
    await tool('jira_set_automation_state', {cloudId,projectId:'101',ruleId,expectedName:'Demo',state:'ENABLED'});
    await expect(ui.getByRole('alert')).toContainText('specified project');
    expect(ruleState).toBe('DISABLED');
    await tool('jira_set_automation_state', {cloudId,projectId:'100',ruleId,expectedName:'Demo',state:'ENABLED'});
    await expect(ui.getByLabel('Tool result')).toContainText('"state": "ENABLED"');
    await tool('jira_associate_local_field', {projectId:'100',fieldId:'customfield_999'});
    await expect(ui.getByRole('alert')).toContainText('owned by this team-managed Jira project');
    expect(associated).toBe(false);
    await tool('jira_associate_local_field', {projectId:'100',fieldId:'customfield_123'});
    await expect(ui.getByLabel('Tool result')).toBeVisible();
    expect(associated).toBe(true);
    await tool('jira_inspect_local_field_layout',{projectId:'100',issueTypeId:'99',fieldId:'customfield_123'});
    await expect(ui.getByRole('alert')).toContainText('one of its work types');
    await tool('jira_inspect_local_field_layout',{projectId:'100',issueTypeId:'10',fieldId:'customfield_123'});
    await expect(ui.getByLabel('Tool result')).toContainText('"section": "PRIMARY"');
    const cleanup = {issue:'TEST-6',issueId:'226',projectId:'100',fieldId:'customfield_124',optionId:'30',label:'Implementation'};
    await tool('jira_remove_duplicate_category_label',{...cleanup,optionId:'31'});
    await expect(ui.getByRole('alert')).toContainText('matching Category changed');
    expect(removedCategoryLabels).toBe(0);
    await tool('jira_remove_duplicate_category_label',cleanup);
    await expect(ui.getByLabel('Tool result')).toContainText('"outcome": "verified"');
    expect(categoryLabels).toEqual(['paused']);
    await tool('jira_remove_duplicate_category_label',cleanup);
    await expect(ui.getByLabel('Tool result')).toContainText('"outcome": "already removed"');
    expect(removedCategoryLabels).toBe(1);
    const statusCleanup = {issue:'TEST-6',issueId:'226',projectId:'100',statusId:'40',label:'paused'};
    await tool('jira_remove_duplicate_status_label',{...statusCleanup,statusId:'41'});
    await expect(ui.getByRole('alert')).toContainText('matching Status changed');
    expect(categoryLabels).toEqual(['paused']);
    await tool('jira_remove_duplicate_status_label',statusCleanup);
    await expect(ui.getByLabel('Tool result')).toContainText('"outcome": "verified"');
    expect(categoryLabels).toEqual([]);
    expect(removedCategoryLabels).toBe(2);
    await tool('jira_archive_issue', {projectKey:'OTHER',issue:'TEST-2',expectedSubtasks:1});
    await expect(ui.getByRole('alert')).toContainText('Review the issue before archiving');
    await tool('jira_archive_issue', {projectKey:'TEST',issue:'TEST-2',expectedSubtasks:0});
    await expect(ui.getByRole('alert')).toContainText('Review the issue before archiving');
    expect(archiveRequests).toBe(0);
    await tool('jira_archive_issue', {projectKey:'TEST',issue:'TEST-2',expectedSubtasks:1});
    await expect(ui.getByLabel('Tool result')).toContainText('"archived": 2');
    expect(archiveRequests).toBe(1);
  } finally { await close(); }
});

test('the shared Jira field tool creates and places a project-local field through Chrome', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const { browser, close, uiUrl } = await openExtension(jira);
  let created = 0;
  let placements = 0;
  let onLayout = false;
  let editable = true;
  let columnSelections = 0;
  const field = {id:'customfield_501', name:'Statement of work', scope:{type:'PROJECT',project:{id:'100'}},
    schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:labels'}};
  try {
    await browser.route(jira + '/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      const html = (body: string) => route.fulfill({contentType:'text/html',body:`<!doctype html><title>Fixture</title>${body}`});
      if (pathname === '/jira/projects') return html('<h1>Test Jira</h1>');
      if (pathname === '/rest/api/3/myself') return json(route, {accountId:'user',displayName:'Test user'});
      if (pathname === '/rest/api/3/project/TEST') return json(route, {id:'100',key:'TEST',style:'next-gen',projectTypeKey:'business',
        issueTypes:[{id:'10',name:'Task'}]});
      if (pathname === '/rest/api/3/field') return json(route, created ? [field] : []);
      if (pathname === '/rest/api/3/issue/createmeta/TEST/issuetypes/10') return json(route, onLayout && editable ? {total:1,fields:[{fieldId:field.id}]} : {total:0,fields:[]});
      if (pathname === '/rest/api/3/issue/TEST-7') return json(route,{key:'TEST-7',fields:{project:{id:'100'},issuetype:{id:'10'}}});
      if (pathname === '/rest/api/3/issue/TEST-7/editmeta') return json(route,{fields:onLayout&&editable?{[field.id]:{operations:['set']}}:{}});
      if (pathname === '/fixture/create') {
        expect(route.request().postDataJSON()).toEqual({name:field.name,type:'Labels'});
        created++;
        return blank(route);
      }
      if (pathname === '/fixture/place') {
        placements++;
        onLayout = true;
        editable = true;
        return blank(route);
      }
      if (pathname === '/fixture/detach') {
        expect(onLayout).toBe(true);
        onLayout = false;
        return blank(route);
      }
      if (pathname === '/fixture/rename') {
        field.name = route.request().postDataJSON().name;
        return blank(route);
      }
      if (pathname === '/fixture/show-column') {
        columnSelections++;
        return blank(route);
      }
      if (pathname === '/jira/core/projects/TEST/list') return html(`
        <button aria-label="Configure columns" onclick="document.getElementById('columns').hidden=false"></button>
        <section id="columns" hidden><label>Search columns<input role="combobox" aria-controls="options"></label>
        <div id="options"><button role="option" id="add-field"><span>${field.name}</span><span>Labels</span></button></div></section>
        <script>
          document.getElementById('add-field').onclick=async()=>{
            await fetch('/fixture/show-column',{method:'POST'});
            const button=document.createElement('button');
            button.setAttribute('aria-label','More actions for EMR');
            document.body.append(button);
          };
        </script>`);
      if (pathname === '/jira/core/projects/TEST/settings/fields') return html(`
        <h1>Fields</h1><button onclick="this.nextElementSibling.hidden=false">Add field</button>
        ${created ? `<button aria-label="Actions for field ${field.name}" onclick="document.getElementById('edit-menu').hidden=false"></button>
        <button hidden id="edit-menu" role="menuitem" onclick="document.getElementById('rename').hidden=false">Edit field</button>
        <section hidden id="rename"><label>Name<input id="rename-name" value="${field.name}"></label><button id="rename-save">Save changes</button></section>` : ''}
        <button hidden onclick="document.getElementById('create').hidden=false">Create a new field</button>
        <section hidden id="create"><label>Name<input id="name"></label>
          <label>Field type<input id="type" role="combobox" oninput="document.getElementById('option').hidden=false"></label>
          <div hidden role="option" id="option" onclick="document.getElementById('type').value='Labels'">Labels</div>
          <button id="save">Create field</button>
        </section><script>
          const rename = document.getElementById('rename-save');
          if(rename) rename.onclick=async()=>{
            const name=document.getElementById('rename-name').value;
            await fetch('/fixture/rename',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
            document.querySelector('[aria-label^="Actions for field "]').setAttribute('aria-label','Actions for field '+name);
          };
          document.getElementById('save').onclick = async () => {
            await fetch('/fixture/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
              name:document.getElementById('name').value,type:document.getElementById('type').value
            })});
            const button=document.createElement('button');
            button.setAttribute('aria-label','Actions for field Statement of work');
            document.body.append(button);
          };
        </script>`);
      if (pathname === '/jira/core/projects/TEST/settings/issuetypes/10') return html(`
        <h1>Task</h1><div style="display:flex;gap:40px">
          <section data-rfd-droppable-id="context" style="width:260px">
            <div data-rfd-drag-handle-draggable-id="assignee" style="padding:30px">
              <button aria-label="Assignee - Open field configuration">Assignee</button>
            </div>
            ${onLayout ? `<div id="placed"><button aria-label="${field.name} - Open field configuration">${field.name}</button>
              <button aria-label="More actions for ${field.name}" onclick="document.getElementById('remove').hidden=false">Actions</button>
              <button hidden id="remove" aria-label="Remove ${field.name} from the current section">Remove field</button></div>` : ''}
          </section>
          <div data-rbd-drag-handle-draggable-id="local" data-rbd-draggable-id="local" draggable="true" style="padding:20px">
            <span id="source">Statement of work</span>
          </div>
        </div><button disabled id="save">Save changes</button><script>
          let dragging = false;
          let savePath='/fixture/place';
          const save=document.getElementById('save');
          const remove=document.getElementById('remove');
          if(remove) remove.onclick=()=>{
            document.getElementById('placed').remove();
            savePath='/fixture/detach';
            save.disabled=false;
          };
          document.getElementById('source').parentElement.addEventListener('dragstart',event=> dragging=!!event.dataTransfer);
          document.querySelector('section').addEventListener('dragover',event=>event.preventDefault());
          document.querySelector('section').addEventListener('drop',event=>{
            if(!dragging || !event.dataTransfer)return;
            const node=document.createElement('button');
            node.setAttribute('aria-label','Statement of work - Open field configuration');
            document.querySelector('section').append(node);
            save.disabled=false;
          });
          save.onclick=async()=>{await fetch(savePath,{method:'POST'});save.disabled=true};
        </script>`);
      return json(route, {}, 404);
    });
    const tab = await browser.newPage();
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button',{name:'Jira',exact:true}).click();
    await ui.getByRole('button',{name:'Connect tab'}).click();
    await expect(ui.getByText('Test user',{exact:true})).toBeVisible();
    const args = {projectKey:'TEST',issueTypeId:'10',name:field.name,fieldType:'labels'};
    async function tool(name: string, input: object = args) {
      await ui.getByLabel('Tool',{exact:true}).selectOption(name);
      await ui.getByLabel('Inputs as JSON').fill(JSON.stringify(input));
      await ui.getByRole('button',{name:'Run tool',exact:true}).click();
    }
    await tool('jira_preview_local_field',{...args,verifyIssue:'TEST-7'});
    await expect(ui.getByLabel('Tool result')).toContainText('"create": true');
    await expect(ui.getByLabel('Tool result')).toContainText('"editable": false');
    expect(created).toBe(0);
    await tool('jira_setup_local_field',{...args,verifyIssue:'TEST-7'});
    await expect(ui.getByLabel('Tool result')).toContainText('"verified": true', {timeout:20_000});
    await expect(ui.getByLabel('Tool result')).toContainText('"editable": true');
    expect([created,placements]).toEqual([1,1]);
    await tool('jira_setup_local_field');
    await expect(ui.getByLabel('Tool result')).toContainText('"create": false');
    expect([created,placements]).toEqual([1,1]);
    editable = false;
    await tool('jira_setup_local_field',{...args,verifyIssue:'TEST-7',reattach:true});
    await expect(ui.getByLabel('Tool result')).toContainText('"editable": true', {timeout:20_000});
    expect([created,placements]).toEqual([1,2]);
    const rename = {...args,expectedName:field.name,name:'EMR',fieldId:field.id};
    await tool('jira_rename_local_field', {...rename,expectedName:'Wrong field'});
    await expect(ui.getByRole('alert')).toContainText('Review it before renaming');
    await tool('jira_rename_local_field', rename);
    await expect(ui.getByLabel('Tool result')).toContainText('"name": "EMR"');
    expect(field.name).toBe('EMR');
    expect([created,placements]).toEqual([1,2]);
    editable = false;
    const column = {projectKey:'TEST',fieldId:field.id,expectedName:'EMR',verifyIssue:'TEST-7'};
    await tool('jira_show_local_field_column',{...column,expectedName:'Wrong field'});
    await expect(ui.getByRole('alert')).toContainText('owned by the selected project');
    expect(columnSelections).toBe(0);
    await tool('jira_show_local_field_column',column);
    await expect(ui.getByLabel('Tool result')).toContainText('"columnVisible": true');
    await expect(ui.getByLabel('Tool result')).toContainText('"editable": false');
    expect(columnSelections).toBe(1);
  } finally {await close();}
});

test('EMR migration copies a verified value before removing a selected legacy label', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const {browser, close, uiUrl} = await openExtension(jira);
  const fieldId = 'customfield_901';
  const record = {id:'2001',key:'TEST-1',fields:{summary:'Work item',project:{id:'100'},issuetype:{id:'10'},
    labels:['old-mois','keep'],[fieldId]:['Existing']}};
  const calls: string[] = [];
  let allowFieldUpdate = false;
  try {
    const tab = await browser.newPage();
    await tab.route(jira + '/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/jira/projects') return route.fulfill({contentType:'text/html',body:'<title>Jira fixture</title>'});
      if (url.pathname === '/rest/api/3/myself') return json(route,{accountId:'user',displayName:'Test user'});
      if (url.pathname === '/rest/api/3/project/TEST') return json(route,{id:'100',key:'TEST',issueTypes:[{id:'10'}]});
      if (url.pathname === '/rest/api/3/field') return json(route,[{id:fieldId,name:'EMR',scope:{type:'PROJECT',project:{id:'100'}},
        schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:labels'}}]);
      if (url.pathname === '/rest/api/3/search/jql') {
        expect(route.request().postDataJSON()).toMatchObject({jql:'project = 100 AND issuetype = 10 AND labels in ("old-mois") ORDER BY key'});
        return json(route,{issues:[record]});
      }
      if (url.pathname === '/rest/api/3/issue/2001') {
        if (route.request().method() !== 'PUT') return json(route,record);
        expect(url.searchParams.get('notifyUsers')).toBe('false');
        const {update} = route.request().postDataJSON();
        if (update[fieldId]) {
          calls.push('copy');
          expect(update[fieldId]).toEqual([{add:'MOIS'}]);
          if (!allowFieldUpdate) return json(route,{errorMessages:['Field is read only']},400);
          record.fields[fieldId].push('MOIS');
        } else {
          calls.push('remove');
          expect(update.labels).toEqual([{remove:'old-mois'}]);
          expect(record.fields[fieldId]).toEqual(['Existing','MOIS']);
          record.fields.labels = record.fields.labels.filter(label=>label!=='old-mois');
        }
        return blank(route);
      }
      return json(route,{},404);
    });
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button',{name:'Jira',exact:true}).click();
    await ui.getByRole('button',{name:'Connect tab'}).click();
    await expect(ui.getByText('Test user',{exact:true})).toBeVisible();
    const args = {projectKey:'TEST',issueTypeId:'10',fieldId,mapping:[{label:'old-mois',emr:'MOIS'}]};
    async function tool(name: string, input: object) {
      await ui.getByLabel('Tool',{exact:true}).selectOption(name);
      await ui.getByLabel('Inputs as JSON').fill(JSON.stringify(input));
      await ui.getByRole('button',{name:'Run tool',exact:true}).click();
    }
    await tool('jira_preview_emr_label_migration',args);
    await expect(ui.getByLabel('Tool result')).toContainText('"issueId": "2001"');
    expect(calls).toEqual([]);
    const selected = {...args,origin:jira,projectId:'100',rows:[{issue:'TEST-1',issueId:'2001',expectedLabels:['old-mois','keep']}]};
    await tool('jira_apply_emr_label_migration',{...selected,rows:[{...selected.rows[0],expectedLabels:['old-mois']}]});
    await expect(ui.getByLabel('Tool result')).toContainText('The issue labels changed');
    expect(calls).toEqual([]);
    await tool('jira_apply_emr_label_migration',selected);
    await expect(ui.getByLabel('Tool result')).toContainText('Field is read only');
    expect(calls).toEqual(['copy']);
    expect(record.fields.labels).toEqual(['old-mois','keep']);
    allowFieldUpdate = true;
    await tool('jira_apply_emr_label_migration',selected);
    await expect(ui.getByLabel('Tool result')).toContainText('"outcome": "verified"');
    expect(calls).toEqual(['copy','copy','remove']);
    expect(record.fields.labels).toEqual(['keep']);
    await tool('jira_apply_emr_label_migration',selected);
    await expect(ui.getByLabel('Tool result')).toContainText('"outcome": "already moved"');
    expect(calls).toEqual(['copy','copy','remove']);
  } finally {await close();}
});

test('category removal requires zero live matches and the reviewed option identity', async () => {
  const jira = 'https://jira-fixture.atlassian.net';
  const {browser, close, uiUrl} = await openExtension(jira);
  let used = true;
  let deleted = false;
  try {
    await browser.route(jira + '/**', route => {
      const url = new URL(route.request().url());
      const html = (body: string) => route.fulfill({contentType:'text/html',body:`<!doctype html><title>Fixture</title>${body}`});
      if (url.pathname === '/jira/projects') return html('<h1>Test Jira</h1>');
      if (url.pathname === '/rest/api/3/myself') return json(route,{accountId:'user',displayName:'Test user'});
      if (url.pathname === '/rest/api/3/project/TEST') return json(route,{id:'100',key:'TEST',projectTypeKey:'business',issueTypes:[{id:'10'}]});
      if (url.pathname === '/rest/api/3/issue/createmeta/TEST/issuetypes/10') return json(route,{total:1,fields:[{
        fieldId:'customfield_345',schema:{custom:'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category'},
        allowedValues:deleted?[{id:'91',value:'Keep'}]:[{id:'90',value:'Empty'},{id:'91',value:'Keep'}],
      }]});
      if (url.pathname === '/rest/api/3/search/jql') {
        expect(url.searchParams.get('jql')).toBe('project = 100 AND cf[345] = "Empty"');
        return json(route,{issues:used?[{key:'TEST-1'}]:[]});
      }
      if (url.pathname === '/fixture/delete-category') {
        deleted = true;
        return blank(route);
      }
      if (url.pathname === '/jira/core/projects/TEST/list') return html(`
        <button aria-label="More actions for Category" onclick="edit.hidden=false"></button>
        <button role="menuitem" id="edit" hidden onclick="panel.hidden=false">Edit field</button>
        <section id="panel" hidden><h2>Edit field</h2><div id="empty">
          <input aria-label="Option 1" value="Empty"><button aria-label="Remove option" onclick="prompt.hidden=false"></button>
        </div><div><input aria-label="Option 2" value="Keep"><button aria-label="Remove option"></button></div></section>
        <div role="dialog" id="confirm" hidden><p>You are about to permanently delete this option.</p><button id="delete">Delete</button></div>
        <script>
          const prompt=document.getElementById('confirm');
          document.getElementById('delete').onclick=async()=>{
            await fetch('/fixture/delete-category',{method:'POST'});
            document.getElementById('empty').remove();
            prompt.hidden=true;
          };
        </script>`);
      return json(route,{},404);
    });
    const tab = await browser.newPage();
    await tab.goto(jira + '/jira/projects');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button',{name:'Jira',exact:true}).click();
    await ui.getByRole('button',{name:'Connect tab'}).click();
    await expect(ui.getByText('Test user',{exact:true})).toBeVisible();
    await ui.getByLabel('Tool',{exact:true}).selectOption('jira_delete_unused_category');
    const args = {projectKey:'TEST',issueTypeId:'10',optionId:'90',name:'Empty',confirm:true};
    async function remove(input: object) {
      await ui.getByLabel('Inputs as JSON').fill(JSON.stringify(input));
      await ui.getByRole('button',{name:'Run destructive action'}).click();
    }
    await remove({...args,optionId:'91'});
    await expect(ui.getByRole('alert')).toContainText('The Category option changed');
    await remove(args);
    await expect(ui.getByRole('alert')).toContainText('zero active work items');
    expect(deleted).toBe(false);
    used = false;
    await remove(args);
    await expect(ui.getByLabel('Tool result')).toContainText('"verified": true');
    expect(deleted).toBe(true);
  } finally {await close();}
});

test('Snapshot reads the state Comala left on pages and counts the expiry from the approval', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  try {
    const tab = await browser.newPage();
    const left = (name: string, more: object = {}) => ({ title: name, icon: 'data:image/svg+xml;base64,AAAA', state: { name, final: false, ...more } });
    const approved = (when: string) => left('Published', { final: true, approvedDate: when, approvedVersion: 1, approvedAccountId: 'reviewer' });
    const values: Record<string, Record<string, unknown>> = {
      '1': { 'cdm-status': approved('2024-02-29T09:58:01.691Z'), 'cw-status': left('Draft') },
      '2': { 'cdm-status': approved('2025-06-01T12:00:05.000Z') }, '3': { 'cdm-status': approved('2025-06-01T12:00:06.000Z') }, '4': { 'cdm-status': approved('2025-06-01T12:00:07.000Z') },
      '5': { 'cw-status': left('Standard Review', { transitionDate: '2026-01-01T00:00:00.000Z' }) },
      '6': { 'cdm-status': { title: 'No workflow enabled', state: {} } }, '7': {},
    };
    const asked: string[] = [];
    await tab.route(cloud + '/**', async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === '/wiki/home') return route.fulfill({ body: '<title>Fixture</title>', contentType: 'text/html' });
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'reader', displayName: 'Reader' });
      if (pathname === '/wiki/api/v2/spaces') return json(route, { results: [{ id: '10', key: 'DOCS', name: 'Documentation' }] });
      if (pathname === '/wiki/api/v2/spaces/10/pages') return json(route, { results: Object.keys(values).map(id => ({ id, title: 'Page ' + id, status: 'current', version: { number: 1 } })) });
      if (pathname.endsWith('/labels')) return json(route, { results: [] });
      const id = pathname.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/properties$/)?.[1];
      if (id) {
        const key = searchParams.get('key')!;
        asked.push(route.request().method() + ' ' + id + ' ' + key);
        return json(route, { results: values[id]![key] ? [{ id: '9', key, value: values[id]![key], version: { number: 1 } }] : [] });
      }
      return json(route, {}, 404);
    });
    await tab.goto(cloud + '/wiki/home');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Reader', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Snapshot', exact: true }).click();
    const panel = ui.getByRole('region', { name: 'Space snapshot' });
    await panel.getByLabel('Space key').fill('DOCS');
    await panel.getByLabel(/Read the state Comala left/).check();
    await expect(panel.getByLabel('Years until an approved page expires')).toHaveValue('3');
    await panel.getByRole('button', { name: 'Pull snapshot' }).click();
    const result = ui.getByRole('region', { name: 'Snapshot result' });
    await expect(result).toContainText('Comala left a state on 5 of 7 pages, with an approval date on 4 of them.', { timeout: 15_000 });
    await expect(result).toContainText('3 pages were approved in the same minute');
    await expect(result).not.toContainText('report rows');
    const download = ui.waitForEvent('download');
    await result.getByRole('button', { name: 'Download snapshot' }).click();
    const snapshot = JSON.parse(await readFile((await (await download).path())!, 'utf8'));
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.workflowReport).toEqual({ rows: 5, matched: 5 });
    expect(snapshot.pages.map((page: { workflow?: unknown }) => page.workflow)).toEqual([
      { state: 'Published', expiresAt: '2027-03-01T09:58:01.691Z' }, ...['05', '06', '07'].map(second => ({ state: 'Published', expiresAt: `2028-06-01T12:00:${second}.000Z` })),
      { state: 'Standard Review' }, undefined, undefined,
    ]);
    // The evidence stays in the file, without the icon.
    expect(snapshot.pages[0].properties).toEqual({ 'cdm-status': { title: 'Published', state: { name: 'Published', final: true, approvedDate: '2024-02-29T09:58:01.691Z', approvedVersion: 1, approvedAccountId: 'reviewer' } } });
    // Only read, and the older property only where the present one is missing.
    expect(asked.sort()).toEqual([...Object.keys(values).map(id => `GET ${id} cdm-status`), 'GET 5 cw-status', 'GET 7 cw-status'].sort());
  } finally { await close(); }
});

test('Snapshot reads a space without page bodies and a label plan changes only pages that still match', async () => {
  const { browser, close, uiUrl } = await openExtension(cloud);
  const directory = await mkdtemp(join(tmpdir(), 'confluence-plan-'));
  try {
    const tab = await browser.newPage();
    const labels = new Map<string, { name: string; prefix: string }[]>([
      ['100', []],
      ['101', [{ name: 'admin/draft', prefix: 'global' }, { name: 'nurse-all', prefix: 'global' }, { name: 'mine', prefix: 'my' }]],
      ['102', [{ name: 'admin/approved', prefix: 'global' }]],
      ['103', [{ name: 'admin/draft', prefix: 'global' }]],
    ]);
    const listing = (id: string, title: string, parentId: string | undefined, parentType: string | undefined, number: number) => ({
      id, title, parentId, parentType, status: 'current', version: { number, createdAt: '2026-11-0' + number + 'T10:00:00.000Z', authorId: 'editor' },
      createdAt: '2026-01-01T00:00:00.000Z', ownerId: 'owner', body: {}, _links: { webui: '/spaces/DOCS/pages/' + id },
    });
    const requests: string[] = [];
    let throttled = false;

    await tab.route(cloud + '/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const method = request.method();
      if (pathname === '/wiki/home') return route.fulfill({ body: '<title>Fixture</title>', contentType: 'text/html' });
      requests.push(method + ' ' + pathname + (searchParams.get('name') ? '?name=' + searchParams.get('name') : ''));
      if (pathname === '/wiki/rest/api/user/current') return json(route, { accountId: 'register-user', displayName: 'Register user' });
      if (pathname === '/wiki/api/v2/spaces') return json(route, searchParams.get('keys') === 'docs'
        ? { results: [{ id: '10', key: 'DOCS', name: 'Documentation' }] } : { results: [] });
      if (pathname === '/wiki/api/v2/spaces/10/pages') return json(route, searchParams.has('cursor')
        ? { results: [listing('102', 'Released guide', '100', 'page', 4), listing('103', 'Changed guide', '100', 'page', 2)] }
        : { results: [listing('100', 'Home', undefined, undefined, 1), listing('101', 'Draft guide', '500', 'folder', 3)],
            _links: { next: '/wiki/api/v2/spaces/10/pages?cursor=more' } });
      if (pathname === '/wiki/api/v2/folders/500') return json(route, { id: '500', title: 'Imaging', parentId: '100', parentType: 'page' });
      const labelPage = pathname.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/labels$/)?.[1];
      if (labelPage) {
        if (labelPage === '102' && !throttled) { throttled = true; return json(route, {}, 429); }
        return json(route, { results: labels.get(labelPage) ?? [] });
      }
      const propertyPage = pathname.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/properties$/)?.[1];
      if (propertyPage) return json(route, { results: propertyPage === '102' && searchParams.get('key') === 'lifecycler'
        ? [{ id: '9', key: 'lifecycler', value: { v: 1, state: 'published', approvedVersion: 4 }, version: { number: 2 } }] : [] });
      const writePage = pathname.match(/^\/wiki\/rest\/api\/content\/(\d+)\/label$/)?.[1];
      if (writePage && method === 'POST') {
        const added = request.postDataJSON() as { prefix: string; name: string }[];
        labels.set(writePage, [...labels.get(writePage)!, ...added]);
        return json(route, { results: labels.get(writePage) });
      }
      if (writePage && method === 'DELETE') {
        labels.set(writePage, labels.get(writePage)!.filter(item => item.name !== searchParams.get('name')));
        return blank(route);
      }
      return json(route, {}, 404);
    });

    await tab.goto(cloud + '/wiki/home');
    const ui = await browser.newPage();
    await ui.goto(uiUrl + '/sidepanel.html');
    await ui.getByRole('button', { name: 'Connect tab' }).click();
    await expect(ui.getByText('Register user', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Snapshot', exact: true }).click();
    const panel = ui.getByRole('region', { name: 'Space snapshot' });
    await panel.getByLabel('Space key').fill('docs');
    await panel.getByLabel(/Include Lifecycler page records/).check();
    // A file that is not a workflow report stops the pull before Confluence is asked for anything.
    const notReport = join(directory, 'not-a-report.csv');
    await writeFile(notReport, 'Name,Owner\nx,y\n');
    await panel.getByLabel(/Workflow report/).setInputFiles(notReport);
    const before = requests.length;
    await panel.getByRole('button', { name: 'Pull snapshot' }).click();
    await expect(panel.getByRole('alert')).toContainText('needs a title column and a state column');
    expect(requests.length).toBe(before);
    const reportFile = join(directory, 'report.csv');
    await writeFile(reportFile, 'Content type,Content title,Content ID,Workflow name,Workflow state,Expiration\r\npage,"Old name of the draft guide",101,Review,Standard Review,-\r\n'
      + 'page,released guide,,Review,Published,"Nov 24, 2029, 11:24:27 PM"\r\npage,Gone page,999,Review,Draft,-\r\n');
    await panel.getByLabel(/Workflow report/).setInputFiles(reportFile);
    await panel.getByRole('button', { name: 'Pull snapshot' }).click();

    const result = ui.getByRole('region', { name: 'Snapshot result' });
    await expect(result.getByRole('heading', { name: 'Documentation' })).toBeVisible({ timeout: 15_000 });
    await expect(result.getByRole('region', { name: 'Snapshot totals' })).toContainText('Pages4');
    await expect(result.getByRole('region', { name: 'Snapshot totals' })).toContainText('Distinct labels3');
    await expect(panel).toContainText('DOCS was last pulled today (4 pages).');
    // Only listings, labels, properties and the folder were read: no page body was requested.
    expect(requests.filter(item => /\/pages\/\d+$/.test(item) || item.includes('/rest/api/content/'))).toEqual([]);

    const download = ui.waitForEvent('download');
    await result.getByRole('button', { name: 'Download snapshot' }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toMatch(/^lifecycler-snapshot-DOCS-\d{4}-\d\d-\d\d\.json$/);
    const snapshot = JSON.parse(await readFile((await saved.path())!, 'utf8'));
    // Lifecycler keeps a copy of this file as a fixture, to prove its reader accepts what this extension writes.
    if (process.env.SNAPSHOT_FIXTURE_OUT) await cp((await saved.path())!, process.env.SNAPSHOT_FIXTURE_OUT);
    expect(snapshot).toMatchObject({
      format: 'lifecycler-snapshot-v1', complete: true, issues: [],
      site: { origin: cloud, context: '/wiki', deployment: 'cloud' },
      pulledBy: { id: 'register-user', name: 'Register user' },
      space: { id: '10', key: 'DOCS', name: 'Documentation' },
      containers: [{ id: '500', title: 'Imaging', type: 'folder', parentId: '100' }],
    });
    expect(snapshot.pages.map((page: { id: string }) => page.id)).toEqual(['100', '101', '102', '103']);
    expect(snapshot.pages[1]).toEqual({
      id: '101', title: 'Draft guide', parentId: '500', parentType: 'folder', version: 3, createdAt: '2026-01-01T00:00:00.000Z',
      modifiedAt: '2026-11-03T10:00:00.000Z', ownerId: 'owner', modifiedBy: 'editor', url: cloud + '/wiki/spaces/DOCS/pages/101',
      labels: ['admin/draft', 'nurse-all'], ancestorIds: ['100', '500'], path: ['Home', 'Imaging'], workflow: { state: 'Standard Review' },
    });
    expect(snapshot.pages[2].workflow.state).toBe('Published');
    expect(snapshot.pages[2].workflow.expiresAt).toBe('2029-11-24T23:24:27.000Z');
    expect(snapshot.pages[3]).not.toHaveProperty('workflow');
    expect(snapshot.workflowReport).toEqual({ rows: 3, matched: 2 });
    expect(snapshot.labels).toEqual([
      { name: 'admin/approved', pages: 1, similar: [] }, { name: 'admin/draft', pages: 2, similar: [] }, { name: 'nurse-all', pages: 1, similar: [] },
    ]);
    await expect(result).toContainText('2 of 3 workflow report rows matched a page.');
    expect(snapshot.pages[2].labels).toEqual(['admin/approved']);
    expect(snapshot.pages[2].properties).toEqual({ lifecycler: { v: 1, state: 'published', approvedVersion: 4 } });
    const csv = ui.waitForEvent('download');
    await result.getByRole('button', { name: 'Download CSV' }).click();
    expect(await readFile((await (await csv).path())!, 'utf8')).toContain('"101","Draft guide","500","3","2026-11-03T10:00:00.000Z","admin/draft; nurse-all"');

    await panel.getByLabel(/Remind me to pull it again every/).fill('14');
    const worker = browser.serviceWorkers()[0]!;
    await expect.poll(() => worker.evaluate(async () => Object.values((await chrome.storage.local.get('toolkit-snapshot-schedule'))['toolkit-snapshot-schedule'] as object)))
      .toMatchObject([{ space: 'DOCS', pages: 4, everyDays: 14 }]);
    await expect.poll(() => worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('');

    // Page 103 gains a label after the snapshot, so the plan must leave it alone.
    labels.set('103', [...labels.get('103')!, { name: 'late-edit', prefix: 'global' }]);
    const site = { origin: cloud, context: '/wiki', deployment: 'cloud' };
    const plan = { format: 'lifecycler-label-plan-v1', createdAt: '2026-12-01T00:00:00.000Z', basedOn: snapshot.generatedAt, site, spaceKey: 'DOCS', note: 'Release two guides.',
      pages: [
        { pageId: '101', title: 'Draft guide', expectedLabels: ['admin/draft', 'nurse-all'], add: ['admin/approved'], remove: ['admin/draft'] },
        { pageId: '102', title: 'Released guide', expectedLabels: ['admin/draft'], add: ['admin/approved'], remove: ['admin/draft'] },
        { pageId: '103', title: 'Changed guide', expectedLabels: ['admin/draft'], add: ['admin/approved'], remove: ['admin/draft'] },
      ] };
    const plans = ui.getByRole('region', { name: 'Label plan' });
    const elsewhere = join(directory, 'elsewhere.json');
    await writeFile(elsewhere, JSON.stringify({ ...plan, site: { ...site, origin: 'https://other-fixture.atlassian.net' } }));
    await plans.getByLabel('Plan file').setInputFiles(elsewhere);
    await plans.getByRole('button', { name: 'Preview plan' }).click();
    await expect(plans.getByRole('alert')).toContainText('This plan was made for other-fixture.atlassian.net.');

    const planFile = join(directory, 'plan.json');
    await writeFile(planFile, JSON.stringify(plan));
    await plans.getByLabel('Plan file').setInputFiles(planFile);
    await expect(plans).toContainText('3 pages in DOCS');
    await expect(plans).toContainText('Release two guides.');
    await plans.getByRole('button', { name: 'Preview plan' }).click();
    const preview = ui.getByRole('region', { name: 'Plan preview' });
    await expect(preview).toContainText('1 of 3 pages can be changed. Nothing has been changed yet.');
    await expect(preview.getByRole('row', { name: /Released guide/ })).toContainText('Already done');
    await expect(preview.getByRole('row', { name: /Changed guide/ })).toContainText('Held back · Labels changed since the snapshot. Added: late-edit.');
    await expect(preview.getByLabel('Apply to Changed guide')).toBeDisabled();
    await expect(preview.getByLabel('Apply to Draft guide')).toBeChecked();
    expect(requests.some(item => item.startsWith('POST') || item.startsWith('DELETE'))).toBe(false);

    await preview.getByRole('button', { name: 'Apply to 1 selected page' }).click();
    await expect(ui.getByRole('region', { name: 'Plan results' })).toContainText('1 page changed.');
    expect(requests.filter(item => item.startsWith('POST') || item.startsWith('DELETE'))).toEqual([
      'POST /wiki/rest/api/content/101/label', 'DELETE /wiki/rest/api/content/101/label?name=admin/draft',
    ]);
    expect(labels.get('101')!.map(item => item.name)).toEqual(['nurse-all', 'mine', 'admin/approved']);
    expect(labels.get('103')!.map(item => item.name)).toEqual(['admin/draft', 'late-edit']);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await close();
  }
});
