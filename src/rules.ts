import catalog from './rules-catalog.json';

export const rulesVersion = catalog.en.version;
export const effectiveDate: string | null = catalog.en.effectiveDate;

export function activeRuleIds() {
  if (!effectiveDate || Date.parse(effectiveDate + 'T00:00:00Z') > Date.now()) return [];
  return catalog.en.chapters.flatMap(chapter => chapter.clauses.filter(clause => !clause.pending).map(clause => clause.id));
}
