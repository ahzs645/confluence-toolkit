import type { Binding, Reply } from '../models/messages';
import { parseTool, type ToolCall } from '../models/tools';

type FieldCall = Extract<ToolCall, {name: 'jira_preview_local_field' | 'jira_setup_local_field' | 'jira_rename_local_field'}>;
type CategoryCall = Extract<ToolCall, {name: 'jira_delete_unused_category'}>;
type ColumnCall = Extract<ToolCall, {name: 'jira_show_local_field_column'}>;
type Field = {id: string; name: string; scope?: {type: string; project?: {id: string}}; schema?: {custom?: string}};
type Mode = 'create' | 'layout' | 'detach' | 'rename' | 'category' | 'show-column';
type BrowserField = {origin: string; path: string; mode: Mode; name: string; fieldType: string; issueTypeName: string; newName?: string; positionAfter?: string};
type JiraProject = {id: string; key: string; projectTypeKey: string; style?: string; issueTypes?: {id: string; name: string}[]};

const kinds = {
  date: { label: 'Date', type: 'datepicker' },
  labels: { label: 'Labels', type: 'labels' },
  'short-text': { label: 'Short text', type: 'textfield' },
};

async function readJira<T>(run: (call: ToolCall) => Promise<Reply>, tool: string, input: Record<string, unknown>) {
  const result = await run(parseTool(tool, input));
  if (!result.ok) throw new Error(result.error);
  return result.data as T;
}

export async function showJiraLocalFieldColumn(binding: Pick<Binding, 'site' | 'tabId'>, call: ColumnCall,
  run: (call: ToolCall) => Promise<Reply>): Promise<Reply> {
  const {site, tabId} = binding;
  const {projectKey, fieldId, expectedName, verifyIssue} = call.input;
  if (site.deployment !== 'cloud') throw new Error('This tool requires Jira Cloud.');
  const project = await readJira<JiraProject>(run, 'jira_get_project', {projectKey});
  if (project.key.toUpperCase() !== projectKey.toUpperCase() || project.style !== 'next-gen' || project.projectTypeKey !== 'business') {
    throw new Error('Select a team-managed Jira business project.');
  }
  const {results} = await readJira<{results: Field[]}>(run, 'jira_list_fields', {});
  const matching = results.filter(field => field.name === expectedName &&
    (!field.scope || (field.scope.type === 'PROJECT' && field.scope.project?.id === project.id)));
  if (matching.length !== 1 || matching[0].id !== fieldId || matching[0].scope?.type !== 'PROJECT') {
    throw new Error('Specify the exact name and ID of a unique field owned by the selected project.');
  }
  if (verifyIssue) {
    const issue = await readJira<{fields: {project: {id: string}}}>(run, 'jira_get_issue', {issue: verifyIssue});
    if (issue.fields.project.id !== project.id) throw new Error('The verification issue must belong to the selected project.');
  }
  const path = `/jira/core/projects/${encodeURIComponent(project.key)}/list`;
  const url = new URL(path, site.origin);
  const {windowId} = await chrome.tabs.get(tabId);
  const id = await openJiraPage(url, windowId);
  try {
    await runSettingsAction(id, {origin: site.origin, path, mode: 'show-column', name: expectedName, fieldType: '', issueTypeName: ''});
  } catch (error) {
    await chrome.tabs.remove(id).catch(() => {});
    throw error;
  }
  const verification = verifyIssue ? await run(parseTool('jira_get_issue_fields', {issue: verifyIssue})) : undefined;
  const editable = verification?.ok ? (verification.data as {fields: Record<string, {operations?: string[]}>})
    .fields[fieldId]?.operations?.includes('set') ?? false : undefined;
  return {ok: true, data: {projectKey: project.key, fieldId, name: expectedName, listUrl: url.href, columnVisible: true,
    ...(verifyIssue ? {verifyIssue, editable, ...(verification && !verification.ok ? {verificationError: verification.error} : {})} : {})}};
}

export async function deleteUnusedJiraCategory(binding: Pick<Binding, 'site'>, call: CategoryCall,
  run: (call: ToolCall) => Promise<Reply>): Promise<Reply> {
  const {site} = binding;
  const {projectKey, issueTypeId, name, optionId} = call.input;
  if (site.deployment !== 'cloud') throw new Error('This tool requires Jira Cloud.');
  const project = await readJira<JiraProject>(run, 'jira_get_project', {projectKey});
  if (project.key.toUpperCase() !== projectKey.toUpperCase() || project.projectTypeKey !== 'business' ||
    !project.issueTypes?.some(type => type.id === issueTypeId)) {
    throw new Error('Choose an existing work type in the Jira business project.');
  }
  async function category() {
    let start = 0;
    for (;;) {
      const page = await readJira<{fields: {fieldId: string; schema?: {custom?: string};
        allowedValues?: {id: string; value: string}[]}[]; total: number}>(run, 'jira_get_create_fields',
        {projectKey: project.key, issueTypeId, start, limit: 50});
      const field = page.fields.find(item => item.schema?.custom === 'com.atlassian.jira.plugin.system.customfieldtypes:jwm-category');
      if (field) return field;
      start += page.fields.length;
      if (!page.fields.length || start >= page.total) throw new Error('Jira did not return the project Category field.');
    }
  }
  return navigator.locks.request('jira-local-field:' + JSON.stringify([site.origin, project.id]), async () => {
    const field = await category();
    if (!/^customfield_\d+$/.test(field.fieldId) || !Array.isArray(field.allowedValues) ||
      field.allowedValues.filter(item => item.id === optionId || item.value === name).length !== 1 ||
      !field.allowedValues.some(item => item.id === optionId && item.value === name)) {
      throw new Error('The Category option changed. Review the project field before removing it.');
    }
    const jql = `project = ${project.id} AND cf[${field.fieldId.slice('customfield_'.length)}] = ${JSON.stringify(name)}`;
    const results = await readJira<{issues?: unknown[]; nextPageToken?: string}>(run, 'jira_search', {jql, fields: ['summary'], limit: 1});
    if (!Array.isArray(results.issues) || results.issues.length || results.nextPageToken) {
      throw new Error('Jira could not confirm that this Category option has zero active work items.');
    }
    await useJiraSettings({origin: site.origin, path: `/jira/core/projects/${encodeURIComponent(project.key)}/list`,
      mode: 'category', name, fieldType: '', issueTypeName: ''});
    for (let attempt = 0; attempt < 7; attempt++) {
      const current = await category();
      if (Array.isArray(current.allowedValues) && !current.allowedValues.some(item => item.id === optionId || item.value === name)) {
        return {ok: true, data: {projectKey: project.key, optionId, name, verified: true}};
      }
      await new Promise<void>(resolve => setTimeout(resolve, 350));
    }
    throw new Error('Jira did not confirm removal of the Category option. Read the options before retrying.');
  });
}

export async function setupJiraLocalField(binding: Pick<Binding, 'site'>, call: FieldCall,
  run: (call: ToolCall) => Promise<Reply>): Promise<Reply> {
  if (binding.site.deployment !== 'cloud') throw new Error('This tool requires Jira Cloud.');
  const {projectKey, issueTypeId, name, fieldType} = call.input;
  const read = <T>(tool: string, input: Record<string, unknown> = {}) => readJira<T>(run, tool, input);
  const project = await read<JiraProject>('jira_get_project', {projectKey});
  const issueType = project.issueTypes?.find(type => type.id === issueTypeId);
  if (project.key.toUpperCase() !== projectKey.toUpperCase() || !issueType || project.style !== 'next-gen' ||
    !['business', 'software'].includes(project.projectTypeKey)) {
    throw new Error('Choose a work type in an existing team-managed Jira business or software project.');
  }
  const site = binding.site;
  const base = `/jira/${project.projectTypeKey === 'business' ? 'core' : 'software'}/projects/${encodeURIComponent(project.key)}/settings`;
  const verifyIssue = 'verifyIssue' in call.input ? call.input.verifyIssue : undefined;
  const positionAfter = 'positionAfter' in call.input ? call.input.positionAfter : undefined;
  const reattach = 'reattach' in call.input && call.input.reattach;
  if (reattach && !verifyIssue) throw new Error('Specify an issue in the work type before repairing its field layout.');
  if (positionAfter?.toLowerCase() === name.toLowerCase()) throw new Error('Choose a different Jira field as the placement anchor.');
  if (verifyIssue) {
    const issue = await read<{fields: {project: {id: string}; issuetype: {id: string}}}>('jira_get_issue', {issue: verifyIssue});
    if (issue.fields.project.id !== project.id || issue.fields.issuetype.id !== issueTypeId) {
      throw new Error('The verification issue must belong to the selected project and work type.');
    }
  }

  async function find(fieldName = name) {
    const {results} = await read<{results: Field[]}>('jira_list_fields');
    const matches = results.filter(item => item.name.toLowerCase() === fieldName.toLowerCase() &&
      item.scope?.type === 'PROJECT' && item.scope.project?.id === project.id);
    if (matches.length > 1 || matches.some(field => field.schema?.custom !== 'com.atlassian.jira.plugin.system.customfieldtypes:' + kinds[fieldType].type)) {
      throw new Error('This project already has an ambiguous field name or a field of a different type.');
    }
    return matches[0];
  }

  async function isAttached(field: Field) {
    let start = 0;
    for (;;) {
      const page = await read<{fields: {fieldId: string}[]; total: number}>('jira_get_create_fields',
        {projectKey: project.key, issueTypeId, start, limit: 50});
      if (page.fields.some(item => item.fieldId === field.id)) return true;
      start += page.fields.length;
      if (!page.fields.length || start >= page.total) return false;
    }
  }

  async function isEditable(field: Field) {
    if (!verifyIssue) return undefined;
    const {fields} = await read<{fields: Record<string, {operations?: string[]}>}>('jira_get_issue_fields', {issue: verifyIssue});
    return fields[field.id]?.operations?.includes('set') ?? false;
  }

  async function useSettings(mode: Mode, fieldName: string, newName?: string) {
    const path = base + (mode === 'layout' || mode === 'detach' ? '/issuetypes/' + issueTypeId : '/fields');
    await useJiraSettings({origin: site.origin, path, mode, name: fieldName, fieldType: kinds[fieldType].label,
      issueTypeName: issueType!.name, newName, positionAfter});
  }

  return navigator.locks.request('jira-local-field:' + JSON.stringify([site.origin, project.id]), async () => {
    let field = await find();
    if (call.name === 'jira_rename_local_field') {
      const {fieldId, expectedName} = call.input;
      if (field && field.id !== fieldId) throw new Error('The new name belongs to another project field.');
      if (field?.name !== name) {
        const previous = await find(expectedName);
        if (previous?.id !== fieldId || previous.name !== expectedName) throw new Error('The project field or its name changed. Review it before renaming.');
        await useSettings('rename', previous.name, name);
        for (let attempt = 0; attempt < 7; attempt++) {
          field = await find();
          if (field?.id === fieldId && field.name === name) break;
          await new Promise<void>(resolve => setTimeout(resolve, 350));
        }
      }
      if (field?.id !== fieldId || field.name !== name) throw new Error('Jira did not confirm the name change. Check the project field before retrying.');
      return {ok: true, data: {projectKey: project.key, fieldId, name, verified: true}};
    }
    const attached = field ? await isAttached(field) : false;
    const editable = field ? await isEditable(field) : verifyIssue ? false : undefined;
    const plan = {projectKey: project.key, issueTypeId, name: field?.name ?? name, fieldId: field?.id, create: !field, attach: !attached,
      ...(verifyIssue ? {verifyIssue, editable} : {})};
    if (call.name === 'jira_preview_local_field') return {ok: true, data: plan};
    if (reattach && !field) throw new Error('Create the local field before attempting to repair its layout.');
    const repair = reattach && field && editable === false;
    if (repair && field) await useSettings('detach', field.name);
    if (!field) {
      await useSettings('create', name);
      for (let attempt = 0; attempt < 7 && !field; attempt++) {
        if (attempt) await new Promise<void>(resolve => setTimeout(resolve, 350));
        field = await find();
      }
      if (!field) throw new Error('Jira did not confirm creation of the project-local field. Inspect the field list before retrying.');
    }
    if (positionAfter || repair || (!attached && !await isAttached(field))) {
      try {
        await useSettings('layout', field.name);
      } catch (error) {
        if (repair && error instanceof Error) throw new Error('The existing project field needs to be placed back on the work type. ' + error.message);
        throw error;
      }
    }
    for (let attempt = 0; attempt < 7; attempt++) {
      if (attempt) await new Promise<void>(resolve => setTimeout(resolve, 350));
      if (await isAttached(field) && await isEditable(field) !== false) return {ok: true, data: {...plan,
        ...(verifyIssue ? {editable: true} : {}), fieldId: field.id, verified: true}};
    }
    if (verifyIssue) throw new Error('Jira did not confirm that the field is editable on ' + verifyIssue + ' after the layout check.');
    throw new Error('Jira did not confirm the field on the specified work type.');
  });
}

async function useJiraSettings(args: BrowserField) {
  const url = new URL(args.path, args.origin);
  const id = await openJiraPage(url);
  try {
    if (args.positionAfter) {
      await chrome.tabs.setZoomSettings(id, {mode: 'automatic', scope: 'per-tab'});
      await chrome.tabs.setZoom(id, 0.8);
    }
    await runSettingsAction(id, args);
  } finally {
    await chrome.tabs.remove(id).catch(() => {});
  }
}

async function openJiraPage(url: URL, windowId?: number) {
  const {id} = await chrome.tabs.create({url: 'about:blank', active: true, windowId});
  if (id === undefined) throw new Error('Chrome did not open the Jira tab.');
  try {
    await new Promise<void>(resolve => setTimeout(resolve, 150));
    await chrome.tabs.update(id, {url: url.href});
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = await chrome.tabs.get(id);
      const loaded = current.url ? new URL(current.url) : undefined;
      if (current.status === 'complete' && loaded?.origin === url.origin && loaded.pathname.replace(/\/$/, '') === url.pathname) return id;
      await new Promise<void>(resolve => setTimeout(resolve, 125));
    }
    throw new Error('Jira did not open the expected project page.');
  } catch (error) {
    await chrome.tabs.remove(id).catch(() => {});
    throw error;
  }
}

async function runSettingsAction(id: number, args: BrowserField) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const [outcome] = await Promise.race([
      chrome.scripting.executeScript({target: {tabId: id}, world: 'MAIN', func: configureJiraField, args: [args]}),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Jira settings took too long to respond. Check Jira before retrying.')), 12_000);
      }),
    ]);
    if (!outcome?.result?.ok) throw new Error(outcome?.result?.error || 'Chrome could not finish the Jira settings change.');
  } finally {
    clearTimeout(timeout);
  }
}

// Chrome serializes this function into the Jira settings tab.
async function configureJiraField(args: BrowserField): Promise<{ok: boolean; error?: string}> {
  const {origin, path, mode, name, fieldType, issueTypeName, newName, positionAfter} = args;
  const assertPage = () => {
    if (location.origin !== origin || location.pathname.replace(/\/$/, '') !== path) throw new Error('The Jira settings page changed.');
  };
  const norm = (text: string | null | undefined) => text?.replace(/\s+/g, ' ').trim();
  const visible = (node: Element) => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
  function match(selector: string, label: string) {
    return Array.from(document.querySelectorAll<HTMLElement>(selector)).find(node => visible(node) &&
      (norm(node.getAttribute('aria-label')) === label || norm(node.title) === label || norm(node.textContent) === label));
  }
  const pause = (ms = 80) => new Promise<void>(resolve => setTimeout(resolve, ms));
  async function wait<T>(find: () => T | undefined | null | false, description: string, count = 28): Promise<T> {
    for (let attempt = 0; attempt < count; attempt++) {
      assertPage();
      const found = find();
      if (found) return found;
      await pause(150);
    }
    throw new Error('Jira did not expose ' + description + '.');
  }
  async function control(label: string) {
    return wait(() => match('button,[role="button"],[role="menuitem"]', label), 'the “' + label + '” control');
  }
  function inField(label: string) {
    return Array.from(document.querySelectorAll<HTMLInputElement>('input')).find(node => visible(node) &&
      (norm(node.getAttribute('aria-label')) === label || Array.from(node.labels || []).some(item => norm(item.textContent)?.replace(/\s*\*$/, '') === label)));
  }
  function fill(node: HTMLInputElement, value: string) {
    node.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', {bubbles: true}));
    node.dispatchEvent(new Event('change', {bubbles: true}));
  }
  function move(target: EventTarget, type: string, x: number, y: number) {
    target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: window.screenX + x, screenY: window.screenY + y,
      button: 0, buttons: type === 'mouseup' ? 0 : 1,
    }));
  }
  async function saveLayout() {
    const saved = await control('Save changes');
    if (saved.getAttribute('aria-disabled') === 'true' || (saved as HTMLButtonElement).disabled) throw new Error('Jira did not accept the layout change.');
    saved.click();
    await wait(() => {
      const button = match('button,[role="button"]', 'Save changes');
      return button && ((button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true');
    }, 'Jira’s layout save confirmation');
  }
  try {
    assertPage();
    if (mode === 'show-column') {
      const columns = await control('Configure columns');
      const currentColumn = () => match('button,[role="button"]', 'More actions for ' + name);
      if (currentColumn()) return {ok: true};
      columns.click();
      const search = await wait(() => inField('Search columns') ??
        match('input[role="combobox"]', 'Search columns') as HTMLInputElement | undefined, 'the list column search');
      fill(search, name);
      const option = await wait(() => {
        const menu = search.getAttribute('aria-controls');
        const optionsRoot = (menu && document.getElementById(menu)) || document;
        const labels = [...optionsRoot.querySelectorAll<HTMLElement>('span,div,label')].filter(node =>
          node.childElementCount === 0 && visible(node) && norm(node.textContent) === name);
        return labels.length === 1 ? labels[0] : undefined;
      }, 'the project field in the list column selector');
      option.scrollIntoView({block: 'nearest'});
      option.click();
      await wait(currentColumn, 'the added list column');
    } else if (mode === 'category') {
      const column = await control('More actions for Category');
      column.scrollIntoView({block: 'nearest', inline: 'center'});
      column.click();
      (await control('Edit field')).click();
      await wait(() => match('h1,h2,h3,h4,[role="heading"]', 'Edit field'), 'the Category options panel');
      const option = () => Array.from(document.querySelectorAll<HTMLInputElement>('input'))
        .filter(input => visible(input) && /^Option \d+$/.test(norm(input.getAttribute('aria-label') ?? input.labels?.[0]?.textContent) ?? '') && input.value === name);
      const [input] = await wait(() => option().length === 1 ? option() : undefined, 'the reviewed Category option');
      let row = input.parentElement;
      let removeButton: HTMLButtonElement | undefined;
      while (row && !removeButton) {
        const controls = Array.from(row.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove option"]'));
        if (controls.length > 1) break;
        removeButton = controls[0];
        row = row.parentElement;
      }
      if (!removeButton) throw new Error('Jira did not identify a unique remove action for the Category option.');
      removeButton.click();
      const dialog = await wait(() => Array.from(document.querySelectorAll('[role="dialog"],[aria-modal="true"]'))
        .find(item => visible(item) && /permanently delete this option/i.test(item.textContent ?? '')), 'the Category confirmation dialog');
      const confirm = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(button => norm(button.textContent) === 'Delete');
      if (!confirm || confirm.disabled) throw new Error('Jira did not provide an enabled Category delete action.');
      confirm.click();
      await wait(() => !option().length, 'the Category option removal');
    } else if (mode === 'detach') {
      await wait(() => match('h1,h2,[role="heading"]', issueTypeName), 'the requested work type heading');
      await control('Assignee - Open field configuration');
      const marker = () => match('button,[role="button"]', name + ' - Open field configuration');
      if (!marker()) return {ok: true};
      const menu = await control('More actions for ' + name);
      menu.scrollIntoView({block: 'center'});
      menu.click();
      (await control('Remove ' + name + ' from the current section')).click();
      await wait(() => !marker(), 'the field leaving the work type layout');
      await saveLayout();
    } else if (mode === 'rename' && newName) {
      await wait(() => match('h1,h2,h3,[role="heading"]', 'Fields'), 'the project Fields heading');
      (await control('Actions for field ' + name)).click();
      (await control('Edit field')).click();
      const input = await wait(() => inField('Name'), 'the field Name input');
      if (input.value !== name) throw new Error('The edit form opened for a different Jira field.');
      fill(input, newName);
      (await control('Save changes')).click();
      await control('Actions for field ' + newName);
    } else if (mode === 'create') {
      await wait(() => match('h1,h2,h3,[role="heading"]', 'Fields'), 'the project Fields heading');
      (await control('Add field')).click();
      (await control('Create a new field')).click();
      const input = await wait(() => inField('Name'), 'the field Name input');
      fill(input, name);
      const combo = await wait(() => inField('Field type') ??
        document.querySelector<HTMLInputElement>('[role="combobox"][aria-label="Field type"]'), 'the field type selector');
      const point = combo.getBoundingClientRect();
      move(combo, 'mousedown', point.x + 2, point.y + 2);
      combo.click();
      fill(combo, fieldType);
      const option = await wait(() => match('[role="option"]', fieldType) ?? match('[id*="-option-"]', fieldType), 'the “' + fieldType + '” field type');
      option.click();
      const save = await wait(() => {
        const button = match('button,[role="button"]', 'Create field');
        return button && button.getAttribute('aria-disabled') !== 'true' && !(button as HTMLButtonElement).disabled && button;
      }, 'an enabled Create field button');
      save.click();
      await wait(() => match('button,[role="button"]', 'Actions for field ' + name), 'the created field');
    } else {
      await wait(() => match('h1,h2,[role="heading"]', issueTypeName), 'the requested work type heading');
      const marker = () => match('button,[role="button"]', name + ' - Open field configuration');
      if (marker() && !positionAfter) return {ok: true};
      const handles = '[data-rfd-drag-handle-draggable-id],[data-rbd-drag-handle-draggable-id],[draggable="true"]';
      const rows = '[data-rfd-draggable-id],[data-rbd-draggable-id]';
      const fieldName = () => Array.from(document.querySelectorAll<HTMLElement>('span,div')).find(node =>
        node.childElementCount === 0 && norm(node.textContent) === name && visible(node) && node.closest(handles + "," + rows));
      const item = await wait(fieldName, 'the existing draggable field “' + name + '”');
      const droppable = '[data-rfd-droppable-id],[data-rbd-droppable-id]';
      const anchorName = positionAfter ?? 'Assignee';
      const anchor = () => match('button,[role="button"]', anchorName + ' - Open field configuration');
      const inPosition = () => {
        const field = marker();
        if (!field || !positionAfter) return Boolean(field);
        const fieldRow = field.closest(rows);
        const anchorRow = anchor()?.closest(rows);
        const section = anchorRow?.closest(droppable);
        if (!section || !fieldRow || !anchorRow || fieldRow.closest(droppable) !== section) return false;
        const sequence = [...section.querySelectorAll(rows)].filter(row => row.closest(droppable) === section);
        return sequence.indexOf(fieldRow) === sequence.indexOf(anchorRow) + 1;
      };
      if (inPosition()) return {ok: true};
      const existingField = await wait(anchor, 'the “' + anchorName + '” field in the work type layout');
      const destination = existingField.closest<HTMLElement>(rows) ?? existingField.closest<HTMLElement>(droppable);
      if (!destination) throw new Error('Jira did not identify the work type’s field layout.');
      destination.scrollIntoView({block: 'center'});
      item.scrollIntoView({block: 'nearest'});
      const source = item.closest<HTMLElement>(handles) ??
        item.closest<HTMLElement>(rows)?.querySelector<HTMLElement>(handles) ?? item;
      const from = item.getBoundingClientRect();
      const to = destination.getBoundingClientRect();
      const startX = from.x + from.width / 2, startY = from.y + from.height / 2;
      const endX = to.x + to.width / 2, endY = to.y + to.height * (positionAfter ? 0.85 : 0.5);
      const nativeSource = item.closest<HTMLElement>('[draggable="true"]');
      if (nativeSource) {
        // Jira's migration layer exposes legacy drag-handle attributes while using HTML drag events.
        const dataTransfer = new DataTransfer();
        const drag = (target: Element, type: string, clientX: number, clientY: number, relatedTarget?: Element) => {
          assertPage();
          target.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, composed: true,
            view: window, clientX, clientY, dataTransfer, relatedTarget}));
        };
        drag(nativeSource, 'dragstart', startX, startY);
        await pause();
        let previous: Element | undefined;
        for (let step = 1; step <= 12; step++) {
          const x = startX + (endX - startX) * step / 12, y = startY + (endY - startY) * step / 12;
          const target = document.elementFromPoint(x, y);
          if (!target) continue;
          if (previous !== target) {
            drag(target, 'dragenter', x, y, previous);
            if (previous) drag(previous, 'dragleave', x, y, target);
            previous = target;
          }
          drag(target, 'dragover', x, y);
          await pause(45);
        }
        if (previous) drag(previous, 'drop', endX, endY);
        drag(nativeSource, 'dragend', endX, endY);
      } else {
        move(item, 'mousedown', startX, startY);
        await pause();
        for (let step = 1; step <= 12; step++) {
          assertPage();
          const x = startX + (endX - startX) * step / 12, y = startY + (endY - startY) * step / 12;
          move(document.elementFromPoint(x, y) ?? window, 'mousemove', x, y);
          await pause(45);
        }
        move(document.elementFromPoint(endX, endY) ?? window, 'mouseup', endX, endY);
      }
      await pause(500);
      if (!inPosition() && !positionAfter) {
        source.focus();
        const key = (value: string, code: string, keyCode: number) => {
          assertPage();
          const event = new KeyboardEvent('keydown', {key:value, code, keyCode, bubbles:true, cancelable:true, composed:true, view:window});
          (document.activeElement ?? source).dispatchEvent(event);
        };
        key(' ', 'Space', 32);
        await pause(180);
        key('ArrowLeft', 'ArrowLeft', 37);
        await pause(180);
        key(' ', 'Space', 32);
      }
      await wait(inPosition, positionAfter ? 'the field after “' + positionAfter + '”' : 'the field in the work type layout');
      await saveLayout();
    }
    return {ok: true};
  } catch (error) {
    return {ok: false, error: error instanceof Error ? error.message : String(error)};
  }
}
