#!/usr/bin/env node

/*
 * The version check: the one definition of "the version is right".
 *
 *   node scripts/check-version.mjs
 *     Every place that names the version agrees with package.json, and the
 *     changelog and the release notes each carry an entry for it. Prints the
 *     version.
 *
 *   node scripts/check-version.mjs --since <tag, branch or commit>
 *     Whether what ships changed since that point without the version being
 *     higher than the version there. What ships is the npm package as
 *     "npm pack --dry-run --json" lists it, file by file and by content, plus
 *     the Dockerfile and .dockerignore that build the image.
 *
 *   node scripts/check-version.mjs --since-tag [<branch or commit>]
 *     The same against the newest v<version> tag reachable from the given
 *     point (HEAD by default). A pull request passes its base branch.
 *
 *   node scripts/check-version.mjs --bump <version> [--date <YYYY-MM-DD>]
 *     Writes the new version wherever only the version is written, starts an
 *     entry in the changelog and the release notes, and runs the check.
 *
 * It reads the working copy, uncommitted changes included, so it can be run
 * before committing. It needs Node, git and npm and nothing else.
 *
 * Exit codes: 0 the version is right, 1 it is not (what to fix is printed),
 * 2 the check could not run.
 *
 * docs/PACKAGING.md, "Versioning", says what a patch, a minor and a breaking
 * change are for this project and lists where the version lives.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REFUSED = 1;
const COULD_NOT_CHECK = 2;

const CHANGELOG = 'CHANGELOG.md';
const RELEASE_NOTES = 'docs/RELEASE_NOTES.md';
// The image is a release artifact too. It is built from these two files;
// everything else in it is the package.
const IMAGE_FILES = ['Dockerfile', '.dockerignore'];

const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// What --bump writes into the two entries it starts. The check refuses the
// entries while these are still in them.
const PLACEHOLDER_MARK = '<!-- placeholder';
const PLACEHOLDER_TITLE = 'Title of this release';

// ---------------------------------------------------------------- versions

function parseVersion(text) {
  const raw = String(text).trim();
  const match = VERSION_PATTERN.exec(raw);
  if (!match) return null;
  return {
    raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  };
}

// -1, 0 or 1 as semantic versioning orders them. Build metadata is ignored.
function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumber = /^[0-9]+$/.test(left);
    const rightNumber = /^[0-9]+$/.test(right);
    if (leftNumber && rightNumber) return Number(left) < Number(right) ? -1 : 1;
    if (leftNumber) return -1;
    if (rightNumber) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

// The versions a person is likely to want next, for the message that refuses
// a change. Below 1.0 a breaking change is a minor.
function nextVersions(version) {
  const patch = `${version.major}.${version.minor}.${version.patch + 1}`;
  const minor = `${version.major}.${version.minor + 1}.0`;
  const breaking = version.major === 0 ? minor : `${version.major + 1}.0.0`;
  return { patch, minor, breaking };
}

function today() {
  const now = new Date();
  const pad = (number) => String(number).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ------------------------------------------------------------ finding text

function readText(root, name) {
  const file = path.join(root, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function parseJson(text, name) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${name} is not valid JSON: ${error.message}`);
  }
}

function lineOfOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/*
 * Where the string value at a JSON path sits in the file text, for a message
 * that names the line and for writing a new value there. Returns the 1-based
 * line and the offsets between the quotes, or null when the path is absent.
 */
function findJsonString(text, segments) {
  const wanted = JSON.stringify(segments);
  const frames = [{ type: null, path: [], key: null, index: 0 }];
  const top = () => frames[frames.length - 1];
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (character === '\n') {
      line++;
    } else if (character === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++;
        if (text[i] === '\n') line++;
      }
      const token = text.slice(start, i + 1);
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === ':') {
        top().key = JSON.parse(token);
        continue;
      }
      const frame = top();
      const here = [...frame.path, frame.type === '[' ? frame.index++ : frame.key];
      if (JSON.stringify(here) === wanted) {
        return { line, start: start + 1, end: i };
      }
    } else if (character === '{' || character === '[') {
      const frame = top();
      const segment = frame.type === '[' ? frame.index++ : frame.key;
      frames.push({ type: character, path: frames.length === 1 ? [] : [...frame.path, segment], key: null, index: 0 });
    } else if (character === '}' || character === ']') {
      frames.pop();
    }
  }
  return null;
}

/*
 * First match of a pattern in the whole text. The pattern is read with the
 * m and d flags whatever it was written with: "^" and "$" hold at line ends,
 * and the match carries the offset of every group in the text.
 */
function findText(text, pattern) {
  const flags = [...new Set(`${pattern.flags}md`)].join('');
  const match = new RegExp(pattern.source, flags).exec(text);
  if (!match) return null;
  return { match, line: lineOfOffset(text, match.index), text: match[0] };
}

// ------------------------------------------------------- where the version is

const FILES_IN_ORDER = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', CHANGELOG, RELEASE_NOTES];

/*
 * Every place that holds the version and nothing a person writes. package.json
 * is the reference, so it is not listed. `json` is a path inside a JSON file.
 * `pattern` finds the value in prose: its first group is the version and, when
 * `date` is set, that group holds the release date.
 */
const VERSION_PLACES = [
  { file: 'package-lock.json', json: ['version'], what: 'the version at the top' },
  {
    file: 'package-lock.json',
    json: ['packages', '', 'version'],
    what: 'the version of the root package entry',
    unless: (lock) => !lock.packages
  },
  { file: 'npm-shrinkwrap.json', json: ['version'], what: 'the version at the top' },
  {
    file: 'npm-shrinkwrap.json',
    json: ['packages', '', 'version'],
    what: 'the version of the root package entry',
    unless: (lock) => !lock.packages
  },
  {
    file: CHANGELOG,
    pattern: /Townmouse is version (\S+) and is licensed/d,
    what: 'the sentence near the top',
    example: (version) => `Townmouse is version ${version} and is licensed …`
  },
  {
    file: RELEASE_NOTES,
    pattern: /^Product version: (\S+), released ([0-9]{4}-[0-9]{2}-[0-9]{2})\.[ \t\r]*$/d,
    what: 'the line near the end',
    example: (version) => `Product version: ${version}, released <release date>.`,
    date: 2,
    releaseDate: true
  },
  {
    file: RELEASE_NOTES,
    // The spaces in the last group pad the line so that the box's right edge stays put.
    pattern: /Product:[ \t]+Townmouse (\S+) \(([0-9]{4}-[0-9]{2}-[0-9]{2})\)([ \t]*)│/d,
    what: 'the Product line of the metadata box',
    example: (version) => `Product:          Townmouse ${version} (<release date>)`,
    date: 2,
    padding: 3
  }
];

/*
 * The two entries a person writes for a version. The first heading that starts
 * with a version is the newest one. `read` takes what follows the version on
 * that line and returns the release date, and the title where there is one.
 * `start` and `placeholder` are what --bump writes to begin an entry.
 */
const ENTRIES = [
  {
    file: CHANGELOG,
    heading: /^## \[([^\]\s]+)\](.*)$/m,
    read: (rest) => {
      const match = /^ — ([0-9]{4}-[0-9]{2}-[0-9]{2})[ \t]*$/.exec(rest);
      return match ? { date: match[1] } : null;
    },
    looksRight: (version) => `## [${version}] — <release date, YYYY-MM-DD>`,
    start: (version, date) => `## [${version}] — ${date}`,
    placeholder: (version) => `${PLACEHOLDER_MARK}: write what changed in ${version} here, then delete this comment. The version check does not pass while it is here. -->`
  },
  {
    file: RELEASE_NOTES,
    heading: /^## ([0-9]+\.[0-9]+\.[0-9]+[-+0-9A-Za-z.]*) — (.*)$/m,
    read: (rest) => {
      const match = /^(.*) \(([0-9]{4}-[0-9]{2}-[0-9]{2})\)[ \t]*$/.exec(rest);
      return match ? { title: match[1].trim(), date: match[2] } : null;
    },
    looksRight: (version) => `## ${version} — <title> (<release date, YYYY-MM-DD>)`,
    start: (version, date) => `## ${version} — ${PLACEHOLDER_TITLE} (${date})`,
    placeholder: (version) => `${PLACEHOLDER_MARK}: give the heading above its title and write what changed in ${version} here, then delete this comment. The version check does not pass while it is here. -->`
  }
];

/*
 * The agreement check. package.json is the reference: every other place must
 * say the same version, and the changelog and the release notes must each
 * carry an entry for it with something written in it. Returns the version and
 * the problems, each with its file, its line and what it should say.
 */
function checkAgreement(root) {
  const problems = [];
  const texts = new Map();
  const text = (file) => {
    if (!texts.has(file)) texts.set(file, readText(root, file));
    return texts.get(file);
  };
  const problem = (file, line, message) => problems.push({ file, line, message });

  const packageFile = 'package.json';
  const packageText = text(packageFile);
  if (packageText === null) {
    problem(packageFile, null, 'the file is missing; it holds the version every other place must agree with');
    return { version: null, problems };
  }
  let manifest;
  try {
    manifest = parseJson(packageText, packageFile);
  } catch (error) {
    problem(packageFile, null, error.message);
    return { version: null, problems };
  }
  const own = findJsonString(packageText, ['version']);
  const version = parseVersion(manifest.version);
  if (!version) {
    problem(packageFile, own ? own.line : null, `"${manifest.version}" is not a version; it should be MAJOR.MINOR.PATCH, such as 0.3.0`);
    return { version: null, problems };
  }
  if (!own) problem(packageFile, null, 'cannot find the version; it should be the "version" field');
  const reference = `package.json${own ? `:${own.line}` : ''}`;

  const dates = [];
  for (const place of VERSION_PLACES) {
    const body = text(place.file);
    if (body === null) {
      problem(place.file, null, `the file is missing; it must hold ${place.what}`);
      continue;
    }
    let line;
    let value;
    let date;
    if (place.json) {
      let data;
      try {
        data = parseJson(body, place.file);
      } catch (error) {
        problem(place.file, null, error.message);
        continue;
      }
      if (place.unless && place.unless(data)) continue;
      const found = findJsonString(body, place.json);
      if (!found) {
        problem(place.file, null, `cannot find ${place.what}; it should say ${version.raw}`);
        continue;
      }
      line = found.line;
      value = place.json.reduce((node, key) => (node == null ? undefined : node[key]), data);
    } else {
      const hit = findText(body, place.pattern);
      if (!hit) {
        problem(place.file, null, `cannot find ${place.what}; it should say "${place.example(version.raw)}"`);
        continue;
      }
      line = hit.line;
      value = hit.match[1];
      if (place.date) date = hit.match[place.date];
    }
    if (value !== version.raw) {
      problem(place.file, line, `${place.what} says ${value}; it should say ${version.raw}, as ${reference} does`);
      continue;
    }
    if (date) dates.push({ file: place.file, line, value: date, isReleaseDate: Boolean(place.releaseDate) });
  }

  for (const entry of ENTRIES) {
    const body = text(entry.file);
    if (body === null) {
      problem(entry.file, null, `the file is missing; it must carry the entry for ${version.raw}`);
      continue;
    }
    const heading = findText(body, entry.heading);
    if (!heading) {
      problem(entry.file, null, `there is no entry for ${version.raw}: no line starts with "${entry.looksRight(version.raw)}". Add one, with what changed under it`);
      continue;
    }
    const newest = parseVersion(heading.match[1]);
    if (!newest || compareVersions(newest, version) !== 0) {
      if (newest && compareVersions(newest, version) < 0) {
        problem(entry.file, heading.line, `the newest entry is for ${newest.raw}, so ${version.raw} has no entry. Add a line that says "${entry.looksRight(version.raw)}" above this one, and write what changed under it`);
      } else {
        problem(entry.file, heading.line, `the newest entry is for ${heading.match[1]}, but ${reference} says ${version.raw}; both must name the same version`);
      }
      continue;
    }
    const read = entry.read(heading.match[2].replace(/\r$/, ''));
    if (!read) {
      problem(entry.file, heading.line, `the heading is "${heading.text.trim()}"; it should say "${entry.looksRight(version.raw)}"`);
    } else {
      dates.push({ file: entry.file, line: heading.line, value: read.date, isReleaseDate: false });
      if (read.title !== undefined && read.title === PLACEHOLDER_TITLE) {
        problem(entry.file, heading.line, `the title is still "${PLACEHOLDER_TITLE}"; give the ${version.raw} release its own title`);
      }
    }
    const after = body.slice(heading.match.index + heading.text.length);
    const nextHeading = /^## /m.exec(after);
    const section = nextHeading ? after.slice(0, nextHeading.index) : after;
    const content = section.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
    if (content.length === 0) {
      problem(entry.file, heading.line, `the ${version.raw} entry is empty; write what changed under the heading`);
    } else if (content.some((line) => line.includes(PLACEHOLDER_MARK))) {
      problem(entry.file, heading.line, `the ${version.raw} entry still holds the placeholder that "npm run version:bump" wrote; write what changed under the heading and delete that comment`);
    }
  }

  if (dates.length > 1) {
    const release = dates.find((date) => date.isReleaseDate) || dates[0];
    for (const date of dates) {
      if (date.value !== release.value) {
        problem(date.file, date.line, `the release date here is ${date.value}, but ${version.raw} was released on ${release.value} (${release.file}:${release.line}); a version has one release date`);
      }
    }
  }

  problems.sort((left, right) => {
    const order = FILES_IN_ORDER.indexOf(left.file) - FILES_IN_ORDER.indexOf(right.file);
    if (order !== 0) return order;
    if (left.line === right.line) return 0;
    if (left.line === null) return 1;
    if (right.line === null) return -1;
    return left.line - right.line;
  });
  return { version, problems };
}

function describeProblem(problem) {
  return `${problem.file}${problem.line ? `:${problem.line}` : ''}: ${problem.message}`;
}

function reportProblems(result, closing) {
  const lines = [`The version is not right.${result.version ? ` package.json says ${result.version.raw}.` : ''}`];
  for (const problem of result.problems) lines.push(`  ${describeProblem(problem)}`);
  lines.push(closing || 'Correct each line, or run "npm run version:bump <new version>" to write a new version into every place at once.');
  process.stderr.write(`${lines.join('\n')}\n`);
}

// ------------------------------------------------------------- what ships

// Something that stopped the check; the message says what.
class CouldNotCheck extends Error {}

function tail(text, lines = 12) {
  return String(text).trim().split('\n').slice(-lines).join('\n');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: options.encoding,
    maxBuffer: 256 * 1024 * 1024
  });
  if (result.error) throw new CouldNotCheck(`"${command}" could not be started: ${result.error.message}`);
  return result;
}

// npm as this process knows it: the one that ran "npm run", with the same Node.
function npmInvocation() {
  const cli = process.env.npm_execpath;
  if (cli && path.basename(cli) === 'npm-cli.js' && fs.existsSync(cli)) return [process.execPath, cli];
  return ['npm'];
}

// What "npm pack" would put in the package, by path and mode, as npm lists it.
function packListing(dir) {
  const [command, ...prefix] = npmInvocation();
  const env = { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false' };
  const result = run(command, [...prefix, 'pack', '--dry-run', '--json'], { cwd: dir, encoding: 'utf8', env });
  if (result.status !== 0) {
    throw new CouldNotCheck(`"npm pack --dry-run --json" failed in ${dir}:\n${tail(result.stderr)}`);
  }
  let listed;
  try {
    listed = JSON.parse(result.stdout)[0];
  } catch (error) {
    listed = null;
  }
  if (!listed || !Array.isArray(listed.files)) {
    throw new CouldNotCheck(`"npm pack --dry-run --json" in ${dir} did not print its file list:\n${tail(result.stderr || result.stdout)}`);
  }
  return listed.files.map((entry) => ({ path: String(entry.path).replace(/\\/g, '/'), mode: entry.mode }));
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/*
 * What ships from a folder: the package file by file (a content hash and the
 * mode npm gives it) and the two files of the image's recipe by content.
 */
function snapshot(dir) {
  const files = new Map();
  for (const entry of packListing(dir)) {
    files.set(entry.path, { hash: digest(path.join(dir, ...entry.path.split('/'))), mode: entry.mode });
  }
  const image = new Map();
  for (const name of IMAGE_FILES) {
    const file = path.join(dir, name);
    image.set(name, fs.existsSync(file) ? digest(file) : null);
  }
  return { files, image };
}

/*
 * Every difference between two snapshots: added, deleted, changed in content
 * or changed in permission. The permission is compared only where the disk
 * can hold one.
 */
function changesBetween(before, after, { modes = true } = {}) {
  const changes = [];
  const names = [...new Set([...before.files.keys(), ...after.files.keys()])].sort();
  for (const name of names) {
    const was = before.files.get(name);
    const now = after.files.get(name);
    if (!was) changes.push({ status: 'A', name, how: 'added to the package' });
    else if (!now) changes.push({ status: 'D', name, how: 'removed from the package' });
    else if (was.hash !== now.hash) changes.push({ status: 'M', name, how: 'content' });
    else if (modes && was.mode !== now.mode) changes.push({ status: 'M', name, how: 'execute permission' });
  }
  for (const name of IMAGE_FILES) {
    const was = before.image.get(name);
    const now = after.image.get(name);
    if (was === now) continue;
    if (was === null) changes.push({ status: 'A', name, how: 'added; builds the image' });
    else if (now === null) changes.push({ status: 'D', name, how: 'removed; builds the image' });
    else changes.push({ status: 'M', name, how: 'content; builds the image' });
  }
  return changes;
}

// ------------------------------------------------------------------- git

function git(root, args, options = {}) {
  const result = run('git', args, { cwd: root, encoding: options.binary ? undefined : 'utf8', input: options.input });
  if (result.status !== 0) {
    throw new CouldNotCheck(`"git ${args.join(' ')}" failed:\n${tail(result.stderr)}`);
  }
  return result.stdout;
}

function resolveCommit(root, ref) {
  const result = run('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function versionAt(root, commit) {
  let manifest;
  try {
    manifest = JSON.parse(git(root, ['show', `${commit}:package.json`]));
  } catch (error) {
    throw new CouldNotCheck(`package.json cannot be read at commit ${commit}: ${error.message}`);
  }
  const version = parseVersion(manifest.version);
  if (!version) throw new CouldNotCheck(`package.json at commit ${commit} does not hold a version; it says "${manifest.version}"`);
  return version;
}

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    count += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return count;
}

// The tree of a commit, unpacked into an empty folder so that npm can list the package as it was then.
function exportCommit(root, commit, dir) {
  const archive = git(root, ['archive', '--format=tar', commit], { binary: true });
  const unpacked = run('tar', ['-xp', '-f', '-', '-C', dir], { input: archive });
  if (unpacked.status !== 0) {
    throw new CouldNotCheck(`"tar" could not unpack the tree of ${commit}:\n${tail(unpacked.stderr)}`);
  }
  const blobs = git(root, ['ls-tree', '-r', commit]).split('\n').filter((line) => /^(100644|100755|120000) /.test(line)).length;
  if (blobs !== countFiles(dir)) {
    throw new CouldNotCheck(`commit ${commit} holds ${blobs} files but "git archive" gave ${countFiles(dir)}: a .gitattributes rule hides some, so the package as it was cannot be listed`);
  }
}

function snapshotOfCommit(root, commit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'townmouse-version-'));
  try {
    exportCommit(root, commit, dir);
    return snapshot(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The newest v<version> tag reachable from a commit, by version number.
function newestReleaseTag(root, from) {
  const names = git(root, ['tag', '--list', 'v*', '--merged', from, '--sort=-v:refname'])
    .split('\n').map((name) => name.trim());
  return names.find((name) => /^v[0-9]+\.[0-9]+\.[0-9]+/.test(name)) || null;
}

// A disk that cannot hold the execute permission makes git ignore it, and npm would then list every file as executable.
function modesAreReadable(root) {
  const setting = run('git', ['config', '--get', 'core.filemode'], { cwd: root, encoding: 'utf8' });
  return setting.status !== 0 || setting.stdout.trim() !== 'false';
}

function isShallow(root) {
  return run('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8' }).stdout.trim() === 'true';
}

function noSuchRefMessage(label) {
  if (/^v[0-9]/.test(label)) {
    return [
      `No tag or commit named "${label}" exists in this repository, so what shipped as ${label.slice(1)} cannot be read.`,
      'If that version was published by hand, tag the commit that was published and push the tag:',
      `  git tag ${label} <that commit>`,
      `  git push origin ${label}`
    ].join('\n');
  }
  return [
    `No tag, branch or commit named "${label}" exists in this repository.`,
    'Fetch the whole history and the tags, then run the check again:',
    '  git fetch --tags --unshallow'
  ].join('\n');
}

/*
 * The "changed since" check. `label` is a tag, a branch or a commit; what
 * ships now is compared with what shipped there. Returns the differences and
 * how the current version compares with the version there.
 */
function checkSince(root, label, current) {
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' });
  if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(root)) {
    throw new CouldNotCheck('this is not the top folder of a git repository; run the check from there');
  }
  const commit = resolveCommit(root, label);
  if (!commit) throw new CouldNotCheck(noSuchRefMessage(label));
  const released = versionAt(root, commit);
  const named = label.startsWith('v') ? parseVersion(label.slice(1)) : null;
  if (named && compareVersions(named, released) !== 0) {
    throw new CouldNotCheck(`tag ${label} names version ${named.raw}, but package.json at that commit says ${released.raw}. The tag does not mark that release, so nothing can be compared with it`);
  }
  const before = snapshotOfCommit(root, commit);
  const after = snapshot(root);
  const modes = modesAreReadable(root);
  return { label, released, changes: changesBetween(before, after, { modes }), comparison: compareVersions(current, released) };
}

function reportSince(result, current) {
  const where = `${result.label} (${result.released.raw})`;
  if (result.changes.length === 0) {
    process.stdout.write(`${current.raw}: what ships is identical to ${where}; nothing to release, no higher version needed.\n`);
    return 0;
  }
  if (result.comparison > 0) {
    process.stdout.write(`${current.raw} is higher than ${where}; what ships changed since then in ${result.changes.length} place${result.changes.length === 1 ? '' : 's'}.\n`);
    return 0;
  }
  const next = nextVersions(current);
  const kinds = next.minor === next.breaking
    ? `${next.patch} for a fix, ${next.breaking} for something new or for anything a user must change`
    : `${next.patch} for a fix, ${next.minor} for something new, ${next.breaking} for anything a user must change`;
  const lines = [`Refused: what ships changed since ${where}, but the version was not raised.`];
  if (result.comparison < 0) {
    lines.push(`  package.json says ${current.raw}, which is lower than ${result.released.raw}, the version of ${result.label}.`);
  } else {
    lines.push(`  package.json still says ${current.raw}, the version of ${result.label}.`);
  }
  lines.push(`  Changed since ${result.label} (${result.changes.length}):`);
  for (const change of result.changes.slice(0, 40)) {
    lines.push(`    ${change.status} ${change.name} (${change.how})`);
  }
  if (result.changes.length > 40) lines.push(`    ... and ${result.changes.length - 40} more`);
  lines.push('A version, and the tag that marks it, stand for exactly what they contain, so these changes need a higher version. To release them:');
  lines.push(`  1. Choose it: ${kinds} (docs/PACKAGING.md, "Versioning").`);
  lines.push('  2. Write it into every place and start the two entries:   npm run version:bump <new version>');
  lines.push(`  3. Write what changed under the new heading in ${CHANGELOG} and in ${RELEASE_NOTES}.`);
  lines.push('  4. Run:   npm run version:check');
  lines.push('A change only to tests, workflows or documents outside the package needs no new version.');
  process.stderr.write(`${lines.join('\n')}\n`);
  return REFUSED;
}

// ------------------------------------------------------------------- bump

/*
 * Writes a new version wherever only the version is written and starts the
 * two entries. Every change is made in memory first and proved, and nothing
 * is written unless all of them could be made. Returns what was written.
 */
function writeNewVersion(root, target, date) {
  const to = parseVersion(target);
  if (!to) throw new CouldNotCheck(`"${target}" is not a version; it should be MAJOR.MINOR.PATCH, such as 0.3.0`);
  if (!DATE_PATTERN.test(date)) throw new CouldNotCheck(`"${date}" is not a date; it should be written YYYY-MM-DD`);
  const before = checkAgreement(root);
  if (!before.version) {
    reportProblems(before);
    throw new CouldNotCheck('package.json does not hold a version to raise');
  }
  if (compareVersions(to, before.version) <= 0) {
    throw new CouldNotCheck(`${to.raw} is not higher than ${before.version.raw}, the version in package.json; nothing was written`);
  }

  const texts = new Map();
  const text = (file) => {
    if (!texts.has(file)) {
      const body = readText(root, file);
      if (body === null) throw new CouldNotCheck(`${file} is missing; the version cannot be written there`);
      texts.set(file, body);
    }
    return texts.get(file);
  };
  const edits = [];
  const starts = [];

  const own = findJsonString(text('package.json'), ['version']);
  if (!own) throw new CouldNotCheck('package.json has no "version" field');
  edits.push({ file: 'package.json', start: own.start, end: own.end, replacement: to.raw, at: ['version'] });

  for (const place of VERSION_PLACES) {
    const body = text(place.file);
    if (place.json) {
      const data = parseJson(body, place.file);
      if (place.unless && place.unless(data)) continue;
      const found = findJsonString(body, place.json);
      if (!found) throw new CouldNotCheck(`${place.file}: cannot find ${place.what}; write ${to.raw} there by hand`);
      edits.push({ file: place.file, start: found.start, end: found.end, replacement: to.raw, at: place.json });
      continue;
    }
    const hit = findText(body, place.pattern);
    if (!hit) throw new CouldNotCheck(`${place.file}: cannot find ${place.what}; it should say "${place.example(to.raw)}"`);
    const [start, end] = hit.match.indices[1];
    edits.push({ file: place.file, start, end, replacement: to.raw });
    if (!place.date) continue;
    const [dateStart, dateEnd] = hit.match.indices[place.date];
    edits.push({ file: place.file, start: dateStart, end: dateEnd, replacement: date });
    if (place.padding) {
      // Take back, from the spaces before the box's edge, what the longer version and date add.
      const [paddingStart, paddingEnd] = hit.match.indices[place.padding];
      const padding = hit.match[place.padding];
      const growth = (to.raw.length - hit.match[1].length) + (date.length - hit.match[place.date].length);
      if (padding.length < growth) {
        throw new CouldNotCheck(`the metadata box in ${place.file} has no room for ${to.raw}; widen it by hand first`);
      }
      edits.push({ file: place.file, start: paddingStart, end: paddingEnd, replacement: ' '.repeat(padding.length - growth) });
    }
  }

  for (const entry of ENTRIES) {
    const body = text(entry.file);
    const heading = findText(body, entry.heading);
    if (!heading) throw new CouldNotCheck(`${entry.file}: cannot find where the ${to.raw} entry should go; add its heading by hand`);
    const at = body.slice(0, heading.match.index).split('\n').length - 1;
    starts.push({ file: entry.file, at, lines: [entry.start(to.raw, date), '', entry.placeholder(to.raw), ''] });
  }

  for (const file of new Set(edits.map((edit) => edit.file))) {
    let next = texts.get(file);
    const inThisFile = edits.filter((edit) => edit.file === file).sort((left, right) => right.start - left.start);
    for (const edit of inThisFile) {
      next = `${next.slice(0, edit.start)}${edit.replacement}${next.slice(edit.end)}`;
    }
    texts.set(file, next);
  }
  // Prove each JSON edit landed on its own field before anything is written.
  for (const edit of edits.filter((candidate) => candidate.at)) {
    const data = parseJson(texts.get(edit.file), edit.file);
    const value = edit.at.reduce((node, key) => (node == null ? undefined : node[key]), data);
    if (value !== to.raw) throw new CouldNotCheck(`${edit.file}: the version could not be written at ${edit.at.join('.')}; nothing was written`);
  }
  for (const start of starts) {
    const body = texts.get(start.file);
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const lines = body.split(eol);
    lines.splice(start.at, 0, ...start.lines);
    texts.set(start.file, lines.join(eol));
  }

  const files = [];
  for (const [file, body] of texts) {
    if (body === readText(root, file)) continue;
    fs.writeFileSync(path.join(root, file), body);
    files.push(file);
  }
  return { from: before.version.raw, to, date, files };
}

// ------------------------------------------------------------------- cli

const USAGE = [
  'Usage:',
  '  node scripts/check-version.mjs                                   Every place agrees on the version; prints it',
  '  node scripts/check-version.mjs --since <tag, branch or commit>   Did what ships change there without a higher version?',
  '  node scripts/check-version.mjs --since-tag [<branch or commit>]  The same against the newest v<version> tag reachable from there',
  '  node scripts/check-version.mjs --bump <version> [--date <date>]  Write a new version into every place and start the two entries',
  '  node scripts/check-version.mjs --help                            This text',
  '',
  'Any mode takes --root <folder>, the repository to look at (default: the current folder).',
  'In the repository: npm run version:check, and npm run version:bump <version>.'
].join('\n');

function parseArguments(argv) {
  const options = { mode: 'check', root: path.resolve('.'), date: today() };
  const value = (argument, index) => {
    if (index + 1 >= argv.length) throw new CouldNotCheck(`"${argument}" needs a value.\n\n${USAGE}`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i];
    if (argument === '--since') {
      options.mode = 'since';
      options.ref = value(argument, i++);
    } else if (argument === '--since-tag') {
      options.mode = 'since-tag';
      options.from = argv[i + 1] !== undefined && !argv[i + 1].startsWith('-') ? argv[++i] : 'HEAD';
    } else if (argument === '--bump') {
      options.mode = 'bump';
      options.target = value(argument, i++);
    } else if (argument === '--date') {
      options.date = value(argument, i++);
    } else if (argument === '--root') {
      options.root = path.resolve(value(argument, i++));
    } else if (argument === '--help' || argument === '-h') {
      options.mode = 'help';
    } else {
      throw new CouldNotCheck(`Unknown argument "${argument}".\n\n${USAGE}`);
    }
  }
  return options;
}

function main(argv) {
  const options = parseArguments(argv);
  if (options.mode === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const root = options.root;
  if (options.mode === 'bump') {
    const written = writeNewVersion(root, options.target, options.date);
    process.stdout.write(`Version ${written.to.raw} written over ${written.from}, dated ${written.date}, in ${written.files.join(', ')}.\n`);
    process.stdout.write('The two entries are started and are yours to write; the check does not pass until their placeholders are gone.\n');
  }

  const agreement = checkAgreement(root);
  if (agreement.problems.length > 0) {
    reportProblems(agreement, options.mode === 'bump' ? 'Write the two entries, then run "npm run version:check".' : undefined);
    return REFUSED;
  }
  if (options.mode === 'check' || options.mode === 'bump') {
    process.stdout.write(`${agreement.version.raw}\n`);
    return 0;
  }

  let label = options.ref;
  if (options.mode === 'since-tag') {
    const fromCommit = resolveCommit(root, options.from);
    if (!fromCommit) throw new CouldNotCheck(noSuchRefMessage(options.from));
    label = newestReleaseTag(root, fromCommit);
    if (!label) {
      // A shallow copy can lose the tags on its own; that must not read as "never released".
      if (isShallow(root)) {
        throw new CouldNotCheck(`This is a shallow copy of the repository and no release tag is reachable from ${options.from}. Fetch the whole history and the tags so the check can compare with the last release:\n  git fetch --tags --unshallow`);
      }
      process.stdout.write(`${agreement.version.raw}: no release tag (v<version>) is reachable from ${options.from}, so there was nothing to compare. Only the agreement of the version was checked.\n`);
      return 0;
    }
  }
  return reportSince(checkSince(root, label, agreement.version), agreement.version);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = COULD_NOT_CHECK;
}
