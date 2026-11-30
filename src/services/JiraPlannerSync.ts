import type { Request } from './ConfluenceService';
import type { JiraCall } from './JiraService';

type Input = Extract<JiraCall, {name: 'jira_export_planner_sync'}>['input'];
type Fields = {id: string; name: string; scope?: {type: string; project?: {id: string}}; schema?: {custom?: string}};
type Issue = {id: string; key: string; properties?: {plannerSource?: string}; fields: {
  summary: string; project: {id: string}; parent?: {id: string; key: string}; updated: string; duedate?: string;
  status: {name: string; statusCategory: {key: string}}; issuetype: {subtask: boolean}; labels: string[];
  priority?: {name: string}; description?: string | AdfNode | null;
} & Record<string, unknown>};

interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: {url?: string; start?: number; order?: number; text?: string};
  marks?: {type: string; attrs?: {href?: string}}[];
}

function descriptionText(node: string | AdfNode | null | undefined): string {
  if (typeof node === 'string') return node.trim();
  if (!node) return '';
  const children = () => (node.content ?? []).map(descriptionText);
  switch (node.type) {
    case 'text': {
      const text = node.text ?? '';
      const href = node.marks?.find(mark => mark.type === 'link')?.attrs?.href;
      return href && href !== text && /^https?:\/\//i.test(href) ? `${text} (${href})` : text;
    }
    case 'hardBreak': return '\n';
    case 'inlineCard': return node.attrs?.url ?? '';
    case 'mention': case 'emoji': return node.attrs?.text ?? '';
    case 'paragraph': case 'heading': case 'codeBlock': return children().join('');
    case 'bulletList': case 'orderedList':
      return children().map((item,index) => (node.type === 'bulletList' ? '• ' : `${(node.attrs?.order ?? 1) + index}. `) + item).join('\n');
    case 'tableRow': return children().join(' | ');
    default: return children().filter(Boolean).join('\n');
  }
}

const workflowBuckets = new Set(['Paused', 'Frozen', 'Blocked', 'Review and Assessment']);
const workCategories = new Set(['Implementation', 'Operational', 'Meetings']);
type Reader = <T>(request: Request) => Promise<T>;

export async function exportPlannerSyncPage(request: Reader, origin: string, input: Input) {
  const {projectKey, issues, allProjectIssues, limit, nextPageToken} = input;
  const [project, {results}] = await Promise.all([
    request<{id: string; key: string; name: string}>({path: '/rest/api/3/project/' + projectKey}),
    request<{results: Fields[]}>({path: '/rest/api/3/field'}),
  ]);
  if (!/^\d+$/.test(project.id) || project.key !== projectKey.toUpperCase() ||
    issues?.some(key => !key.startsWith(project.key + '-'))) throw new Error('Choose Jira issues from the selected project.');
  function find(name: string) {
    const fields = results.filter(field => field.name === name && (!field.scope || field.scope.project?.id === project.id));
    return fields.find(field => field.scope?.project?.id === project.id)?.id ?? (fields.length === 1 ? fields[0].id : undefined);
  }
  const category = results.find(field => field.schema?.custom?.endsWith(':jwm-category') &&
    (!field.scope || field.scope.project?.id === project.id))?.id;
  const emr = find('EMR'), statement = find('Statement of work'), start = find('Start date'), actual = find('Actual finish');
  const fields = ['summary', 'description', 'project', 'parent', 'issuetype', 'status', 'updated', 'duedate', 'labels', 'priority',
    ...[category, emr, statement, start, actual].filter(id => id !== undefined)];
  const restriction = issues ? ' AND key in (' + [...new Set(issues)].join(',') + ')' : '';
  const page = await request<{issues: Issue[]; nextPageToken?: string}>({path: '/rest/api/3/search/jql', method: 'POST',
    body: {jql: 'project = ' + project.id + restriction + ' ORDER BY key', fields, properties: ['plannerSource'],
      maxResults: limit, nextPageToken}});
  const tasks = page.issues.flatMap(issue => {
    if (issue.fields.project.id !== project.id || !/^\d+$/.test(issue.id) || !issue.key.startsWith(project.key + '-')) {
      throw new Error('Jira returned an issue outside the selected project.');
    }
    const {fields: row} = issue;
    const plannerSource = issue.properties?.plannerSource;
    if (!issues && !allProjectIssues && !plannerSource) return [];
    const workCategory = category ? (row[category] as {value?: string} | null)?.value : undefined;
    const status = row.status.name;
    const bucket = row.status.statusCategory.key === 'done' ? 'Done' : workflowBuckets.has(status) ? status
      : workCategory && workCategories.has(workCategory) ? workCategory
      : row.status.statusCategory.key === 'indeterminate' ? 'In Progress' : 'To Do';
    return [{issueId: issue.id, key: issue.key, title: row.summary, issueUrl: origin + '/browse/' + issue.key,
      sourceUpdated: row.updated, plannerSource, parentIssueId: row.parent?.id,
      subtask: row.issuetype.subtask, bucket, status, category: workCategory,
      complete: row.status.statusCategory.key === 'done', labels: row.labels, priority: row.priority?.name,
      description: !row.issuetype.subtask && row.description !== undefined ? descriptionText(row.description).trim() : undefined,
      plannedStart: start ? row[start] : undefined, plannedDue: row.duedate, actualFinish: actual ? row[actual] : undefined,
      emr: emr ? row[emr] : undefined, statementOfWork: statement ? row[statement] : undefined}];
  });
  return {format: 'jira-planner-sync/v1', source: {origin, projectId: project.id, projectKey: project.key, projectName: project.name},
    tasks, nextPageToken: page.nextPageToken};
}
