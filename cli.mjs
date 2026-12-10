#!/usr/bin/env node
// Try the parser on a file:  node cli.mjs message.fwb [--json] [--fields] [--save]
// Reads standard input when no file is given. Run `npm run build` first.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseFwb } from './dist/index.js';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const files = args.filter((a) => !a.startsWith('--'));
if (flags.has('--help')) {
  console.log('Usage: node cli.mjs [file ...] [--json] [--fields] [--save]\n  --json    print the whole result as JSON\n  --fields  list every value with its position\n  --save    also write the whole result next to each file, as <name>.json');
  process.exit(0);
}

let failed = false;
for (const file of files.length ? files : [0]) {
  if (typeof file === 'string' && file.endsWith('.json')) continue; // an earlier --save result
  const result = parseFwb(readFileSync(file, 'utf8'));
  if (!result.ok) failed = true;
  if (flags.has('--save') && file !== 0) writeFileSync(file.replace(/\.[^./\\]*$/, '') + '.json', `${JSON.stringify(result, null, 2)}\n`);
  if (flags.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
    continue;
  }
  const m = result.message;
  const errors = result.issues.filter((i) => i.severity === 'error').length;
  console.log(`${file === 0 ? '(stdin)' : file}: ${result.ok ? 'OK' : 'NOT OK'} - ${errors} error(s), ${result.issues.length - errors} warning(s)`);
  console.log(`  AWB ${m.awb?.number ?? '?'}  ${m.origin ?? '?'}-${m.destination ?? '?'}  sender ${m.sender?.officeAddress ?? m.sender?.participantCode ?? '?'}`);
  console.log(`  segments: ${result.segments.map((s) => s.id).join(' ')}`);
  for (const i of result.issues) {
    const where = i.line ? `line ${i.line}, col ${i.column}` : 'absent';
    console.log(`  ${i.severity.toUpperCase().padEnd(7)} ${i.code}  ${i.message}  [${where}${i.ref ? `, ref ${i.ref}` : ''}]`);
    if (i.line) {
      const text = result.raw.split('\n')[i.line - 1]?.replace(/\r$/, '') ?? '';
      console.log(`          ${text}\n          ${' '.repeat(Math.max(0, i.column - 1))}^`);
    }
  }
  if (flags.has('--fields')) {
    for (const f of result.fields) console.log(`  ${f.ref.padEnd(8)} ${f.path.padEnd(40)} ${JSON.stringify(f.value)}  [${f.line}:${f.column}]`);
  }
}
process.exit(failed ? 1 : 0);
