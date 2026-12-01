// Templates and template versions (MVP item 4).
//
// A template is one document type the shop uses. Its wording lives in versions. A version is one
// JSON object of blocks; once published it is never changed (the database refuses UPDATE and
// DELETE on template_versions), and editing a template publishes the next version. Every version
// carries the SHA-256 of its canonical JSON, so a signed record can name exactly what was shown.
//
// Text is plain: no HTML, no links and no markdown. That keeps the sign page safe, and it is one
// more guard that no supplier link can reach the text a customer signs.
const { all, get, run, tx, kvGet, kvSet } = require('./db');
const { AppError } = require('./errors');
const { now } = require('./clock');
const { canonical, sha256 } = require('./canonical');
const { STARTER_TEMPLATES } = require('./starter-templates');
const audit = require('./audit');

// Shown on every template screen and returned with every template response.
const NOTICE = 'These templates are a starting point, not legal advice. Laws differ by place. Have a lawyer in your area review your documents before you use them.';

const FORMAT = 'openrepair-waivers-template';
const FORMAT_VERSION = 1;

const BLOCK_TYPES = ['heading', 'paragraph', 'clause', 'field', 'signature'];
const ACKS = ['none', 'checkbox', 'initials'];
const FIELD_KINDS = ['text', 'number', 'date', 'choice'];
const FILLED_BY = ['shop', 'staff', 'customer'];
const PLACEHOLDERS = ['shop.name', 'customer.name', 'device.make', 'device.model', 'device.serial', 'ticket.number', 'date'];

const LIMITS = Object.freeze({
  blocks: 200, heading: 200, paragraph: 4000, clause: 2000, label: 200,
  options: 20, option: 100, value: 500, name: 100, editor_note: 2000,
});

const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;
const URL_RE = /\b(?:https?:\/\/|www\.)|\b[a-z0-9-]+\.(?:com|net|org|io|co|shop|store)\b/i;
const SUPPLIER_RE = /parts4cells/i;
const TAG_RE = /<\s*\/?\s*[a-z!]/i;

// Every text a template holds goes through here.
function cleanText(value, what, max, { required = true } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) throw new AppError(`${what} is empty`);
    return null;
  }
  if (typeof value !== 'string') throw new AppError(`${what} must be text`);
  const t = value.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if (!t && required) throw new AppError(`${what} is empty`);
  if (t.length > max) throw new AppError(`${what} is longer than ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) throw new AppError(`${what} holds a control character`);
  if (SUPPLIER_RE.test(t)) throw new AppError(`${what} names a parts supplier. Supplier links and names never go into a document a customer signs`);
  if (URL_RE.test(t)) throw new AppError(`${what} holds a web address. Template text is plain text with no links`);
  if (TAG_RE.test(t)) throw new AppError(`${what} holds HTML. Template text is plain text`);
  return t || null;
}

function checkKeys(block, allowed, where) {
  for (const k of Object.keys(block)) if (!allowed.includes(k)) throw new AppError(`${where}: unknown property "${k}"`);
}

const bool = (v, what) => {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new AppError(`${what} must be true or false`);
  return v;
};

// Checks a list of blocks and returns it in its one normal form, so the same document always
// gives the same hash whatever optional properties were left out.
function normalizeBlocks(blocks) {
  if (!Array.isArray(blocks)) throw new AppError('blocks must be a list');
  if (!blocks.length) throw new AppError('A template needs at least one block');
  if (blocks.length > LIMITS.blocks) throw new AppError(`A template can hold at most ${LIMITS.blocks} blocks`);
  const ids = new Set();
  const out = blocks.map((b, i) => {
    const where = `Block ${i + 1}`;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError(`${where} is not an object`);
    if (!BLOCK_TYPES.includes(b.type)) throw new AppError(`${where}: type must be one of ${BLOCK_TYPES.join(', ')}`);
    const id = () => {
      if (typeof b.id !== 'string' || !ID_RE.test(b.id)) throw new AppError(`${where}: id must start with a small letter and use only small letters, digits and _`);
      if (ids.has(b.id)) throw new AppError(`${where}: the id "${b.id}" is used twice`);
      ids.add(b.id);
      return b.id;
    };
    switch (b.type) {
      case 'heading':
        checkKeys(b, ['type', 'text'], where);
        return { type: 'heading', text: cleanText(b.text, `${where} text`, LIMITS.heading) };
      case 'paragraph':
        checkKeys(b, ['type', 'text'], where);
        return { type: 'paragraph', text: cleanText(b.text, `${where} text`, LIMITS.paragraph) };
      case 'clause': {
        checkKeys(b, ['type', 'id', 'text', 'ack', 'required'], where);
        const ack = b.ack ?? 'checkbox';
        if (!ACKS.includes(ack)) throw new AppError(`${where}: ack must be one of ${ACKS.join(', ')}`);
        const required = bool(b.required, `${where} required`);
        if (required && ack === 'none') throw new AppError(`${where}: a required clause needs a checkbox or initials`);
        return { type: 'clause', id: id(), text: cleanText(b.text, `${where} text`, LIMITS.clause), ack, required };
      }
      case 'field': {
        checkKeys(b, ['type', 'id', 'label', 'kind', 'options', 'filled_by', 'required', 'value'], where);
        const kind = b.kind ?? 'text';
        if (!FIELD_KINDS.includes(kind)) throw new AppError(`${where}: kind must be one of ${FIELD_KINDS.join(', ')}`);
        const filledBy = b.filled_by ?? 'staff';
        if (!FILLED_BY.includes(filledBy)) throw new AppError(`${where}: filled_by must be one of ${FILLED_BY.join(', ')}`);
        let options = [];
        if (kind === 'choice') {
          if (!Array.isArray(b.options) || b.options.length < 2) throw new AppError(`${where}: a choice needs at least two options`);
          if (b.options.length > LIMITS.options) throw new AppError(`${where}: at most ${LIMITS.options} options`);
          options = b.options.map((o, j) => cleanText(o, `${where} option ${j + 1}`, LIMITS.option));
          if (new Set(options).size !== options.length) throw new AppError(`${where}: two options are the same`);
        } else if (b.options !== undefined && !(Array.isArray(b.options) && !b.options.length)) {
          throw new AppError(`${where}: only a choice field has options`);
        }
        // Shop fields hold the shop's own value (days, fees, warranty terms). Staff and customer
        // fields are filled per signing, so they hold no value in the template.
        let value = null;
        if (b.value !== undefined && b.value !== null && b.value !== '') {
          if (filledBy !== 'shop') throw new AppError(`${where}: only a shop field holds a value in the template`);
          if (kind === 'number') {
            if (!Number.isSafeInteger(b.value)) throw new AppError(`${where}: the value must be a whole number`);
            value = b.value;
          } else {
            value = cleanText(b.value, `${where} value`, LIMITS.value);
            if (kind === 'choice' && !options.includes(value)) throw new AppError(`${where}: the value must be one of the options`);
            if (kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new AppError(`${where}: the value must be a date as YYYY-MM-DD`);
          }
        }
        return { type: 'field', id: id(), label: cleanText(b.label, `${where} label`, LIMITS.label), kind, options, filled_by: filledBy, required: bool(b.required, `${where} required`), value };
      }
      case 'signature':
        checkKeys(b, ['type', 'id', 'label', 'typed_name_required'], where);
        return { type: 'signature', id: id(), label: cleanText(b.label, `${where} label`, LIMITS.label), typed_name_required: b.typed_name_required === undefined ? true : bool(b.typed_name_required, `${where} typed_name_required`) };
      default:
        throw new AppError(`${where}: unknown type`);
    }
  });

  const signatures = out.filter((b) => b.type === 'signature').length;
  if (signatures !== 1) throw new AppError('A template needs exactly one signature block');

  // Placeholders: the fixed list, or {{field.<id>}} for a field in this template.
  const fields = new Set(out.filter((b) => b.type === 'field').map((b) => b.id));
  for (const [i, b] of out.entries()) {
    for (const t of [b.text, b.label].filter(Boolean)) {
      const opened = (t.match(/\{\{/g) || []).length;
      const found = [...t.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)];
      if (opened !== found.length || (t.match(/\}\}/g) || []).length !== found.length) throw new AppError(`Block ${i + 1}: a placeholder is not closed with }}`);
      for (const m of found) {
        const name = m[1];
        if (PLACEHOLDERS.includes(name)) continue;
        if (name.startsWith('field.') && fields.has(name.slice(6))) continue;
        throw new AppError(`Block ${i + 1}: unknown placeholder {{${name}}}`);
      }
    }
  }
  return out;
}

function cleanLanguage(v) {
  const lang = v === undefined || v === null || v === '' ? 'en' : v;
  if (typeof lang !== 'string' || !LANG_RE.test(lang)) throw new AppError('language must be a language code such as en or tr');
  return lang;
}

// The exact object that is hashed for a version. editor_note is staff only and stays out of it.
function versionDocument(slug, version, language, blocks) {
  return { format: FORMAT, format_version: FORMAT_VERSION, template: slug, version, language, blocks };
}

function slugify(name) {
  const base = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'template';
  let slug = base; let n = 2;
  while (get('SELECT 1 AS x FROM templates WHERE slug = ?', slug)) slug = `${base}-${n++}`;
  return slug;
}

const iso = () => new Date(now()).toISOString();

function insertVersion(template, { blocks, language, editor_note }, who) {
  const actor = audit.actorOf(who);
  const clean = normalizeBlocks(blocks);
  const lang = cleanLanguage(language ?? template.language);
  const note = cleanText(editor_note, 'editor_note', LIMITS.editor_note, { required: false });
  const last = get('SELECT MAX(version) AS v FROM template_versions WHERE template_id = ?', template.id)?.v || 0;
  if (last) {
    const prev = get('SELECT body, language, editor_note FROM template_versions WHERE template_id = ? AND version = ?', template.id, last);
    if (prev && prev.language === lang && prev.body === canonical(versionDocument(template.slug, last, lang, clean)) && (prev.editor_note || null) === note) {
      throw new AppError('Nothing has changed since the last version');
    }
  }
  const version = last + 1;
  const body = canonical(versionDocument(template.slug, version, lang, clean));
  const hash = sha256(body);
  run('INSERT INTO template_versions (template_id, version, language, body, hash, editor_note, published_by, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    template.id, version, lang, body, hash, note, actor, iso());
  run('UPDATE templates SET active_version = ?, language = ? WHERE id = ?', version, lang, template.id);
  audit.append('template.published', { who, data: { template: template.slug, version, hash, language: lang } });
  return { version, hash };
}

function findTemplate(ref) {
  const t = /^\d+$/.test(String(ref))
    ? get('SELECT * FROM templates WHERE id = ?', Number(ref))
    : get('SELECT * FROM templates WHERE slug = ?', String(ref));
  if (!t) throw new AppError('Template not found', 404);
  return t;
}

function versionOut(row) {
  const doc = JSON.parse(row.body);
  return { version: row.version, hash: row.hash, language: row.language, published_at: row.published_at, published_by: row.published_by, editor_note: row.editor_note || null, blocks: doc.blocks };
}

function templateOut(t) {
  return { id: t.id, slug: t.slug, name: t.name, kind: t.kind, language: t.language, archived: !!t.archived, active_version: t.active_version, created_at: t.created_at };
}

function listTemplates({ archived } = {}) {
  const rows = all(`SELECT t.*, v.hash AS active_hash, v.published_at AS active_published_at FROM templates t LEFT JOIN template_versions v ON v.template_id = t.id AND v.version = t.active_version
    ${archived ? '' : 'WHERE t.archived = 0'} ORDER BY t.id`);
  return { notice: NOTICE, templates: rows.map((t) => ({ ...templateOut(t), active_hash: t.active_hash, published_at: t.active_published_at })) };
}

function getTemplate(ref) {
  const t = findTemplate(ref);
  const versions = all('SELECT version, hash, language, published_at, published_by FROM template_versions WHERE template_id = ? ORDER BY version DESC', t.id);
  const active = get('SELECT * FROM template_versions WHERE template_id = ? AND version = ?', t.id, t.active_version);
  return { notice: NOTICE, template: templateOut(t), active: active ? versionOut(active) : null, versions };
}

function getVersion(ref, version) {
  const t = findTemplate(ref);
  const v = get('SELECT * FROM template_versions WHERE template_id = ? AND version = ?', t.id, Number(version));
  if (!v) throw new AppError('Version not found', 404);
  return { notice: NOTICE, template: templateOut(t), version: versionOut(v) };
}

function createTemplate(body, user, { slug, kind } = {}) {
  const name = cleanText(body.name, 'name', LIMITS.name);
  return tx(() => {
    const s = slug || slugify(name);
    const r = run('INSERT INTO templates (slug, name, kind, language, created_at) VALUES (?, ?, ?, ?, ?)', s, name, kind || 'custom', cleanLanguage(body.language), iso());
    const t = get('SELECT * FROM templates WHERE id = ?', Number(r.lastInsertRowid));
    const v = insertVersion(t, body, user);
    return { ...getTemplate(t.id), published: v };
  });
}

function publishVersion(ref, body, user) {
  return tx(() => {
    const t = findTemplate(ref);
    const v = insertVersion(t, body, user);
    return { ...getTemplate(t.id), published: v };
  });
}

// Rename or archive. Wording changes go through publishVersion; nothing here touches a version.
function updateTemplate(ref, body) {
  const t = findTemplate(ref);
  for (const k of Object.keys(body)) if (!['name', 'archived'].includes(k)) throw new AppError(`Only name and archived can be changed here. To change the wording, publish a new version`);
  const name = body.name === undefined ? t.name : cleanText(body.name, 'name', LIMITS.name);
  const archived = body.archived === undefined ? !!t.archived : bool(body.archived, 'archived');
  run('UPDATE templates SET name = ?, archived = ? WHERE id = ?', name, archived ? 1 : 0, t.id);
  return getTemplate(t.id);
}

// The six starter templates load once, on the first start of a new shop.
function seed() {
  if (kvGet('templates_seeded')) return false;
  tx(() => {
    if (kvGet('templates_seeded')) return;
    for (const s of STARTER_TEMPLATES) {
      if (get('SELECT 1 AS x FROM templates WHERE slug = ?', s.slug)) continue;
      createTemplate({ name: s.name, language: s.language, editor_note: s.editor_note, blocks: s.blocks }, null, { slug: s.slug, kind: s.slug });
    }
    kvSet('templates_seeded', iso());
  });
  return true;
}

// The hash a starter template has at version 1, computed from the source file.
function starterHash(slug) {
  const s = STARTER_TEMPLATES.find((x) => x.slug === slug);
  return sha256(canonical(versionDocument(s.slug, 1, s.language, normalizeBlocks(s.blocks))));
}

module.exports = {
  NOTICE, PLACEHOLDERS, LIMITS, normalizeBlocks, versionDocument, listTemplates, getTemplate, getVersion,
  createTemplate, publishVersion, updateTemplate, seed, starterHash,
};
