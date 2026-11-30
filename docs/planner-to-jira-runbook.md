# Rebuild a Jira board from Planner

Use this runbook to repeat the transformation tested in Jira Cloud. It starts with the original Planner export and ends with a Jira board, saved reporting queries, and a record of the decisions that depended on the work owner. Download the [board rules](planner-board-rules.json) and [EMR label mapping](planner-emr-mapping.json) before starting.

## 1. Capture the Planner source

1. Open the signed-in Premium plan with Microsoft Planner Exporter. Download **Jira Toolkit JSON**, including complete checklist data. If actual dates are available from source history, save the history separately for verification.
2. Record the plan ID, export date, counts of parent cards and checklist items, source bucket names, source labels, and known sample or template cards. Keep the original export and issue-level reports with the project files.
3. Create or select a team-managed Jira Cloud business project. Record its site URL and project key. Read the project and work types with `jira_get_project` and `jira_project_issue_types`. Discover field, work type, status and option IDs for this project.

## 2. Configure the destination

| Setting | What to create or verify |
| --- | --- |
| Work types and board | Task and Sub-task. Use To Do, In Progress and Done for both. Use `jira_get_project_workflow`, `jira_preview_workflow_statuses` and `jira_add_workflow_statuses` to add **Blocked**, **Review and Assessment**, **Paused**, and **Frozen** to the Task workflow. Use the To Do status category for Paused. Check each status is reachable and appears in the intended board column. |
| Planned and actual dates | Make Start date and Due date editable. Create **Actual finish** as a Date field on Task. |
| Task details | Make **Planner owners** an editable multi-person field. Create **Readiness Assessment**, **Complexity Score**, and **Ticket #** as Short text. |
| System and SOW | Place **EMR** and **Statement of work** on Task as separate Labels-type custom fields. If a project-local field named **System** already contains the EMR values, use `jira_rename_local_field` to keep its ID and values. Place EMR after Assignee with `jira_setup_local_field`. |
| Category | Check the editable Category options for Task and Sub-task. The intended work categories are **Implementation**, **Operational**, and **Meetings**. The board transform can create missing options. |

Use `jira_get_create_fields` and `jira_get_issue_fields` on a sample card. `jira_inspect_local_field_layout` can confirm where Jira saved a field. If the layout shows EMR before Jira exposes it on cards, save and reopen the layout and verify the original EMR field ID. Check that its value and Edit control appear before moving data. `jira_show_local_field_column` adds it to the current List view for a second check.

## 3. Import and verify the inventory

1. In Confluence Toolkit, open **Planner conversion**, connect the signed-in Jira tab, load the JSON and enter the destination key. Use the direct import with **Create and match Planner buckets as Jira categories**. For a complete first import, leave the template selector empty. Selecting a template excludes that source card and can add checklist tasks to other cards.
2. Verify Task and Sub-task counts, checklist states and parent links. Compare Start and Due against Planner’s planned dates. Check notes, links, priorities and custom fields. Confirm a sole Planner owner is copied to an empty Assignee and a shared card lists its owners while allowing a primary assignee to be selected.
3. Match repeat runs to existing Jira items by the saved Planner source identity. If a request was interrupted or an earlier CSV import exists, resolve uncertain matches before starting another create pass. See [import verification and recovery](planner-transfer.md#verify-and-resume).

## 4. Apply the board transformation

In **Transform an existing Jira board**, use the original Planner export and load [planner-board-rules.json](planner-board-rules.json). Preview and download the report before selecting changes. Compare the list of source bucket spellings with the rules. Rows with conflicting type labels need an explicit category decision. Exclude **Done** parents from status-changing rows and apply any Category-only correction separately.

| Planner source | Jira result |
| --- | --- |
| Blocked bucket | Move the parent Task to **Blocked**. Replace the old bucket category with the work category when known, or clear it. Keep Done on already completed work. |
| For Review/Assessment | Move the parent Task to **Review and Assessment**, with the same Category cleanup. |
| Backlog Needs Assignment | Clear the source bucket after carrying over any work category. Keep the workflow status and assignee as recorded. |
| Up Next | Add the `up-next` label for priority filtering. Clear the original bucket or replace it with the known work category. |
| Paused | Move the parent Task to **Paused**. Use the saved **Paused** filter to find work waiting to resume. |
| Implementation or Operational label | Assign the corresponding Category. After verifying the saved Category and checking dependent filters and rules, use `jira_remove_duplicate_category_label` to remove an exact duplicate label. Treat aliases that differ from the Category spelling as reviewed mappings. |
| Meetings | Use **Meetings** as Category. Preserve a separate label such as `Operational` where it still carries reporting information. |
| In Progress or Closed bucket | Compare these original Category values with Jira status before deciding which to retire. |
| Samples, templates, deleted bucket | Review separately with the source record and checklist. |

For the combined **Paused - Zombie Bucket**, use the item’s notes, comments and owner decision. Move work with a known restart or dependency to **Paused**. Work being shelved goes to **Frozen** on the parent Task. Record the project owner’s decision for any cases where the source is unclear.

Save the decision by Planner card ID and record the matching Jira key, prior status, category and labels. Retrieve current transitions with `jira_list_transitions` and use `jira_transition_issue` for reviewed parents. Use `jira_update_issue` for the Category and label edits. For a checklist subtask still carrying the old bucket, copy the parent’s new work Category or clear the bucket if there is no work category. Verify each checklist status against its pre-migration status. Requery the original bucket after applying the changes.

For a project that already uses `paused` labels, preview the current labeled Tasks and check saved filters and automation for dependencies. Move the reviewed Tasks to **Paused**, save the status-based filter, and compare its issue keys with the original label query. Once membership matches, use `jira_remove_duplicate_status_label` to remove the old label. Rerun both queries and verify the status-based view still has the same membership.

## 5. Move system labels into EMR

1. Copy the [EMR mapping array](planner-emr-mapping.json) into the `mapping` argument of `jira_preview_emr_label_migration`. Supply the destination project key, Task work type ID and EMR field ID. Compare the mappings with the current export’s exact label spellings.
2. Review each selected issue and update saved JQL or automation references that still point to the old system labels. Preserve other business and reporting labels.
3. Call `jira_apply_emr_label_migration` with the same mapping, the preview’s site origin and project ID, and up to ten selected rows per call. The tool verifies the destination values before removing their corresponding source labels. Rerun the preview for changed or failed rows.
4. Requery the EMR field and the legacy labels. Compare membership by issue and system. Multiple systems can belong to a single issue. Use title and description matches as candidates for review where there is no explicit source label.

## 6. Reproduce the team’s follow-up changes

- **Actual finish.** Draft a project-scoped Jira rule triggered when a parent Task moves to Done. Set **Actual finish** to the transition date in the agreed time zone. Test on a sample Task and check Start and Due against their planned values. Enable the rule after verification. Backfill only rows with independently verified completion dates, since imported resolution dates may reflect the migration.
- **Recurring meetings.** Draft a project-scoped rule that creates a separate occurrence every 14 days under **Meetings** with a **2h** original estimate. Configure the agreed start time, time zone and ownership. Test one occurrence before enabling the schedule. Record actual meeting time through worklogs.
- **Owners and deliverables.** Create a private saved query combining Assignee and Planner owners. Apply `gap-analysis` and `Enhancement` to reviewed deliverables. Record any card renames with the original and revised title and the Planner ID. Source identity remains the same after a rename.
- **Statements of work.** Set the **Statement of work** field for reviewed issues. Save a separate private filter for each SOW and export its results when needed.
- **Checklist and sample cleanup.** Save the reusable implementation checklist with order and parent relationships. Clone it and verify the child count and titles. Keep the reusable copy available before archiving the test sample or obsolete source template. Use `jira_archive_issue` with the reviewed subtask count. Retain any item marked deleted until its surviving issue is verified.
- **Descriptions.** Review targeted corrections, including literal HTML entities carried over from Planner. For example, replace a displayed `&#160;` with a space in a text node. Preserve links, headings, and the author’s wording. Reopen the card to verify the rendered result.
- **Unused category options.** Check both parent tasks and subtasks for the option and record any filters or rules that reference it. Use `jira_delete_unused_category` on an explicitly retired option after Jira search returns zero active matches.

For automation, use `jira_get_cloud_id`, `jira_search_automation`, `jira_create_automation_draft` and `jira_set_automation_state`. The commands operate on the selected project and rule. Use `jira_create_private_filter` with Jira’s default filter sharing set to Private.

## 7. Set up reporting and sign off

Use these Jira search patterns after replacing `NEW` and the angle-bracket placeholders with the selected project and the numeric portion of each field ID.

| View | JQL |
| --- | --- |
| My work | `project = NEW AND (assignee = currentUser() OR cf[<owners>] = currentUser())` |
| Up Next | `project = NEW AND issuetype = Task AND labels = "up-next" ORDER BY Rank ASC` |
| Paused | `project = NEW AND issuetype = Task AND status = "Paused" ORDER BY key` |
| Frozen | `project = NEW AND issuetype = Task AND status = Frozen` |
| Completed gap analyses | `project = NEW AND labels = "gap-analysis" AND statusCategory = Done` |
| EMR by system | `project = NEW AND cf[<emr>] = "MOIS"` |
| Meetings | `project = NEW AND cf[<category>] = "Meetings"` |
| Statement of work | `project = NEW AND cf[<sow>] = "<reviewed-sow-value>" ORDER BY key` |

Group the board by **Category**, confirm the columns reflect status, and add the EMR column to List for reporting. Export the initial inventory, transformation preview, applied changes and final Jira queries. Compare counts of parents, checklist items, archived items, statuses, categories and EMR membership. Sign off on exceptions and save the approved card-level decisions alongside the Planner export so a later rebuild can apply them by source ID.

For a dashboard, create one under **Dashboards** and add **Filter Results** gadgets for Up Next, Paused, Frozen and the reporting views. Use **Work item Statistics** to summarize the parent Task filter by Status. Check that the dashboard audience can also access its filters and work items before sharing. [Create a Jira dashboard](https://support.atlassian.com/jira-software-cloud/docs/create-and-edit-dashboards/) · [Jira dashboard gadgets](https://support.atlassian.com/jira-cloud-administration/docs/use-dashboard-gadgets/)

When replaying a prior transfer from its change record, match the destination by its saved `plannerSource` property and verify the destination's current values. Compare live fields against both the old and intended values. Apply only the reviewed difference and stop on a conflict. Jira keys and field IDs are audit references from the earlier board. Issues without a Planner source identity, including test issues and QA clones, require separate review.
