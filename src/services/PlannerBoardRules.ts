import { z } from 'zod';
import { jiraRows, labelText, type PlannerFile } from './PlannerTransfer';

const name = z.string().trim().min(1).max(255);
const match = z.strictObject({ bucket: name.optional(), label: name.optional(), title: name.optional() })
  .refine(value => Object.values(value).some(Boolean), 'Specify a Planner bucket, label or card title.');

const rule = z.strictObject({
  match,
  status: name.optional(),
  category: name.nullable().optional(),
  addLabels: z.array(name).optional(),
  removeLabels: z.array(name).optional(),
  review: name.optional(),
}).refine(({match: _match, ...actions}) => Object.values(actions).some(value => value !== undefined),
  'Specify a status, category, label change or review note.');

export const plannerBoardRules = z.strictObject({ rules: z.array(rule).min(1) });
export type PlannerBoardRules = z.infer<typeof plannerBoardRules>;

const normalize = (value?: string | null) => value?.trim().toLowerCase();
const matchesName = (expected: string | undefined, actual?: string | null) => !expected || normalize(expected) === normalize(actual);

export function plannerBoardTargets(file: PlannerFile, rules: PlannerBoardRules, template?: number) {
  const cards = file.tasks.filter((_, index) => index !== template);
  let index = -1;
  return jiraRows(file, template).flatMap(row => {
    if (!row.parent) index++;
    const card = cards[index];
    const matching = rules.rules.filter(({match}) => matchesName(match.bucket, card.bucket)
      && matchesName(match.title, card.title) && (!match.label || card.labels?.some(label => matchesName(match.label, label))));
    if (!matching.length) return [];

    let status: string | undefined;
    let category: string | null | undefined;
    const labels = new Map<string, boolean>();
    const review = new Set<string>();
    for (const rule of matching) {
      if (rule.review) review.add(rule.review);
      if (rule.category !== undefined) category = rule.category;
      if (row.parent) continue;
      if (rule.status) status = rule.status;
      for (const label of rule.removeLabels || []) labels.set(labelText(label), false);
      for (const label of rule.addLabels || []) labels.set(labelText(label), true);
    }
    if (row.parent && (category === undefined || review.size)) return [];
    return [{
      row, bucket: card.bucket || '', status, category,
      addLabels: [...labels].filter(([, add]) => add).map(([label]) => label),
      removeLabels: [...labels].filter(([, add]) => !add).map(([label]) => label),
      review: [...review],
    }];
  });
}

export type PlannerBoardTarget = ReturnType<typeof plannerBoardTargets>[number];
