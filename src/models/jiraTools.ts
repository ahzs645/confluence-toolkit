import { z } from 'zod';
import { tool } from './toolDefinition';

const numberId = z.string().regex(/^\d{1,30}$/);
const key = z.string().regex(/^[A-Za-z0-9_]{1,70}$/);
const issue = z.string().regex(/^(?:[A-Za-z0-9_]{1,70}-)?[0-9]{1,24}$/);
const shortText = z.string().trim().min(1).max(255);
const comment = z.string().trim().min(1).max(40_000);
const account = z.string().min(1).max(255);
const paging = { limit: z.number().int().min(1).max(100).default(25), start: z.number().int().min(0).max(1_000_000).optional() };
const project = { projectKey: key };
const issueInput = { issue };
const plannerSource = z.string().regex(/^planner-src-[a-f0-9]{64}$/).optional();
const commentId = { ...issueInput, commentId: numberId };
const board = { boardId: numberId };
const sprint = { sprintId: numberId };
const desk = { serviceDeskId: numberId };
const jql = z.string().trim().min(1).max(3000);
const searchField = z.union([
  z.enum(['summary', 'status', 'issuetype', 'parent', 'project', 'labels', 'description', 'assignee', 'reporter',
    'created', 'updated', 'duedate', 'resolutiondate', 'timeoriginalestimate', 'timeestimate', 'timespent', 'timetracking']),
  z.string().regex(/^customfield_\d{1,24}$/),
]);
const fields = z.record(z.string().regex(/^[A-Za-z0-9_]+$/), z.json())
  .refine(value => Object.keys(value).length <= 100 && JSON.stringify(value).length <= 80_000, 'Use up to 100 fields and 80,000 characters.');
const sprintDetails = {
  name: shortText,
  goal: z.string().max(1000).optional(),
  startDate: z.iso.datetime({ offset: true }).optional(),
  endDate: z.iso.datetime({ offset: true }).optional(),
};

const workflowStatus = z.strictObject({
  name: shortText,
  category: z.enum(['TODO', 'IN_PROGRESS', 'DONE']),
});
const localField = {
  projectKey: key,
  issueTypeId: numberId,
  name: shortText.max(120),
  fieldType: z.enum(['date', 'labels', 'short-text']),
};
const jiraLabel = z.string().min(1).max(255).regex(/^[^\s\u0000-\u001f]+$/u);
const emrMigration = {
  ...project, issueTypeId: numberId, fieldId: z.string().regex(/^customfield_\d{1,24}$/),
  mapping: z.array(z.strictObject({label: jiraLabel, emr: jiraLabel})).min(1).max(20),
};
const statusChanges = {
  projectId: numberId,
  issueTypeId: numberId,
  expectedVersion: z.number().int().nonnegative(),
  statuses: z.array(workflowStatus).min(1).max(25),
};
const automationScope = { cloudId: z.uuid(), projectId: numberId };
const automationComponent = z.record(z.string(), z.json())
  .refine(value => JSON.stringify(value).length <= 64_000, 'Use up to 64,000 characters per component.');
const limitAutomationComponents = z.array(automationComponent).max(20)
  .refine(value => JSON.stringify(value).length <= 120_000, 'Use up to 120,000 characters of rule components.');

export const jiraTools = {
  jira_whoami: tool('Check Jira session', 'Identify the signed-in Jira account.', false, {}),
  jira_search: tool('Search issues', 'Find Jira issues with JQL and select standard or custom reporting fields. Pass the nextPageToken returned by Cloud or the offset for Data Center.', false, {
    jql, ...paging, plannerProperties:z.boolean().optional(), fields: z.array(searchField).min(1).max(30).optional(), nextPageToken: z.string().max(4096).optional(),
  }),
  jira_export_planner_sync: tool('Export Jira work for Planner Premium', 'Read one page of the Planner Premium sync JSON for a Jira Cloud project. Set allProjectIssues for the entire active project or supply selected keys. Append tasks from each page.', false, {
    ...project,
    issues: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*-\d{1,24}$/).max(100)).min(1).max(50).optional(),
    allProjectIssues: z.boolean().default(false),
    limit: z.number().int().min(1).max(50).default(50), nextPageToken: z.string().max(4096).optional(),
  }),
  jira_get_issue: tool('Read issue', 'Read a Jira issue by key or numeric ID.', false, {issue, plannerProperties:z.boolean().optional(), identityOnly:z.boolean().optional()}),
  jira_get_issue_fields: tool('Read issue edit fields', 'Get field and option metadata for one issue.', false, issueInput),
  jira_list_fields: tool('List Jira fields', 'List standard and custom fields.', false, {}),
  jira_issue_history: tool('Read issue history', 'Get issue changelog. Data Center returns the changelog embedded in the issue.', false, { ...issueInput, ...paging }),
  jira_create_issue: tool('Create issue', 'Create an issue using the project and issue type. Additional fields can provide project-required values.', true, {
    ...project, plannerSource, issueTypeId: numberId, summary: shortText, description: comment.optional(), fields: fields.optional(),
  }),
  jira_update_issue: tool('Edit issue', 'Change one or more Jira issue fields. Use Jira’s field IDs and values.', true, {
    ...issueInput, fields, plannerSource, notifyUsers: z.boolean().optional(),
  }),
  jira_delete_issue: tool('Delete issue', 'Permanently delete one issue. Subtasks are protected by Jira’s default delete behavior.', true, {
    ...issueInput, confirm: z.literal(true),
  }, true),
  jira_archive_issue: tool('Archive a work item', 'Archive one Jira Cloud parent issue and its subtasks. Requires Jira Premium or Enterprise and archive permission.', true, {
    ...project, ...issueInput, expectedSubtasks: z.number().int().nonnegative().max(1000),
  }),
  jira_list_comments: tool('List issue comments', 'Read Jira issue comments.', false, { ...issueInput, ...paging }),
  jira_add_comment: tool('Add issue comment', 'Add a text comment to an issue.', true, { ...issueInput, text: comment }),
  jira_update_comment: tool('Edit issue comment', 'Replace a Jira issue comment.', true, { ...commentId, text: comment }),
  jira_delete_comment: tool('Delete issue comment', 'Permanently delete a Jira issue comment.', true, { ...commentId, confirm: z.literal(true) }, true),
  jira_list_transitions: tool('List transitions', 'Get the workflow transitions available for an issue.', false, issueInput),
  jira_transition_issue: tool('Transition issue', 'Move an issue through an available workflow transition.', true, {
    ...issueInput, transitionId: numberId, fields: fields.optional(),
  }),
  jira_assign_issue: tool('Assign issue', 'Assign an issue using the Cloud account ID or Data Center username. Use null to unassign.', true, {
    ...issueInput, assignee: account.nullable(),
  }),
  jira_list_projects: tool('List Jira projects', 'List accessible Jira projects. Cloud accepts a name or key query.', false, {
    ...paging, query: shortText.optional(),
  }),
  jira_get_project: tool('Read Jira project', 'Read a Jira project by key or ID.', false, project),
  jira_project_issue_types: tool('List issue types', 'List issue types and statuses for a project.', false, project),
  jira_get_project_workflow: tool('Read a project workflow', 'Read the Jira Cloud workflow for one project and work type. Provides the current workflow version.', false, {
    projectId: numberId, issueTypeId: numberId,
  }),
  jira_preview_workflow_statuses: tool('Preview workflow status additions', 'Validate additive status and transition changes on a project-scoped Jira Cloud workflow used by one work type.', false, statusChanges),
  jira_add_workflow_statuses: tool('Add workflow statuses', 'Add statuses with transitions from any status. Supply the project, work type, and version from the workflow preview.', true, statusChanges),
  jira_get_async_task: tool('Read a Jira background task', 'Check the progress of a Jira Cloud background operation.', false, {
    taskId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  }),
  jira_list_my_filters: tool('List my Jira filters', 'Read filters owned by the signed-in Jira Cloud account.', false, {}),
  jira_get_filter: tool('Read a Jira filter', 'Read a saved Jira Cloud filter and its sharing settings.', false, { filterId: numberId }),
  jira_create_private_filter: tool('Create a private Jira filter', 'Save a personal JQL filter in Jira Cloud. The filter is visible to its owner.', true, {
    name: shortText, jql, description: z.string().trim().max(1000).optional(), favourite: z.boolean().optional(),
  }),
  jira_update_private_filter: tool('Update a private Jira filter', 'Replace the JQL of a private filter you own if it still matches the reviewed query.', true, {
    filterId: numberId, expectedJql: jql, jql,
  }),
  jira_list_work_type_fields: tool('List project work type fields', 'List fields associated to a Jira Cloud project and work type.', false, {
    projectId: numberId, issueTypeId: numberId, ...paging,
  }),
  jira_preview_local_field: tool('Preview a team-managed field', 'Check work type metadata and, optionally, whether a project-local field is editable on a specific issue.', false, {
    ...localField, verifyIssue: issue.optional(),
  }),
  jira_inspect_local_field_layout: tool('Inspect a team-managed field layout', 'Read the placement and availability flags for one project-local field in its Jira Cloud work type.', false, {
    projectId: numberId, issueTypeId: numberId, fieldId: z.string().regex(/^customfield_\d{1,24}$/),
  }),
  jira_setup_local_field: tool('Create and place a team-managed field', 'Place a project-local field in the Jira work type layout. An optional anchor sets its position and an optional issue verifies editability.', true, {
    ...localField, positionAfter: shortText.optional(), verifyIssue: issue.optional(), reattach: z.boolean().optional(),
  }),
  jira_show_local_field_column: tool('Show a project-local field in Jira List', 'Open the project List and show the specified field as a column. Jira can associate the field to all work types in this project. Does not publish shared view settings.', true, {
    ...project, fieldId: z.string().regex(/^customfield_\d{1,24}$/), expectedName: shortText.max(120), verifyIssue: issue.optional(),
  }),
  jira_rename_local_field: tool('Rename a team-managed field', 'Rename an existing project-local field while retaining its ID and values.', true, {
    ...localField, fieldId: z.string().regex(/^customfield_\d{1,24}$/), expectedName: shortText.max(120),
  }),
  jira_preview_emr_label_migration: tool('Preview an EMR label migration', 'Find exact legacy Jira labels in one project and work type and preview their mapping into a project-local Labels field.', false, {
    ...emrMigration, limit: z.number().int().min(1).max(50).default(25), nextPageToken: z.string().max(4096).optional(),
  }),
  jira_apply_emr_label_migration: tool('Apply selected EMR label moves', 'Move selected legacy labels into the verified EMR field. Removes a source label only after Jira confirms its mapped value.', true, {
    ...emrMigration, origin: z.url(), projectId: numberId,
    rows: z.array(z.strictObject({issue, issueId: numberId, expectedLabels: z.array(jiraLabel).max(200)})).min(1).max(10),
  }),
  jira_associate_local_field: tool('Associate a project-local field through Jira REST', 'Call the Jira field association API for one team-managed project. Use the field setup tool when the work type layout also needs to change. Requires Jira admin access.', true, {
    projectId: numberId, fieldId: z.string().regex(/^customfield_\d{1,24}$/),
  }),
  jira_get_cloud_id: tool('Read Jira Cloud site ID', 'Read the Atlassian Cloud ID of the connected site for automation operations.', false, {}),
  jira_search_automation: tool('Search project automation', 'List Jira Cloud automation rule summaries for one project.', false, {
    ...automationScope, limit: z.number().int().min(1).max(100).default(25), cursor: z.string().max(4096).optional(),
  }),
  jira_get_automation_rule: tool('Read a project automation rule', 'Read a redacted Jira Cloud rule whose scope is the specified project only.', false, {
    ...automationScope, ruleId: z.uuid(),
  }),
  jira_create_automation_draft: tool('Create an automation draft', 'Create a disabled Jira Cloud automation rule in one project from reviewed trigger and component JSON.', true, {
    ...automationScope, name: shortText, description: z.string().trim().max(1000).optional(), trigger: automationComponent, components: limitAutomationComponents,
  }),
  jira_set_automation_state: tool('Enable or disable project automation', 'Change the state of a named Jira Cloud automation rule after checking that it belongs to the specified project only.', true, {
    ...automationScope, ruleId: z.uuid(), expectedName: shortText, state: z.enum(['ENABLED', 'DISABLED']),
  }),
  jira_project_versions: tool('List project versions', 'List release versions in a project.', false, project),
  jira_project_components: tool('List project components', 'List components in a project.', false, project),
  jira_create_version: tool('Create project version', 'Create a release version for a Jira project.', true, {
    ...project, name: shortText, description: z.string().max(1000).optional(),
  }),
  jira_update_version: tool('Edit project version', 'Update a release version name or released status.', true, {
    versionId: numberId, name: shortText.optional(), released: z.boolean().optional(),
  }),
  jira_list_worklogs: tool('List worklogs', 'Read the time logged to an issue.', false, { ...issueInput, ...paging }),
  jira_add_worklog: tool('Log time', 'Add time spent to a Jira issue.', true, {
    ...issueInput, seconds: z.number().int().min(1).max(31_536_000), started: z.string().max(40).optional(), text: comment.optional(),
  }),
  jira_get_create_fields: tool('Read create fields', 'Read a page of Jira Cloud create fields for a project work type.', false, {
    ...project, issueTypeId: numberId, ...paging,
  }),
  jira_create_category: tool('Create work category', 'Add an option to the Category field in a Jira Cloud business project.', true, {
    projectId: numberId, issueTypeId: numberId, value: shortText,
  }),
  jira_remove_duplicate_category_label: tool('Remove a label duplicated by Category', 'Remove one exact Jira label after verifying that the issue already has the identically named Category option. Keeps other labels and checks the result.', true, {
    ...issueInput, projectId: numberId, issueId: numberId, fieldId: z.string().regex(/^customfield_\d{1,24}$/),
    optionId: numberId, label: jiraLabel,
  }),
  jira_remove_duplicate_status_label: tool('Remove a label duplicated by Status', 'Remove one exact Jira label after verifying that the issue already has the identically named workflow status. Keeps other labels and checks the result.', true, {
    ...issueInput, projectId: numberId, issueId: numberId, statusId: numberId, label: jiraLabel,
  }),
  jira_delete_unused_category: tool('Remove a work category', 'Remove a reviewed option from a Jira Cloud business project after checking that no active work items use it.', true, {
    ...project, issueTypeId: numberId, optionId: numberId, name: shortText, confirm: z.literal(true),
  }, true),
  jira_list_web_links: tool('Read web links', 'List the saved web links for an issue.', false, issueInput),
  jira_put_web_link: tool('Add or update a web link', 'Save a source link on a Jira issue. Reusing the global ID updates that link.', true, {
    ...issueInput, globalId: shortText, title: shortText, url: z.url({ protocol: /^https?$/ }).max(4096),
  }),
  jira_get_attachment: tool('Read Jira attachment', 'Get attachment metadata and a signed-in browser download URL.', false, { attachmentId: numberId }),
  jira_list_link_types: tool('List issue link types', 'List the available Jira issue link types.', false, {}),
  jira_link_issues: tool('Link issues', 'Create a link between two issues using an existing link type.', true, {
    inward: issue, outward: issue, linkType: shortText,
  }),
  jira_unlink_issues: tool('Remove issue link', 'Delete a specific issue link.', true, { linkId: numberId, confirm: z.literal(true) }, true),
  jira_search_users: tool('Search Jira users', 'Find Jira users by display name, email, or username as allowed by the instance.', false, {
    query: shortText, projectKey:key.optional(), ...paging,
  }),
  jira_list_watchers: tool('List issue watchers', 'Read watcher information for an issue.', false, issueInput),
  jira_add_watcher: tool('Add watcher', 'Add a Cloud account ID or Data Center username as watcher.', true, { ...issueInput, user: account }),
  jira_remove_watcher: tool('Remove watcher', 'Remove a named watcher from an issue.', true, { ...issueInput, user: account }),
  jira_list_boards: tool('List agile boards', 'List accessible Jira Software boards.', false, { ...paging, projectKey: key.optional() }),
  jira_board_issues: tool('List board issues', 'Read issues on a Jira Software board, optionally filtered by JQL.', false, { ...board, ...paging, jql: jql.optional() }),
  jira_list_sprints: tool('List board sprints', 'Read Jira Software sprints on a board.', false, { ...board, ...paging }),
  jira_sprint_issues: tool('List sprint issues', 'Read issues in a Jira Software sprint.', false, { ...sprint, ...paging }),
  jira_create_sprint: tool('Create sprint', 'Create a sprint on a Jira Software board.', true, { ...board, ...sprintDetails }),
  jira_update_sprint: tool('Edit sprint', 'Update metadata for a Jira Software sprint.', true, {
    ...sprint, ...sprintDetails, name: sprintDetails.name.optional(), state: z.enum(['future', 'active', 'closed']).optional(),
  }),
  jira_move_to_sprint: tool('Move issues to sprint', 'Move issues into a Jira Software sprint.', true, { ...sprint, issues: z.array(issue).min(1).max(50) }),
  jira_move_to_backlog: tool('Move issues to backlog', 'Move issues into the Jira Software backlog.', true, { issues: z.array(issue).min(1).max(50) }),
  jira_list_service_desks: tool('List service desks', 'List accessible Jira Service Management desks.', false, paging),
  jira_list_request_types: tool('List request types', 'Read request types offered by a service desk.', false, { ...desk, ...paging }),
  jira_list_queues: tool('List service queues', 'Read the queues you can access as a service desk agent.', false, { ...desk, ...paging }),
  jira_list_queue_issues: tool('List queue issues', 'Read issues in a service desk queue.', false, { ...desk, queueId: numberId, ...paging }),
  jira_list_requests: tool('List customer requests', 'List Jira Service Management requests visible to you.', false, { serviceDeskId: numberId.optional(), ...paging }),
  jira_get_request: tool('Read customer request', 'Read a Jira Service Management request and its status.', false, issueInput),
  jira_create_request: tool('Create customer request', 'Create a request using the service desk’s request type fields.', true, {
    ...desk, requestTypeId: numberId, fields,
  }),
  jira_list_sla: tool('Read request SLA', 'Read Jira Service Management SLA metrics for a request.', false, { ...issueInput, ...paging }),
};
