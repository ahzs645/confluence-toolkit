import type { Request } from './ConfluenceService';
import type { JiraCall } from './JiraService';

type MigrationCall = Extract<JiraCall, {name: 'jira_preview_emr_label_migration' | 'jira_apply_emr_label_migration'}>;
type JiraRequest = <T>(request: Request) => Promise<T>;
type Issue = {id: string; key: string; fields: Record<string, unknown> & {
  summary?: string; project?: {id: string}; issuetype?: {id: string}; labels?: string[];
}};
type Search = {issues: Issue[]; nextPageToken?: string};

const sameLabels = (left: string[], right: string[]) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

export async function runEmrLabelMigration(request: JiraRequest, call: MigrationCall, origin: string) {
  const {projectKey, issueTypeId, fieldId, mapping} = call.input;
  const aliases = new Map(mapping.map(({label, emr}) => [label.toLowerCase(), emr]));
  if (aliases.size !== mapping.length) throw new Error('Use each legacy label only once.');
  const [project, {results: fields}] = await Promise.all([
    request<{id: string; key: string; issueTypes?: {id: string}[]}>({path: '/rest/api/3/project/' + projectKey}),
    request<{results: {id: string; name: string; scope?: {type: string; project?: {id: string}}; schema?: {custom?: string}}[]}>({path: '/rest/api/3/field'}),
  ]);
  const field = fields.find(item => item.id === fieldId);
  if (project.key.toUpperCase() !== projectKey.toUpperCase() || !/^\d+$/.test(project.id) ||
    !project.issueTypes?.some(type => type.id === issueTypeId) || field?.scope?.type !== 'PROJECT' || field.scope.project?.id !== project.id ||
    field.schema?.custom !== 'com.atlassian.jira.plugin.system.customfieldtypes:labels') {
    throw new Error('Choose a project-local Jira Labels field and a work type in its project.');
  }
  const scope = `project = ${project.id} AND issuetype = ${issueTypeId}`;
  const columns = ['summary', 'project', 'issuetype', 'labels', fieldId];
  const inScope = (item: Issue) => item.fields.project?.id === project.id && item.fields.issuetype?.id === issueTypeId;
  function sourceMoves(labels: string[]) {
    return labels.flatMap(label => {
      const emr = aliases.get(label.toLowerCase());
      return emr ? [{label, emr}] : [];
    });
  }
  function search(jql: string, maxResults: number, fields: string[], nextPageToken?: string) {
    return request<Search>({path: '/rest/api/3/search/jql', method: 'POST', body: {jql, maxResults, fields, nextPageToken}});
  }
  const target = {origin, projectKey: project.key, projectId: project.id, issueTypeId, fieldId, fieldName: field.name};
  if (call.name === 'jira_preview_emr_label_migration') {
    const {limit, nextPageToken} = call.input;
    const jql = `${scope} AND labels in (${mapping.map(({label}) => JSON.stringify(label)).join(',')}) ORDER BY key`;
    const page = await search(jql, limit, columns, nextPageToken);
    const rows = page.issues.map(item => {
      if (!inScope(item) || !Array.isArray(item.fields.labels)) throw new Error('Jira returned an issue outside the selected work type.');
      return {issue: item.key, issueId: item.id, summary: item.fields.summary, expectedLabels: item.fields.labels,
        knownEmrValues: item.fields[fieldId] ?? null, moves: sourceMoves(item.fields.labels)};
    });
    return {target, mapping, rows, nextPageToken: page.nextPageToken};
  }

  const {rows} = call.input;
  if (call.input.origin !== origin || call.input.projectId !== project.id || new Set(rows.map(row => row.issueId)).size !== rows.length) {
    throw new Error('Use distinct issue selections from the current site and project preview.');
  }
  const fieldJql = `cf[${fieldId.slice('customfield_'.length)}]`;
  const outcomes = await Promise.all(rows.map(async ({issue, issueId, expectedLabels}) => {
    const path = '/rest/api/3/issue/' + issueId;
    const read = () => request<Issue>({path, query: {fields: columns.join(',')}});
    const edit = (update: Record<string, unknown>) => request<unknown>({path, method: 'PUT', query: {notifyUsers: 'false'}, body: {update}});
    async function hasValues(item: Issue, values: string[]) {
      const saved = item.fields[fieldId];
      if (Array.isArray(saved)) return values.every(value => saved.includes(value));
      if (saved === null) return false;
      const jql = `${scope} AND key = ${item.key} AND ` + values.map(value => `${fieldJql} = ${JSON.stringify(value)}`).join(' AND ');
      return (await search(jql, 1, ['summary'])).issues.some(result => result.id === issueId);
    }
    try {
      const before = await read();
      if (before.id !== issueId || before.key !== issue || !inScope(before) || !Array.isArray(before.fields.labels)) {
        throw new Error('The issue identity or work type changed.');
      }
      const moves = sourceMoves(expectedLabels);
      const source = new Set(moves.map(move => move.label));
      if (!source.size) throw new Error('The selected row has no reviewed source labels.');
      const values = [...new Set(moves.map(move => move.emr))];
      const remaining = expectedLabels.filter(label => !source.has(label));
      if (sameLabels(before.fields.labels, remaining) && await hasValues(before, values)) {
        return {issue, outcome: 'already moved', moves};
      }
      if (!sameLabels(before.fields.labels, expectedLabels)) throw new Error('The issue labels changed. Preview the issue again.');

      if (!await hasValues(before, values)) {
        const current = before.fields[fieldId];
        const missing = Array.isArray(current) ? values.filter(value => !current.includes(value)) : values;
        await edit({[fieldId]: missing.map(add => ({add}))});
      }
      let withValues = await read();
      for (let attempt = 0; !await hasValues(withValues, values); attempt++) {
        if (attempt === 3) throw new Error('Jira has not confirmed the EMR field values. Preview the issue again before retrying.');
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        withValues = await read();
      }
      if (!inScope(withValues) || !Array.isArray(withValues.fields.labels) || !sameLabels(withValues.fields.labels, expectedLabels)) {
        throw new Error('The issue changed while copying EMR values. Preview it before removing labels.');
      }
      await edit({labels: [...source].map(remove => ({remove}))});
      const after = await read();
      if (!Array.isArray(after.fields.labels) || after.fields.labels.some(label => source.has(label)) || !await hasValues(after, values)) {
        throw new Error('Jira did not confirm the move. Read the issue before retrying.');
      }
      return {issue, outcome: 'verified', moves};
    } catch (error) {
      return {issue, outcome: 'needs review', reason: error instanceof Error ? error.message : String(error)};
    }
  }));
  return {target, outcomes};
}
