import type { Request } from './ConfluenceService';
import type { JiraCall } from './JiraService';

type Change = Extract<JiraCall, { name: 'jira_preview_workflow_statuses' | 'jira_add_workflow_statuses' }>;
type Read = { projectId: string; issueTypeId: string };
type StatusCategory = Change['input']['statuses'][number]['category'];
type Status = { id?: string; statusReference: string; name: string; statusCategory: StatusCategory; description?: string };
type Layout = { x?: number; y?: number };
type StatusLayout = { statusReference: string; layout?: Layout; properties?: Record<string, string>; approvalConfiguration?: unknown };
type Transition = { id?: string; name?: string; type?: string; toStatusReference?: string } & Record<string, unknown>;
type Workflow = {
  id: string; name: string; description?: string; isEditable?: boolean;
  scope?: { type: string; project?: { id: string } };
  version?: { id: string; versionNumber: number };
  statuses: StatusLayout[]; transitions: Transition[];
  startPointLayout?: Layout; loopedTransitionContainerLayout?: Layout;
};
type JiraRequest = <T>(request: Request) => Promise<T>;

async function read(request: JiraRequest, {projectId, issueTypeId}: Read) {
  const result = await request<{workflows?: Workflow[]; statuses?: Status[]}>({
    path: '/rest/api/3/workflows', method: 'POST', body: { projectAndIssueTypes: [{projectId, issueTypeId}] },
  });
  if (result.workflows?.length !== 1 || !Array.isArray(result.statuses)) {
    throw new Error('Jira did not return a single workflow for this project and work type.');
  }
  return { workflow: result.workflows[0], statuses: result.statuses };
}

export async function changeWorkflowStatuses(request: JiraRequest, call: Change) {
  const {projectId, issueTypeId, expectedVersion, statuses: desired} = call.input;
  const {workflow, statuses} = await read(request, call.input);
  if (workflow.scope?.type !== 'PROJECT' || workflow.scope.project?.id !== projectId || !workflow.isEditable) {
    throw new Error('Choose an editable workflow scoped to the specified Jira project.');
  }
  if (workflow.version?.versionNumber !== expectedVersion) {
    throw new Error('The Jira workflow changed. Read its current version before proceeding.');
  }
  const usage = await request<{workflowId?: string; projectId?: string; issueTypes?: {values?: {id: string}[]; nextPageToken?: string}}>({
    path: `/rest/api/3/workflow/${encodeURIComponent(workflow.id)}/project/${projectId}/issueTypeUsages`,
  });
  if (usage.workflowId !== workflow.id || usage.projectId !== projectId || usage.issueTypes?.nextPageToken ||
    usage.issueTypes?.values?.length !== 1 || usage.issueTypes.values[0].id !== issueTypeId) {
    throw new Error('Jira did not confirm that the workflow belongs to only the specified work type.');
  }

  const requestedNames = desired.map(status => status.name.toLowerCase());
  if (new Set(requestedNames).size !== desired.length) throw new Error('Use unique status names.');
  const byRef = new Map(statuses.map(status => [status.statusReference, status]));
  const old = workflow.statuses.map(status => byRef.get(status.statusReference));
  if (old.some(status => !status?.id || !status.name || !status.statusCategory)) throw new Error('Jira omitted some existing workflow status details.');
  const existing = new Map(old.map(status => [status!.name.toLowerCase(), status!]));
  for (const status of desired) {
    const saved = existing.get(status.name.toLowerCase());
    if (saved && saved.statusCategory !== status.category) {
      throw new Error(`“${status.name}” already exists in the ${saved.statusCategory} category.`);
    }
  }
  const pending = desired.filter(status => !existing.has(status.name.toLowerCase()));
  const summary = {projectId, issueTypeId, workflowId: workflow.id, workflow: workflow.name, expectedVersion,
    alreadyPresent: desired.filter(status => existing.has(status.name.toLowerCase())).map(status => status.name)};
  if (!pending.length) return { ...summary, changes: [], verified: true };

  const added = pending.map(status => ({name: status.name, statusCategory: status.category, statusReference: crypto.randomUUID()}));
  const transitionIds = new Set(workflow.transitions.map(transition => transition.id));
  let nextTransition = 1;
  const makeTransition = (status: Status) => {
    while (transitionIds.has(String(nextTransition))) nextTransition++;
    return {id: String(nextTransition++), name: status.name, type: 'GLOBAL', toStatusReference: status.statusReference,
      links: [], properties: {}, actions: [], triggers: [], validators: []};
  };
  const {id, description, startPointLayout, loopedTransitionContainerLayout, version} = workflow;
  const right = Math.max(0, ...workflow.statuses.map(status => status.layout?.x ?? 0));
  const payload = {
    statuses: [...old.map(status => {
      const {id, name, statusCategory, statusReference, description} = status!;
      return {id, name, statusCategory, statusReference, description};
    }), ...added],
    workflows: [{id, description, version, startPointLayout, loopedTransitionContainerLayout,
      statuses: [...workflow.statuses.map(({statusReference, layout, approvalConfiguration, properties}) => ({statusReference, layout, approvalConfiguration, properties: properties || {}})),
      ...added.map(({statusReference}, index) => ({statusReference, properties: {}, layout: {x: right + 200, y: 100 * index}}))],
      transitions: [...workflow.transitions, ...added.map(makeTransition)],
    }],
  };
  const check = await request<{errors?: {level?: string; message?: string}[]}>({
    path: '/rest/api/3/workflows/update/validation', method: 'POST', body: { payload },
  });
  const validation = check.errors || [];
  const ready = validation.every(item => item.level?.toUpperCase() === 'WARNING');
  const preview = { ...summary, changes: pending, validation, ready };
  if (!ready || call.name === 'jira_preview_workflow_statuses') return preview;

  const saved = await request<{taskId?: string | null}>({
    path: '/rest/api/3/workflows/update', method: 'POST', body: payload,
  });
  if (saved.taskId) return { ...preview, taskId: saved.taskId };
  const current = await read(request, call.input);
  const stored = new Map(current.statuses.map(status => [status.name.toLowerCase(), status]));
  const verified = pending.every(status => {
    const actual = stored.get(status.name.toLowerCase());
    return actual?.statusCategory === status.category && current.workflow.statuses.some(layout => layout.statusReference === actual.statusReference)
      && current.workflow.transitions.some(transition => transition.type === 'GLOBAL' && transition.toStatusReference === actual.statusReference);
  });
  if (!verified) throw new Error('Jira did not confirm the new statuses and transitions. Read the workflow before retrying.');
  return { ...preview, verified, version: current.workflow.version?.versionNumber };
}
