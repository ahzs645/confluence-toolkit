import type { Binding } from '../models/messages';
import { request } from './ExtensionCommunicationService';
import {
  createPlannerCategory, existingIssues, plannerSourceMarker, projectCategoryField, samePlannerSource,
  type PlannerJiraIssue, type PlannerJiraTool,
} from './PlannerJiraImport';
import type { PlannerBoardTarget } from './PlannerBoardRules';

type Category = { id: string; value: string };
type Snapshot = { status: string; category?: Category; labels: string[] };
type Source = { row: PlannerBoardTarget['row']; marker: string; parent?: string };
type Changes = { status?: string; category?: string | null; labels?: string[] };
export type BoardPreviewRow = Omit<PlannerBoardTarget, 'row'> & {
  title: string; key?: string; child: boolean; before?: Snapshot; changes?: Changes;
  categoryField?: string; issueTypeId?: string; newCategory?: boolean; note?: string; transitionId?: string;
};

type BoardContext = { project: string; projectId: string; target: Binding };
export type BoardPreview = BoardContext & { rows: BoardPreviewRow[]; sources: Map<string, Source> };

function jira(binding: Binding): PlannerJiraTool {
  return (tool, input) => request({ type: 'tool', tool, input, documentId: binding.documentId });
}

function categoryOf(issue: PlannerJiraIssue, field?: string): Category | undefined {
  const value = field ? issue.fields[field] as Category | null : null;
  return value?.id ? { id: value.id, value: value.value || value.id } : undefined;
}

function snapshot(issue: PlannerJiraIssue, field?: string): Snapshot {
  return { status: issue.fields.status.name, category: categoryOf(issue, field), labels: [...issue.fields.labels].sort() };
}

function sameName(first: string | undefined, second: string) {
  return first?.toLowerCase() === second.toLowerCase();
}

async function transitionFor(run: PlannerJiraTool, issue: string, status: string) {
  const result = await run<{ transitions: { id: string; to: { name: string }; fields?: Record<string, { required?: boolean; hasDefaultValue?: boolean }> }[] }>(
    'jira_list_transitions', { issue });
  const matches = result.transitions.filter(item => sameName(item.to.name, status) &&
    !Object.values(item.fields || {}).some(field => field.required && !field.hasDefaultValue));
  if (matches.length !== 1) throw new Error(`Jira needs a single available transition to ${status} without extra required input.`);
  return matches[0].id;
}

function existingCategory(field: Awaited<ReturnType<typeof projectCategoryField>>, name: string) {
  const options = (field.allowedValues || []).filter(option => sameName(option.value, name));
  if (options.length > 1 || options.some(option => option.disabled)) {
    throw new Error(`The Jira category “${name}” is ambiguous or disabled.`);
  }
  return options[0];
}

function notices(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isSource(issue: PlannerJiraIssue, {row, marker, parent}: Source) {
  return issue.fields.issuetype.subtask === Boolean(row.parent) && samePlannerSource(issue, row, marker, parent);
}

export async function previewPlannerBoard(binding: Binding, project: string, planId: string, targets: PlannerBoardTarget[],
  progress: (message: string) => void): Promise<BoardPreview> {
  if (binding.site.deployment !== 'cloud' || !/^[A-Z][A-Z0-9_]*$/.test(project) || !planId) {
    throw new Error('Choose a Jira Cloud project and a Planner browser export with a plan ID.');
  }
  const run = jira(binding);
  const target = await run<{ id: string; key: string }>('jira_get_project', { projectKey: project });
  if (target.key !== project) throw new Error('Jira returned a different project.');
  const candidates = await existingIssues(run, project, true);
  const markers = await Promise.all(targets.map(({row}) => plannerSourceMarker(planId, row)));
  if (targets.some(({row}) => !row.cardId) || new Set(markers).size !== markers.length) {
    throw new Error('The matched Planner rows need unique source identities.');
  }
  const parents = new Map<number, string>();
  const fields = new Map<string, ReturnType<typeof projectCategoryField>>();
  const rows: BoardPreviewRow[] = [];
  const sources = new Map<string, Source>();
  const matchesByKey = new Map<string, BoardPreviewRow>();
  for (const [index, {row, ...rule}] of targets.entries()) {
    const entry: BoardPreviewRow = { ...rule, title: row.title, child: Boolean(row.parent) };
    rows.push(entry);
    const parent = row.parent ? parents.get(row.parent) : undefined;
    const source = { row, marker: markers[index], parent };
    const matches = row.parent && !parent ? [] : candidates.filter(issue => isSource(issue, source));
    if (matches.length !== 1) {
      entry.note = matches.length ? 'Multiple Jira issues match this source.' : 'No existing Jira match.';
      continue;
    }
    const candidate = matches[0];
    entry.key = candidate.key;
    const earlier = matchesByKey.get(candidate.key);
    if (earlier) {
      entry.note = earlier.note = 'This Jira issue matches more than one Planner row.';
      if (!row.parent) {
        const previous = sources.get(candidate.key)?.row.id;
        if (previous) parents.delete(previous);
        for (const child of rows) {
          if (child.key && sources.get(child.key)?.parent === candidate.key) child.note = 'The parent Jira source match is ambiguous.';
        }
      }
      continue;
    }
    matchesByKey.set(candidate.key, entry);
    sources.set(candidate.key, source);
    if (!row.parent) parents.set(row.id, candidate.key);
    if (rule.review.length) continue;
    progress(`Checking Jira changes · ${index + 1} of ${targets.length}`);
    try {
      const issue = await run<PlannerJiraIssue>('jira_get_issue', { issue: candidate.key, plannerProperties: true });
      if (issue.fields.project.key !== project || !isSource(issue, source)) {
        throw new Error('Jira source identity changed during the preview.');
      }
      entry.issueTypeId = issue.fields.issuetype.id;
      let field: Awaited<ReturnType<typeof projectCategoryField>> | undefined;
      if (rule.category !== undefined) {
        if (!fields.has(entry.issueTypeId)) fields.set(entry.issueTypeId, projectCategoryField(run, project, entry.issueTypeId));
        field = await fields.get(entry.issueTypeId);
      }
      entry.categoryField = field?.fieldId;
      entry.before = snapshot(issue, entry.categoryField);
      const changes: Changes = {};
      if (rule.status && !sameName(entry.before.status, rule.status)) changes.status = rule.status;
      if (field && typeof rule.category === 'string') {
        const option = existingCategory(field, rule.category);
        if (!option || option.id !== entry.before.category?.id) {
          changes.category = option?.value ?? rule.category;
          entry.newCategory = !option;
        }
      } else if (field && entry.before.category && sameName(entry.before.category.value, rule.bucket)) {
        changes.category = null;
      }
      const labels = [...new Set([...entry.before.labels.filter(label => !rule.removeLabels.includes(label)), ...rule.addLabels])].sort();
      if (JSON.stringify(labels) !== JSON.stringify(entry.before.labels)) changes.labels = labels;
      entry.changes = changes;
      if (changes.status) entry.transitionId = await transitionFor(run, issue.key, changes.status);
    } catch (error) {
      entry.note = notices(error);
    }
  }
  return { target: binding, project, projectId: target.id, rows, sources };
}

export function boardRowReady(row: BoardPreviewRow) {
  return Boolean(row.changes && Object.keys(row.changes).length && !row.note);
}

export async function applyPlannerBoard(preview: BoardPreview, selection: Set<string>, progress: (message: string) => void) {
  const {target, project, projectId} = preview;
  const run = jira(target);
  const scope = [target.site.origin + target.site.context, project];
  return navigator.locks.request('planner-jira-' + JSON.stringify(scope), async () => {
    const rows = preview.rows.filter(row => row.key && selection.has(row.key) && boardRowReady(row));
    const logs: { key: string; result: string }[] = [];
    const created = new Map<string, string>();
    for (const [index, row] of rows.entries()) {
      const key = row.key!;
      const changes = row.changes!;
      progress(`Applying ${index + 1} of ${rows.length} · ${key}`);
      try {
        const issue = await run<PlannerJiraIssue>('jira_get_issue', { issue: key, plannerProperties: true });
        if (issue.fields.project.key !== project || issue.fields.issuetype.id !== row.issueTypeId || !isSource(issue, preview.sources.get(key)!) ||
          JSON.stringify(snapshot(issue, row.categoryField)) !== JSON.stringify(row.before)) {
          throw new Error('Jira changed since the preview. Refresh the preview.');
        }
        const transition = changes.status ? await transitionFor(run, key, changes.status) : undefined;
        if (transition !== row.transitionId) throw new Error('The Jira transition changed. Refresh the preview.');
        const fields: Record<string, unknown> = {};
        if (changes.labels) fields.labels = changes.labels;
        let categoryId: string | undefined;
        if (changes.category !== undefined) {
          const field = await projectCategoryField(run, project, row.issueTypeId!);
          if (field.fieldId !== row.categoryField) throw new Error('The Jira category field changed. Refresh the preview.');
          if (typeof changes.category === 'string') {
            const option = existingCategory(field, changes.category);
            const createdKey = JSON.stringify([field.fieldId, row.issueTypeId, changes.category.toLowerCase()]);
            categoryId = option?.id ?? created.get(createdKey);
            if (!categoryId && !row.newCategory) throw new Error('The Jira category was removed. Refresh the preview.');
            if (!categoryId) {
              categoryId = await createPlannerCategory(run, projectId, row.issueTypeId!, changes.category);
              created.set(createdKey, categoryId);
            }
          }
          fields[field.fieldId] = categoryId ? { id: categoryId } : null;
        }
        if (Object.keys(fields).length) await run('jira_update_issue', { issue: key, fields });
        if (transition) await run('jira_transition_issue', { issue: key, transitionId: transition });
        const saved = await run<PlannerJiraIssue>('jira_get_issue', { issue: key });
        const after = snapshot(saved, row.categoryField);
        if ((changes.status && !sameName(after.status, changes.status)) ||
          (changes.category !== undefined && after.category?.id !== categoryId) ||
          (changes.labels && JSON.stringify(after.labels) !== JSON.stringify(changes.labels))) {
          throw new Error('Jira readback differs from the requested changes.');
        }
        logs.push({ key, result: 'Verified' });
      } catch (error) {
        logs.push({ key, result: notices(error) });
      }
    }
    return logs;
  });
}
