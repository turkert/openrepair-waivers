// Conditional blocks in templates (phase 4).
//
// A heading, paragraph, clause or field can carry show_if, so it is shown only when an earlier
// staff or customer field has a given answer. Example: the liquid damage points show only when
// staff pick "Yes" for "Liquid found".
//
//   show_if: { field: 'liquid_found', op: 'is', values: ['Yes'] }
//
// op is one of:
//   is      the field holds one of values (choice and number fields)
//   is_not  the field is filled and holds none of values (choice and number fields)
//   filled  the field holds any value
//   empty   the field holds no value
//
// Rules, checked when a template is saved:
//   - the field is a staff or customer field placed before the block (a shop field never changes,
//     so a condition on it is refused as pointless);
//   - a staff field can only depend on staff fields, since staff fill them before the customer;
//   - the signature block is always shown and takes no condition;
//   - a block hidden by its condition counts as not there: it is not required, its value is empty,
//     and a condition on a hidden field sees an empty field.
//
// The same evaluation runs here (when a signing is made and when it is sealed) and on the sign page
// (public/sign.js, between the conditions markers), and a test runs both against the same cases.
const { AppError } = require('./errors');

const OPS = ['is', 'is_not', 'filled', 'empty'];
const VALUE_OPS = ['is', 'is_not'];
const MAX_VALUES = 20;

// Checks one show_if and returns its normal form. fields: the field blocks before this block, by id,
// already in normal form. block: the block being checked, in normal form without show_if.
function normalizeShowIf(raw, where, fields, block) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AppError(`${where}: show_if must be an object with field and op`);
  for (const k of Object.keys(raw)) if (!['field', 'op', 'values'].includes(k)) throw new AppError(`${where}: show_if has no property "${k}"`);
  if (block.type === 'signature') throw new AppError(`${where}: the Signature block is always shown and cannot have a condition`);
  if (typeof raw.field !== 'string' || !raw.field) throw new AppError(`${where}: show_if needs the field it depends on`);
  const f = fields[raw.field];
  if (!f) throw new AppError(`${where}: show_if depends on "${raw.field}", which is not a field placed before this block`);
  if (f.filled_by === 'shop') throw new AppError(`${where}: show_if depends on a shop field. Shop fields never change, so pick a staff or customer field`);
  if (block.type === 'field' && block.filled_by === 'staff' && f.filled_by !== 'staff') {
    throw new AppError(`${where}: a staff field can only depend on another staff field, since staff fill it in before the customer signs`);
  }
  const op = raw.op ?? 'is';
  if (!OPS.includes(op)) throw new AppError(`${where}: show_if op must be one of ${OPS.join(', ')}`);
  if (!VALUE_OPS.includes(op)) {
    if (raw.values !== undefined && !(Array.isArray(raw.values) && !raw.values.length)) throw new AppError(`${where}: show_if with ${op} takes no values`);
    return { field: f.id, op, values: [] };
  }
  if (f.kind !== 'choice' && f.kind !== 'number') throw new AppError(`${where}: show_if with ${op} needs a choice or number field. For "${f.label}" use filled or empty`);
  if (!Array.isArray(raw.values) || !raw.values.length) throw new AppError(`${where}: show_if with ${op} needs at least one value`);
  if (raw.values.length > MAX_VALUES) throw new AppError(`${where}: show_if takes at most ${MAX_VALUES} values`);
  let values;
  if (f.kind === 'number') {
    values = raw.values.map((v) => {
      if (!Number.isSafeInteger(v)) throw new AppError(`${where}: show_if values for "${f.label}" must be whole numbers`);
      return v;
    });
    values.sort((a, b) => a - b);
  } else {
    values = raw.values.map((v) => {
      if (typeof v !== 'string' || !f.options.includes(v)) throw new AppError(`${where}: "${v}" is not an option of "${f.label}"`);
      return v;
    });
    // The order of the field's own options, so the same condition always hashes the same.
    values = f.options.filter((o) => values.includes(o));
  }
  if (new Set(values).size !== values.length) throw new AppError(`${where}: show_if lists a value twice`);
  return { field: f.id, op, values };
}

const isEmpty = (v) => v === null || v === undefined || v === '';

// Whether a condition is met by one value. Kept in step with showIfMet in public/sign.js.
function met(cond, value) {
  const filled = !isEmpty(value);
  switch (cond.op) {
    case 'filled': return filled;
    case 'empty': return !filled;
    case 'is': return filled && cond.values.some((x) => String(x) === String(value));
    case 'is_not': return filled && !cond.values.some((x) => String(x) === String(value));
    default: return false;
  }
}

const hasConditions = (blocks) => blocks.some((b) => b.show_if);

// Which blocks are shown, in block order. valueOf(id) gives a field's value; it is asked only for
// fields that are shown, and in block order, so a caller can read and check each value as it goes.
// Returns an array of true or false, one per block.
function visibility(blocks, valueOf) {
  const hidden = new Set();
  const values = {};
  return blocks.map((b) => {
    let shown = true;
    if (b.show_if) shown = !hidden.has(b.show_if.field) && met(b.show_if, values[b.show_if.field]);
    if (b.type === 'field') {
      if (shown) values[b.id] = valueOf(b);
      else { hidden.add(b.id); values[b.id] = null; }
    }
    return shown;
  });
}

// Before the customer answers: true (shown), false (hidden by staff answers) or 'customer' (decided
// on the sign page by the customer's own answers). Staff and shop values are known.
function staffVisibility(blocks, staffValueOf) {
  const state = {};
  const values = {};
  return blocks.map((b) => {
    let shown = true;
    if (b.show_if) {
      const dep = state[b.show_if.field];
      const depField = blocks.find((x) => x.type === 'field' && x.id === b.show_if.field);
      if (dep === false) shown = false;
      else if (dep === 'customer' || depField.filled_by === 'customer') shown = 'customer';
      else shown = met(b.show_if, values[b.show_if.field]);
    }
    if (b.type === 'field') {
      state[b.id] = shown;
      values[b.id] = shown === true && b.filled_by !== 'customer' ? staffValueOf(b) : null;
    }
    return shown;
  });
}

module.exports = { OPS, normalizeShowIf, met, visibility, staffVisibility, hasConditions };
