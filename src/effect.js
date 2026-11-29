// effect.js — what a request body does: the recipient, amount and currency
// fields in it, found by common field names (generic, no per-vendor rules).
// Pure (no I/O). The caller passes the body text the body view produced.
//
// The rule: return EVERY match, shallowest path first, never only the first,
// so a decoy top-level `to` can never hide a nested real recipient. A body
// that cannot be read says why in `notRead` instead of showing nothing.
import { maskCards } from './cardscan.js';

const NAMES = {
  recipient: new Set(['to', 'recipient', 'recipients', 'email', 'channel', 'chat_id', 'phone']),
  amount: new Set(['amount', 'value', 'amount_money', 'total']),
  currency: new Set(['currency', 'currency_code']),
};
const VALUE_CAP = 200;

/**
 * @typedef {object} EffectField
 * @property {string} path where it sits in the body: `a.b[0].c` for JSON, the key as sent for a form
 * @property {string} value the scalar value, masked for card numbers and cut at 200 chars
 */

/**
 * @typedef {object} Effect
 * @property {EffectField[]} recipient
 * @property {EffectField[]} amount
 * @property {EffectField[]} currency
 * @property {string|null} notRead why the body was not read (the three lists are then empty), else null
 */

/** @param {string} reason @returns {Effect} */
function unread(reason) {
  return { recipient: [], amount: [], currency: [], notRead: reason };
}

/**
 * @param {string} name a key name
 * @returns {'recipient'|'amount'|'currency'|null}
 */
function kindOf(name) {
  const n = name.toLowerCase();
  for (const kind of /** @type {const} */ (['recipient', 'amount', 'currency'])) {
    if (NAMES[kind].has(n)) return kind;
  }
  return null;
}

/**
 * @param {Effect} out
 * @param {'recipient'|'amount'|'currency'} kind
 * @param {string} path
 * @param {unknown} value
 */
function add(out, kind, path, value) {
  out[kind].push({ path, value: maskCards(String(value)).slice(0, VALUE_CAP) });
}

/**
 * Breadth-first, so matches come out shallowest first and in document order
 * within a depth, and a deeply nested body cannot overflow the stack. A
 * scalar inside an array is judged by the key the array sits under.
 *
 * @param {Effect} out
 * @param {unknown} root
 */
function walkJson(out, root) {
  /** @type {{ v: unknown, path: string, key: string|null }[]} */
  const queue = [{ v: root, path: '', key: null }];
  for (let i = 0; i < queue.length; i++) {
    const { v, path, key } = queue[i];
    if (Array.isArray(v)) {
      v.forEach((item, n) => queue.push({ v: item, path: `${path}[${n}]`, key }));
    } else if (v !== null && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        queue.push({ v: /** @type {Record<string, unknown>} */ (v)[k], path: path ? `${path}.${k}` : k, key: k });
      }
    } else if (v !== null && key !== null) {
      const kind = kindOf(key);
      if (kind) add(out, kind, path, v);
    }
  }
}

/**
 * A form key `metadata[x]` is named by its last bracket segment; the path is
 * the key as sent. Shallowest first: fewer bracket segments first, stable.
 *
 * @param {Effect} out
 * @param {string} text
 */
function walkForm(out, text) {
  const rows = [];
  for (const [k, v] of new URLSearchParams(text)) {
    const segs = k.split(/\[|\]/).filter(Boolean);
    rows.push({ k, v, depth: segs.length, name: segs[segs.length - 1] ?? k });
  }
  rows.sort((a, b) => a.depth - b.depth);
  for (const { k, v, name } of rows) {
    const kind = kindOf(name);
    if (kind) add(out, kind, k, v);
  }
}

/**
 * Find every recipient, amount and currency field in a body.
 *
 * @param {string|Buffer} text the body text (decoded when the body view decoded it)
 * @param {string|undefined} contentType the Content-Type header value
 * @param {'plain'|'decoded'|'truncated'|'unread'|'over'} state the body view state, or `over` when the body
 *   is over 64 KB and was not viewed
 * @returns {Effect}
 */
export function findEffect(text, contentType, state) {
  if (state === 'unread') return unread('encoding not decoded');
  if (state === 'over') return unread('body over 64 KB');
  const type = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  const isJson = type === 'application/json' || type.endsWith('+json');
  const isForm = type === 'application/x-www-form-urlencoded';
  if (!isJson && !isForm) return unread(`${type || 'no content type'} not read`);
  const out = { recipient: [], amount: [], currency: [], notRead: null };
  if (isForm) {
    walkForm(out, String(text));
    return out;
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch {
    return unread('body is not valid JSON');
  }
  walkJson(out, parsed);
  return out;
}
