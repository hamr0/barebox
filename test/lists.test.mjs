// Endpoint lists (src/lists.js): entries, templates, validation, the host pre-check.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matcherFrom } from 'rwxmap/match';
import { endpointList, floorList, normalizeUrl } from '../src/lists.js';

const SEND = 'POST gmail.googleapis.com/gmail/v1/users/{userId}/messages/send';
const BASE = 'https://gmail.googleapis.com/gmail/v1/users';

describe('endpointList', () => {
  it('a {name} template matches one segment, with or without a query', () => {
    const l = endpointList([SEND]);
    assert.equal(l.match('POST', `${BASE}/me/messages/send`), SEND);
    assert.equal(l.match('POST', `${BASE}/me/messages/send?x=1`), SEND);
    assert.equal(l.match('POST', `${BASE}/me/x/messages/send`), null);
    assert.equal(l.match('GET', `${BASE}/me/messages/send`), null);
    assert.equal(l.match('POST', 'https://gmail.googleapis.com:8443/gmail/v1/users/me/messages/send'), null);
  });

  it('a host with a trailing dot matches like the host without it', () => {
    const l = endpointList([SEND]);
    assert.equal(l.match('POST', 'https://gmail.googleapis.com./gmail/v1/users/me/messages/send'), SEND);
  });

  it('a host with a port matches only that port', () => {
    const l = endpointList(['POST 127.0.0.1:11434/api/chat']);
    assert.equal(l.match('POST', 'http://127.0.0.1:11434/api/chat'), 'POST 127.0.0.1:11434/api/chat');
    assert.equal(l.match('POST', 'http://127.0.0.1:11435/api/chat'), null);
  });

  it('each bad entry throws naming the entry', () => {
    for (const bad of ['post x/y', 'POST x', 'POST https://x/y', 'POST *.x/y', 'POST /y', 'POST X.com/y', 'POST x.com:443/y', 'POST x.com:80/y']) {
      assert.throws(() => endpointList([bad]), (e) => e.message.startsWith(`endpoint list: ${JSON.stringify(bad)}: `), bad);
    }
  });

  it('rwxmap match() runs only for a host on the list', () => {
    let calls = 0;
    const l = endpointList([SEND], (sidecars) => {
      const m = matcherFrom(sidecars);
      return { match: (...a) => { calls++; return m.match(...a); } };
    });
    assert.equal(l.match('POST', 'https://example.org/a/b'), null);
    assert.equal(l.match('POST', 'https://gmail.googleapis.com.evil.org/a/b'), null);
    assert.equal(calls, 0);
    assert.equal(l.match('POST', `${BASE}/me/messages/send`), SEND);
    assert.equal(calls, 1);
  });
});

describe('normalizeUrl', () => {
  it('strips one trailing dot and throws on a non-URL', () => {
    assert.equal(normalizeUrl('https://api.anthropic.com./v1/messages'), 'https://api.anthropic.com/v1/messages');
    assert.throws(() => normalizeUrl('not a url'));
  });
});

describe('floorList (M11)', () => {
  const floor = floorList({
    pay: ['api.stripe.com', '*.adyen.com', 'POST api.paypal.com/v2/checkout/orders'],
    send: ['slack.com', 'POST hooks.example.org:8443/send/{id}'],
  });

  it('a write to a host entry hits, GET and HEAD to it miss', () => {
    assert.deepEqual(floor.match('POST', 'api.stripe.com', 'https://api.stripe.com/v1/charges'), { kind: 'pay', entry: 'api.stripe.com' });
    assert.equal(floor.match('DELETE', 'slack.com', 'https://slack.com/x').kind, 'send');
    assert.equal(floor.match('GET', 'api.stripe.com', 'https://api.stripe.com/v1/charges'), null);
    assert.equal(floor.match('HEAD', 'api.stripe.com', 'https://api.stripe.com/v1/charges'), null);
    assert.equal(floor.match('get', 'api.stripe.com', 'https://api.stripe.com/v1/charges'), null);
  });

  it('a host entry is exact: a subdomain, a lookalike and a trailing-dot spelling', () => {
    assert.equal(floor.match('POST', 'x.api.stripe.com', 'https://x.api.stripe.com/'), null);
    assert.equal(floor.match('POST', 'api.stripe.com.evil.org', 'https://api.stripe.com.evil.org/'), null);
    assert.equal(floor.match('POST', 'api.stripe.com.', 'https://api.stripe.com./v1/charges').entry, 'api.stripe.com');
  });

  it('*.domain hits a subdomain, misses the bare domain and a lookalike', () => {
    assert.equal(floor.match('POST', 'checkout.adyen.com', 'https://checkout.adyen.com/pay').entry, '*.adyen.com');
    assert.equal(floor.match('POST', 'adyen.com', 'https://adyen.com/pay'), null);
    assert.equal(floor.match('POST', 'notadyen.com', 'https://notadyen.com/pay'), null);
    assert.equal(floor.match('POST', 'checkout.adyen.com.evil.org', 'https://checkout.adyen.com.evil.org/pay'), null);
  });

  it('an endpoint entry hits only its method and path (a port in the entry is kept)', () => {
    const e = 'POST api.paypal.com/v2/checkout/orders';
    assert.deepEqual(floor.match('POST', 'api.paypal.com', 'https://api.paypal.com/v2/checkout/orders'), { kind: 'pay', entry: e });
    assert.equal(floor.match('POST', 'api.paypal.com', 'https://api.paypal.com/v1/other'), null);
    assert.equal(floor.match('PUT', 'api.paypal.com', 'https://api.paypal.com/v2/checkout/orders'), null);
    assert.equal(floor.match('GET', 'api.paypal.com', 'https://api.paypal.com/v2/checkout/orders'), null);
    assert.equal(floor.match('POST', 'hooks.example.org', 'https://hooks.example.org:8443/send/7').kind, 'send');
    assert.equal(floor.match('POST', 'hooks.example.org', 'https://hooks.example.org:9/send/7'), null);
  });

  it('an entry in both lists is a payment; no lists means no hit', () => {
    assert.equal(floorList({ pay: ['both.com'], send: ['both.com'] }).match('POST', 'both.com', 'https://both.com/').kind, 'pay');
    assert.equal(floorList().match('POST', 'api.stripe.com', 'https://api.stripe.com/'), null);
    assert.equal(floorList({}).match('POST', 'x.test', 'https://x.test/'), null);
  });

  it('a miss never parses the URL: endpointList runs only for a host that has endpoint entries', () => {
    let built = 0, calls = 0;
    const l = floorList({ pay: ['api.stripe.com', 'POST api.paypal.com/v2/checkout/orders'] }, (sidecars) => {
      built++;
      const m = matcherFrom(sidecars);
      return { match: (...a) => { calls++; return m.match(...a); } };
    });
    assert.equal(built, 1);
    assert.equal(l.match('POST', 'example.org', 'https://example.org/a'), null);
    assert.equal(l.match('POST', 'api.stripe.com', 'https://api.stripe.com/a').entry, 'api.stripe.com');
    assert.equal(calls, 0, 'host entries and misses never reach the endpoint matcher');
    // The URL is never parsed on a miss: a string `new URL` would throw on is answered null.
    assert.equal(l.match('POST', 'example.org', 'not a url'), null);
    assert.equal(l.match('POST', 'api.paypal.com', 'https://api.paypal.com/v2/checkout/orders').kind, 'pay');
    assert.equal(calls, 1);
  });

  it('a bad entry throws at build, a hostname the host matcher refuses throws at match', () => {
    assert.throws(() => floorList({ pay: ['Stripe.com'] }), TypeError);
    assert.throws(() => floorList({ send: ['POST nopath.com'] }), /endpoint list/);
    assert.throws(() => floor.match('POST', 'a..b', 'https://a..b/'), TypeError);
  });

  it('endpoint spellings: case, %XX of unreserved chars and ;params still hit, and the entry comes back as written', () => {
    const E = 'POST api.x.com/v1/charges';
    const l = floorList({ pay: [E] });
    for (const p of ['/v1/charges', '/v1/%63harges', '/V1/charges', '/v1/charges;x=1']) {
      assert.equal(l.match('POST', 'api.x.com', `https://api.x.com${p}`)?.entry, E, p);
    }
    for (const p of ['/v1/charges%2Fx', '/v1/other']) assert.equal(l.match('POST', 'api.x.com', `https://api.x.com${p}`), null, p);
    const T = 'POST api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json';
    const t = floorList({ send: [T] });
    assert.deepEqual(t.match('POST', 'api.twilio.com', 'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json'), { kind: 'send', entry: T });
    assert.equal(t.match('POST', 'api.twilio.com', 'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages'), null, 'a suffix is a different path');
  });

  it('M9 stays exact: an endpointList (the model list) does not match a different case', () => {
    const l = endpointList(['POST api.anthropic.com/v1/messages']);
    assert.equal(l.match('POST', 'https://api.anthropic.com/v1/messages'), 'POST api.anthropic.com/v1/messages');
    assert.equal(l.match('POST', 'https://api.anthropic.com/V1/messages'), null);
    assert.equal(l.match('POST', 'https://api.anthropic.com/v1/%6dessages'), null);
  });
});
