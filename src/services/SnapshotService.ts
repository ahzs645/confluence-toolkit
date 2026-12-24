import type { Binding, Reply, Site } from '../models/messages';
import { SNAPSHOT_FORMAT, snapshotSchema, type Snapshot, type SnapshotPage } from '../models/snapshot';
import type { ToolArgs, ToolName } from '../models/tools';
import { csvCell } from './AuditExport';
import { enrichSnapshot, LEFT_STATE_KEYS, parseWorkflowReport, readLeftState } from './SnapshotEnrich';
import { siteLink } from './sites';

export type SnapshotCall = <K extends ToolName>(tool: K, input: ToolArgs<K>) => Promise<Reply>;
type Json = Record<string, any>;
type Listing = { results: Json[]; nextCursor?: string; nextStart?: number };
type Options = { space: string; propertyKeys: string[]; pageLimit: number; workflowCsv?: string; leftState?: { expiresAfterYears: number } };

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const isoDate = (value: unknown) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};
const text = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 255) : undefined;
const numericId = (value: unknown) => /^\d{1,30}$/.test(String(value ?? '')) ? String(value) : undefined;

/** Runs a read, waiting and retrying when Confluence asks the caller to slow down. */
export async function patient<K extends ToolName>(call: SnapshotCall, tool: K, input: ToolArgs<K>, signal: AbortSignal, wait = 1500) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const reply = await call(tool, input);
    if (reply.ok) return reply.data as Json;
    if (reply.status !== 429 || attempt === 3) throw Object.assign(new Error(reply.error), { status: reply.status });
    await pause(wait * 2 ** attempt);
  }
}

/** Follows a paged listing to its end. */
export async function everyPage<K extends ToolName>(call: SnapshotCall, tool: K, input: ToolArgs<K>, signal: AbortSignal,
  visit: (items: Json[]) => boolean | void) {
  const seen = new Set<string>();
  let pagination: { cursor?: string; start?: number } = {};
  for (;;) {
    const page = await patient(call, tool, { ...input, ...pagination }, signal) as Listing;
    if (visit(page.results ?? []) === false) return false;
    pagination = page.nextCursor ? { cursor: page.nextCursor } : page.nextStart === undefined ? {} : { start: page.nextStart };
    const key = JSON.stringify(pagination);
    if (key === '{}') return true;
    if (seen.has(key)) throw new Error('Confluence repeated a page of results before the list finished.');
    seen.add(key);
  }
}

/** Personal ("my:") labels belong to one person and stay out of a shared file. */
export function sharedLabels(items: Json[]) {
  return [...new Set(items.filter(item => item?.prefix !== 'my' && typeof item?.name === 'string' && item.name).map(item => String(item.name)))];
}

export async function readLabels(call: SnapshotCall, pageId: string, signal: AbortSignal) {
  const labels: Json[] = [];
  await everyPage(call, 'list_labels', { pageId, limit: 100 }, signal, items => { labels.push(...items); });
  return sharedLabels(labels);
}

function fromListing(item: Json, site: Site): Omit<SnapshotPage, 'labels'> & { labels?: string[] } | undefined {
  const id = numericId(item.id);
  const version = Number(item.version?.number);
  if (!id || !Number.isInteger(version) || version < 1) return undefined;
  if (site.deployment === 'cloud') {
    return {
      id, title: String(item.title ?? '').slice(0, 255), parentId: numericId(item.parentId), parentType: text(item.parentType), version,
      createdAt: isoDate(item.createdAt), modifiedAt: isoDate(item.version?.createdAt), authorId: text(item.authorId),
      ownerId: text(item.ownerId), modifiedBy: text(item.version?.authorId), url: siteLink(item._links?.webui, site),
    };
  }
  const parent = Array.isArray(item.ancestors) ? item.ancestors.at(-1) : undefined;
  return {
    id, title: String(item.title ?? '').slice(0, 255), parentId: numericId(parent?.id), parentType: parent ? 'page' : undefined, version,
    createdAt: isoDate(item.history?.createdDate), modifiedAt: isoDate(item.version?.when),
    authorId: text(item.history?.createdBy?.username ?? item.history?.createdBy?.userKey),
    modifiedBy: text(item.version?.by?.username ?? item.version?.by?.userKey), url: siteLink(item._links?.webui, site),
    labels: Array.isArray(item.metadata?.labels?.results) ? sharedLabels(item.metadata.labels.results) : undefined,
  };
}

async function inBatches<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  for (let index = 0; index < items.length; index += size) await Promise.all(items.slice(index, index + size).map(work));
}

/**
 * Reads one space: every current page with its version, parent, dates and
 * labels, and optionally a few content properties. It reads no page bodies.
 */
export async function collectSnapshot(site: Site, identity: Binding['identity'], call: SnapshotCall, options: Options,
  signal: AbortSignal, progress: (message: string) => void): Promise<Snapshot> {
  const cloud = site.deployment === 'cloud';
  const issues: Snapshot['issues'] = [];
  const note = (message: string, pageId?: string) => { if (issues.length < 5000) issues.push({ pageId, message: message.slice(0, 1000) }); };

  // Read the report first, so a file that is not a workflow report stops the pull before any request is made.
  const report = options.workflowCsv ? parseWorkflowReport(options.workflowCsv) : [];

  progress('Finding the space…');
  let space: Snapshot['space'] = { key: options.space };
  await everyPage(call, 'list_spaces', { key: options.space, limit: 25 }, signal, items => {
    const match = items.find(item => String(item.key).toUpperCase() === options.space.toUpperCase());
    if (match) space = { id: String(match.id), key: String(match.key), name: text(match.name) };
    return !match;
  });
  if (!space.id) throw new Error(`No space with the key ${options.space} is visible to this account.`);

  const pages: SnapshotPage[] = [];
  const awaiting: (Omit<SnapshotPage, 'labels'> & { labels?: string[] })[] = [];
  let complete = await everyPage(call, 'list_space_pages', { space: cloud ? space.id : space.key, limit: 100 }, signal, items => {
    for (const item of items) {
      if (item.type && item.type !== 'page') continue;
      const page = fromListing(item, site);
      if (!page) { note('Confluence listed a page without an ID or version.', numericId(item.id)); continue; }
      if (awaiting.length >= options.pageLimit) return false;
      awaiting.push(page);
    }
    progress(`Listed ${awaiting.length} pages…`);
  });
  if (!complete) note(`Stopped at the limit of ${options.pageLimit} pages.`);

  let done = 0;
  await inBatches(awaiting, 4, async page => {
    let labels = page.labels;
    try {
      labels ??= await readLabels(call, page.id, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      note('Labels could not be read. ' + (error instanceof Error ? error.message : ''), page.id);
      complete = false;
    }
    let properties: Record<string, unknown> | undefined;
    const readProperty = async (key: string): Promise<unknown> => {
      try {
        const found: Json[] = [];
        await everyPage(call, 'list_page_properties', { pageId: page.id, key, limit: 25 }, signal, items => { found.push(...items); });
        return found.find(item => item.key === key)?.value;
      } catch (error) {
        if (signal.aborted) throw error;
        note(`Property ${key} could not be read. ` + (error instanceof Error ? error.message : ''), page.id);
        return undefined;
      }
    };
    for (const key of options.propertyKeys) {
      const value = await readProperty(key);
      if (value !== undefined && JSON.stringify(value).length <= 20_000) (properties ??= {})[key] = value;
    }
    let workflow: SnapshotPage['workflow'];
    if (options.leftState) {
      for (const key of LEFT_STATE_KEYS) {
        const left = readLeftState(await readProperty(key), options.leftState.expiresAfterYears);
        if (!left) continue;
        if (JSON.stringify(left.kept).length <= 20_000) (properties ??= {})[key] = left.kept;
        workflow = left.workflow;
        break; // the older property is a leftover of an earlier version of the app
      }
    }
    pages.push({ ...page, labels: labels ?? [], properties, workflow });
    if (++done % 20 === 0 || done === awaiting.length) progress(`Read labels for ${done} of ${awaiting.length} pages…`);
  });
  const order = new Map(awaiting.map((page, index) => [page.id, index]));
  pages.sort((a, b) => order.get(a.id)! - order.get(b.id)!);

  // Pages can sit under folders. Reading each folder once lets a reader follow the branch to its top.
  const containers: Snapshot['containers'] = [];
  if (cloud) {
    const known = new Set(pages.map(page => page.id));
    const queue = [...new Set(pages.filter(page => page.parentId && page.parentType === 'folder' && !known.has(page.parentId)).map(page => page.parentId!))];
    while (queue.length && containers.length < 5000) {
      const folderId = queue.shift()!;
      if (known.has(folderId)) continue;
      known.add(folderId);
      try {
        const folder = await patient(call, 'get_folder', { folderId }, signal);
        const parentId = numericId(folder.parentId);
        containers.push({ id: folderId, title: String(folder.title ?? '').slice(0, 255), type: 'folder', parentId });
        if (parentId && folder.parentType === 'folder') queue.push(parentId);
      } catch (error) {
        if (signal.aborted) throw error;
        note(`Folder ${folderId} could not be read, so pages under it show a shorter path.`);
      }
    }
  }

  return snapshotSchema.parse(enrichSnapshot({
    format: SNAPSHOT_FORMAT, generatedAt: new Date().toISOString(), site: { origin: site.origin, context: site.context, deployment: site.deployment },
    pulledBy: { id: identity.id, name: identity.name }, space, complete, pages, containers, issues,
  }, report));
}

export function snapshotCsv(snapshot: Snapshot) {
  const rows: (string | number | undefined)[][] = [['Page ID', 'Title', 'Parent ID', 'Version', 'Modified', 'Labels', 'URL', 'Path', 'Workflow state', 'Workflow expiry']];
  for (const page of snapshot.pages) {
    rows.push([page.id, page.title, page.parentId, page.version, page.modifiedAt, page.labels.join('; '), page.url,
      page.path?.join(' / '), page.workflow?.state, page.workflow?.expiresAt]);
  }
  return rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function snapshotFileName(snapshot: Snapshot, extension: string) {
  return `lifecycler-snapshot-${snapshot.space.key}-${snapshot.generatedAt.slice(0, 10)}.${extension}`;
}
