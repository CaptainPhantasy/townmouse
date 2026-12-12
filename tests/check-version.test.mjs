import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Tests for scripts/check-version.mjs.
 *
 * Each test builds a small repository that has released a version, changes
 * it, and runs the checker from the command line, the way a person, an agent
 * and the workflows do. The repositories are temporary and need nothing but
 * git, npm and Node, so the tests run anywhere the suite runs.
 */

const SCRIPT = fileURLToPath(new URL('../scripts/check-version.mjs', import.meta.url));
const DAY = '2026-11-01';
const LATER = '2026-11-20';
const PLACEHOLDER_LINE = /^<!-- placeholder.*-->$/m;

// ------------------------------------------------------------- the fixture

const row = (text) => `${text}${' '.repeat(59 - [...text].length)}│`;

function metadataBox(version, date) {
  const edge = `┌${'─'.repeat(58)}┐`;
  return [
    edge,
    row('│  DOCUMENT METADATA'),
    `├${'─'.repeat(58)}┤`,
    row(`│  Product:          Townmouse ${version} (${date})`),
    row('│  Engine:           TerminalOne v1.0.0 (2026-06-22)'),
    `└${'─'.repeat(58)}┘`
  ].join('\n');
}

function lockfile(version) {
  const content = {
    name: 'fixture-app',
    version,
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'fixture-app', version, license: 'UNLICENSED' } }
  };
  return `${JSON.stringify(content, null, 2)}\n`;
}

function changelog(version, date) {
  return [
    '# Changelog', '',
    'All notable changes.', '',
    `Townmouse is version ${version} and is licensed MIT.`, '',
    `## [${version}] — ${date}`, '',
    '### Changed', '',
    '- Something changed.', '',
    '## [0.1.0] — 2026-10-01', '',
    '- The first release.', ''
  ].join('\n');
}

function releaseNotes(version, date) {
  return [
    '# Townmouse — Pre-Release Notes', '',
    '## What Townmouse Is', '',
    'A stand-in for the real notes.', '',
    `## ${version} — Fixture release (${date})`, '',
    '- Something changed.', '',
    '## 0.1.0 — An older release (2026-10-01)', '',
    '- The first release.', '',
    '## Where It Came From', '',
    `Product version: ${version}, released ${date}.`, '',
    '## Appendix — Engine History: TerminalOne v1.0.0 Pre-Release, 2026-06-22', '',
    'Writing that belongs to the engine.', '',
    metadataBox(version, date), ''
  ].join('\n');
}

// A package shaped like Townmouse's: some of it ships, some of it does not.
function fixtureFiles(version, date) {
  const manifest = {
    name: 'fixture-app',
    version,
    main: 'src/server.js',
    files: ['src/', 'scripts/tool', 'CHANGELOG.md', 'docs/PACKAGING.md']
  };
  return {
    'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'package-lock.json': lockfile(version),
    'npm-shrinkwrap.json': lockfile(version),
    'README.md': '# Fixture App\n\nA stand-in for Townmouse in these tests.\n',
    LICENSE: 'MIT\n',
    'CHANGELOG.md': changelog(version, date),
    'docs/RELEASE_NOTES.md': releaseNotes(version, date),
    'docs/PACKAGING.md': '# Packaging\n',
    'src/server.js': "console.log('fixture');\n",
    'scripts/tool': '#!/bin/sh\necho tool\n',
    'tests/a.test.js': "const { test } = require('node:test');\ntest('a', () => {});\n",
    Dockerfile: 'FROM node:22\nCOPY . .\n',
    '.dockerignore': 'tests\n',
    '.github/workflows/ci.yml': 'name: CI\n'
  };
}

function writeAll(root, files) {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  fs.chmodSync(path.join(root, 'scripts/tool'), 0o755);
}

function occurrences(text, needle) {
  return text.split(needle).length - 1;
}

// The 1-based line of the nth occurrence of a text in a file.
function lineOfNth(text, needle, nth = 1) {
  let seen = 0;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].includes(needle)) continue;
    seen += 1;
    if (seen === nth) return index + 1;
  }
  return -1;
}

/*
 * A temporary git repository that has released 0.2.0, with the checker ready
 * to run in it. Nothing from the developer's own git settings gets in the way.
 */
function makeRepo(t, { tag = true } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-version-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const repo = path.join(work, 'repo');
  writeAll(repo, fixtureFiles('0.2.0', DAY));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_TERMINAL_PROMPT: '0',
    npm_config_cache: path.join(work, 'npm-cache')
  };
  const sh = (command, args) => {
    const result = spawnSync(command, args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `"${command} ${args.join(' ')}" failed:\n${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (message) => {
    sh('git', ['add', '-A']);
    sh('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  };
  sh('git', ['init', '-q']);
  commit('Release 0.2.0');
  if (tag) sh('git', ['tag', 'v0.2.0']);
  const trunk = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const read = (name) => fs.readFileSync(path.join(repo, name), 'utf8');
  const write = (name, body) => fs.writeFileSync(path.join(repo, name), body);
  const edit = (name, from, to, nth = 1) => {
    const body = read(name);
    // The start of the nth occurrence: the text before it is the first n pieces of the split.
    const at = body.split(from, nth).join(from).length;
    assert.ok(occurrences(body, from) >= nth, `${name} does not hold "${from}" ${nth} times`);
    write(name, `${body.slice(0, at)}${to}${body.slice(at + from.length)}`);
  };
  return {
    repo,
    env,
    read,
    write,
    edit,
    commit,
    sh,
    trunk,
    run: (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 120000 })
  };
}

const output = (result) => `${result.stdout}\n${result.stderr}`;

function allowed(result) {
  assert.equal(result.status, 0, output(result));
  return output(result);
}

function refused(result) {
  assert.equal(result.status, 1, output(result));
  return output(result);
}

function stopped(result) {
  assert.equal(result.status, 2, output(result));
  return output(result);
}

// ------------------------------------------------------------ the agreement

test('passes when the version agrees everywhere, and prints it', (t) => {
  const f = makeRepo(t);
  const result = f.run([]);
  assert.equal(result.status, 0, output(result));
  assert.equal(result.stdout, '0.2.0\n');
});

const SAYING = [
  ['the top of package-lock.json', 'package-lock.json', '"version": "0.2.0"', 1, '"version": "0.2.1"'],
  ['the root package entry of package-lock.json', 'package-lock.json', '"version": "0.2.0"', 2, '"version": "0.2.1"'],
  ['the top of npm-shrinkwrap.json', 'npm-shrinkwrap.json', '"version": "0.2.0"', 1, '"version": "0.2.1"'],
  ['the root package entry of npm-shrinkwrap.json', 'npm-shrinkwrap.json', '"version": "0.2.0"', 2, '"version": "0.2.1"'],
  ['the sentence of the changelog', 'CHANGELOG.md', 'Townmouse is version 0.2.0 and is licensed', 1, 'Townmouse is version 0.2.1 and is licensed'],
  ['the newest heading of the changelog', 'CHANGELOG.md', '## [0.2.0]', 1, '## [0.2.1]'],
  ['the newest heading of the release notes', 'docs/RELEASE_NOTES.md', '## 0.2.0 — Fixture release', 1, '## 0.2.1 — Fixture release'],
  ['the "Product version" line of the release notes', 'docs/RELEASE_NOTES.md', 'Product version: 0.2.0', 1, 'Product version: 0.2.1'],
  ['the Product line of the metadata box', 'docs/RELEASE_NOTES.md', 'Townmouse 0.2.0 (2026-11-01)', 1, 'Townmouse 0.2.1 (2026-11-01)']
];

for (const [place, file, from, nth, to] of SAYING) {
  test(`refuses when only ${place} says another version, naming its file and line`, (t) => {
    const f = makeRepo(t);
    f.edit(file, from, to, nth);
    const text = refused(f.run([]));
    assert.ok(text.includes(`${file}:${lineOfNth(f.read(file), to)}:`), text);
  });
}

test('refuses when package.json alone is raised, naming every other place', (t) => {
  const f = makeRepo(t);
  f.edit('package.json', '"version": "0.2.0"', '"version": "0.3.0"');
  const text = refused(f.run([]));
  const notes = f.read('docs/RELEASE_NOTES.md');
  const notesHeading = lineOfNth(notes, '## 0.2.0 — Fixture release');
  const notesLine = lineOfNth(notes, 'Product version: 0.2.0');
  const notesBox = lineOfNth(notes, 'Townmouse 0.2.0 (2026-11-01)');
  for (const expected of [
    'package-lock.json:3: the version at the top says 0.2.0',
    'package-lock.json:9: the version of the root package entry says 0.2.0',
    'npm-shrinkwrap.json:3: the version at the top says 0.2.0',
    'npm-shrinkwrap.json:9: the version of the root package entry says 0.2.0',
    'CHANGELOG.md:5: the sentence near the top says 0.2.0',
    'CHANGELOG.md:7: the newest entry is for 0.2.0, so 0.3.0 has no entry',
    `docs/RELEASE_NOTES.md:${notesHeading}: the newest entry is for 0.2.0, so 0.3.0 has no entry`,
    `docs/RELEASE_NOTES.md:${notesLine}: the line near the end says 0.2.0`,
    `docs/RELEASE_NOTES.md:${notesBox}: the Product line of the metadata box says 0.2.0`
  ]) {
    assert.ok(text.includes(expected), `${text}\n-- missing: ${expected}`);
  }
});

test('refuses a version that is not MAJOR.MINOR.PATCH', (t) => {
  const f = makeRepo(t);
  f.edit('package.json', '"version": "0.2.0"', '"version": "2"');
  const text = refused(f.run([]));
  assert.ok(text.includes('package.json:3: "2" is not a version'), text);
});

test('refuses a lockfile that is missing', (t) => {
  const f = makeRepo(t);
  fs.rmSync(path.join(f.repo, 'npm-shrinkwrap.json'));
  const text = refused(f.run([]));
  assert.ok(text.includes('npm-shrinkwrap.json: the file is missing'), text);
});

// Raise every place that holds only the version; the two entries stay behind.
function raiseVersionOnly(f, version) {
  f.edit('package.json', '"version": "0.2.0"', `"version": "${version}"`);
  f.edit('package-lock.json', '"version": "0.2.0"', `"version": "${version}"`, 1);
  f.edit('package-lock.json', '"version": "0.2.0"', `"version": "${version}"`, 1);
  f.edit('npm-shrinkwrap.json', '"version": "0.2.0"', `"version": "${version}"`, 1);
  f.edit('npm-shrinkwrap.json', '"version": "0.2.0"', `"version": "${version}"`, 1);
  f.edit('CHANGELOG.md', 'Townmouse is version 0.2.0 and is licensed', `Townmouse is version ${version} and is licensed`);
  f.edit('docs/RELEASE_NOTES.md', 'Product version: 0.2.0', `Product version: ${version}`);
  f.edit('docs/RELEASE_NOTES.md', 'Townmouse 0.2.0 (2026-11-01)', `Townmouse ${version} (2026-11-01)`);
}

test('refuses a changelog and release notes that carry no entry for the version', (t) => {
  const f = makeRepo(t);
  raiseVersionOnly(f, '0.2.1');
  const text = refused(f.run([]));
  const notesHeading = lineOfNth(f.read('docs/RELEASE_NOTES.md'), '## 0.2.0 — Fixture release');
  assert.ok(text.includes('CHANGELOG.md:7: the newest entry is for 0.2.0, so 0.2.1 has no entry'), text);
  assert.ok(text.includes(`docs/RELEASE_NOTES.md:${notesHeading}: the newest entry is for 0.2.0, so 0.2.1 has no entry`), text);
});

test('refuses an entry that is only a heading', (t) => {
  const f = makeRepo(t);
  f.edit('CHANGELOG.md', '### Changed\n\n- Something changed.\n', '');
  const text = refused(f.run([]));
  assert.ok(text.includes('CHANGELOG.md:7: the 0.2.0 entry is empty; write what changed under the heading'), text);
});

test('refuses an entry that still holds the placeholder the bump wrote', (t) => {
  const f = makeRepo(t);
  f.edit('CHANGELOG.md', '- Something changed.', '<!-- placeholder: write what changed here. -->');
  const text = refused(f.run([]));
  assert.ok(text.includes('CHANGELOG.md:7: the 0.2.0 entry still holds the placeholder'), text);
});

test('refuses a heading without its date, and says what it should say', (t) => {
  const f = makeRepo(t);
  f.edit('CHANGELOG.md', '## [0.2.0] — 2026-11-01', '## [0.2.0]');
  const text = refused(f.run([]));
  assert.ok(text.includes('CHANGELOG.md:7: the heading is "## [0.2.0]"; it should say "## [0.2.0] — <release date, YYYY-MM-DD>"'), text);
});

test('refuses two different release dates for one version', (t) => {
  const f = makeRepo(t);
  f.edit('CHANGELOG.md', '## [0.2.0] — 2026-11-01', '## [0.2.0] — 2026-11-02');
  const text = refused(f.run([]));
  const notesLine = lineOfNth(f.read('docs/RELEASE_NOTES.md'), 'Product version: 0.2.0');
  assert.ok(text.includes(`CHANGELOG.md:7: the release date here is 2026-11-02, but 0.2.0 was released on 2026-11-01 (docs/RELEASE_NOTES.md:${notesLine})`), text);
});

test('refuses a release-notes heading that still has the placeholder title', (t) => {
  const f = makeRepo(t);
  f.edit('docs/RELEASE_NOTES.md', '## 0.2.0 — Fixture release', '## 0.2.0 — Title of this release');
  const text = refused(f.run([]));
  const heading = lineOfNth(f.read('docs/RELEASE_NOTES.md'), '## 0.2.0 — Title of this release');
  assert.ok(text.includes(`docs/RELEASE_NOTES.md:${heading}: the title is still "Title of this release"`), text);
});

// ---------------------------------------------------------- changed since

test('refuses a change to a file in the package when the version was not raised', (t) => {
  const f = makeRepo(t);
  f.edit('src/server.js', "console.log('fixture');", "console.log('other');");
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('Refused: what ships changed since v0.2.0 (0.2.0), but the version was not raised.'), text);
  assert.ok(text.includes('M src/server.js (content)'), text);
  assert.ok(text.includes('0.2.1 for a fix, 0.3.0 for something new'), text);
  assert.ok(text.includes('npm run version:bump'), text);
});

test('notices a change in content under the same file name, even one that keeps the size', (t) => {
  const f = makeRepo(t);
  f.edit('src/server.js', "console.log('fixture');", "console.log('FIXTURE');");
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M src/server.js (content)'), text);
});

test('notices a file added to the package and one removed from it', (t) => {
  const f = makeRepo(t);
  f.write('src/extra.js', '// new\n');
  fs.rmSync(path.join(f.repo, 'src/server.js'));
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('A src/extra.js'), text);
  assert.ok(text.includes('D src/server.js'), text);
});

test('notices a change to a file npm always packs', (t) => {
  const f = makeRepo(t);
  f.edit('LICENSE', 'MIT', 'MIT-0');
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M LICENSE (content)'), text);
});

test('refuses a change to a document inside the package', (t) => {
  const f = makeRepo(t);
  f.edit('docs/PACKAGING.md', '# Packaging', '# Packaging, corrected');
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M docs/PACKAGING.md (content)'), text);
});

test('refuses a change to the Dockerfile', (t) => {
  const f = makeRepo(t);
  f.edit('Dockerfile', 'FROM node:22', 'FROM node:22-alpine');
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M Dockerfile (content; builds the image)'), text);
});

test('refuses a change to .dockerignore', (t) => {
  const f = makeRepo(t);
  f.edit('.dockerignore', 'tests', 'tests\ndocs');
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M .dockerignore (content; builds the image)'), text);
});

test('refuses a shipped script that lost its execute permission', (t) => {
  const f = makeRepo(t);
  fs.chmodSync(path.join(f.repo, 'scripts/tool'), 0o644);
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('M scripts/tool (execute permission)'), text);
});

test('allows a change to a test file, a workflow and a document outside the package', (t) => {
  const f = makeRepo(t);
  f.edit('tests/a.test.js', "test('a'", "test('b'");
  f.edit('.github/workflows/ci.yml', 'name: CI', 'name: CI, second draft');
  f.edit('docs/RELEASE_NOTES.md', 'A stand-in for the real notes.', 'A stand-in for the real notes, improved.');
  const text = allowed(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('0.2.0: what ships is identical to v0.2.0 (0.2.0); nothing to release, no higher version needed.'), text);
});

test('allows a shipped change once the version is raised everywhere', (t) => {
  const f = makeRepo(t);
  writeAll(f.repo, fixtureFiles('0.3.0', DAY));
  f.edit('src/server.js', "console.log('fixture');", "console.log('other');");
  const text = allowed(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('0.3.0 is higher than v0.2.0 (0.2.0)'), text);
});

test('passes, as the release workflow needs, when the version is released and the package is identical', (t) => {
  const f = makeRepo(t);
  const text = allowed(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('what ships is identical to v0.2.0 (0.2.0)'), text);
});

test('refuses a version lower than the one at the tag', (t) => {
  const f = makeRepo(t);
  writeAll(f.repo, fixtureFiles('0.1.5', DAY));
  const text = refused(f.run(['--since', 'v0.2.0']));
  assert.ok(text.includes('package.json says 0.1.5, which is lower than 0.2.0, the version of v0.2.0.'), text);
});

test('passes, judging only the agreement, when no release tag exists yet', (t) => {
  const f = makeRepo(t, { tag: false });
  const text = allowed(f.run(['--since-tag']));
  assert.ok(text.includes('0.2.0: no release tag (v<version>) is reachable from HEAD, so there was nothing to compare.'), text);
});

test('still refuses a disagreement when no release tag exists yet', (t) => {
  const f = makeRepo(t, { tag: false });
  f.edit('package-lock.json', '"version": "0.2.0"', '"version": "0.2.1"');
  const text = refused(f.run(['--since-tag']));
  assert.ok(text.includes('package-lock.json:3: the version at the top says 0.2.1'), text);
});

test('stops, instead of passing, when a shallow copy has lost its tags', (t) => {
  const f = makeRepo(t);
  const shallow = path.join(f.repo, '..', 'shallow');
  const clone = spawnSync('git', ['clone', '-q', '--depth', '1', '--no-tags', `file://${f.repo}`, shallow], { env: f.env, encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  // The copy has the checker only if it is committed, so run the one of the checkout.
  const result = spawnSync(process.execPath, [SCRIPT, '--since-tag'], { cwd: shallow, env: f.env, encoding: 'utf8' });
  const text = stopped(result);
  assert.ok(text.includes('This is a shallow copy of the repository and no release tag is reachable from HEAD.'), text);
  assert.ok(text.includes('git fetch --tags --unshallow'), text);
});

test('compares with the newest tag reachable from the branch', (t) => {
  const f = makeRepo(t);
  writeAll(f.repo, fixtureFiles('0.3.0', DAY));
  f.commit('Release 0.3.0');
  f.sh('git', ['tag', 'v0.3.0']);
  f.edit('src/server.js', "console.log('fixture');", "console.log('other');");
  const text = refused(f.run(['--since-tag']));
  assert.ok(text.includes('what ships changed since v0.3.0 (0.3.0)'), text);
});

test('ignores a tag on a branch that was never merged', (t) => {
  const f = makeRepo(t);
  f.sh('git', ['checkout', '-q', '-b', 'side']);
  writeAll(f.repo, fixtureFiles('9.9.9', DAY));
  f.commit('A version on a side branch');
  f.sh('git', ['tag', 'v9.9.9']);
  f.sh('git', ['checkout', '-q', f.trunk]);
  f.edit('src/server.js', "console.log('fixture');", "console.log('other');");
  const text = refused(f.run(['--since-tag']));
  assert.ok(text.includes('what ships changed since v0.2.0 (0.2.0)'), text);
});

test('stops when the tag does not exist, and says how to mark a version published by hand', (t) => {
  const f = makeRepo(t);
  const text = stopped(f.run(['--since', 'v9.9.9']));
  assert.ok(text.includes('No tag or commit named "v9.9.9" exists in this repository'), text);
  assert.ok(text.includes('git tag v9.9.9 <that commit>'), text);
});

test('stops when a tag names a version its commit does not have', (t) => {
  const f = makeRepo(t);
  f.sh('git', ['tag', 'v0.2.5']);
  const text = stopped(f.run(['--since', 'v0.2.5']));
  assert.ok(text.includes('tag v0.2.5 names version 0.2.5, but package.json at that commit says 0.2.0'), text);
});

// ---------------------------------------------------------------- the bump

const VERSION_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'CHANGELOG.md', 'docs/RELEASE_NOTES.md'];

test('the bump writes the new version into every place that holds only the version, and starts the two entries', (t) => {
  const f = makeRepo(t);
  const result = f.run(['--bump', '0.3.0', '--date', LATER]);
  const text = output(result);
  assert.equal(result.status, 1, text); // the two entries are not written yet
  assert.equal(occurrences(f.read('package.json'), '"version": "0.3.0"'), 1);
  assert.equal(occurrences(f.read('package-lock.json'), '"version": "0.3.0"'), 2);
  assert.equal(occurrences(f.read('npm-shrinkwrap.json'), '"version": "0.3.0"'), 2);
  assert.equal(occurrences(f.read('package-lock.json'), '"version": "0.2.0"'), 0);
  const lines = f.read('CHANGELOG.md').split('\n');
  assert.equal(lines[4], 'Townmouse is version 0.3.0 and is licensed MIT.');
  assert.equal(lines[6], `## [0.3.0] — ${LATER}`);
  assert.match(lines[8], PLACEHOLDER_LINE);
  assert.equal(lines[10], `## [0.2.0] — ${DAY}`);
  const notes = f.read('docs/RELEASE_NOTES.md');
  assert.ok(notes.includes(`## 0.3.0 — Title of this release (${LATER})`));
  assert.ok(notes.includes(`Product version: 0.3.0, released ${LATER}.`));
  assert.ok(notes.includes(`Townmouse 0.3.0 (${LATER})`));
  assert.ok(text.includes('the 0.3.0 entry still holds the placeholder'), text);
  assert.ok(text.includes('the title is still "Title of this release"'), text);
});

test('once the two entries are written the check passes, and the change counts as a raise', (t) => {
  const f = makeRepo(t);
  f.run(['--bump', '0.3.0', '--date', LATER]);
  f.write('CHANGELOG.md', f.read('CHANGELOG.md').replace(PLACEHOLDER_LINE, '### Changed\n\n- Something new.'));
  f.write('docs/RELEASE_NOTES.md', f.read('docs/RELEASE_NOTES.md')
    .replace('## 0.3.0 — Title of this release', '## 0.3.0 — A real title')
    .replace(PLACEHOLDER_LINE, '- Something new.'));
  const check = f.run([]);
  assert.equal(check.status, 0, output(check));
  assert.equal(check.stdout, '0.3.0\n');
  const since = allowed(f.run(['--since', 'v0.2.0']));
  assert.ok(since.includes('0.3.0 is higher than v0.2.0 (0.2.0)'), since);
});

test('the bump keeps the metadata box aligned when the version grows a digit', (t) => {
  const f = makeRepo(t);
  f.run(['--bump', '0.10.0', '--date', LATER]);
  const widths = new Set(f.read('docs/RELEASE_NOTES.md').split('\n')
    .filter((line) => line.includes('│')).map((line) => [...line].length));
  assert.deepEqual([...widths], [60]);
});

test('the bump refuses a version that is not higher than the present one, and writes nothing', (t) => {
  const f = makeRepo(t);
  const before = VERSION_FILES.map((name) => f.read(name));
  const text = stopped(f.run(['--bump', '0.2.0']));
  assert.ok(text.includes('0.2.0 is not higher than 0.2.0, the version in package.json; nothing was written'), text);
  assert.deepEqual(VERSION_FILES.map((name) => f.read(name)), before);
});

test('the bump refuses text that is not a version, and writes nothing', (t) => {
  const f = makeRepo(t);
  const before = VERSION_FILES.map((name) => f.read(name));
  const text = stopped(f.run(['--bump', 'next']));
  assert.ok(text.includes('"next" is not a version'), text);
  assert.deepEqual(VERSION_FILES.map((name) => f.read(name)), before);
});
