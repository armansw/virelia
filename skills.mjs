// Per-user Skills Vault with explicit separation between Local Model skills,
// Subscription/Cloud skills, and Shared skills, plus token-optimal progressive
// disclosure (alwaysOn + keyword-matched auto-injection + lightweight catalog
// for on-demand [LOAD_SKILL: name] loading).

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

export const VALID_SCOPES = new Set(['local', 'subscription', 'all']);
const MAX_SKILL_BYTES = 128_000;
const MAX_SKILLS_PER_USER = 100;

/**
 * Parse optional YAML-style frontmatter from a SKILL.md / .md file:
 * ---
 * name: my-skill
 * description: Short summary
 * triggers: react, tailwind, ui
 * scope: local
 * alwaysOn: false
 * ---
 */
export function parseSkillDocument(rawText, fallbackName = 'Custom Skill') {
  const raw = String(rawText || '').replace(/\r\n/g, '\n').trim();
  const meta = {
    name: '',
    description: '',
    triggers: [],
    scope: null,
    alwaysOn: null,
  };
  let body = raw;

  const fm = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fm) {
    const header = fm[1];
    body = fm[2].trim();
    for (const line of header.split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/);
      if (!m) continue;
      const k = m[1].toLowerCase();
      const v = m[2].replace(/^["']|["']$/g, '').trim();
      if (k === 'name' || k === 'title') meta.name = v;
      else if (k === 'description' || k === 'summary') meta.description = v;
      else if (k === 'triggers' || k === 'tags' || k === 'keywords') {
        meta.triggers = v
          .replace(/^\[|\]$/g, '')
          .split(/[,;]+/)
          .map((x) => x.replace(/^["']|["']$/g, '').trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 20);
      } else if (k === 'scope' && VALID_SCOPES.has(v.toLowerCase())) {
        meta.scope = v.toLowerCase();
      } else if (k === 'alwayson' || k === 'always_on' || k === 'always') {
        meta.alwaysOn = /^(true|1|yes)$/i.test(v);
      }
    }
  }

  if (!meta.name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    meta.name = (h1 ? h1[1].trim() : basename(fallbackName, extname(fallbackName)))
      .replace(/[_-]+/g, ' ')
      .trim()
      .slice(0, 80);
  }
  if (!meta.description) {
    const firstPara = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```'));
    meta.description = (firstPara || 'Custom skill instructions').slice(0, 220);
  }

  return {
    name: meta.name || 'Custom Skill',
    description: meta.description,
    triggers: meta.triggers,
    scope: meta.scope,
    alwaysOn: meta.alwaysOn,
    content: body || raw,
  };
}

export function normalizeSlug(name) {
  return (
    String(name || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || `skill-${randomBytes(3).toString('hex')}`
  );
}

function writeAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function createSkillsManager({ hubDir }) {
  const fileFor = (uid) => join(hubDir, 'users', String(uid), 'skills.json');

  function load(uid) {
    const file = fileFor(uid);
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(parsed?.skills)) return parsed;
      }
    } catch {
      // ignore corrupt
    }
    return { skills: [] };
  }

  function save(uid, store) {
    writeAtomic(fileFor(uid), store);
    return store;
  }

  function listSkills(uid, { scope = null } = {}) {
    const { skills } = load(uid);
    if (scope && VALID_SCOPES.has(scope)) {
      return skills.filter((s) => s.scope === scope);
    }
    return skills;
  }

  function getSkill(uid, idOrName) {
    const needle = String(idOrName || '').trim().toLowerCase();
    if (!needle) return null;
    const { skills } = load(uid);
    return (
      skills.find((s) => s.id === idOrName) ||
      skills.find((s) => s.slug === needle || s.name.toLowerCase() === needle) ||
      skills.find((s) => s.name.toLowerCase().includes(needle) || s.slug.includes(needle)) ||
      null
    );
  }

  function upsertSkill(uid, input = {}) {
    const store = load(uid);
    const id = input.id && typeof input.id === 'string' ? input.id.trim() : `sk-${randomBytes(5).toString('hex')}`;
    const idx = store.skills.findIndex((s) => s.id === id);
    const existing = idx >= 0 ? store.skills[idx] : null;
    if (!existing && store.skills.length >= MAX_SKILLS_PER_USER) {
      throw Object.assign(new Error(`Skill limit reached (${MAX_SKILLS_PER_USER} max per account).`), { status: 400 });
    }

    const rawContent = input.content !== undefined ? String(input.content) : existing?.content || '';
    if (Buffer.byteLength(rawContent, 'utf8') > MAX_SKILL_BYTES) {
      throw Object.assign(new Error(`Skill is too large (max ${Math.round(MAX_SKILL_BYTES / 1024)} KB).`), { status: 413 });
    }

    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 80);
    if (!name) throw Object.assign(new Error('Skill name is required'), { status: 400 });

    const scope = VALID_SCOPES.has(input.scope) ? input.scope : existing?.scope || 'local';
    const triggers = Array.isArray(input.triggers)
      ? input.triggers.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 20)
      : typeof input.triggers === 'string'
        ? input.triggers
            .split(/[,;\n]+/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 20)
        : existing?.triggers || [];

    const modelIds = Array.isArray(input.modelIds)
      ? [...new Set(input.modelIds.map((m) => String(m).trim()).filter(Boolean))].slice(0, 30)
      : existing?.modelIds || [];

    const now = new Date().toISOString();
    const next = {
      id,
      slug: normalizeSlug(name),
      name,
      description: String(input.description ?? existing?.description ?? '').trim().slice(0, 260),
      scope, // 'local' | 'subscription' | 'all'
      modelIds, // empty = applies to all models in that scope; non-empty = bound to listed connIds/models
      triggers,
      alwaysOn: typeof input.alwaysOn === 'boolean' ? input.alwaysOn : existing?.alwaysOn ?? false,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing?.enabled ?? true,
      filename: String(input.filename ?? existing?.filename ?? `${normalizeSlug(name)}.md`).slice(0, 120),
      content: rawContent.trim(),
      bytes: Buffer.byteLength(rawContent.trim(), 'utf8'),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    if (idx >= 0) store.skills[idx] = next;
    else store.skills.unshift(next);
    save(uid, store);
    return next;
  }

  function uploadSkillFile(uid, { filename = 'SKILL.md', rawText = '', scope = 'local', modelIds = [], alwaysOn = null } = {}) {
    const ext = extname(filename).toLowerCase();
    let parsed;
    if (ext === '.json') {
      try {
        const obj = JSON.parse(rawText);
        parsed = {
          name: obj.name || obj.title || basename(filename, ext),
          description: obj.description || '',
          triggers: Array.isArray(obj.triggers) ? obj.triggers : [],
          scope: VALID_SCOPES.has(obj.scope) ? obj.scope : null,
          alwaysOn: typeof obj.alwaysOn === 'boolean' ? obj.alwaysOn : null,
          content: String(obj.content || obj.instructions || obj.prompt || rawText),
        };
      } catch {
        parsed = parseSkillDocument(rawText, filename);
      }
    } else {
      parsed = parseSkillDocument(rawText, filename);
    }

    const effectiveScope = VALID_SCOPES.has(scope) ? scope : parsed.scope || 'local';
    return upsertSkill(uid, {
      name: parsed.name,
      description: parsed.description,
      triggers: parsed.triggers,
      scope: effectiveScope,
      modelIds,
      alwaysOn: typeof alwaysOn === 'boolean' ? alwaysOn : Boolean(parsed.alwaysOn),
      enabled: true,
      filename: basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_'),
      content: parsed.content,
    });
  }

  function deleteSkill(uid, id) {
    const store = load(uid);
    const before = store.skills.length;
    store.skills = store.skills.filter((s) => s.id !== id);
    if (store.skills.length === before) return false;
    save(uid, store);
    return true;
  }

  /**
   * Filter skills applicable to a given connection (local vs subscription/api
   * and optional per-model binding).
   */
  function skillsForConnection(uid, conn) {
    const isLocal = Boolean(
      conn &&
        (conn.category === 'local' ||
          ['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local'].includes(conn.provider)),
    );
    const all = load(uid).skills.filter((s) => s.enabled && s.content);
    return all.filter((s) => {
      if (s.scope === 'local' && !isLocal) return false;
      if (s.scope === 'subscription' && isLocal) return false;
      if (Array.isArray(s.modelIds) && s.modelIds.length > 0 && conn) {
        return s.modelIds.includes(conn.id) || s.modelIds.includes(conn.model);
      }
      return true;
    });
  }

  /**
   * Build a token-efficient skill context block for a prompt & connection:
   * - Always-on skills are injected inline (up to budget).
   * - Skills whose name/slug/triggers match the user's prompt are auto-injected.
   * - Remaining enabled skills are listed in a tiny 1-line catalog so the model
   *   can load them on demand via `[LOAD_SKILL: name]` without burning tokens!
   */
  function buildSkillPromptContext(uid, conn, userPrompt = '', { maxInlineChars = 8000, supportsLoadTool = true } = {}) {
    const eligible = skillsForConnection(uid, conn);
    if (!eligible.length) return { promptBlock: '', activeSkills: [], catalogCount: 0 };

    const promptLower = String(userPrompt || '').toLowerCase();
    const inline = [];
    const catalog = [];
    let charsUsed = 0;

    for (const s of eligible) {
      const explicitMention =
        promptLower.includes(`$${s.slug}`) ||
        promptLower.includes(`/${s.slug}`) ||
        (s.name.length >= 4 && promptLower.includes(s.name.toLowerCase()));
      const triggerHit =
        Array.isArray(s.triggers) &&
        s.triggers.some((t) => t.length >= 2 && promptLower.includes(t.toLowerCase()));

      if (s.alwaysOn || explicitMention || triggerHit) {
        const remaining = maxInlineChars - charsUsed;
        if (remaining > 300) {
          const body = s.content.length > remaining ? `${s.content.slice(0, remaining)}\n[...truncated...]` : s.content;
          inline.push({ skill: s, body });
          charsUsed += body.length + 80;
          continue;
        }
      }
      catalog.push(s);
    }

    const parts = [];
    if (inline.length) {
      parts.push(
        '### Active Skills\nFollow these installed skill instructions where relevant:\n\n' +
          inline.map(({ skill, body }) => `<skill name="${skill.name}" scope="${skill.scope}">\n${body}\n</skill>`).join('\n\n'),
      );
    }
    if (catalog.length) {
      const list = catalog.map((s) => `- **${s.name}** (\`${s.slug}\`): ${s.description || 'Custom skill'}`).join('\n');
      parts.push(
        supportsLoadTool
          ? `### Available On-Demand Skills\nCall \`[LOAD_SKILL: skill-slug]\` only if the task needs one of these:\n${list}`
          : `### Available Skills\n${list}`,
      );
    }

    return {
      promptBlock: parts.join('\n\n'),
      activeSkills: inline.map((x) => ({ id: x.skill.id, name: x.skill.name, slug: x.skill.slug, scope: x.skill.scope })),
      catalogCount: catalog.length,
    };
  }

  return {
    listSkills,
    getSkill,
    upsertSkill,
    uploadSkillFile,
    deleteSkill,
    skillsForConnection,
    buildSkillPromptContext,
  };
}
