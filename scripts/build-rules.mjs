import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const languages = ['zh-CN', 'en'];
const metadata = JSON.parse(readFileSync(new URL('../docs/rules/v1.0/metadata.json', import.meta.url), 'utf8'));
const data = {};
for (const language of languages) {
  const source = readFileSync(new URL(`../docs/rules/v1.0/${language}.md`, import.meta.url), 'utf8');
  const parts = source.split(/(?=^# )/m).filter(Boolean);
  const chapters = parts.slice(1, 9).map(part => {
    const title = part.match(/^# (.+)$/m)?.[1];
    const clauses = [...part.matchAll(/^## (\d+\.\d+) (.+)\n([\s\S]*?)(?=^## |^---\s*$|(?![\s\S]))/gm)]
      .map(([, id, heading, body]) => ({ id, heading, body: body.trim(), pending: metadata.pendingClauses.includes(id) }));
    return { title, clauses };
  });
  data[language] = { version: metadata.version, effectiveDate: metadata.effectiveDate, chapters, appendix: parts.slice(9).join('').trim() };
}
const ids = language => data[language].chapters.flatMap(chapter => chapter.clauses.map(clause => clause.id));
if (ids('en').length !== 71 || JSON.stringify(ids('en')) !== JSON.stringify(ids('zh-CN'))) throw new Error('Rules numbering mismatch');
mkdirSync(new URL('../public/rules/', import.meta.url), { recursive: true });
const output = JSON.stringify(data, null, 2) + '\n';
writeFileSync(new URL('../public/rules/v1.0.json', import.meta.url), output);
writeFileSync(new URL('../src/rules-catalog.json', import.meta.url), output);
