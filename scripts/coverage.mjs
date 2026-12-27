/**
 * Stage 1 coverage machinery (NTG subagent redesign 2026-11-08, §2.4–§2.5).
 *
 * The recurring spine-class defect entered at decomposition: a coordinator
 * turned a quantified requirement ("verify after each save") into a wrong list
 * of sites, and everything downstream inherited the error until Zen caught it.
 * This module takes site enumeration away from every model: plans declare
 * regex probes per quantified criterion, code enumerates the sites, code
 * re-runs the probes on the candidate tree, and code rejects a candidate whose
 * coverage table lacks rows. Plans without `coverage` keep the pre-Stage-1
 * behavior exactly (probes are optional when the fallback planner writes the
 * plan, §3).
 *
 * It also builds the code-side inputs the thin Bulldozer crew works from
 * (§2.6.1): a scope map (per in-scope file: line count plus top-level symbols
 * with line numbers) and the delegation-time snapshot used by the salvage
 * branch to detect that a dead coordinator session left in-scope changes.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';

/** Directories never entered while expanding a bounded_scope entry. */
export const SCOPE_IGNORE = new Set(['.git', 'node_modules', '__pycache__', '.ntg']);

/** Probe hit ceiling enforced at init (§2.4: "its hit count is ≤60"). */
export const MAX_PROBE_HITS = 60;

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.ts', '.mts', '.cjs', '.cts']);

/** Top-level (column 0) declaration patterns for JS-family and Python files. */
const JS_SYMBOL_PATTERNS = [
  /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)/,
];
const PY_SYMBOL_PATTERNS = [/^(?:def|class)\s+([A-Za-z_]\w*)/];

function toPosix(path) {
  return String(path ?? '').replace(/\\/g, '/');
}

/** Normalizes one scope/probe path: posix separators, no leading './'. */
function normalizeEntry(entry) {
  const posix = toPosix(entry).replace(/^\.\//, '');
  return { posix, trimmed: posix.replace(/\/+$/, '') };
}

/**
 * Normalizes bounded_scope to an array of non-empty strings. A single string
 * is one scope entry, never a sequence of characters. Invalid entries fail
 * closed instead of being silently dropped.
 */
export function normalizeBoundedScope(boundedScope) {
  if (boundedScope === undefined || boundedScope === null) return [];
  const entries = Array.isArray(boundedScope) ? boundedScope : [boundedScope];
  return entries.map(entry => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(
        `bounded_scope must be a non-empty string or an array of non-empty strings; got ${JSON.stringify(entry)}`
      );
    }
    return entry;
  });
}

// Defines an own data property even for keys such as "__proto__", whose
// assignment would otherwise invoke Object.prototype's legacy setter.
function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * True when `path` lies inside `boundedScope`: it equals an entry, or an entry
 * is a directory prefix on a whole segment boundary. Pure string logic — no
 * filesystem access, so init can validate probes before any file exists.
 */
export function isPathInScope(path, boundedScope) {
  const target = normalizeEntry(path).trimmed;
  if (!target) return false;
  for (const entry of Array.isArray(boundedScope) ? boundedScope : [boundedScope]) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    const { trimmed } = normalizeEntry(entry);
    if (!trimmed) continue;
    if (target === trimmed || target.startsWith(`${trimmed}/`)) return true;
  }
  return false;
}

// A bounded snapshot alone cannot detect undeclared edits to the rest of the
// project. Hash those files without storing their paths or contents in the ledger.
export function directWorkspaceDigest(scope, { cwd, ledgerPath }) {
  if (!scope.length) throw new Error('Direct work requires an explicit bounded_scope');
  for (const item of scope) {
    if (typeof item !== 'string' || !item.trim() || isAbsolute(item) || item.includes('\\') ||
        normalizeEntry(item).trimmed.split('/').some(part => !part || part === '.' ||
          part === '..' || SCOPE_IGNORE.has(part))) {
      throw new Error(`Invalid direct scope path: ${item}`);
    }
  }
  const ledger = resolve(ledgerPath);
  const internal = new Set([ledger, `${ledger}.lock`, join(dirname(ledger), 'events.jsonl')]);
  const digest = createHash('sha256');
  function visit(dir) {
    const children = readdirSync(join(cwd, dir), { withFileTypes: true });
    for (const entry of children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      const full = join(cwd, path);
      const inside = isPathInScope(path, scope);
      if (internal.has(full) || (entry.isDirectory() && SCOPE_IGNORE.has(entry.name))) {
        if (inside) throw new Error(`Cannot include internal state in direct scope: ${path}`);
        continue;
      }
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isSymbolicLink()) {
        if (inside || scope.some(item => isPathInScope(item, [path]))) {
          throw new Error(`Direct scope cannot traverse a symbolic link: ${path}`);
        }
        digest.update(JSON.stringify([path, 'link', readlinkSync(full)]));
      } else if (entry.isFile() && !inside) {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
        digest.update(JSON.stringify([path, statSync(full).mode, hash]));
      } else if (!entry.isFile()) {
        throw new Error(`Cannot snapshot special file: ${path}`);
      }
    }
  }
  visit('');
  return `sha256:${digest.digest('hex')}`;
}

function walkDirectory(dirRelative, { cwd }, out, unreadable) {
  let entries;
  const absolute = join(cwd, dirRelative);
  try {
    entries = readdirSync(absolute, { withFileTypes: true });
  } catch (error) {
    // A directory that cannot be searched is not an absent directory. Keep
    // it out of the file list, but report it so fingerprint callers can
    // refuse the incomplete snapshot instead of treating it as empty.
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      unreadable.push(dirRelative);
    }
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (SCOPE_IGNORE.has(entry.name)) continue;
    const child = `${dirRelative}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      // A scoped directory entry that is a link is not a regular file. Do
      // not follow it: its presence must invalidate a snapshot rather than
      // silently disappearing (which would look like an approved deletion).
      unreadable.push(child);
    } else if (entry.isDirectory()) {
      walkDirectory(child, { cwd }, out, unreadable);
    } else if (entry.isFile()) {
      out.push(child);
    } else {
      // FIFO, socket, device and other non-regular entries cannot be read as
      // delivered file bytes. Report them without opening them.
      unreadable.push(child);
    }
  }
}

/**
 * Expands bounded_scope entries to repo-relative file paths. Missing entries
 * are skipped (a scoped file may not exist yet — Bobcat creates it) and
 * reported separately so packets can say so instead of implying emptiness.
 *
 * @param {string[]|string} boundedScope
 * @param {{ cwd?: string }} [opts]
 * @returns {{ files: string[], missing: string[], unreadable: string[] }}
 */
export function expandScopeFiles(boundedScope, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const entries = (Array.isArray(boundedScope) ? boundedScope : [boundedScope])
    .filter(entry => typeof entry === 'string' && entry.trim());
  const files = [];
  const missing = [];
  const unreadable = [];
  for (const entry of entries) {
    const { posix, trimmed } = normalizeEntry(entry);
    // A trailing slash declares directory intent. If the entry itself is a
    // non-directory, it must not be reported as a readable file: callers
    // would lstat "name/" and turn the resulting ENOTDIR into an approved
    // deletion (an unchanged empty-map digest).
    const directoryIntent = posix.endsWith('/');
    let stats;
    try {
      // lstat, not stat, and inspect the entry itself before resolving a
      // trailing slash as a directory. A scoped symlink must never be followed
      // into an arbitrary target or mistaken for an approved deletion.
      stats = lstatSync(join(cwd, trimmed || posix));
    } catch (error) {
      // ENOENT means the scoped path is genuinely absent, which is a
      // legitimate deletion/creation path. ENOTDIR for a directory-style
      // entry means a non-directory replaced a component of the scoped
      // directory; that is changed/unreadable content, not a deletion.
      // Access denial (EACCES and other stat failures) means the path may
      // exist but cannot be inspected.
      if (error?.code === 'ENOTDIR' && directoryIntent) unreadable.push(posix);
      else if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') missing.push(posix);
      else unreadable.push(posix);
      continue;
    }
    if (stats.isSymbolicLink()) {
      unreadable.push(posix);
    } else if (stats.isFile()) {
      if (directoryIntent) unreadable.push(posix);
      else files.push(posix);
    } else if (stats.isDirectory()) {
      walkDirectory(trimmed, { cwd }, files, unreadable);
    } else {
      // FIFO, socket, device and other non-regular entries cannot be read as
      // delivered file bytes. Report them without opening them.
      unreadable.push(posix);
    }
  }
  files.sort();
  return {
    files: [...new Set(files)],
    missing: [...new Set(missing)],
    unreadable: [...new Set(unreadable)],
  };
}

/**
 * Missing scoped files are expected, not exceptional. Only text analysis
 * decodes UTF-8; delivery snapshots must preserve every byte.
 */
function readFileBytesResult(path, { cwd }) {
  const directoryIntent = typeof path === 'string' && path.endsWith('/');
  try {
    // Never open a symlink, FIFO, socket or device: only regular file bytes
    // belong in a delivered-tree digest.
    const stats = lstatSync(join(cwd, path));
    if (!stats.isFile()) return { unreadable: true };
    return { bytes: readFileSync(join(cwd, path)) };
  } catch (error) {
    // ENOTDIR for a directory-style entry means a non-directory replaced the
    // scoped directory. That is changed/unreadable content, not a deletion.
    if (error?.code === 'ENOTDIR' && directoryIntent) return { unreadable: true };
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: true };
    return { unreadable: true };
  }
}

function readFileBytes(path, opts) {
  return readFileBytesResult(path, opts).bytes ?? null;
}

function readTextFile(path, opts) {
  return readFileBytes(path, opts)?.toString('utf8') ?? null;
}

/**
 * Builds the code-authored scope map for a milestone packet (§2.4): per
 * in-scope file its line count and its top-level symbols with line numbers.
 *
 * @param {string[]|string} boundedScope
 * @param {{ cwd?: string }} [opts]
 * @returns {{ files: Array<{ path: string, lines: number, symbols: Array<{ name: string, line: number }> }>, missing: string[] }}
 */
export function buildScopeMap(boundedScope, opts = {}) {
  const { files, missing } = expandScopeFiles(boundedScope, opts);
  return {
    files: files.map(path => {
      const text = readTextFile(path, opts);
      if (text === null) return { path, lines: 0, symbols: [] };
      const lines = text.split('\n');
      const isJs = JS_EXTENSIONS.has(toPosix(path).slice(toPosix(path).lastIndexOf('.')));
      const isPy = toPosix(path).endsWith('.py');
      const patterns = isJs ? JS_SYMBOL_PATTERNS : isPy ? PY_SYMBOL_PATTERNS : [];
      const symbols = [];
      if (patterns.length) {
        lines.forEach((line, index) => {
          if (line.startsWith(' ') || line.startsWith('\t')) return;
          for (const pattern of patterns) {
            const match = pattern.exec(line);
            if (match) {
              symbols.push({ name: match[1], line: index + 1 });
              break;
            }
          }
        });
      }
      // A trailing newline does not add a line.
      const lineCount = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
      return { path, lines: lineCount, symbols };
    }),
    missing,
  };
}

/**
 * Pure plan validation for the `coverage` and `verify` fields (§2.4): probe
 * patterns must compile, probe paths must lie inside the milestone's
 * bounded_scope, ids must be unique. Called from validatePlan; the hit-count
 * ceiling needs the filesystem and lives in countProbeHits (init-time).
 *
 * @param {object} plan - the whole plan (goal + milestones)
 * @param {new (message: string) => Error} [errorClass] - validation error class
 * @returns {void} throws on the first violation
 */
export function validateCoverage(plan, errorClass = Error) {
  for (const milestone of plan.milestones) {
    if (milestone.verify !== undefined) {
      if (!Array.isArray(milestone.verify)
        || milestone.verify.some(cmd => typeof cmd !== 'string' || !cmd.trim())) {
        throw new errorClass(
          `Milestone '${milestone.id}' verify must be an array of non-empty command strings`
        );
      }
    }
    if (milestone.coverage === undefined) continue;
    if (!Array.isArray(milestone.coverage)) {
      throw new errorClass(`Milestone '${milestone.id}' coverage must be an array when present`);
    }
    const seen = new Set();
    for (const entry of milestone.coverage) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new errorClass(`Milestone '${milestone.id}' coverage entries must be objects`);
      }
      if (typeof entry.id !== 'string' || !entry.id.trim()) {
        throw new errorClass(
          `Milestone '${milestone.id}' coverage entries need a non-empty string 'id'`
        );
      }
      if (seen.has(entry.id)) {
        throw new errorClass(`Milestone '${milestone.id}' declares duplicate coverage id '${entry.id}'`);
      }
      seen.add(entry.id);
      const probe = entry.probe;
      if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
        throw new errorClass(`Coverage '${milestone.id}/${entry.id}' needs a probe object`);
      }
      try {
        new RegExp(probe.pattern);
      } catch (error) {
        throw new errorClass(
          `Coverage '${milestone.id}/${entry.id}' probe pattern does not compile: ${error.message}`
        );
      }
      if (!Array.isArray(probe.paths) || probe.paths.length === 0
        || probe.paths.some(p => typeof p !== 'string' || !p.trim())) {
        throw new errorClass(
          `Coverage '${milestone.id}/${entry.id}' probe needs a non-empty 'paths' array of strings`
        );
      }
      for (const path of probe.paths) {
        if (!isPathInScope(path, milestone.bounded_scope)) {
          throw new errorClass(
            `Coverage '${milestone.id}/${entry.id}' probe path '${path}' lies outside the milestone's bounded_scope`
          );
        }
      }
    }
  }
}

/**
 * Runs one milestone's coverage probes line-by-line over their paths.
 * Missing files are skipped; probe paths are already scope-validated at init.
 *
 * @param {Array<{ id: string, probe: { pattern: string, paths: string[] } }>} coverage
 * @param {{ cwd?: string }} [opts]
 * @returns {Array<{ coverage_id: string, site: string, text: string }>}
 */
export function runCoverageProbes(coverage, opts = {}) {
  const hits = [];
  if (!Array.isArray(coverage)) return hits;
  for (const entry of coverage) {
    if (!entry || typeof entry !== 'object' || !entry.probe) continue;
    let pattern;
    try {
      pattern = new RegExp(entry.probe.pattern);
    } catch {
      continue;
    }
    for (const path of Array.isArray(entry.probe.paths) ? entry.probe.paths : []) {
      const text = readTextFile(path, opts);
      if (text === null) continue;
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (pattern.test(lines[index])) {
          hits.push({
            coverage_id: entry.id,
            site: `${toPosix(path)}:${index + 1}`,
            text: lines[index].trim(),
          });
        }
      }
    }
  }
  return hits;
}

/**
 * Per-probe hit counts for the init-time ≤60 ceiling (§2.4). Keyed by
 * coverage id so the error can name the noisy probe, not just the milestone.
 *
 * @param {Array<{ id: string, probe: object }>} coverage
 * @param {{ cwd?: string }} [opts]
 * @returns {Record<string, number>}
 */
export function countProbeHits(coverage, opts = {}) {
  const counts = {};
  for (const entry of Array.isArray(coverage) ? coverage : []) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
    counts[entry.id] = runCoverageProbes([entry], opts).length;
  }
  return counts;
}

/**
 * The pre-Zen code check (§2.4 CHECK item 2, Stage 1 slice): every probe hit
 * on the candidate tree — including sites the work itself introduced — must
 * have a coverage-table row with the same coverage_id and site. Rows with an
 * unknown disposition are invalid and reported like missing sites so the
 * packet-correction round can name them.
 *
 * @param {Array<{ coverage_id: string, site: string }>} hits
 * @param {Array<{ coverage_id: string, site: string, disposition: string }>} coverageTable
 * @returns {{ ok: boolean, missing: Array<{ coverage_id: string, site: string, text: string }>, invalid: Array<object> }}
 */
export function checkCoverageTable(hits, coverageTable) {
  const rows = Array.isArray(coverageTable) ? coverageTable : [];
  const keyed = new Set();
  const invalid = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      invalid.push(row);
      continue;
    }
    if (row.disposition !== 'COVERED' && row.disposition !== 'NOT_APPLICABLE') {
      invalid.push(row);
      continue;
    }
    keyed.add(`${row.coverage_id}\u0000${row.site}`);
  }
  const missing = (Array.isArray(hits) ? hits : []).filter(hit =>
    !keyed.has(`${hit.coverage_id}\u0000${hit.site}`));
  return { ok: missing.length === 0 && invalid.length === 0, missing, invalid };
}

/**
 * Stage 2 test-integrity scan (§2.4 CHECK item 3): path shapes treated as
 * test files. A test directory segment, or the common `*.test.*`,
 * `*.spec.*`, `test_*`, `*_test.*` file conventions.
 */
export const TEST_FILE_RE = new RegExp(
  '(^|/)(tests?|__tests__|spec|specs)(/|$)'
  + '|\\.(?:test|spec)\\.[cm]?[jt]s$'
  + '|(^|/)test_[^/]+$'
  + '|(^|/)[^/]+_test\\.[cm]?[jt]s$'
);

/**
 * Lines that suppress or narrow tests: framework call forms (`it.skip(`,
 * `test.only(`, `t.todo(`), option forms (`{ skip: true }`) and Python
 * decorator forms (`@pytest.mark.skip`). Prose uses of the bare words never
 * match because each pattern requires call, option or decorator shape.
 */
export const TEST_SUPPRESSION_RES = Object.freeze([
  /(?:^|[^.\w$])(?:it|test|describe|spec|t)\.(?:skip|only|todo)\s*\(/,
  /\b(?:skip|todo)\s*:\s*(?:true|'[^']*'|"[^"]*")/,
  /^\s*@.*\b(?:skip|skipif)\b/,
]);

function testSuppressionLines(text) {
  const found = new Set();
  for (const line of text.split('\n')) {
    if (TEST_SUPPRESSION_RES.some(re => re.test(line))) found.add(line.trim());
  }
  return [...found].sort();
}

/**
 * Baseline for the test-integrity check (§2.4 CHECK item 3): every test-shaped
 * in-scope file with its suppression lines at delegation time. Files without
 * markers are recorded with an empty list so a later deletion is visible.
 *
 * @param {string[]|string} boundedScope
 * @param {{ cwd?: string }} [opts]
 * @returns {{ files: Record<string, string[]> }}
 */
export function snapshotTestIntegrity(boundedScope, opts = {}) {
  const { files } = expandScopeFiles(boundedScope, opts);
  const snapshots = {};
  for (const path of files) {
    if (!TEST_FILE_RE.test(path)) continue;
    const text = readTextFile(path, opts);
    if (text === null) continue; // deletions surface through the presence diff
    setOwn(snapshots, path, testSuppressionLines(text));
  }
  return { files: snapshots };
}

/**
 * The test-integrity check itself: compares the current tree against the
 * delegation-time baseline. Flags test files that disappeared and suppression
 * lines that were not in the baseline — including every marker of a newly
 * created test file. Comparing trimmed line text (not line numbers) keeps a
 * marker from being flagged merely because lines shifted above it.
 *
 * @param {string[]|string} boundedScope
 * @param {{ files: Record<string, string[]> }} before - snapshotTestIntegrity output
 * @param {{ cwd?: string }} [opts]
 * @returns {{ ok: boolean, deleted_files: string[], new_markers: Array<{ file: string, text: string }> }}
 */
export function checkTestIntegrity(boundedScope, before, opts = {}) {
  const beforeFiles = before?.files ?? {};
  const currentFiles = snapshotTestIntegrity(boundedScope, opts).files;
  const deleted_files = Object.keys(beforeFiles).filter(path => !Object.hasOwn(currentFiles, path));
  const new_markers = [];
  for (const [path, markers] of Object.entries(currentFiles)) {
    const existing = new Set(beforeFiles[path] ?? []);
    for (const text of markers) {
      if (!existing.has(text)) new_markers.push({ file: path, text });
    }
  }
  return { ok: deleted_files.length === 0 && new_markers.length === 0, deleted_files, new_markers };
}

/**
 * Digest snapshot of the in-scope files, taken before Bulldozer is invoked.
 * The salvage trigger (§2.6.5) compares two snapshots to decide whether a
 * transport death left salvageable work behind.
 *
 * @param {string[]|string} boundedScope
 * @param {{ cwd?: string }} [opts]
 * @returns {{ files: Record<string, string> }}
 */
export function snapshotScope(boundedScope, opts = {}) {
  const { files, unreadable: expansionUnreadable } = expandScopeFiles(boundedScope, opts);
  const digests = {};
  const unreadable = [...expansionUnreadable];
  for (const path of files) {
    const result = readFileBytesResult(path, opts);
    // An existing in-scope file that cannot be read is not a missing file.
    // Keep it out of the digest, but report it so fingerprint callers can
    // refuse the incomplete snapshot instead of treating it as empty.
    if (result.unreadable) {
      unreadable.push(path);
      continue;
    }
    if (result.missing) continue;
    setOwn(digests, path, `sha256:${createHash('sha256').update(result.bytes).digest('hex')}`);
  }
  const snapshot = { files: digests };
  // Digest integrity metadata, not part of the persisted snapshot shape.
  Object.defineProperty(snapshot, 'unreadable', {
    value: [...new Set(unreadable)],
    enumerable: false,
  });
  return snapshot;
}

/**
 * Diff of two scope snapshots: content changes plus newly created files.
 * Removed files count as changed — a rewrite is not "no work happened".
 *
 * @param {{ files: Record<string, string> }} before
 * @param {{ files: Record<string, string> }} after
 * @returns {{ changed: string[], added: string[] }}
 */
export function scopeChanges(before, after) {
  const beforeFiles = before?.files ?? {};
  const afterFiles = after?.files ?? {};
  const changed = [];
  const added = [];
  for (const [path, digest] of Object.entries(afterFiles)) {
    if (!Object.hasOwn(beforeFiles, path)) added.push(path);
    else if (beforeFiles[path] !== digest) changed.push(path);
  }
  for (const path of Object.keys(beforeFiles)) {
    if (!Object.hasOwn(afterFiles, path)) changed.push(path);
  }
  return { changed, added };
}
