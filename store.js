/**
 * File-backed skill store for dsh-skill-evolve.
 *
 * Only skills owned by this plugin (`managed_by: dsh-skill-evolve`) are
 * mutated. Writes are validated, backed up before modification, audited,
 * and reversible. Archiving moves a skill under `.skill-evolve/archive/`;
 * nothing in this module deletes a skill.
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync, copyFileSync, openSync, closeSync, unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

export const PLUGIN_ID = 'dsh-skill-evolve';
export const MAX_SKILL_CHARS = 16000;
/** Hard ceiling on top-level `## ` sections in one managed skill. */
export const MAX_SKILL_SECTIONS = 24;
export const DEFAULT_MAX_DESCRIPTION = 60;
// Must be a valid DSH skill name, not merely a filesystem-safe name. DSH's
// skill provider rejects underscores and consecutive hyphens, so a skill
// written under such a name would be silently absent from every catalog.
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_CHARS = 64;

/** Return an error string for an invalid skill name, otherwise an empty string. */
export function validateSkillName(name) {
  const s = String(name ?? '').trim();
  if (s === '')
    return '技能名为空';
  if (s.length > MAX_NAME_CHARS || !NAME_RE.test(s))
    return '技能名必须为 1–64 位小写字母、数字和单个连字符组成的分段（如 code-review），不能有下划线或连续连字符';
  return '';
}

/** Validate a one-line description. */
export function validateDescription(description, maxChars = DEFAULT_MAX_DESCRIPTION) {
  const s = String(description ?? '').trim();
  const max = Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_MAX_DESCRIPTION;
  if (s === '')
    return 'description 为空';
  if (s.length > max)
    return `description ${s.length} 字符，超过上限 ${max}`;
  if (/[\r\n]/.test(s))
    return 'description 必须为单行';
  return '';
}

/**
 * Validate a bundled support-file path. Support files live only in the four
 * known subdirectories of one owned skill; reject traversal, device names and
 * dot-only names before the model's proposal is ever applied.
 */
export function validateSupportFilePath(path) {
  const rel = String(path ?? '').trim();
  if (rel === '' || rel.length > 200)
    return 'support file 路径为空或过长';
  const match = /^(references|templates|scripts|assets)\/([A-Za-z0-9._-]+)$/.exec(rel);
  if (!match || /^\.+$/.test(match[2]) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(match[2]))
    return `support file 路径非法「${rel}」（只允许 references/ templates/ scripts/ assets/ 下的普通文件名）`;
  return '';
}

function bigrams(text) {
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1)
    set.add(s.slice(i, i + 2));
  if (s.length === 1)
    set.add(s);
  return set;
}

/** Dice/Jaccard-style overlap used to reject near-duplicate descriptions. */
export function descriptionSimilarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0)
    return 0;
  let shared = 0;
  for (const gram of left)
    if (right.has(gram))
      shared += 1;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * Section-level similarity thresholds for the guard on `patchSkill` section
 * appends. Calibrated on the historical tool-call-reliability edits: the
 * duplicated "Repeated-Call Stop Rule" family lands at a body-trigram
 * containment of 0.33–0.42 and the paraphrased "Repeated Read and Patch
 * Loops / Loop Guard" pair at 0.25 with a similar heading, while a genuine
 * deepening of an existing "Verification" section stays around 0.21 even
 * when the heading is identical. Only the section body (heading line
 * removed) is compared.
 */
export const SECTION_DUPLICATE_CONTAINMENT = 0.33;
export const SECTION_DUPLICATE_HEADING = 0.35;
export const SECTION_WEAK_CONTAINMENT = 0.25;
export const SECTION_WEAK_HEADING = 0.5;
export const SECTION_DUPLICATE_MIN_GRAMS = 24;

/** Text of one section without its `## ` heading line, for body-only similarity. */
function sectionBodyText(sectionText) {
  return String(sectionText ?? '').replace(/^##[^\n]*\n?/, '');
}

/** Split a skill body into top-level `## ` sections (heading + body). */
export function parseTopSections(body) {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const sections = [];
  const heads = [];
  // Walk line by line so `##` inside fenced code samples is never mistaken
  // for a real top-level section.
  let offset = 0;
  let fence = null;
  for (const line of text.split('\n')) {
    const fenceMatch = line.match(/^\s*(```|~~~)/);
    if (fenceMatch) {
      if (fence === null)
        fence = fenceMatch[1];
      else if (fenceMatch[1] === fence)
        fence = null;
      offset += line.length + 1;
      continue;
    }
    if (fence === null) {
      const match = line.match(/^##\s+(.+?)\s*#*\s*$/);
      if (match)
        heads.push({ index: offset, title: match[1].trim() });
    }
    offset += line.length + 1;
  }
  if (heads.length === 0) {
    const trimmed = text.trim();
    if (trimmed !== '')
      sections.push({ title: '', text: trimmed });
    return sections;
  }
  const leading = text.slice(0, heads[0].index).trim();
  if (leading !== '')
    sections.push({ title: '', text: leading });
  for (let i = 0; i < heads.length; i += 1) {
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    sections.push({
      title: heads[i].title,
      text: text.slice(heads[i].index, end).trim(),
    });
  }
  return sections;
}

function compactForSimilarity(text) {
  return String(text ?? '').toLowerCase().normalize('NFKC')
    .replace(/[\s`#>*_\-—–:：;；,，.。!！?？"'“”‘’()（）\[\]【】|/\\]+/g, '');
}

function charTrigrams(text) {
  const set = new Set();
  for (let i = 0; i + 2 < text.length; i += 1)
    set.add(text.slice(i, i + 3));
  return set;
}

function headingTokens(title) {
  return String(title ?? '').toLowerCase().normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function setJaccard(left, right) {
  if (left.size === 0 || right.size === 0)
    return 0;
  let shared = 0;
  for (const item of left)
    if (right.has(item))
      shared += 1;
  return shared / (left.size + right.size - shared);
}

export function sectionHeadingSimilarity(a, b) {
  const leftTokens = new Set(headingTokens(a));
  const rightTokens = new Set(headingTokens(b));
  if (leftTokens.size === 0 || rightTokens.size === 0)
    return 0;
  const tokenJaccard = setJaccard(leftTokens, rightTokens);
  const leftGrams = charTrigrams(compactForSimilarity(a));
  const rightGrams = charTrigrams(compactForSimilarity(b));
  let shared = 0;
  for (const gram of leftGrams)
    if (rightGrams.has(gram))
      shared += 1;
  const minimum = Math.min(leftGrams.size, rightGrams.size);
  const trigramContainment = minimum === 0 ? 0 : shared / minimum;
  return Math.max(tokenJaccard, tokenJaccard * 0.5 + trigramContainment * 0.5);
}

function rounded(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Find an existing top-level section that already covers a proposed appended
 * section (near-duplicate wording included). Returns match details or null.
 */
export function findNearDuplicateSection(existingBody, addition) {
  const existing = parseTopSections(existingBody);
  const incoming = parseTopSections(addition);
  let best = null;
  for (const candidate of incoming) {
    const candidateGrams = charTrigrams(compactForSimilarity(sectionBodyText(candidate.text)));
    if (candidateGrams.size === 0)
      continue;
    for (const old of existing) {
      if (old.title === '' || candidate.title === '')
        continue;
      const oldGrams = charTrigrams(compactForSimilarity(sectionBodyText(old.text)));
      if (oldGrams.size === 0)
        continue;
      let shared = 0;
      for (const gram of candidateGrams)
        if (oldGrams.has(gram))
          shared += 1;
      const containment = shared / Math.min(candidateGrams.size, oldGrams.size);
      const headingSim = sectionHeadingSimilarity(candidate.title, old.title);
      // Empirical bands (see the thresholds comment above): every historical
      // duplicate pair sits at containment >= 0.25 with heading similarity
      // >= 0.40, while the genuine Verification deepening sits at ~0.21 with
      // an identical heading. Containment is the primary signal; heading
      // similarity only has to clear a low floor so same-topic paraphrases
      // ("Repeated Read and Patch Loops" vs "... Loop Guard") are caught and
      // differently-named workflow sections sharing generic numbered-prose
      // trigrams are not. Very short sections carry too few trigrams for the
      // ratio to mean anything, so long enough bodies only.
      const comparable = Math.min(candidateGrams.size, oldGrams.size) >= SECTION_DUPLICATE_MIN_GRAMS;
      const nearDuplicate = comparable
        && ((containment >= SECTION_DUPLICATE_CONTAINMENT && headingSim >= SECTION_DUPLICATE_HEADING)
          || (containment >= SECTION_WEAK_CONTAINMENT && headingSim >= SECTION_WEAK_HEADING));
      if (!nearDuplicate)
        continue;
      const score = containment + headingSim;
      if (best === null || score > best.score) {
        best = {
          score,
          title: old.title,
          incomingTitle: candidate.title,
          containment: rounded(containment),
          headingSimilarity: rounded(headingSim),
        };
      }
    }
  }
  if (best === null)
    return null;
  return {
    title: best.title,
    incomingTitle: best.incomingTitle,
    containment: best.containment,
    headingSimilarity: best.headingSimilarity,
  };
}

/** Number of named top-level `## ` sections in a body (fence-aware). */
export function topSectionCount(body) {
  return parseTopSections(body).filter((section) => section.title !== '').length;
}

/** Timestamp safe for use inside a file or directory name. */
export function fileStamp(date = new Date()) {
  return new Date(date).toISOString().replace(/[:.]/g, '-');
}

/**
 * Short fingerprint of a SKILL.md's raw text. Handed to the model with the
 * inventory and required back as `base_hash` for in-place edits, so a write
 * is only accepted against the exact content the model was shown
 * (read-before-write).
 */
export function skillHash(raw) {
  return createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/** Split normalized raw text into its verbatim frontmatter prefix and body. */
function splitRaw(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n'))
    return { front: '', body: text };
  const end = text.indexOf('\n---', 4);
  if (end === -1)
    return { front: '', body: text };
  let cut = end + 4;
  if (text[cut] === '\n')
    cut += 1;
  return { front: text.slice(0, cut), body: text.slice(cut) };
}

/**
 * Update only the given fields inside an existing frontmatter block, leaving
 * every other line (unknown keys, comments, user metadata) untouched.
 */
function updateFrontmatter(front, updates) {
  if (front === '')
    return front;
  const lines = front.replace(/\n$/, '').split('\n');
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null || value === '')
      continue;
    const line = `${key}: ${yamlScalar(value)}`;
    const index = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (index >= 0 && index < lines.length - 1)
      lines[index] = line;
    else
      lines.splice(lines.length - 1, 0, line);
  }
  return `${lines.join('\n')}\n`;
}

/** Occurrence count of a literal substring. */
function countOccurrences(haystack, needle) {
  if (needle === '')
    return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1)
      return count;
    count += 1;
    from = at + needle.length;
  }
}

/** Synchronous sleep used only while waiting for the cross-process state lock. */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Atomics may be unavailable in exotic runtimes; busy-wait instead.
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin */ }
  }
}

function yamlScalar(value) {
  const s = String(value ?? '');
  if (s === '')
    return '""';
  if (/^(true|false|null|yes|no|on|off|\d+(\.\d+)?)$/i.test(s) || /[:#\[\]{}&*!|>'"%@`,]/.test(s) || /^\s|\s$/.test(s))
    return JSON.stringify(s);
  return s;
}

function parseScalar(raw) {
  let s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      return JSON.parse(s.startsWith("'") ? '"' + s.slice(1, -1).replace(/"/g, '\\"') + '"' : s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (/^(true|yes)$/i.test(s))
    return true;
  if (/^(false|no)$/i.test(s))
    return false;
  return s;
}

/** Split a SKILL.md document into its simple YAML frontmatter and Markdown body. */
export function parseFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) {
    return { data: {}, body: text };
  }
  const end = text.indexOf('\n---', 4);
  if (end === -1)
    return { data: {}, body: text };
  const header = text.slice(4, end);
  let rest = text.slice(end + 4);
  if (rest.startsWith('\n'))
    rest = rest.slice(1);
  const data = {};
  let currentKey = null;
  for (const line of header.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#'))
      continue;
    const m = line.match(/^([A-Za-z0-9_-]+):(?:\s*(.*))?$/);
    if (!m) {
      if (currentKey !== null && line.startsWith(' ')) {
        const item = line.trim();
        if (item.startsWith('-'))
          data[currentKey] = (Array.isArray(data[currentKey]) ? data[currentKey] : []).concat(item.slice(1).trim());
      }
      continue;
    }
    currentKey = m[1];
    const value = m[2] ?? '';
    data[currentKey] = value.trim() === '' ? '' : parseScalar(value);
  }
  return { data, body: rest };
}

/** Serialize frontmatter using the key names the plugin has always written. */
export function stringifySkill({ data, body }) {
  const keys = ['name', 'description', 'version', 'author', 'managed_by', 'category', 'pinned', 'cron', 'created_at', 'updated_at'];
  const lines = ['---'];
  for (const key of keys) {
    if (data[key] !== undefined && data[key] !== null && data[key] !== '')
      lines.push(`${key}: ${yamlScalar(data[key])}`);
  }
  lines.push('---');
  return lines.join('\n') + '\n' + String(body ?? '').replace(/^\n+/, '').replace(/\s*$/, '\n');
}

/** Normalize loaded state and keep user-added fields intact. */
function normalizeState(loaded) {
  const state = loaded && typeof loaded === 'object' ? loaded : {};
  if (!state.skills || typeof state.skills !== 'object' || Array.isArray(state.skills))
    state.skills = {};
  if (!state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions))
    state.sessions = {};
  if (!Array.isArray(state.signals))
    state.signals = [];
  if (!Array.isArray(state.pendingProposals))
    state.pendingProposals = [];
  if (!state.curator || typeof state.curator !== 'object')
    state.curator = {};
  if (state.curator.lastRunAt === undefined)
    state.curator.lastRunAt = null;
  if (state.curator.lastRunSummary === undefined)
    state.curator.lastRunSummary = '';
  if (state.curator.runCount === undefined)
    state.curator.runCount = 0;
  if (!state.memoryWrites || typeof state.memoryWrites !== 'object' || Array.isArray(state.memoryWrites))
    state.memoryWrites = {};
  if (!Array.isArray(state.watches))
    state.watches = [];
  if (!state.outcomes || typeof state.outcomes !== 'object' || Array.isArray(state.outcomes))
    state.outcomes = {};
  return state;
}

export class SkillStore {
  /** Re-entrancy depth for the state lock (saveState may be called from a locked section). */
  #lockDepth = 0;
  /** Re-entrancy depth for the cross-process skill-mutation lock. */
  #skillLockDepth = 0;
  /** Sibling temp-file counter (avoids pid reuse collisions on the same millisecond). */
  #tmpSeq = 0;

  /**
   * @param {object} options
   * @param {string} options.skillsRoot directory holding one folder per skill
   * @param {string} options.logsRoot directory holding state, audit and reports
   */
  constructor({ skillsRoot, logsRoot }) {
    if (typeof skillsRoot !== 'string' || skillsRoot.trim() === '')
      throw new Error('SkillStore needs a skillsRoot directory');
    if (typeof logsRoot !== 'string' || logsRoot.trim() === '')
      throw new Error('SkillStore needs a logsRoot directory');
    const skills = resolve(skillsRoot.trim());
    const logs = resolve(logsRoot.trim());
    const root = join(skills, '.skill-evolve');
    this.paths = {
      skillsRoot: skills,
      logRoot: logs,
      stateFile: join(logs, 'state.json'),
      auditFile: join(logs, 'audit.jsonl'),
      reportsRoot: join(logs, 'reports'),
      internalRoot: root,
      versionsRoot: join(root, 'versions'),
      archiveRoot: join(root, 'archive'),
    };
    mkdirSync(skills, { recursive: true });
    mkdirSync(logs, { recursive: true });
    this.state = this.#loadState();
  }

  #loadState() {
    try {
      if (!existsSync(this.paths.stateFile))
        return normalizeState({});
      return normalizeState(JSON.parse(readFileSync(this.paths.stateFile, 'utf8')));
    } catch {
      // Keep a copy of a corrupt state file instead of silently overwriting it.
      try {
        const bad = `${this.paths.stateFile}.corrupt-${Date.now()}`;
        renameSync(this.paths.stateFile, bad);
      } catch {}
      return normalizeState({});
    }
  }

  /** Read the on-disk state without touching `this.state` (under the lock). */
  #diskState() {
    try {
      if (!existsSync(this.paths.stateFile))
        return null;
      return normalizeState(JSON.parse(readFileSync(this.paths.stateFile, 'utf8')));
    } catch {
      return null;
    }
  }

  /**
   * Merge append-only data from another writer's state into ours before a
   * save, so two live plugin instances cannot silently drop each other's
   * signals or skill counters. Pending proposals are deliberately NOT merged:
   * removing one must stay removed.
   */
  #mergeDiskState(disk) {
    const signalMap = new Map();
    for (const sig of [...(disk.signals ?? []), ...(this.state.signals ?? [])]) {
      if (!sig || typeof sig !== 'object')
        continue;
      const key = [sig.at, sig.agentId, sig.kind, sig.signature].join('|');
      if (!signalMap.has(key))
        signalMap.set(key, sig);
    }
    this.state.signals = [...signalMap.values()]
      .sort((a, b) => Number(a.at) - Number(b.at) || 0)
      .slice(-2000);

    const diskSkills = disk.skills ?? {};
    const mine = this.state.skills ?? {};
    for (const name of new Set([...Object.keys(diskSkills), ...Object.keys(mine)])) {
      const left = diskSkills[name];
      const right = mine[name];
      if (!left || !right) {
        if (!right && left)
          mine[name] = left;
        continue;
      }
      // Archiving/restoring is a state transaction at its own timestamp. An
      // archived record that was renamed out of the skills root keeps its old
      // activity stamp, so comparing activity alone let a stale in-memory
      // 'active' copy resurrect it on the next save. Prefer the record whose
      // transaction is newer, and on an exact tie prefer the archived copy.
      const stateAt = (rec) => {
        const activity = Date.parse(rec.lastActivityAt ?? rec.createdAt ?? 0) || 0;
        const archived = rec.state === 'archived' ? (Date.parse(rec.archivedAt ?? 0) || 0) : 0;
        return Math.max(activity, archived);
      };
      const leftAt = stateAt(left);
      const rightAt = stateAt(right);
      let newer;
      let older;
      if (rightAt > leftAt) {
        [newer, older] = [right, left];
      } else if (leftAt > rightAt) {
        [newer, older] = [left, right];
      } else if (left.state === 'archived' && right.state !== 'archived') {
        [newer, older] = [left, right];
      } else {
        [newer, older] = [right, left];
      }
      const merged = {
        ...older,
        ...newer,
        useCount: Math.max(Number(left.useCount ?? 0) || 0, Number(right.useCount ?? 0) || 0),
      };
      // Counters and anchors merge as a union, not winner-takes-all: a stale
      // writer must not drop a use or a timestamp another live instance
      // already recorded. The state itself (active/archived) comes from the
      // record with the more recent activity stamp.
      const latest = (...values) => {
        let best;
        let bestAt = -Infinity;
        for (const v of values) {
          const t = typeof v === 'string' ? Date.parse(v) : NaN;
          if (!Number.isNaN(t) && t > bestAt) {
            best = v;
            bestAt = t;
          }
        }
        return best;
      };
      const earliest = (...values) => {
        let best;
        let bestAt = Infinity;
        for (const v of values) {
          const t = typeof v === 'string' ? Date.parse(v) : NaN;
          if (!Number.isNaN(t) && t < bestAt) {
            best = v;
            bestAt = t;
          }
        }
        return best;
      };
      const lastUsedAt = latest(left.lastUsedAt, right.lastUsedAt);
      if (lastUsedAt !== undefined)
        merged.lastUsedAt = lastUsedAt;
      else
        delete merged.lastUsedAt;
      const lastActivityAt = latest(left.lastActivityAt, right.lastActivityAt, lastUsedAt);
      if (lastActivityAt !== undefined)
        merged.lastActivityAt = lastActivityAt;
      const createdAt = earliest(left.createdAt, right.createdAt);
      if (createdAt !== undefined)
        merged.createdAt = createdAt;
      // A restore/create makes a record active again; do not let the older
      // archive fields leak back through the spread.
      if (merged.state === 'active') {
        delete merged.archivedAt;
        delete merged.archiveReason;
        delete merged.archivedTo;
      }
      mine[name] = merged;
    }
    this.state.skills = mine;
  }

  /**
   * Serialize state writes across plugin instances with an O_EXCL lock file.
   * Re-entrant within this instance; a lock older than 30 s is treated as
   * stale (a crashed writer) and reclaimed.
   */
  #acquireStateLock() {
    if (this.#lockDepth > 0) {
      this.#lockDepth += 1;
      return () => { this.#lockDepth -= 1; };
    }
    const lockFile = `${this.paths.stateFile}.lock`;
    mkdirSync(dirname(lockFile), { recursive: true });
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const fd = openSync(lockFile, 'wx');
        closeSync(fd);
        this.#lockDepth = 1;
        return () => {
          this.#lockDepth = 0;
          try { unlinkSync(lockFile); } catch {}
        };
      } catch (error) {
        if (error?.code !== 'EEXIST')
          throw error;
        try {
          if (Date.now() - statSync(lockFile).mtimeMs > 30000)
            unlinkSync(lockFile);
        } catch {}
        if (Date.now() > deadline)
          throw new Error('状态文件锁超时（5s）：另一个进程可能持有 state.json.lock');
        sleepSync(20);
      }
    }
  }

  /**
   * Serialize whole skill-package mutations (create/patch/archive/restore/
   * rollback/support-file writes) across plugin processes with an O_EXCL lock.
   * Re-entrant per instance; a lock older than 60 s is reclaimed.
   */
  #withSkillLock(fn) {
    if (this.#skillLockDepth > 0) {
      this.#skillLockDepth += 1;
      try {
        return fn();
      } finally {
        this.#skillLockDepth -= 1;
      }
    }
    const lockFile = join(this.paths.logRoot, 'skill-evolve.write.lock');
    mkdirSync(this.paths.logRoot, { recursive: true });
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        const fd = openSync(lockFile, 'wx');
        closeSync(fd);
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST')
          throw error;
        try {
          if (Date.now() - statSync(lockFile).mtimeMs > 60000)
            unlinkSync(lockFile);
        } catch {}
        if (Date.now() > deadline)
          throw new Error('技能写入锁超时（10s）：另一个进程正在修改技能库');
        sleepSync(25);
      }
    }
    this.#skillLockDepth = 1;
    try {
      return fn();
    } finally {
      this.#skillLockDepth = 0;
      try { unlinkSync(lockFile); } catch {}
    }
  }

  /** Persist state atomically: lock, merge the latest disk view, temp+rename. */
  saveState() {
    mkdirSync(this.paths.logRoot, { recursive: true });
    const release = this.#acquireStateLock();
    try {
      const disk = this.#diskState();
      if (disk !== null)
        this.#mergeDiskState(disk);
      this.#tmpSeq += 1;
      const temp = `${this.paths.stateFile}.${process.pid}.${this.#tmpSeq}.tmp`;
      writeFileSync(temp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      renameSync(temp, this.paths.stateFile);
    } finally {
      release();
    }
    return this.state;
  }

  #safeChild(root, ...segments) {
    const target = join(root, ...segments);
    const normalizedRoot = root.replace(/[\\/]+$/, '') + (root.includes('\\') ? '\\' : '/');
    if (!target.startsWith(normalizedRoot))
      throw new Error(`路径越界：${target}`);
    return target;
  }

  #skillDir(name) {
    const err = validateSkillName(name);
    if (err)
      throw new Error(err);
    return this.#safeChild(this.paths.skillsRoot, name);
  }

  #readSkillDir(name) {
    const dir = this.#safeChild(this.paths.skillsRoot, name);
    const file = join(dir, 'SKILL.md');
    if (!existsSync(file))
      return null;
    const raw = readFileSync(file, 'utf8');
    const parsed = parseFrontmatter(raw);
    const description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
    const bytes = parsed.body.replace(/\s+/g, '').length;
    return {
      name: typeof parsed.data.name === 'string' && parsed.data.name !== '' ? parsed.data.name : name,
      dir,
      file,
      description,
      body: parsed.body,
      raw,
      data: parsed.data,
      bytes: Buffer.byteLength(raw, 'utf8'),
      mtimeMs: statSync(file).mtimeMs,
    };
  }

  /** All readable SKILL.md directories, regardless of owner. */
  scanSkills() {
    let entries;
    try {
      entries = readdirSync(this.paths.skillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const skills = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.'))
        continue;
      if (validateSkillName(entry.name))
        continue;
      try {
        const skill = this.#readSkillDir(entry.name);
        if (skill !== null)
          skills.push(skill);
      } catch {}
    }
    return skills;
  }

  readSkill(name) {
    if (validateSkillName(String(name ?? '').trim()))
      return null;
    try {
      return this.#readSkillDir(String(name).trim());
    } catch {
      return null;
    }
  }

  /** Read one support file of a skill (path validated), or null when absent. */
  readSupportFile(name, path) {
    const cleanName = String(name ?? '').trim();
    if (validateSkillName(cleanName))
      return null;
    const rel = String(path ?? '').replace(/\\/g, '/');
    if (validateSupportFilePath(rel))
      return null;
    const skill = this.readSkill(cleanName);
    if (skill === null)
      return null;
    const target = this.#safeChild(skill.dir, ...rel.split('/'));
    if (!existsSync(target))
      return null;
    try {
      return readFileSync(target, 'utf8');
    } catch {
      return null;
    }
  }

  /** Delete a rollback-created backup directory; only used by the curator's
   *  own transaction to undo its own just-performed actions (not the archive). */
  discardBackup(dirPath) {
    const versionsRoot = this.paths.versionsRoot;
    if (typeof dirPath !== 'string' || !dirPath.startsWith(versionsRoot))
      return false;
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  managedSkills() {
    return this.scanSkills().filter((s) => s.data?.managed_by === PLUGIN_ID);
  }

  /**
   * Record that a skill was actually loaded/used by an agent.
   *
   * `useCount` — and the derived `lastUsedAt` / `lastActivityAt` — is the
   * anchor the curator ages skills by. Without this, "never used" and "only
   * written" are indistinguishable and the archiver acts on a guess.
   *
   * @returns {boolean} whether the skill exists and the use was recorded
   */
  recordUse(name, { source = 'load', agentId = null } = {}) {
    const cleanName = String(name ?? '').trim();
    if (validateSkillName(cleanName))
      return false;
    const existing = this.state.skills?.[cleanName];
    if (!existing && this.readSkill(cleanName) === null)
      return false;
    const now = new Date().toISOString();
    const base = existing ?? { name: cleanName, createdAt: now, state: 'active' };
    this.state.skills[cleanName] = {
      ...base,
      name: cleanName,
      useCount: (Number(base.useCount ?? 0) || 0) + 1,
      lastUsedAt: now,
      lastActivityAt: now,
      lastUseSource: String(source ?? '').slice(0, 40),
      ...(agentId === null ? {} : { lastUsedBy: String(agentId).slice(0, 80) }),
    };
    this.saveState();
    return true;
  }

  createSkill(options) {
    return this.#withSkillLock(() => this.#createSkillLocked(options));
  }

  #createSkillLocked({ name, description, body, extra = {}, supportFiles = [] }) {
    const cleanName = String(name ?? '').trim();
    const nameErr = validateSkillName(cleanName);
    if (nameErr)
      throw new Error(nameErr);
    const descErr = validateDescription(description);
    if (descErr)
      throw new Error(descErr);
    const content = String(body ?? '').trim();
    if (content === '')
      throw new Error('技能正文为空');
    if (content.length > MAX_SKILL_CHARS)
      throw new Error(`技能正文 ${content.length} 字符，超过上限 ${MAX_SKILL_CHARS}`);
    const dir = this.#skillDir(cleanName);
    if (existsSync(dir))
      throw new Error(`技能 ${cleanName} 已存在`);
    const now = new Date().toISOString();
    const data = {
      name: cleanName,
      description: String(description).trim(),
      version: '0.1.0',
      author: 'DSH-Skill-Evolve',
      managed_by: PLUGIN_ID,
      created_at: now,
      ...Object.fromEntries(Object.entries(extra).filter(([key, value]) => key !== 'name' && key !== 'description' && value !== undefined && value !== null && value !== '')),
    };
    // Stage the whole package in a hidden sibling and rename it into place, so
    // a failure halfway through support files never leaves a half skill.
    const staging = this.#safeChild(
      this.paths.skillsRoot,
      `.staging-${cleanName}-${process.pid}-${Date.now().toString(36)}`,
    );
    try {
      mkdirSync(staging, { recursive: true });
      writeFileSync(join(staging, 'SKILL.md'), stringifySkill({ data, body: content }), { flag: 'wx', encoding: 'utf8' });
      for (const support of supportFiles) {
        const rel = String(support?.path ?? '').replace(/\\/g, '/');
        const pathErr = validateSupportFilePath(rel);
        if (pathErr)
          throw new Error(pathErr);
        const target = this.#safeChild(staging, ...rel.split('/'));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, String(support?.content ?? ''), { flag: 'wx', encoding: 'utf8' });
      }
      renameSync(staging, dir);
    } catch (error) {
      try { rmSync(staging, { recursive: true, force: true }); } catch {}
      throw error;
    }
    const file = join(dir, 'SKILL.md');
    const raw = readFileSync(file, 'utf8');
    this.state.skills[cleanName] = {
      ...(this.state.skills[cleanName] ?? {}),
      name: cleanName,
      useCount: this.state.skills[cleanName]?.useCount ?? 0,
      createdAt: now,
      lastActivityAt: now,
      state: 'active',
      managedBy: PLUGIN_ID,
      description: data.description,
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
    delete this.state.skills[cleanName].archivedAt;
    delete this.state.skills[cleanName].archiveReason;
    delete this.state.skills[cleanName].archivedTo;
    this.saveState();
    return { name: cleanName, path: file, dir, createdAt: now };
  }

  /** Copy SKILL.md into the version history and return the backup path. */
  #backupSkillFile(name, raw) {
    const backupDir = join(this.paths.versionsRoot, name);
    mkdirSync(backupDir, { recursive: true });
    const ts = fileStamp(new Date());
    let backupFile = join(backupDir, `${ts}.md`);
    let counter = 1;
    while (existsSync(backupFile))
      backupFile = join(backupDir, `${ts}-${counter++}.md`);
    writeFileSync(backupFile, raw, 'utf8');
    return backupFile;
  }

  /** Copy a support file into the version history before it is overwritten. */
  #backupSupportFile(name, rel, target) {
    const segments = rel.split('/');
    const backupDir = join(this.paths.versionsRoot, name, 'supports', fileStamp(new Date()), ...segments.slice(0, -1));
    mkdirSync(backupDir, { recursive: true });
    let dest = join(backupDir, segments[segments.length - 1]);
    let counter = 1;
    while (existsSync(dest)) {
      const stem = segments[segments.length - 1].replace(/(\.[^.]+)?$/, '');
      const ext = segments[segments.length - 1].slice(stem.length);
      dest = join(backupDir, `${stem}-${counter++}${ext}`);
    }
    copyFileSync(target, dest);
    return dest;
  }

  /**
   * Edit an existing skill in place, with optional support-file updates.
   *
   * Supported changes (combined in one transaction):
   *   - `edits: [{ old_text, new_text }]` — literal replacements in the body;
   *     every old_text must occur exactly once (read-before-write),
   *   - `description` — rewrite the frontmatter description line only,
   *   - `section` — append a Markdown section at the end,
   *   - `supportFiles` — stage and overwrite support files last.
   *
   * The frontmatter of an existing skill is preserved verbatim except for the
   * updated fields; unknown keys and comments are never dropped. Support files
   * are staged and committed last; any failure restores SKILL.md and every
   * already overwritten support file. `allowUnowned` lets the evolution loop
   * improve an ordinary (non-managed) skill, but such a skill never gets the
   * `managed_by` stamp.
   */
  patchSkill({ name, section = '', supportFiles = [], edits = [], description = '', baseHash = '', allowUnowned = false }) {
    return this.#withSkillLock(() => this.#patchSkillLocked({ name, section, supportFiles, edits, description, baseHash, allowUnowned }));
  }

  #patchSkillLocked({ name, section, supportFiles, edits, description, baseHash, allowUnowned }) {
    const cleanName = String(name ?? '').trim();
    const skill = this.readSkill(cleanName);
    if (skill === null)
      throw new Error(`技能 ${cleanName} 不存在`);
    const managed = skill.data?.managed_by === PLUGIN_ID;
    if (!managed && !allowUnowned)
      throw new Error(`技能 ${cleanName} 不是本插件受管技能`);
    const addition = String(section ?? '').trim();
    if (addition.length > MAX_SKILL_CHARS / 2)
      throw new Error('section 过长');
    const cleanEdits = Array.isArray(edits) ? edits : [];
    const cleanDesc = String(description ?? '').trim();
    if (cleanEdits.length === 0 && addition === '' && cleanDesc === '' && (!Array.isArray(supportFiles) || supportFiles.length === 0))
      throw new Error('patch 没有任何修改内容');
    for (const [i, edit] of cleanEdits.entries()) {
      if (edit?.old_text === undefined || typeof edit.old_text !== 'string' || edit.old_text === '')
        throw new Error(`edits[${i}].old_text 不能为空`);
      if (typeof edit.new_text !== 'string')
        throw new Error(`edits[${i}].new_text 必须是字符串`);
      if (edit.old_text === edit.new_text)
        throw new Error(`edits[${i}] 新旧内容相同`);
    }
    const expectedHash = String(baseHash ?? '').trim();
    if ((cleanEdits.length > 0 || !managed) && expectedHash === '')
      throw new Error('缺少 base_hash：修改已有技能前必须先读取原文');
    // Any caller that supplies a hash opts into optimistic concurrency —
    // including a section append planned against an earlier read (curator merge).
    if (expectedHash !== '' && expectedHash !== skillHash(skill.raw))
      throw new Error('base_hash 与当前技能内容不一致：技能在读取后已被改动，请重新读取后再修改');
    if (cleanDesc !== '' && cleanDesc !== skill.description && cleanDesc.length > MAX_SKILL_CHARS / 4)
      throw new Error('description 过长');
    const now = new Date().toISOString();
    const { front, body } = splitRaw(skill.raw);
    let nextBody = body;
    for (const edit of cleanEdits) {
      const hits = countOccurrences(nextBody, edit.old_text);
      if (hits !== 1)
        throw new Error(`old_text 必须在正文中恰好出现一次（实际 ${hits} 次）：${edit.old_text.slice(0, 60)}`);
      const at = nextBody.indexOf(edit.old_text);
      nextBody = nextBody.slice(0, at) + edit.new_text + nextBody.slice(at + edit.old_text.length);
    }
    if (addition !== '') {
      // Dedupe before appending: if the proposed section already exists in the
      // body as the exact same contiguous block, appending it again would only
      // create a verbatim duplicate (repeated section-patch symptom). Skip.
      if (countOccurrences(nextBody, addition) === 0) {
        // The same symptom recurs with paraphrased headings or wording, which
        // exact matching never saw. Refuse near-duplicates and further growth
        // past the section ceiling before a backup/version is written.
        const duplicate = findNearDuplicateSection(nextBody, addition);
        if (duplicate !== null) {
          const error = new Error(`追加的小节「${duplicate.incomingTitle}」与已有小节「${duplicate.title}」内容高度重复（containment=${duplicate.containment}，标题相似度=${duplicate.headingSimilarity}）；拒绝追加，请改写已有小节或先合并重复内容`);
          error.code = 'SECTION_NEAR_DUPLICATE';
          error.section = duplicate.title;
          throw error;
        }
        const incomingSections = new Set(parseTopSections(addition).filter((s) => s.title !== '').map((s) => s.title));
        const existingSections = new Set(parseTopSections(nextBody).filter((s) => s.title !== '').map((s) => s.title));
        const projected = new Set([...existingSections, ...incomingSections]).size;
        if (projected > MAX_SKILL_SECTIONS) {
          const error = new Error(`技能 ${cleanName} 追加后将达到 ${projected} 个二级小节，超过上限 ${MAX_SKILL_SECTIONS}；请改用 edits 改写已有小节或先合并精简`);
          error.code = 'SKILL_SECTION_LIMIT';
          error.sectionCount = projected;
          throw error;
        }
        nextBody = `${nextBody.replace(/\s*$/, '\n')}\n${addition}\n`;
      }
    }
    let nextRaw;
    if (front !== '') {
      const updates = { updated_at: now };
      if (cleanDesc !== '')
        updates.description = cleanDesc;
      if (managed)
        updates.managed_by = PLUGIN_ID;
      nextRaw = updateFrontmatter(front, updates) + nextBody;
    } else if (cleanDesc !== '' || managed) {
      nextRaw = stringifySkill({ data: { ...skill.data, ...(cleanDesc !== '' ? { description: cleanDesc } : {}), ...(managed ? { managed_by: PLUGIN_ID } : {}), updated_at: now }, body: nextBody });
    } else {
      nextRaw = nextBody;
    }
    nextRaw = nextRaw.replace(/^\n+/, '');
    const nextDescription = cleanDesc !== '' ? cleanDesc : (skill.description ?? '');
    const descErr = validateDescription(nextDescription);
    if (descErr)
      throw new Error(descErr);
    if (nextRaw.length > MAX_SKILL_CHARS)
      throw new Error(`技能正文 ${nextRaw.length} 字符，超过上限 ${MAX_SKILL_CHARS}`);
    const backupFile = this.#backupSkillFile(cleanName, skill.raw);
    const staged = [];
    try {
      // 1) validate + stage every support file (backing up what exists).
      for (const support of supportFiles) {
        const rel = String(support?.path ?? '').replace(/\\/g, '/');
        const pathErr = validateSupportFilePath(rel);
        if (pathErr)
          throw new Error(pathErr);
        const target = this.#safeChild(skill.dir, ...rel.split('/'));
        mkdirSync(dirname(target), { recursive: true });
        const existed = existsSync(target);
        const backup = existed ? this.#backupSupportFile(cleanName, rel, target) : null;
        const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(temp, String(support?.content ?? ''), 'utf8');
        staged.push({ target, temp, backup, existed, committed: false });
      }
      // 2) rewrite SKILL.md last among the "separate" steps.
      writeFileSync(skill.file, nextRaw, 'utf8');
      // 3) commit support files by rename.
      for (const entry of staged) {
        renameSync(entry.temp, entry.target);
        entry.committed = true;
      }
    } catch (error) {
      try { writeFileSync(skill.file, skill.raw, 'utf8'); } catch {}
      for (const entry of staged) {
        try { if (existsSync(entry.temp)) unlinkSync(entry.temp); } catch {}
        try {
          if (entry.committed && entry.backup)
            copyFileSync(entry.backup, entry.target);
          else if (entry.committed && !entry.existed && existsSync(entry.target))
            unlinkSync(entry.target);
        } catch {}
      }
      throw error;
    }
    const updatedRaw = readFileSync(skill.file, 'utf8');
    this.state.skills[cleanName] = {
      ...(this.state.skills[cleanName] ?? {}),
      name: cleanName,
      useCount: this.state.skills[cleanName]?.useCount ?? 0,
      createdAt: this.state.skills[cleanName]?.createdAt ?? skill.data?.created_at ?? now,
      lastActivityAt: now,
      state: 'active',
      ...(managed ? { managedBy: PLUGIN_ID } : {}),
      description: nextDescription,
      bytes: Buffer.byteLength(updatedRaw, 'utf8'),
    };
    this.saveState();
    const backupTs = backupFile.split(/[\\/]/).pop().replace(/\.md$/, '');
    return {
      name: cleanName,
      version: backupTs,
      path: skill.file,
      ...(skill.data?.managed_by === PLUGIN_ID ? {} : { unowned: true }),
      supportBackups: staged.filter((s) => s.backup).map((s) => s.backup),
    };
  }

  /** Create an owned skill's support file (references/, templates/, scripts/, assets/). */
  writeSupportFile(name, path, content) {
    return this.#withSkillLock(() => this.#writeSupportFileLocked(name, path, content));
  }

  #writeSupportFileLocked(name, path, content) {
    const cleanName = String(name ?? '').trim();
    const skill = this.readSkill(cleanName);
    if (skill === null)
      throw new Error(`技能 ${cleanName} 不存在`);
    const rel = String(path ?? '').replace(/\\/g, '/');
    const pathErr = validateSupportFilePath(rel);
    if (pathErr)
      throw new Error(pathErr);
    const target = this.#safeChild(skill.dir, ...rel.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target))
      this.#backupSupportFile(cleanName, rel, target);
    this.#tmpSeq += 1;
    const temp = `${target}.${process.pid}.${Date.now()}.${this.#tmpSeq}.tmp`;
    writeFileSync(temp, String(content ?? ''), 'utf8');
    renameSync(temp, target);
    return target;
  }

  listVersions(name) {
    const cleanName = String(name ?? '').trim();
    if (validateSkillName(cleanName))
      return [];
    const dir = join(this.paths.versionsRoot, cleanName);
    if (!existsSync(dir))
      return [];
    return readdirSync(dir)
      .filter((file) => file.endsWith('.md'))
      .map((file) => {
        const filePath = join(dir, file);
        const stat = statSync(filePath);
        return { ts: file.replace(/\.md$/, ''), path: filePath, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.ts.localeCompare(b.ts));
  }

  /** Restore a backup into SKILL.md; returns the backup timestamp. */
  rollback(name, version) {
    return this.#withSkillLock(() => this.#rollbackLocked(name, version));
  }

  #rollbackLocked(name, version) {
    const cleanName = String(name ?? '').trim();
    const skill = this.readSkill(cleanName);
    if (skill === null)
      throw new Error(`技能 ${cleanName} 不存在`);
    if (skill.data?.managed_by !== PLUGIN_ID)
      throw new Error(`技能 ${cleanName} 不是本插件受管技能`);
    const versions = this.listVersions(cleanName);
    if (versions.length === 0)
      throw new Error(`${cleanName} 没有版本备份`);
    const picked = version ? versions.find((v) => v.ts === version) : versions[versions.length - 1];
    if (!picked)
      throw new Error(`找不到版本 ${version}；可用版本：${versions.map((v) => v.ts).join(', ')}`);
    const raw = readFileSync(picked.path, 'utf8');
    writeFileSync(skill.file, raw, 'utf8');
    const now = new Date().toISOString();
    this.state.skills[cleanName] = {
      ...(this.state.skills[cleanName] ?? {}),
      name: cleanName,
      createdAt: this.state.skills[cleanName]?.createdAt ?? skill.data?.created_at ?? now,
      lastActivityAt: now,
      state: 'active',
      managedBy: PLUGIN_ID,
      description: parseFrontmatter(raw).data.description ?? skill.description,
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
    this.saveState();
    return picked.ts;
  }

  /** Move an owned skill directory into the archive. Returns the archive path. */
  archive(name, reason = '') {
    return this.#withSkillLock(() => this.#archiveLocked(name, reason));
  }

  #archiveLocked(name, reason = '') {
    const cleanName = String(name ?? '').trim();
    const skill = this.readSkill(cleanName);
    if (skill === null)
      throw new Error(`技能 ${cleanName} 不存在`);
    if (skill.data?.managed_by !== PLUGIN_ID)
      throw new Error(`技能 ${cleanName} 不是本插件受管技能`);
    mkdirSync(this.paths.archiveRoot, { recursive: true });
    let dest = join(this.paths.archiveRoot, `${cleanName}__${fileStamp(new Date())}`);
    let counter = 1;
    while (existsSync(dest))
      dest = join(this.paths.archiveRoot, `${cleanName}__${fileStamp(new Date())}-${counter++}`);
    renameSync(skill.dir, dest);
    const now = new Date().toISOString();
    this.state.skills[cleanName] = {
      ...(this.state.skills[cleanName] ?? {}),
      name: cleanName,
      useCount: this.state.skills[cleanName]?.useCount ?? 0,
      createdAt: this.state.skills[cleanName]?.createdAt ?? skill.data?.created_at ?? now,
      lastActivityAt: now,
      state: 'archived',
      managedBy: PLUGIN_ID,
      description: skill.description,
      bytes: this.state.skills[cleanName]?.bytes ?? skill.bytes,
      archivedAt: now,
      archiveReason: String(reason ?? ''),
      archivedTo: dest,
    };
    this.saveState();
    return dest;
  }

  /** Find archived copies of one skill, newest first. */
  listArchives(name) {
    const cleanName = String(name ?? '').trim();
    if (validateSkillName(cleanName) || !existsSync(this.paths.archiveRoot))
      return [];
    return readdirSync(this.paths.archiveRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${cleanName}__`))
      .map((entry) => join(this.paths.archiveRoot, entry.name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs || b.localeCompare(a));
  }

  /** Restore the newest archived copy to the live skills root. */
  restore(name) {
    return this.#withSkillLock(() => this.#restoreLocked(name));
  }

  #restoreLocked(name) {
    const cleanName = String(name ?? '').trim();
    const archives = this.listArchives(cleanName);
    if (archives.length === 0)
      return null;
    const dest = this.#skillDir(cleanName);
    if (existsSync(dest))
      throw new Error(`技能 ${cleanName} 已存在于技能目录，不能直接恢复归档`);
    renameSync(archives[0], dest);
    const now = new Date().toISOString();
    this.state.skills[cleanName] = {
      ...(this.state.skills[cleanName] ?? {}),
      name: cleanName,
      createdAt: this.state.skills[cleanName]?.createdAt ?? now,
      lastActivityAt: now,
      state: 'active',
      managedBy: PLUGIN_ID,
    };
    delete this.state.skills[cleanName].archivedAt;
    delete this.state.skills[cleanName].archiveReason;
    delete this.state.skills[cleanName].archivedTo;
    this.saveState();
    return dest;
  }

  audit(record) {
    mkdirSync(this.paths.logRoot, { recursive: true });
    const entry = { at: new Date().toISOString(), ...record };
    appendFileSync(this.paths.auditFile, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  recentAudit(limit = 20) {
    if (!existsSync(this.paths.auditFile))
      return [];
    const lines = readFileSync(this.paths.auditFile, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
    const out = [];
    for (const line of lines.slice(-Math.max(1, Number(limit) || 20))) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  }

  pendingProposals() {
    return Array.isArray(this.state.pendingProposals) ? this.state.pendingProposals : [];
  }

  addPendingProposal(record) {
    this.state.pendingProposals.push(record);
    if (this.state.pendingProposals.length > 100)
      this.state.pendingProposals.splice(0, this.state.pendingProposals.length - 100);
    this.saveState();
    return record;
  }

  removePendingProposal(id) {
    const before = this.state.pendingProposals.length;
    this.state.pendingProposals = this.state.pendingProposals.filter((p) => p?.id !== id);
    if (this.state.pendingProposals.length !== before)
      this.saveState();
    return before - this.state.pendingProposals.length;
  }

  /** Replace editable fields on one pending proposal, preserving its id. */
  updatePendingProposal(id, patch) {
    const index = this.state.pendingProposals.findIndex((p) => p?.id === id);
    if (index === -1) return null;
    this.state.pendingProposals[index] = {
      ...this.state.pendingProposals[index],
      ...(patch && typeof patch === 'object' ? patch : {}),
      id,
    };
    this.saveState();
    return this.state.pendingProposals[index];
  }

  addSignal(rec) {
    this.state.signals.push(rec);
    if (this.state.signals.length > 2000)
      this.state.signals.splice(0, this.state.signals.length - 2000);
    this.saveState();
    return rec;
  }

  /** Signals in the window, optionally scoped to one agent. */
  signalsSince(sinceMs, agentId) {
    const since = Number(sinceMs);
    return (this.state.signals ?? []).filter((s) => {
      if (Number(s?.at) < since)
        return false;
      if (agentId === undefined || agentId === null || agentId === '')
        return true;
      return s?.agentId === agentId;
    });
  }
}
