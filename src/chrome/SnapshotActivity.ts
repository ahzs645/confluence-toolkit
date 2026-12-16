import type { Binding, Reply } from '../models/messages';
import {
  applyLabelPlanSchema, labelPlanSchema, snapshotActivityKey, snapshotRequestSchema, SNAPSHOT_SCHEDULE_KEY, scheduleId,
  type LabelPlan, type PlanPreview, type PlanPreviewRow, type PlanResults, type SnapshotSchedule,
} from '../models/snapshot';
import { collectSnapshot, patient, readLabels, type SnapshotCall } from '../services/SnapshotService';

type StoredPlan = { id: string; plan: LabelPlan; ready: string[]; created: number };
const active = new Map<string, AbortController>();
const planKey = (documentId: string) => 'toolkit-label-plan-' + documentId;

export function cancelSnapshot(documentId: string) {
  active.get(documentId)?.abort();
}

/** One long activity per tab, with a status line the panel follows and a way to stop it. */
async function activity<T>(documentId: string, failure: string, work: (signal: AbortSignal, progress: (message: string) => void) => Promise<T>): Promise<Reply<T>> {
  if (active.has(documentId)) return { ok: false, error: 'A snapshot or label plan is already running for this tab.' };
  const controller = new AbortController();
  active.set(documentId, controller);
  const key = snapshotActivityKey(documentId);
  let write: Promise<unknown> = Promise.resolve();
  const progress = (message: string) => {
    write = write.catch(() => {}).then(() => chrome.storage.session.set({ [key]: message }));
  };
  try {
    return { ok: true, data: await work(controller.signal, progress) };
  } catch (error) {
    const message = controller.signal.aborted ? 'Stopped.' : error instanceof Error ? error.message : failure;
    progress(message);
    return { ok: false, error: message };
  } finally {
    active.delete(documentId);
    await write.catch(() => {});
  }
}

export function startSnapshot(binding: Binding, input: unknown, call: SnapshotCall) {
  return activity(binding.documentId, 'The snapshot failed.', async (signal, progress) => {
    const options = snapshotRequestSchema.parse(input);
    const snapshot = await collectSnapshot(binding.site, binding.identity, call, options, signal, progress);
    const id = scheduleId(binding.site.origin, snapshot.space.key);
    const stored = (await chrome.storage.local.get(SNAPSHOT_SCHEDULE_KEY))[SNAPSHOT_SCHEDULE_KEY] as SnapshotSchedule | undefined;
    await chrome.storage.local.set({ [SNAPSHOT_SCHEDULE_KEY]: { ...stored, [id]: {
      ...stored?.[id], space: snapshot.space.key, origin: binding.site.origin, pulledAt: snapshot.generatedAt, pages: snapshot.pages.length,
    } } satisfies SnapshotSchedule });
    progress(`Read ${snapshot.pages.length} pages.`);
    return snapshot;
  });
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item));

function compare(page: LabelPlan['pages'][number], current: string[]): Pick<PlanPreviewRow, 'status' | 'message'> {
  if (sameSet(current, [...new Set(page.expectedLabels)])) return { status: 'ready' };
  if (page.add.every(label => current.includes(label)) && !page.remove.some(label => current.includes(label))) {
    return { status: 'done', message: 'These changes are already in place.' };
  }
  const gained = current.filter(label => !page.expectedLabels.includes(label));
  const lost = page.expectedLabels.filter(label => !current.includes(label));
  return { status: 'changed', message: 'Labels changed since the snapshot.'
    + (gained.length ? ' Added: ' + gained.join(', ') + '.' : '') + (lost.length ? ' Removed: ' + lost.join(', ') + '.' : '') };
}

export function previewLabelPlan(binding: Binding, call: SnapshotCall, input: unknown) {
  return activity<PlanPreview>(binding.documentId, 'The label plan could not be previewed.', async (signal, progress) => {
    const plan = labelPlanSchema.parse(input);
    if (plan.site.origin !== binding.site.origin || plan.site.context !== binding.site.context) {
      throw new Error(`This plan was made for ${new URL(plan.site.origin).hostname}. Connect a tab on that site to apply it.`);
    }
    if (new Set(plan.pages.map(page => page.pageId)).size !== plan.pages.length) throw new Error('The plan lists a page more than once.');
    const rows: PlanPreviewRow[] = [];
    for (let index = 0; index < plan.pages.length; index += 4) {
      rows.push(...await Promise.all(plan.pages.slice(index, index + 4).map(async (page): Promise<PlanPreviewRow> => {
        const row = { pageId: page.pageId, title: page.title, add: page.add, remove: page.remove };
        try {
          return { ...row, ...compare(page, await readLabels(call, page.pageId, signal)) };
        } catch (error) {
          if (signal.aborted) throw error;
          return { ...row, status: 'unavailable', message: error instanceof Error ? error.message : 'The page could not be read.' };
        }
      })));
      progress(`Checked ${rows.length} of ${plan.pages.length} pages…`);
    }
    const id = crypto.randomUUID();
    const stored: StoredPlan = { id, plan, ready: rows.filter(row => row.status === 'ready').map(row => row.pageId), created: Date.now() };
    await chrome.storage.session.set({ [planKey(binding.documentId)]: stored });
    progress(`Checked ${rows.length} pages. ${stored.ready.length} can be changed.`);
    return { id, spaceKey: plan.spaceKey, basedOn: plan.basedOn, note: plan.note, rows };
  });
}

export function applyLabelPlan(binding: Binding, call: SnapshotCall, input: unknown) {
  return activity<PlanResults>(binding.documentId, 'The label plan could not be applied.', async (signal, progress) => {
    const { planId, pageIds } = applyLabelPlanSchema.parse(input);
    const key = planKey(binding.documentId);
    const stored = (await chrome.storage.session.get(key))[key] as StoredPlan | undefined;
    if (!stored || stored.id !== planId || Date.now() - stored.created > 60 * 60 * 1000) {
      throw new Error('The preview expired or changed. Preview the plan again.');
    }
    const selection = [...new Set(pageIds)];
    if (selection.some(id => !stored.ready.includes(id))) throw new Error('The selection includes a page the preview held back.');
    await chrome.storage.session.remove(key);

    const identity = await patient(call, 'whoami', {}, signal);
    if (identity.id !== binding.identity.id) throw new Error('The Confluence account changed.');

    const pages = new Map(stored.plan.pages.map(page => [page.pageId, page]));
    const results: PlanResults['results'] = [];
    for (const pageId of selection) {
      if (signal.aborted) break;
      const page = pages.get(pageId)!;
      const result = { pageId, title: page.title, added: [] as string[], removed: [] as string[] };
      try {
        const check = compare(page, await readLabels(call, pageId, signal));
        if (check.status !== 'ready') {
          results.push({ ...result, status: 'skipped', message: check.message ?? 'Labels changed since the preview.' });
          continue;
        }
        // Add before removing, so a page that stops halfway still carries its new label.
        for (const name of page.add) { await patient(call, 'add_label', { pageId, name }, signal); result.added.push(name); }
        for (const name of page.remove) { await patient(call, 'remove_label', { pageId, name }, signal); result.removed.push(name); }
        const after = await readLabels(call, pageId, signal);
        const missing = page.add.filter(label => !after.includes(label));
        const left = page.remove.filter(label => after.includes(label));
        if (missing.length || left.length) {
          results.push({ ...result, status: 'failed', message: 'Confluence did not confirm the change.'
            + (missing.length ? ' Not added: ' + missing.join(', ') + '.' : '') + (left.length ? ' Still present: ' + left.join(', ') + '.' : '') });
        } else {
          results.push({ ...result, status: 'updated', message: `Added ${page.add.length}, removed ${page.remove.length}.` });
        }
      } catch (error) {
        if (signal.aborted) {
          if (result.added.length || result.removed.length) {
            results.push({ ...result, status: 'failed', message: 'Stopped partway through this page. Check its labels.' });
          }
          break;
        }
        results.push({ ...result, status: 'failed', message: (error instanceof Error ? error.message : 'Update failed.')
          + (result.added.length || result.removed.length ? ' Some labels on this page had already changed.' : '') });
      }
      progress(`Changed ${results.filter(item => item.status === 'updated').length} of ${selection.length} pages…`);
    }
    progress(`Finished. ${results.filter(item => item.status === 'updated').length} pages changed.`);
    return { results, cancelled: signal.aborted };
  });
}
