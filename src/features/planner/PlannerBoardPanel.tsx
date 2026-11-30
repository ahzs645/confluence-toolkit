import { useMemo, useState } from 'react';
import type { Binding } from '../../models/messages';
import { plannerBoardRules, plannerBoardTargets, type PlannerBoardRules } from '../../services/PlannerBoardRules';
import { applyPlannerBoard, boardRowReady, previewPlannerBoard, type BoardPreview } from '../../services/PlannerBoardTransform';
import type { PlannerFile } from '../../services/PlannerTransfer';

const sampleRules = {
  rules: [
    { match: { bucket: 'Blocked' }, status: 'Blocked', category: null },
    { match: { label: 'Implementation' }, category: 'Implementation' },
    { match: { bucket: 'Templates' }, review: 'Review whether to retire this sample card.' },
  ],
};

function parseRules(text: string): { rules?: PlannerBoardRules; error?: string } {
  try {
    const parsed = plannerBoardRules.safeParse(JSON.parse(text));
    if (parsed.success) return { rules: parsed.data };
    const issue = parsed.error.issues[0];
    return { error: [issue.path.join('.'), issue.message].filter(Boolean).join(' · ') };
  } catch {
    return { error: 'Enter valid JSON.' };
  }
}

function downloadJson(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Props = {
  plan: PlannerFile; template?: number; binding?: Binding; project: string;
  busy: boolean; setBusy: (busy: boolean) => void; text: string; setText: (text: string) => void;
};

export function PlannerBoardPanel({ plan, template, binding, project, busy, setBusy, text, setText }: Props) {
  const [saved, setSaved] = useState<BoardPreview>();
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [logs, setLogs] = useState<Awaited<ReturnType<typeof applyPlannerBoard>>>([]);
  const [message, setMessage] = useState('');
  const parsed = useMemo(() => text.trim() ? parseRules(text) : {}, [text]);
  const targets = useMemo(() => parsed.rules ? plannerBoardTargets(plan, parsed.rules, template) : [], [plan, parsed.rules, template]);
  const preview = saved?.project === project ? saved : undefined;
  const eligible = preview?.rows.filter(boardRowReady) || [];
  const readJira = binding?.site.deployment === 'cloud' && plan.plan.id && /^[A-Z][A-Z0-9_]*$/.test(project);

  function editRules(value: string) {
    setText(value);
    setSaved(undefined);
    setSelection(new Set());
    setLogs([]);
    setMessage('');
  }

  async function loadRules(file?: File) {
    if (!file || busy) return;
    setBusy(true);
    try {
      editRules(await file.text());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function previewJira() {
    if (!binding || !plan.plan.id || !readJira || !targets.length || busy) return;
    setBusy(true);
    setSaved(undefined);
    setSelection(new Set());
    setLogs([]);
    setMessage('Reading Jira project and matching Planner source IDs…');
    try {
      setSaved(await previewPlannerBoard(binding, project, plan.plan.id, targets, setMessage));
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!preview || !selection.size || busy) return;
    setBusy(true);
    try {
      const report = await applyPlannerBoard(preview, selection, setMessage);
      setLogs(report);
      const verified = report.filter(row => row.result === 'Verified').length;
      setMessage(`Verified ${verified} of ${report.length} selected Jira changes. Refresh the preview before applying again.`);
      setSelection(new Set());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return <details className="card">
    <summary>Transform an existing Jira board</summary>
    <div className="details-body stack">
      <p>Match imported work by its Planner source ID. Preview status, category and label changes, then select the Jira issues to update.</p>
      <label>Board rules file<input type="file" accept=".json,application/json" disabled={busy} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        void loadRules(file);
      }} /></label>
      <label>Board rules JSON<textarea rows={9} value={text} disabled={busy} onChange={event => editRules(event.target.value)} /></label>
      <button type="button" disabled={busy} onClick={() => editRules(JSON.stringify(sampleRules, null, 2))}>Load example rules</button>
      <p>Rules match exact Planner bucket, label or card title. A later rule can override an earlier one. A review note sets the card aside for manual review. A null category clears a Jira category that still matches the old bucket.</p>
      {parsed.error && <p role="alert" className="error">{parsed.error}</p>}
      {parsed.rules && <>
        <p>{targets.length} matched Planner {targets.length === 1 ? 'row' : 'rows'}.</p>
        {targets.length > 0 && <details>
          <summary>Preview rule matches in Planner</summary>
          <ul>{targets.map(target => <li key={target.row.id}>
            <strong>{target.row.title}</strong>{target.bucket && <> · {target.bucket}</>}
            {target.review.length ? <> · Review: {target.review.join('. ')}</> : <>
              {target.status && <> · Status → {target.status}</>}
              {target.category !== undefined && <> · Category → {target.category ?? 'Clear old bucket'}</>}
              {target.addLabels.length > 0 && <> · Add {target.addLabels.join(', ')}</>}
              {target.removeLabels.length > 0 && <> · Remove {target.removeLabels.join(', ')}</>}
            </>}
          </li>)}</ul>
        </details>}
        {!readJira && <p>Connect Jira Cloud, enter a project key and use a Planner export with a plan ID to compare with Jira.</p>}
        <button type="button" disabled={busy || !readJira || !targets.length} onClick={() => void previewJira()}>Preview Jira changes</button>
      </>}
      {preview && <>
        <p>{eligible.length} ready to apply · {preview.rows.filter(row => row.review.length || row.note).length} to review · {preview.rows.length} matched Planner rows</p>
        <label className="checkbox"><input type="checkbox" checked={eligible.length > 0 && selection.size === eligible.length} disabled={busy || !eligible.length || logs.length > 0}
          onChange={event => setSelection(new Set(event.target.checked ? eligible.map(row => row.key!) : []))} />Select all ready changes</label>
        <ul className="stack">{preview.rows.map((row, index) => <li key={index}>
          {boardRowReady(row) && <label className="checkbox"><input type="checkbox" disabled={busy || logs.length > 0} checked={selection.has(row.key!)}
            onChange={event => {
              const next = new Set(selection);
              if (event.target.checked) next.add(row.key!);
              else next.delete(row.key!);
              setSelection(next);
            }} />Select {row.key}</label>}
          <strong>{row.key && <a href={preview.target.site.origin + preview.target.site.context + '/browse/' + row.key} target="_blank" rel="noreferrer">{row.key}</a>} {row.title}</strong>{row.child && ' · Subtask'}
          {row.changes && <ul>
            {row.changes.status && <li>Status · {row.before?.status} → {row.changes.status}</li>}
            {row.changes.category !== undefined && <li>Category · {row.before?.category?.value ?? 'None'} → {row.changes.category ?? 'None'}{row.newCategory && ' (create category)'}</li>}
            {row.changes.labels && <li>Labels · {row.before?.labels.join(', ') || 'None'} → {row.changes.labels.join(', ') || 'None'}</li>}
          </ul>}
          {row.review.map(note => <p key={note}>Review · {note}</p>)}
          {row.note && <p>{row.note}</p>}
          {!row.note && !row.review.length && !Object.keys(row.changes || {}).length && <p>Already matches the rules.</p>}
        </li>)}</ul>
        <button type="button" className="primary" onClick={() => void apply()} disabled={busy || !selection.size || logs.length > 0}>
          Apply {selection.size} selected Jira changes
        </button>
        <button type="button" disabled={busy} onClick={() => downloadJson(project + '-board-preview.json', { project, rows: preview.rows, logs })}>Download board report JSON</button>
      </>}
      {message && <p role="status">{message}</p>}
      {!!logs.length && <ul>{logs.map(log => <li key={log.key}>{log.key} · {log.result}</li>)}</ul>}
    </div>
  </details>;
}
