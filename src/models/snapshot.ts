import { z } from 'zod';

/**
 * A space snapshot is page metadata and labels for one space, with no page
 * bodies. The Lifecycler web app, Power App and Forge app read this format;
 * its reference definition is `packages/core/src/schema.ts` in that project.
 */
export const SNAPSHOT_FORMAT = 'lifecycler-snapshot-v1';
export const LABEL_PLAN_FORMAT = 'lifecycler-label-plan-v1';

const contentId = z.string().regex(/^\d{1,30}$/);
const timestamp = z.iso.datetime({ offset: true });
const label = z.string().min(1).max(255);
const site = z.strictObject({ origin: z.url(), context: z.string().max(1000), deployment: z.enum(['cloud', 'data-center']) });

export const snapshotRequestSchema = z.strictObject({
  space: z.string().trim().regex(/^[\w~-]{1,100}$/, 'Enter a space key such as DOCS.'),
  /** Content property keys to copy onto each page. Each key costs one request per page. */
  propertyKeys: z.array(z.string().regex(/^[\w.:-]{1,255}$/)).max(5).default([]),
  pageLimit: z.number().int().min(1).max(20_000).default(5000),
  /** Text of a workflow app's document report (CSV). Its state and expiry are merged onto pages by title. */
  workflowCsv: z.string().max(8_000_000).optional(),
  /** Read the state Comala Document Management left on each page, and count the expiry from its approval date. */
  leftState: z.strictObject({ expiresAfterYears: z.number().min(0).max(20) }).optional(),
});

const page = z.strictObject({
  id: contentId,
  title: z.string().max(255),
  parentId: contentId.optional(),
  parentType: z.string().max(40).optional(),
  version: z.number().int().positive(),
  createdAt: timestamp.optional(),
  modifiedAt: timestamp.optional(),
  authorId: z.string().max(255).optional(),
  ownerId: z.string().max(255).optional(),
  modifiedBy: z.string().max(255).optional(),
  url: z.url().optional(),
  labels: z.array(label).max(1000),
  properties: z.record(z.string(), z.unknown()).optional(),
  /** The pages and folders above this one, outermost first, and their titles. */
  ancestorIds: z.array(contentId).max(200).optional(),
  path: z.array(z.string().max(255)).max(200).optional(),
  workflow: z.strictObject({ state: z.string().min(1).max(120), expiresAt: timestamp.optional() }).optional(),
});

export const snapshotSchema = z.strictObject({
  format: z.literal(SNAPSHOT_FORMAT),
  generatedAt: timestamp,
  site,
  pulledBy: z.strictObject({ id: z.string().max(255), name: z.string().max(255) }),
  space: z.strictObject({ id: z.string().max(40).optional(), key: z.string().max(255), name: z.string().max(255).optional() }),
  complete: z.boolean(),
  pages: z.array(page).max(20_000),
  containers: z.array(z.strictObject({ id: contentId, title: z.string().max(255), type: z.string().max(40), parentId: contentId.optional() })).max(5000),
  issues: z.array(z.strictObject({ pageId: contentId.optional(), message: z.string().max(1000) })).max(5000),
  /** Every label with how many pages carry it and which other labels look like the same word. */
  labels: z.array(z.strictObject({ name: label, pages: z.number().int().min(0), similar: z.array(label).max(50) })).max(5000).optional(),
  workflowReport: z.strictObject({ rows: z.number().int().min(0), matched: z.number().int().min(0) }).optional(),
});

export const labelPlanSchema = z.object({
  format: z.literal(LABEL_PLAN_FORMAT),
  createdAt: timestamp,
  basedOn: timestamp,
  site: z.object({ origin: z.url(), context: z.string().max(1000), deployment: z.enum(['cloud', 'data-center']) }),
  spaceKey: z.string().max(255),
  note: z.string().max(500).optional(),
  pages: z.array(z.object({
    pageId: contentId,
    title: z.string().max(255),
    expectedLabels: z.array(label).max(1000),
    add: z.array(label.regex(/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/, 'Labels to add use lowercase letters, digits, hyphens and underscores.')).max(100),
    remove: z.array(label.regex(/^\S+$/)).max(100),
  })).min(1).max(5000),
});

export const applyLabelPlanSchema = z.strictObject({ planId: z.uuid(), pageIds: z.array(contentId).min(1).max(5000) });

export type SnapshotRequest = z.input<typeof snapshotRequestSchema>;
export type Snapshot = z.output<typeof snapshotSchema>;
export type SnapshotPage = Snapshot['pages'][number];
export type LabelPlan = z.output<typeof labelPlanSchema>;

export type PlanPreviewRow = {
  pageId: string;
  title: string;
  add: string[];
  remove: string[];
  /** ready: labels match the snapshot. changed: they differ, so the page is held back. done: nothing left to change. */
  status: 'ready' | 'changed' | 'done' | 'unavailable';
  message?: string;
};
export type PlanPreview = { id: string; spaceKey: string; basedOn: string; note?: string; rows: PlanPreviewRow[] };
export type PlanResult = { pageId: string; title: string; status: 'updated' | 'skipped' | 'failed'; message: string; added: string[]; removed: string[] };
export type PlanResults = { results: PlanResult[]; cancelled: boolean };

export const snapshotActivityKey = (documentId: string) => 'toolkit-snapshot-status-' + documentId;
export const SNAPSHOT_SCHEDULE_KEY = 'toolkit-snapshot-schedule';
/** One entry per site and space: when it was last pulled and how often it should be. */
export type SnapshotSchedule = Record<string, { space: string; origin: string; pulledAt: string; pages: number; everyDays?: number }>;
export const scheduleId = (origin: string, space: string) => origin + '|' + space.toUpperCase();

export function dueSchedules(schedule: SnapshotSchedule, now = Date.now()) {
  return Object.values(schedule).filter(item => item.everyDays && now - Date.parse(item.pulledAt) >= item.everyDays * 86_400_000);
}
