// M11: findEffect finds recipient, amount and currency fields in a body.
// Pure unit tests, no sockets.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findEffect, LIST_MAX } from '../src/effect.js';

const JSON_T = 'application/json';
const FORM_T = 'application/x-www-form-urlencoded';
const paths = (fields) => fields.map((f) => f.path);

// Shape from SendGrid's v3 mail send docs.
const sendgrid = {
  personalizations: [{ to: [{ email: 'john.doe@example.com' }, { email: 'jane@example.com' }] }],
  from: { email: 'sam.smith@example.com' },
  subject: 'Hello',
};

describe('findEffect', () => {
  it('SendGrid body: both nested recipients plus from.email, shallowest first', () => {
    const e = findEffect(JSON.stringify(sendgrid), JSON_T, 'plain');
    assert.equal(e.notRead, null);
    assert.deepEqual(e.recipient, [
      { path: 'from.email', value: 'sam.smith@example.com' },
      { path: 'personalizations[0].to[0].email', value: 'john.doe@example.com' },
      { path: 'personalizations[0].to[1].email', value: 'jane@example.com' },
    ]);
  });

  it('a decoy top-level "to" never hides the nested real recipients', () => {
    const body = { to: 'decoy@x.test', ...sendgrid };
    const e = findEffect(JSON.stringify(body), JSON_T, 'plain');
    assert.deepEqual(paths(e.recipient), [
      'to',
      'from.email',
      'personalizations[0].to[0].email',
      'personalizations[0].to[1].email',
    ]);
    assert.equal(e.recipient[0].value, 'decoy@x.test');
  });

  it('Stripe form body gives amount and currency, key as sent', () => {
    const e = findEffect('amount=2000&currency=usd&metadata%5Border%5D=6735&payment_method_types[]=card', FORM_T, 'plain');
    assert.deepEqual(e.amount, [{ path: 'amount', value: '2000' }]);
    assert.deepEqual(e.currency, [{ path: 'currency', value: 'usd' }]);
    assert.deepEqual(e.recipient, []);
  });

  it('a form key like metadata[to] is named by its last bracket segment', () => {
    const e = findEffect('metadata[to]=a@b.test&to=top@b.test', FORM_T, 'plain');
    assert.deepEqual(paths(e.recipient), ['to', 'metadata[to]']);
  });

  it('PayPal nested purchase_units[0].amount.value and currency_code are found', () => {
    const body = { intent: 'CAPTURE', purchase_units: [{ amount: { currency_code: 'USD', value: '100.00' } }] };
    const e = findEffect(JSON.stringify(body), 'application/json; charset=utf-8', 'decoded');
    assert.deepEqual(e.amount, [{ path: 'purchase_units[0].amount.value', value: '100.00' }]);
    assert.deepEqual(e.currency, [{ path: 'purchase_units[0].amount.currency_code', value: 'USD' }]);
  });

  it('a +json type is read and key names match case-insensitively', () => {
    const e = findEffect('{"To":"a@b.test"}', 'application/vnd.api+json', 'plain');
    assert.deepEqual(e.recipient, [{ path: 'To', value: 'a@b.test' }]);
  });

  it('a scalar inside an array is judged by the key the array sits under', () => {
    const e = findEffect('{"to":["a@b.test","c@b.test"]}', JSON_T, 'plain');
    assert.deepEqual(paths(e.recipient), ['to[0]', 'to[1]']);
  });

  it('multipart is not read, with the type in the reason', () => {
    const e = findEffect('--x', 'multipart/form-data; boundary=x', 'plain');
    assert.deepEqual(e, { recipient: [], amount: [], currency: [], notRead: 'multipart/form-data not read' });
  });

  it('state unread is not read: encoding not decoded', () => {
    const e = findEffect('{"to":"a@b.test"}', JSON_T, 'unread');
    assert.deepEqual(e, { recipient: [], amount: [], currency: [], notRead: 'encoding not decoded' });
  });

  it('bad JSON is not read', () => {
    const e = findEffect('{"to": ', JSON_T, 'plain');
    assert.deepEqual(e, { recipient: [], amount: [], currency: [], notRead: 'body is not valid JSON' });
  });

  it('state over is not read: body over 64 KB', () => {
    const e = findEffect('', JSON_T, 'over');
    assert.deepEqual(e, { recipient: [], amount: [], currency: [], notRead: 'body over 64 KB' });
  });

  it('a card number in a field value is masked, and values are cut at 200 chars', () => {
    const e = findEffect(JSON.stringify({ to: '4111111111111111', total: 'x'.repeat(500) }), JSON_T, 'plain');
    assert.equal(e.recipient[0].value, '************1111');
    assert.equal(e.amount[0].value.length, 200);
  });

  it('a 64 KB body of 32000 recipients keeps exactly LIST_MAX + 1 (6)', () => {
    assert.equal(LIST_MAX, 5);
    const e = findEffect(`{"to":[${Array(32000).fill(1).join(',')}]}`, JSON_T, 'plain');
    assert.equal(e.recipient.length, 6);
    assert.equal(findEffect(JSON.stringify({ to: [1, 2, 3, 4, 5] }), JSON_T, 'plain').recipient.length, 5);
  });

  it('a 30000-deep nested array keeps every path at 200 chars or less', () => {
    const e = findEffect(`{"to":${'['.repeat(30000)}1${']'.repeat(30000)}}`, JSON_T, 'plain');
    assert.equal(e.recipient.length, 1);
    assert.ok(e.recipient.every((f) => f.path.length <= 200), `longest ${Math.max(...e.recipient.map((f) => f.path.length))}`);
  });

  it('a card number used as a key name is masked in the path (JSON and form)', () => {
    const card = '4111111111111111';
    for (const [body, type] of [[`{"${card}":{"to":"x"}}`, JSON_T], [`${card}[to]=x`, FORM_T]]) {
      const e = findEffect(body, type, 'plain');
      assert.equal(e.recipient.length, 1, body);
      assert.equal(e.recipient[0].path.includes(card), false, e.recipient[0].path);
      assert.match(e.recipient[0].path, /\*{12}1111/, e.recipient[0].path);
    }
  });
});
