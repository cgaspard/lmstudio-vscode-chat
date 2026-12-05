#!/usr/bin/env node
// Every fixed issue ships with a regression test (see AGENTS.md, "Every issue
// gets a regression test").
//
// Usage: node scripts/check-regressions.js <version>
//
// Reads releasenotes/<version>.yaml and, for each GitHub issue a `fixed:` item
// cites as (#N), requires some test to cite #N too: a test title like
// "… (#19)" or a comment like "// #20: …". It looks under test/ (unit + engine
// QA) and test-integration/ (integration + e2e). Exits 1 and lists the issues
// with no test, so a release can't ship a fix nothing guards.
//
// A fixed item without any (#N) is reported as a warning only: it may be a
// fix nobody filed, but it should still have a test.

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const version = process.argv[2];
if (!version) {
  console.error('usage: node scripts/check-regressions.js <version>');
  process.exit(2);
}

const notesFile = path.join(root, 'releasenotes', `${version}.yaml`);
if (!fs.existsSync(notesFile)) {
  console.error(`missing ${path.relative(root, notesFile)}`);
  process.exit(2);
}

/** The items of the `fixed:` list (one physical line each, per releasenotes/README.md). */
function fixedItems(yaml) {
  const items = [];
  let inFixed = false;
  for (const line of yaml.split('\n')) {
    if (/^\S/.test(line)) {
      inFixed = /^fixed:\s*$/.test(line);
      continue;
    }
    const m = inFixed && line.match(/^\s+-\s+(.*)$/);
    if (m) {
      items.push(m[1]);
    }
  }
  return items;
}

function testFiles(dir, out = []) {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'workspace') {
        testFiles(full, out);
      }
    } else if (/\.(ts|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const items = fixedItems(fs.readFileSync(notesFile, 'utf8'));
const corpus = [...testFiles(path.join(root, 'test')), ...testFiles(path.join(root, 'test-integration'))].map((f) => ({
  file: path.relative(root, f),
  text: fs.readFileSync(f, 'utf8'),
}));

const missing = [];
const unreferenced = [];
for (const item of items) {
  const issues = [...item.matchAll(/\(#(\d+)\)/g)].map((m) => m[1]);
  if (!issues.length) {
    unreferenced.push(item);
    continue;
  }
  for (const n of issues) {
    // "#14" as an issue reference, not "app.js#14-19" or "#140".
    const ref = new RegExp(`(?<![\\w./])#${n}(?!\\d)`);
    const hits = corpus.filter((f) => ref.test(f.text)).map((f) => f.file);
    if (hits.length) {
      console.log(`ok   #${n}  ${hits.join(', ')}`);
    } else {
      missing.push({ n, item });
    }
  }
}

for (const item of unreferenced) {
  console.log(`warn no issue number, make sure a test covers it: ${item.slice(0, 100)}`);
}
if (missing.length) {
  for (const { n, item } of missing) {
    console.error(`MISSING regression test for #${n}: ${item.slice(0, 100)}`);
  }
  console.error('\nAdd a test that fails without the fix and names the issue (e.g. "… (#N)"). See AGENTS.md.');
  process.exit(1);
}
console.log(`regression check passed for ${version} (${items.length} fixed item(s))`);
