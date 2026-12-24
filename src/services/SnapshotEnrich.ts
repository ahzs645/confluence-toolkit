import type { Snapshot } from '../models/snapshot';

/**
 * Adds what a reader without code needs (a Power Automate flow, a Power App):
 * each page's ancestors and path, the state and expiry from a workflow report,
 * and every label with its page count and look-alikes.
 *
 * The CSV reader and the look-alike rule mirror `packages/core/src/report.ts`
 * and `labels.ts` in Lifecycler, so both sides agree on the result.
 */
type Base = Omit<Snapshot, 'labels' | 'workflowReport'>;
export type WorkflowEntry = { pageId?: string; title: string; state: string; expiresAt?: string };

/** Splits CSV text into rows, honouring quoted cells, doubled quotes and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/^﻿/, '');
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      row.push(cell); cell = '';
      if (row.some(value => value.trim())) rows.push(row);
      row = [];
    } else cell += char;
  }
  row.push(cell);
  if (row.some(value => value.trim())) rows.push(row);
  return rows;
}

function toIso(value: string | undefined) {
  const text = value?.trim();
  if (!text || /^[-–—]$/.test(text)) return undefined;
  const time = Date.parse(text);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** Ends in a time zone: Z, GMT, UTC or an offset. */
const ZONED = /(?:\dz|gmt|utc|[+-]\d{2}:?\d{2})$/i;

/**
 * An expiry matters as a calendar day. Text without a time zone ("Nov 24, 2029, 11:24:27 PM")
 * would be read in the reader's own zone and could land on the next day in UTC, so its
 * date and time are kept as written.
 */
function expiryIso(value: string | undefined) {
  const text = value?.trim();
  const iso = toIso(text);
  if (!text || !iso || ZONED.test(text) || /^\d{4}-\d{2}-\d{2}$/.test(text)) return iso;
  const local = new Date(iso);
  return new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds())).toISOString();
}

/** Reads a workflow app's document report. Columns are found by heading: a title, a state, and an expiry when present. */
export function parseWorkflowReport(csv: string): WorkflowEntry[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) throw new Error('The workflow report is empty.');
  const names = header.map(name => name.trim().toLowerCase().replace(/[\s_-]+/g, ' '));
  // Headings differ between the report on screen ("Title", "State") and the fields the vendor lists for the file
  // ("content title", "workflow state"), so an exact name is tried first, in this order, and a looser one after.
  const column = (exact: string[], starts: string[] = []) => {
    for (const name of exact) if (names.includes(name)) return names.indexOf(name);
    return names.findIndex(name => starts.some(start => name.startsWith(start)));
  };
  const title = column(['title', 'content title', 'page title', 'document title', 'page', 'content'], ['title']);
  const state = column(['state', 'workflow state', 'current state', 'status', 'workflow status'], ['state', 'status']);
  const id = column(['content id', 'page id', 'contentid', 'pageid', 'document id']);
  if (title < 0 || state < 0) {
    throw new Error(`The workflow report needs a title column and a state column. Found: ${header.join(', ')}.`);
  }
  const expires = column([], ['expiration', 'expiry', 'expires']);
  const entries: WorkflowEntry[] = [];
  for (const row of rows) {
    const entry: WorkflowEntry = { title: row[title]?.trim() ?? '', state: (row[state]?.trim() ?? '').slice(0, 120) };
    if (!entry.title || !entry.state) continue;
    // Only a plain number: a spreadsheet can turn a long id into "2.2E+08", and then the title is the better key.
    if (/^\d+$/.test(row[id]?.trim() ?? '')) entry.pageId = row[id]!.trim();
    entry.expiresAt = expiryIso(row[expires]);
    entries.push(entry);
  }
  return entries;
}

/**
 * Finds a page's row in the report: by page id when the report has ids, otherwise by title.
 * A row with an id is never matched by title, so a new page that reuses a title does not take an old page's state.
 */
export function reportLookup(report: WorkflowEntry[]) {
  const key = (title: string) => title.trim().toLowerCase();
  const byId = new Map(report.filter(entry => entry.pageId).map(entry => [entry.pageId!, entry]));
  const byTitle = new Map(report.filter(entry => !entry.pageId).map(entry => [key(entry.title), entry]));
  return (page: { id: string; title: string }) => byId.get(page.id) ?? byTitle.get(key(page.title));
}

/** The page properties Comala Document Management writes its state to, the present one first. */
export const LEFT_STATE_KEYS = ['cdm-status', 'cw-status'];

/**
 * Reads the state Comala wrote onto a page itself. It stays there when nobody can open Comala any more.
 * The expiry is not in the property: it is counted from the approval, and only for a page in a final state.
 * `kept` is the property without its icon, as the evidence for the date.
 */
export function readLeftState(value: unknown, expiresAfterYears: number) {
  if (!value || typeof value !== 'object') return undefined;
  const { title, state } = value as { title?: unknown; state?: Record<string, unknown> };
  const kept = { title, state };
  const name = typeof state?.name === 'string' ? state.name.trim().slice(0, 120) : '';
  if (!name || /^no workflow/i.test(String(title ?? ''))) return { kept };
  const approvedAt = state!.final === true ? toIso(String(state!.approvedDate ?? state!.transitionDate ?? '')) : undefined;
  let expiresAt: string | undefined;
  if (approvedAt && expiresAfterYears > 0) {
    const date = new Date(approvedAt);
    date.setUTCMonth(date.getUTCMonth() + Math.round(expiresAfterYears * 12));
    expiresAt = date.toISOString();
  }
  return { kept, approvedAt, workflow: { state: name, expiresAt } };
}

/** The approval time most pages share, to the minute, when it is three or more: one person changing many pages at once, not reviews. */
export function sharedApproval(pages: Snapshot['pages']) {
  const counts = new Map<string, number>();
  for (const page of pages) for (const key of LEFT_STATE_KEYS) {
    const minute = readLeftState(page.properties?.[key], 0)?.approvedAt?.slice(0, 16);
    if (minute) counts.set(minute, (counts.get(minute) ?? 0) + 1);
  }
  const [at, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  return count >= 3 ? { at: at + ':00.000Z', count } : undefined;
}

function fold(label: string) {
  return label.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(?<=[a-z]{3})s$/, '');
}

function withinOneEdit(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.length === long.length ? short.slice(i + 1) === long.slice(i + 1) : short.slice(i) === long.slice(i + 1);
}

/** True when two labels are likely the same word typed differently. */
export function looksAlike(a: string, b: string) {
  if (a === b) return false;
  const [x, y] = [fold(a), fold(b)];
  if (!x || !y) return false;
  if (x === y) return true;
  // Short labels and labels that differ only in digits (ed-1, ed-2) are usually distinct on purpose.
  if (Math.min(x.length, y.length) < 6 || (x.replace(/\d/g, '') === y.replace(/\d/g, '') && /\d/.test(x + y))) return false;
  return withinOneEdit(x, y);
}

export function enrichSnapshot(snapshot: Base, report: WorkflowEntry[]): Omit<Snapshot, 'format'> & { format: Snapshot['format'] } {
  const parents = new Map<string, { title: string; parentId?: string }>();
  for (const container of snapshot.containers) parents.set(container.id, container);
  for (const page of snapshot.pages) parents.set(page.id, page);
  const find = reportLookup(report);
  let matched = 0;
  let left = 0;

  const pages = snapshot.pages.map(page => {
    const ancestorIds: string[] = [];
    const path: string[] = [];
    const seen = new Set([page.id]);
    for (let next = page.parentId; next && !seen.has(next) && ancestorIds.length < 200; next = parents.get(next)?.parentId) {
      seen.add(next);
      const parent = parents.get(next);
      ancestorIds.unshift(next);
      if (!parent) break;
      path.unshift(parent.title);
    }
    const fromReport = find(page);
    if (fromReport) matched++;
    // A row in the report is what the workflow app itself said, so it wins over what was left on the page.
    const entry = fromReport ?? page.workflow;
    if (!fromReport && entry) left++;
    return { ...page, ancestorIds, path, workflow: entry ? { state: entry.state, expiresAt: entry.expiresAt } : undefined };
  });

  const counts = new Map<string, number>();
  for (const page of pages) for (const label of page.labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const names = [...counts.keys()].sort();
  // Comparing every pair is fine for the few hundred labels a space has; past that, look-alikes are skipped.
  const compare = names.length <= 3000;
  return {
    ...snapshot, pages,
    labels: names.slice(0, 5000).map(name => ({ name, pages: counts.get(name)!,
      similar: compare ? names.filter(other => looksAlike(name, other)).slice(0, 50) : [] })),
    workflowReport: report.length ? { rows: report.length, matched } : left ? { rows: left, matched: left } : undefined,
  };
}
