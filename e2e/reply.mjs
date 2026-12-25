// Prints parts of report/ROUND1.md with links that work from the chat (start folder: one level above the project).
//   node reply.mjs <heading regex>      e.g. node reply.mjs "^## 1\."
import fs from 'node:fs';
const md = fs.readFileSync(`${process.env.OUT || `${import.meta.dirname}/report`}/ROUND1.md`, 'utf8').split('\n'); const re = new RegExp(process.argv[2] || '^## 1\\.');
const a = md.findIndex((l) => re.test(l)), lvl = md[a].match(/^#+/)[0].length; let b = md.findIndex((l, i) => i > a && /^#+ /.test(l) && l.match(/^#+/)[0].length <= lvl); if (b < 0) b = md.length;
console.log(md.slice(a, b).join('\n').replaceAll('](proof/', '](p001/e2e/report/proof/').replaceAll('](../../', '](p001/'));
