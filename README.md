# Confluence Toolkit

A Manifest V3 Chrome extension for searching, editing, and auditing Confluence Cloud and Data Center. It can also connect a separate signed-in Jira tab. Use it from the toolbar popup, the Chrome side panel, or a full workspace tab. The optional local MCP bridge exposes the same operations to an assistant or the included CLI.

## Install in Chrome

Requires Node.js 22 or later and Chrome 120 or later.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions`, turn on **Developer mode**, and choose **Load unpacked**. Select this project's `build` directory.
2. Sign in to Confluence in Chrome. Open **Confluence Toolkit**, choose the signed-in tab, and click **Connect tab**. Chrome asks for access to that site on first connection.
3. Cloud normally uses `/wiki`. Data Center accepts a path such as `/confluence` or `/company/confluence`. Leave the path empty for an installation at the site root.
4. Open the workspace for a two-column view. Search by keyword or Confluence Query Language (CQL), browse spaces, or open a page by its numeric ID.

Page tools cover storage markup, creation and version-checked edits, direct children, footer comments, label management, and moving a page to the recoverable trash. Attachments list download links that open in signed-in Chrome. New uploads support files up to 512 KiB. On Confluence Cloud, Toolkit opens the signed-in page editor and hands the selected file to Confluence’s native media picker. The attachment list confirms completed uploads. When review is needed, the editor stays open for you to finish or publish any draft changes.

## Connect a local assistant

The native messaging host supports macOS and Linux. The extension can run on its own in Chrome without the host.

```sh
npm run install:host
```

This command registers a user-level native host for Chrome and prints the MCP client configuration with absolute paths. Use `npm run install:host -- chromium` or `npm run install:host -- chrome-for-testing` for those browsers. Keep the project directory in place after registration.

In Confluence Toolkit, expand **Local assistant** and click **Start bridge**. Choose **Read only**, **Edit existing**, **Create and edit**, or **Full access** before starting it. Full access includes destructive tools. The bridge can use separate Confluence and Jira connections. Switching or reloading either connected tab stops the bridge and requires reconnecting that tab.

The MCP server communicates over stdio and a private Unix socket. It exposes 89 tools across Confluence and Jira. The extension's **Confluence tools** and **Jira** views also run those registered operations with structured JSON arguments and no local host. Cloud and Data Center operations use the selected tab’s same-origin session. Chrome keeps the session cookies. Page updates require the version read when preparing the change, and failures are surfaced to the caller for reconciliation.

## Tools in the Chrome side panel

Open **Side panel** from the toolbar popup. Use **Scripts** for keyword or CQL query, page selection, versioned changes, and literal replacement previews. A replacement can target one page or a bounded CQL result set. **Run script from JSON** accepts the same command definitions. Every run writes timestamped status messages to the current tab's activity log, which you can copy or clear.

Example script:

```json
{ "command": "replace", "pageId": "12345", "field": "storage", "find": "Old name", "with": "New name" }
```

Use **Confluence tools** for page history, templates, content restrictions, space permissions, users, page analytics, comments, and attachments. Use **Jira** to connect a separate tab and work with JQL, issues, project metadata, comments, transitions, links, watchers, worklogs, boards, sprints, service desks, queues, requests, and SLAs. Tool availability depends on the product, deployment, permissions, and license.

## Jira Cloud administration

The **Jira** tool menu and the native MCP bridge expose the same commands for the signed-in Chrome connection.

- Read a project workflow with `jira_get_project_workflow`. Pass its version, project ID and work type ID to `jira_preview_workflow_statuses`, then use `jira_add_workflow_statuses` with the reviewed input. The workflow must be editable and scoped to one work type in the selected project. The operation adds statuses with transitions from any status.
- Use `jira_create_private_filter` to save a JQL query. The signed-in user's Jira filter sharing default must be **Private**.
- Use `jira_search` with a `fields` list to return Jira estimates, logged time, planned due dates, and project-specific reporting fields in the same query. Find the `customfield_…` IDs with `jira_list_fields`.
- Use `jira_archive_issue` to remove a work item and its subtasks from active Jira Cloud views. Supply the project key and the reviewed number of subtasks. Jira requires Premium or Enterprise and archive permission.
- Read the site ID with `jira_get_cloud_id`. Use it and a project ID to find and inspect automation rules. `jira_create_automation_draft` takes a trigger and components from Jira Cloud rule JSON and saves the rule disabled. `jira_set_automation_state` checks the rule’s name and project when enabling or disabling it.
- Use `jira_preview_local_field` to check a project-local field and `jira_setup_local_field` to create it and place it on a specific work type. These tools support Date, Labels, and Short text in team-managed business or software projects. Jira does not provide the same project-local creation and layout operations through its public REST API, so the extension uses Jira’s project settings in a temporary signed-in tab. It verifies the result using Jira’s field metadata.
- Pass `verifyIssue` to check that Jira exposes the field for editing on a specific issue in the work type. `positionAfter` places the field after a named field in the layout. Set `reattach` alongside `verifyIssue` to repair an existing field whose issue-level edit check fails. The repair removes the field from the work type layout and places the same project field back on it.
- Use `jira_inspect_local_field_layout` to compare the saved position, context, and visibility flags for a project-local field with its issue-level edit metadata.
- Use `jira_show_local_field_column` with the project key, field ID, and exact field name to open a Jira business project List with that column visible. Jira can associate the field with work types when the column is added. Pass `verifyIssue` to check whether the issue itself allows editing the field. The tool leaves the List tab open and does not save a shared project view.
- Use `jira_rename_local_field` to change a project-local field’s display name and retain its ID. `jira_delete_unused_category` checks the selected option and searches for active issues using it before removing it through Jira’s list settings.
- Use `jira_remove_duplicate_category_label` when an issue already has a Category with the same name as a legacy label. Pass the project and issue IDs, the Category field and option IDs, and the exact label to remove.
- Use `jira_remove_duplicate_status_label` after moving a label into a workflow status, such as the `paused` label into **Paused**. Pass the project, issue and destination status IDs and the exact label to remove.
- Run `jira_preview_emr_label_migration` with a project key, work type ID, project-local Labels field ID and mappings such as `{"label":"old-mois","emr":"MOIS"}`. To apply, pass the same mapping, the preview’s origin and project ID, and up to ten rows containing `issue`, `issueId`, and `expectedLabels`. The tool adds missing EMR values, verifies them, and removes only the mapped source labels. Run a fresh preview for rows whose labels changed.

## Convert a Planner plan to Jira

Follow the [repeatable Planner-to-Jira runbook](docs/planner-to-jira-runbook.md) to rebuild a board from a fresh export. See the [Planner transfer handoff](docs/planner-transfer.md) for importer details and recovery.

Open the Premium plan in your signed-in Chrome profile. In the Microsoft Planner Exporter popup, choose **Export plan for Jira**. The new plan tab shows the card and checklist totals when ready. Choose **Download Jira Toolkit JSON**. In **Planner conversion**, select that JSON file. The converter also accepts earlier **Download JSON** exports with fewer source fields. Review the card and subtask counts before downloading the Jira CSV. Optionally select a template card to supply missing checklist steps to cards labeled Implementation. The template itself is excluded when selected.

For an import from Chrome, select **Open Planner importer** in the extension popup and connect the signed-in Jira tab. The local assistant bridge is optional. Alternatively, connect the destination tab in **Jira**, open **Planner conversion**, load the export and enter the project key. Select a checklist template if needed and choose **Import directly into [project]**. Keep the workspace open during the transfer. The extension uses the connected tab’s Jira REST API. It creates parents before children, sets dates and workflow transitions, and adds web links for the source plan and attachment references. Project-specific start dates are discovered from the issue’s editable fields. Descriptions show notes, attachments, dependencies and goals when available. Planner source details (plan name, link, IDs and outline number), priority, progress and status, start and finish, Teams conversation references, change history and effort text each have a separate description opt-in. Start and due dates appear in the native Jira fields. The importer copies business labels and stores the source identifier in an issue property. Direct import offers a separate opt-in for Jira original and remaining estimates, rounded to whole minutes from Planner browser effort. Existing Jira estimates and worklogs are preserved. The Cloud importer uses Jira rich-text headings and link marks. It retains UTC timestamps and expresses Planner browser effort in hours. **Match existing Jira work items only** limits the run to existing source identities. An exact, previously generated description can be upgraded to the new layout. Edited descriptions are preserved.

In a Jira Cloud business space, **Create and match Planner buckets as Jira categories** creates missing Category options, including empty buckets listed in the browser export. It assigns each card and its subtasks the source bucket. Select **Group → Category** on the Jira board to see the bucket groups alongside workflow statuses. The importer preserves existing category names and reports any conflicting assignments. Jira controls option colors.

The importer matches source IDs from CSV imports that include Planner source details and marks each issue for future runs. Its local checkpoint lets the same Chrome profile resume an interrupted import. If a create response is lost, it stops until Jira can confirm the matching issue. Completed items retain subsequent Jira edits. Finish any pending CSV import before running the direct importer on the same cards.

Use Jira’s **Spaces → Create space → Import data → CSV** workflow and select the destination. Map the work item ID and parent columns to preserve checklist relationships. Verify Task and Sub-task against the space’s work types, map the statuses and use the date format `yyyy-MM-dd`. The space needs an in-progress workflow status to represent partial completion. Import once into each destination. A second import creates additional issues.

Each Planner card becomes a Jira task. Checklist entries become subtasks. Readiness Assessment, Complexity Score and Ticket # map to editable Jira short-text fields on Tasks. Direct import matches each field by name and type and fills empty values. In the CSV wizard, map the corresponding columns when present. Labels come from the Planner card. The optional Jira Category mapping carries the bucket. A missing checklist state gets the label `planner-status-review` and uses the destination’s default status until reviewed.

For a manual return, connect a signed-in tab under **Jira**. In **Planner conversion**, enter the destination project key and select **Download Planner CSV**. This retrieves the current headings of imported Planner cards, their Jira URLs and statuses. Use the CSV to reconcile existing cards or use Planner’s import screen to create headings in another plan.

Add a multiple-user People field named **Planner owners** to the destination Task layout. Direct import fills it with matched Planner owners and reports unresolved identities. A single source owner also fills an empty Assignee. Shared cards start unassigned, and repeat imports preserve a primary chosen in Jira. To send a specific owner last on shared cards, put their Planner display name on one line in `planner-owner-last.local.txt` at the repository root and rebuild. The preference applies to both the local extension bundle and the CLI. A fresh clone uses Planner order. Jira may sort the native People field after saving.

To apply only the owner rules to previously imported Jira Cloud cards, start the toolkit bridge in Create and edit mode and run the command below from the toolkit repository after building. It matches the hidden Planner source ID, verifies saved memberships, and prints a JSON report with source owners in import order and Jira owners in the returned field order.

```sh
npm run --silent planner:owners -- --project TEST --file /path/to/planner-export.json
```

## Space snapshot and label plans

Open **Snapshot** to read one space into a file. The snapshot lists every current page with its ID, title, parent, version, dates and labels. It reads page listings and labels only and requests no page content. On Cloud it also reads the folders that pages sit in, so a reader can follow a branch to its top. Personal `my:` labels are left out. **Download snapshot** saves `lifecycler-snapshot-<SPACE>-<date>.json`, and **Download CSV** saves one row per page.

Each page also carries the IDs and titles of the pages above it, and the file lists every label with its page count and any other label that looks like the same word. To add each page's workflow state and expiry, choose the CSV export of your workflow app's document report under **Workflow report** before pulling. Rows are matched to pages by content ID when the report has one, otherwise by title, and the result shows how many matched. With these, a Power Automate flow or a Power App can use the file directly.

If nobody can open Comala Document Management any more, select **Read the state Comala left on each page**. Comala writes each page's state, approval date and approver's account onto the page as a content property (`cdm-status`, before that `cw-status`), and anyone who can view the page can read it. The snapshot takes the state from there and counts the expiry from the approval date and the number of years you give. The property itself is kept in the file, without its icon, as evidence. The result shows how many pages had one, and warns when many pages were approved in the same minute, which is one bulk change and not that many reviews. To look at a single page first, run **Confluence tools → List page properties** on it. The shape of the property was read from public pages of its vendor and has not been tried on a site where the app was removed.

Select **Include Lifecycler page records** to copy the `lifecycler` content property onto each page that has one. Other property keys can be listed under **Other content properties**. Each key adds one request per page. To see which keys a page carries, run **Confluence tools → List page properties** on it.

A snapshot is pulled by a person and nothing runs unattended. After a pull, set **Remind me to pull it again every** to a number of days. When a space is past its interval, the toolbar icon shows a count of the spaces that are due.

The snapshot format is `lifecycler-snapshot-v1`. The [Lifecycler](https://github.com/ahzs645/lifecycler) web app reads it to build a page register, list findings, and work out label clean-ups. Those clean-ups come back as a label plan (`lifecycler-label-plan-v1`).

Under **Label plan**, choose a plan file and select **Preview plan**. The preview reads each page's current labels and compares them with the labels the plan expected. Pages that match are **Ready**. Pages whose labels changed since the snapshot are **Held back** and cannot be selected. **Apply to N selected pages** re-reads each page, adds the new labels, removes the old ones, and reads the page again to confirm. A plan made on one site cannot be applied on another. **Download results** saves what changed on each page.

Label names can be namespaced with a slash, such as `admin/draft`. Removing a label from the last page that carries it removes the label from the space, because Confluence keeps no separate list of labels.

## Search & Audit

**Search & Audit** scans stored Confluence page content and shows where each reference appears. Start with one page or narrow a page search by space key, branch, label, or CQL filter. Within those pages you can filter by heading, domain, location, URL or link text, and reference type. An ancestor filter includes the branch page and descendants. Provide CQL as a filter expression without an `ORDER BY` clause.

Internal checks use the signed-in tab. The report distinguishes broken targets, redirects, restricted resources, check errors, and unchecked targets. An HTTP 404 can also mean the signed-in account cannot see the destination. Anchor checks use stored IDs, native anchor macros, and headings. Macros can generate additional anchors at runtime. The report includes counts by status and domain, repeated destinations ranked by the number of affected pages, missing image alt attributes, unlabeled links, and duplicate anchors.

Expand **Query and select pages** to preview the page catalog and select specific results. The picker loads the next batch while you scroll. **Use current page** detects a page open in the connected Confluence tab. **Audit all matching pages** follows pagination to the end of the chosen scope. Selecting a space from the catalog lets Cloud read that space’s current pages directly.

The **Graphs** section shows reference status, top domains, and the scanned incoming and outgoing links for a page. **Download CSV** exports findings and skipped pages. **Download JSON** also includes totals, the page catalog, and graph connections.

Under **Bulk link repair**, choose a broken URL and enter its replacement or search for a Confluence destination. Queue multiple mappings and preview the exact changes proposed for each page. Choose the pages to apply. Pages that changed since the preview are skipped and listed in the repair result. The repair targets hyperlink and image URL attributes in storage markup, including external URL references inside native Confluence links and images. Native page-title and attachment-name references appear in the report for review.

Use **JSON** to paste or copy an audit definition. Example:

```json
{
  "scope": { "space": "DOCS", "ancestorId": "12345", "label": "handbook" },
  "find": {
    "type": "all",
    "location": "all",
    "domain": "example.org",
    "includeSubdomains": true,
    "heading": "Setup",
    "ignoreDomains": ["old.example.org"]
  },
  "checks": { "enabled": true, "contentQuality": true, "externalDomains": ["docs.example.org"] },
  "pageLimit": 20
}
```

The domain filter finds references. The external-domain list optionally checks exact HTTPS hosts through Chrome permission prompts. External requests omit credentials and stop at redirects. Leave the list empty to find external references without contacting them. The default run checks up to 80 distinct targets. Increase this budget under **More filters** when needed. Whole-space runs report any skipped pages and whether the run hit a target or export row limit.

Patterns reviewed include [Link Health for Confluence](https://marketplace.atlassian.com/apps/4070096260/link-health-for-confluence), [Broken Links+](https://appsplus.atlassian.net/wiki/spaces/SUPPORT/pages/439123969), [STAGIL Link Tools](https://marketplace.atlassian.com/apps/1215391/link-tools-bulk-editor-graphs-audit-structure), the [W3C Link Checker](https://dev.w3.org/perl/modules/W3C/LinkChecker/docs/checklink), and [Lychee](https://lychee.cli.rs/guides/config/).

## Query, select, change, and replace from the CLI

With the bridge running, run these commands from the project directory. The CLI writes JSON to stdout.

```sh
npm run --silent confluence -- query --text 'deployment' --limit 10
npm run --silent confluence -- query --cql 'space = "DOCS" AND type = page'
npm run --silent confluence -- select --page 12345
npm run --silent confluence -- change --page 12345 --version 7 --title 'Deployment notes'
npm run --silent confluence -- change --page 12345 --version 8 --storage-file ./page-storage.html
```

Pass a returned `nextCursor` as `--cursor` or `nextStart` as `--start` to continue a query. Use the version returned by `select` when you prepare a change. A title-only change preserves the page’s storage markup.

To replace text, save a preview and review its page IDs, expected versions, and match counts before applying it. By default the replacement is literal, case-sensitive, and operates on Confluence storage markup. Use `--field title` for page titles. Markup replacements can affect attributes and macro parameters. An empty `--with ''` removes matches.

```sh
npm run --silent confluence -- replace --page 12345 --find 'Old name' --with 'New name' > replacement.json
npm run --silent confluence -- replace --cql 'space = "DOCS" AND type = page' --limit 20 --find 'Old name' --with 'New name' > space-replacement.json
npm run --silent confluence -- apply --plan replacement.json
```

CQL previews inspect up to 20 matching pages by default and accept `--limit` up to 100. Apply verifies the site, account, original version, and match count before each update. It prints per-page results and exits nonzero when a page fails or has changed since preview.

## Build and verify

```sh
npx playwright install chromium
npm test
npm run package
```

GitHub Actions runs on pushes to `main`, pull requests, and manual dispatch. Download **ConfluenceToolkit** from the artifacts section of a successful run.

The tests exercise the unpacked extension against mocked Cloud and Data Center endpoints, the MCP and native messaging transport, the CLI, and the sidebar’s script and audit flows. The ZIP in `dist/ConfluenceToolkit.zip` contains the unpacked extension files. The native host and CLI run from the project directory.

To verify a live signed-in tenant, run `npm run smoke` with a read-only bridge. With a write-enabled bridge, `npm run smoke -- SPACE` uses the specified disposable Cloud space ID or Data Center space key to publish a temporary test page. It exercises page editing, the CLI, comments, labels, and attachment upload, then moves the test page to the recoverable trash.

## Layout

- `public/` holds the Chrome manifest and HTML entry points.
- `src/chrome/` contains the background worker and tab content script.
- `src/services/` contains Confluence request mapping and extension messaging.
- `src/features/` contains connection, workspace, audit and snapshot screens.
- `bridge/` contains the native messaging host and MCP server.
- `scripts/` contains build, install, CLI, and live smoke commands.
- `e2e/` contains browser, bridge, and CLI tests.

References for the request and transport designs include [Confluence Cloud REST](https://developer.atlassian.com/cloud/confluence/rest/v2/), [Confluence Data Center REST](https://developer.atlassian.com/server/confluence/rest/latest/), [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging), [Tabkit](https://github.com/brbousnguar/tabkit), and [Atlassian Browser Skills](https://github.com/baekchangjoon/atlassian-browser-skills).
