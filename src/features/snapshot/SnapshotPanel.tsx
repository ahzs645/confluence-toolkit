import { useEffect, useState, type FormEvent } from 'react';
import type { Binding } from '../../models/messages';
import {
  labelPlanSchema, scheduleId, snapshotActivityKey, SNAPSHOT_SCHEDULE_KEY,
  type LabelPlan, type PlanPreview, type PlanResults, type Snapshot, type SnapshotSchedule,
} from '../../models/snapshot';
import { request, runTool } from '../../services/ExtensionCommunicationService';
import { readLeftState, sharedApproval } from '../../services/SnapshotEnrich';
import { snapshotCsv, snapshotFileName } from '../../services/SnapshotService';
import type { Collection, Space } from '../workspace/types';

const RECORD_KEY = 'lifecycler';

function save(name: string, type: string, parts: string[]) {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const daysAgo = (iso: string) => {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
};
const statusText = { ready: 'Ready', changed: 'Held back', done: 'Already done', unavailable: 'Unavailable' } as const;

export function SnapshotPanel({ binding, visible }: { binding: Binding; visible: boolean }) {
  const documentId = binding.documentId;
  const [space, setSpace] = useState('');
  const [spaces, setSpaces] = useState<Collection<Space>>();
  const [spaceMessage, setSpaceMessage] = useState('');
  const [records, setRecords] = useState(false);
  const [extraKeys, setExtraKeys] = useState('');
  const [workflowCsv, setWorkflowCsv] = useState<string>();
  const [leftState, setLeftState] = useState(false);
  /** What the snapshot on screen was made with. */
  const [used, setUsed] = useState({ leftUsed: false, csvUsed: false });
  const [years, setYears] = useState('3');
  const [running, setRunning] = useState<'snapshot' | 'preview' | 'apply'>();
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [schedule, setSchedule] = useState<SnapshotSchedule>({});
  const [plan, setPlan] = useState<LabelPlan>();
  const [planError, setPlanError] = useState('');
  const [preview, setPreview] = useState<PlanPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [results, setResults] = useState<PlanResults>();

  useEffect(() => {
    const key = snapshotActivityKey(documentId);
    void chrome.storage.local.get(SNAPSHOT_SCHEDULE_KEY).then(stored => setSchedule((stored[SNAPSHOT_SCHEDULE_KEY] ?? {}) as SnapshotSchedule));
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && changes[key]) setProgress(String(changes[key].newValue ?? ''));
      if (area === 'local' && changes[SNAPSHOT_SCHEDULE_KEY]) setSchedule((changes[SNAPSHOT_SCHEDULE_KEY].newValue ?? {}) as SnapshotSchedule);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, [documentId]);

  async function loadSpaces() {
    setSpaceMessage('Loading spaces…');
    try {
      const next = await runTool<Collection<Space>>('list_spaces', { limit: 50, cursor: spaces?.nextCursor, start: spaces?.nextStart });
      setSpaces({ ...next, results: [...spaces?.results ?? [], ...next.results] });
      setSpaceMessage('');
    } catch (error) { setSpaceMessage(message(error, 'Could not load spaces.')); }
  }

  async function pull(event: FormEvent) {
    event.preventDefault();
    setRunning('snapshot');
    setError('');
    setSnapshot(undefined);
    setUsed({ leftUsed: leftState, csvUsed: !!workflowCsv });
    setProgress('Starting…');
    try {
      const propertyKeys = [...new Set([...(records ? [RECORD_KEY] : []), ...extraKeys.split(',').map(key => key.trim()).filter(Boolean)])];
      setSnapshot(await request<Snapshot>({ type: 'snapshot', documentId, request: { space, propertyKeys, workflowCsv,
        leftState: leftState ? { expiresAfterYears: Math.min(20, Math.max(0, Number(years) || 0)) } : undefined } }));
    } catch (error) { setError(message(error, 'The snapshot failed.')); }
    finally { setRunning(undefined); }
  }

  const entry = schedule[scheduleId(binding.site.origin, space.trim())];
  function remind(days: string) {
    const id = scheduleId(binding.site.origin, space.trim());
    if (!schedule[id]) return;
    const everyDays = Number(days) > 0 ? Math.min(365, Math.round(Number(days))) : undefined;
    void chrome.storage.local.set({ [SNAPSHOT_SCHEDULE_KEY]: { ...schedule, [id]: { ...schedule[id], everyDays } } });
  }

  async function choosePlan(file: File | undefined) {
    setPlan(undefined); setPreview(undefined); setResults(undefined); setPlanError(''); setSelected([]);
    if (!file) return;
    try {
      if (file.size > 8_000_000) throw new Error('The plan file is larger than 8 MB.');
      const parsed = labelPlanSchema.safeParse(JSON.parse(await file.text()));
      if (!parsed.success) throw new Error('This file is not a label plan. ' + parsed.error.issues.slice(0, 2).map(issue => issue.message).join(' '));
      setPlan(parsed.data);
    } catch (error) { setPlanError(message(error, 'The file could not be read.')); }
  }

  async function previewPlan() {
    if (!plan) return;
    setRunning('preview'); setPlanError(''); setResults(undefined); setProgress('Checking pages…');
    try {
      const next = await request<PlanPreview>({ type: 'labelplan:preview', documentId, plan });
      setPreview(next);
      setSelected(next.rows.filter(row => row.status === 'ready').map(row => row.pageId));
    } catch (error) { setPlanError(message(error, 'The preview failed.')); }
    finally { setRunning(undefined); }
  }

  async function applyPlan() {
    if (!preview || !selected.length) return;
    setRunning('apply'); setPlanError(''); setProgress('Changing labels…');
    try {
      setResults(await request<PlanResults>({ type: 'labelplan:apply', documentId, input: { planId: preview.id, pageIds: selected } }));
      setPreview(undefined);
      setSelected([]);
    } catch (error) { setPlanError(message(error, 'The plan could not be applied.')); }
    finally { setRunning(undefined); }
  }

  const stop = <button type="button" onClick={() => void request({ type: 'snapshot:cancel', documentId }).catch(() => {})}>Stop</button>;
  const { leftUsed, csvUsed } = used;
  const leftPages = snapshot && leftUsed ? snapshot.pages.flatMap(page => { const value = page.properties?.['cdm-status'] ?? page.properties?.['cw-status']; const left = readLeftState(value, 0); return left?.workflow ? [left] : []; }) : undefined;
  const leftCount = leftPages?.length;
  const leftDates = leftPages?.filter(left => left.approvedAt).length;
  const shared = snapshot && leftUsed ? sharedApproval(snapshot.pages) : undefined;
  const labelCount = snapshot ? new Set(snapshot.pages.flatMap(page => page.labels)).size : 0;
  const updated = results?.results.filter(item => item.status === 'updated').length ?? 0;
  const changes = (add: string[], remove: string[]) => <>
    {add.map(label => <ins key={'+' + label}>+{label} </ins>)}{remove.map(label => <del key={'-' + label}>−{label} </del>)}
  </>;

  if (!visible && !snapshot && !preview && !results && !running) return null;

  return <div className="audit-layout" hidden={!visible}>
    <section className="card audit-card" aria-label="Space snapshot">
      <div className="section-header"><div><h2>Space snapshot</h2>
        <p>Read every page's title, version, parent, dates and labels in one space into a file. Page content is not read.</p></div></div>
      <form className="stack" onSubmit={pull}>
        <fieldset className="stack script-fields" disabled={!!running}>
          <label>Space key<input value={space} list="snapshot-spaces" required pattern="[\w~\-]{1,100}" placeholder="DOCS"
            onChange={event => setSpace(event.target.value)} /></label>
          <datalist id="snapshot-spaces">{spaces?.results.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}</datalist>
          <div className="actions">
            {(!spaces || spaces.nextCursor || spaces.nextStart !== undefined) && <button type="button" onClick={() => void loadSpaces()}>
              {spaces ? 'Load more spaces' : 'Load spaces'}</button>}
            {spaceMessage && <p role="status">{spaceMessage}</p>}
          </div>
          <label className="checkbox"><input type="checkbox" checked={records} onChange={event => setRecords(event.target.checked)} />
            Include Lifecycler page records (one more request per page)</label>
          <details className="audit-advanced">
            <summary>Other content properties</summary>
            <div className="stack details-body">
              <label>Property keys<input value={extraKeys} placeholder="Comma-separated keys" onChange={event => setExtraKeys(event.target.value)} /></label>
              <p>Each key adds one request per page. Use <strong>Confluence tools → List page properties</strong> on one page to see which keys exist.</p>
            </div>
          </details>
          <label>Workflow report (CSV), optional<input type="file" accept=".csv,text/csv" aria-describedby="snapshot-report"
            onChange={event => {
              const file = event.target.files?.[0];
              setError('');
              if (!file) return setWorkflowCsv(undefined);
              if (file.size > 8_000_000) { event.target.value = ''; setWorkflowCsv(undefined); return setError('The workflow report is larger than 8 MB.'); }
              void file.text().then(setWorkflowCsv, () => setError('The workflow report could not be read.'));
            }} /></label>
          <p id="snapshot-report">The CSV export of your workflow app's document report. Each page's state and expiry are added to the snapshot by matching titles.</p>
          <label className="checkbox"><input type="checkbox" checked={leftState} aria-describedby="snapshot-left" onChange={event => setLeftState(event.target.checked)} />
            Read the state Comala left on each page (one or two more requests per page)</label>
          <p id="snapshot-left">Comala Document Management writes a page's state and approval date onto the page. This works without access to Comala, if it was not cleaned up. A row in a workflow report wins over it.</p>
          {leftState && <label>Years until an approved page expires<input type="number" min={0} max={20} step={0.5} value={years}
            onChange={event => setYears(event.target.value)} /></label>}
          <button type="submit" className="primary">Pull snapshot</button>
        </fieldset>
      </form>
      {running === 'snapshot' && <div className="actions"><p role="status">{progress || 'Reading the space…'}</p>{stop}</div>}
      {error && <pre className="markup error" role="alert">{error}</pre>}
      {entry && <div className="stack">
        <p>{entry.space} was last pulled {daysAgo(entry.pulledAt)} ({entry.pages} pages).</p>
        <label>Remind me to pull it again every<input type="number" min={0} max={365} value={entry.everyDays ?? ''} placeholder="Off"
          aria-describedby="snapshot-reminder" onChange={event => remind(event.target.value)} /></label>
        <p id="snapshot-reminder">Days. When it is due, the toolbar icon shows a count. Nothing is pulled until you choose Pull snapshot.</p>
      </div>}
    </section>

    {snapshot && <section className="card audit-card" aria-label="Snapshot result">
      <div className="section-header">
        <div><h2>{snapshot.space.name ?? snapshot.space.key}</h2><p>Pulled {new Date(snapshot.generatedAt).toLocaleString()}</p></div>
        <div className="actions">
          <button type="button" className="primary" onClick={() => save(snapshotFileName(snapshot, 'json'), 'application/json',
            [JSON.stringify(snapshot, null, 2)])}>Download snapshot</button>
          <button type="button" onClick={() => save(snapshotFileName(snapshot, 'csv'), 'text/csv;charset=utf-8',
            ['﻿', snapshotCsv(snapshot)])}>Download CSV</button>
        </div>
      </div>
      <div className="audit-stats" role="region" aria-label="Snapshot totals">
        <div><span>Pages</span><strong>{snapshot.pages.length}</strong></div>
        <div><span>Distinct labels</span><strong>{labelCount}</strong></div>
        <div><span>Pages without labels</span><strong>{snapshot.pages.filter(page => !page.labels.length).length}</strong></div>
        <div><span>Problems</span><strong className={snapshot.issues.length ? 'danger' : undefined}>{snapshot.issues.length}</strong></div>
      </div>
      {leftCount !== undefined && <p>Comala left a state on {leftCount} of {snapshot.pages.length} pages, with an approval date on {leftDates} of them.{leftCount ? '' : ' If Comala was removed, it may have cleaned up after itself.'}</p>}
      {shared && <p>{shared.count} pages were approved in the same minute, {new Date(shared.at).toLocaleString()}. That is one change made to many pages, so do not take the date as a review.</p>}
      {csvUsed && snapshot.workflowReport && <p>{snapshot.workflowReport.matched} of {snapshot.workflowReport.rows} workflow report rows matched a page.</p>}
      {!snapshot.complete && <p role="status">This snapshot is incomplete. Some pages or labels are missing; see the problems below.</p>}
      {snapshot.issues.length > 0 && <details>
        <summary>Problems ({snapshot.issues.length})</summary>
        <ul>{snapshot.issues.slice(0, 200).map((item, index) => <li key={index}>{item.pageId ? `Page ${item.pageId} · ` : ''}{item.message}</li>)}</ul>
      </details>}
      <p>Open the snapshot in the Lifecycler web app to see the register, findings and label clean-up.</p>
    </section>}

    <section className="card audit-card" aria-label="Label plan">
      <div className="section-header"><div><h2>Label plan</h2>
        <p>Apply label changes that were worked out from a snapshot. Each page is checked first and skipped if its labels have changed.</p></div></div>
      <div className="stack">
        <label>Plan file<input type="file" accept="application/json,.json" disabled={!!running}
          onChange={event => void choosePlan(event.target.files?.[0])} /></label>
        {plan && !preview && !results && <>
          <p>{plan.pages.length} {plan.pages.length === 1 ? 'page' : 'pages'} in {plan.spaceKey}, from the snapshot
            of {new Date(plan.basedOn).toLocaleDateString()}.{plan.note ? ' ' + plan.note : ''}</p>
          <div className="actions"><button type="button" className="primary" disabled={!!running} onClick={() => void previewPlan()}>Preview plan</button></div>
        </>}
        {(running === 'preview' || running === 'apply') && <div className="actions"><p role="status">{progress}</p>{stop}</div>}
        {planError && <pre className="markup error" role="alert">{planError}</pre>}
      </div>
      {preview && <div className="stack" role="region" aria-label="Plan preview">
        <h3>Plan preview</h3>
        <p>{preview.rows.filter(row => row.status === 'ready').length} of {preview.rows.length} pages can be changed. Nothing has been changed yet.</p>
        <div className="audit-table" tabIndex={0}>
          <table className="plan-table">
            <thead><tr><th scope="col">Apply</th><th scope="col">Page</th><th scope="col">Changes</th><th scope="col">Status</th></tr></thead>
            <tbody>{preview.rows.map(row => <tr key={row.pageId}>
              <td><input type="checkbox" aria-label={'Apply to ' + row.title} disabled={row.status !== 'ready' || !!running}
                checked={selected.includes(row.pageId)} onChange={event => setSelected(event.target.checked
                  ? [...selected, row.pageId] : selected.filter(id => id !== row.pageId))} /></td>
              <td>{row.title}</td>
              <td className="label-diff">{changes(row.add, row.remove)}</td>
              <td>{statusText[row.status]}{row.message ? ' · ' + row.message : ''}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <div className="actions">
          <button type="button" className="primary" disabled={!selected.length || !!running} onClick={() => void applyPlan()}>
            Apply to {selected.length} selected {selected.length === 1 ? 'page' : 'pages'}</button>
        </div>
      </div>}
      {results && <div className="stack" role="region" aria-label="Plan results">
        <h3>Plan results</h3>
        <p>{updated} {updated === 1 ? 'page' : 'pages'} changed{results.cancelled ? '. Stopped before the end.' : '.'}</p>
        <ul className="audit-findings">{results.results.filter(item => item.status !== 'updated').map(item => <li key={item.pageId}>
          <strong>{item.title}</strong><p>{item.status === 'skipped' ? 'Skipped' : 'Failed'} · {item.message}</p></li>)}</ul>
        <div className="actions"><button type="button" onClick={() => save(`lifecycler-label-plan-results-${new Date().toISOString().slice(0, 10)}.json`,
          'application/json', [JSON.stringify({ site: binding.site.origin, account: binding.identity.id, appliedAt: new Date().toISOString(), ...results }, null, 2)])}>
          Download results</button></div>
        <p>Pull a new snapshot to see the space as it is now.</p>
      </div>}
    </section>
  </div>;
}
