import assert from 'node:assert/strict';
import test from 'node:test';
import { clickRisk, isBlockedHost, isRestrictedUrl, keyRisk, normalizeUrl } from '../lib/policy.js';

test('block list matches words, domains and subdomains only', () => {
  const list = ['bank', 'paypal.com', '*.wise.com', ''];
  for (const h of ['mybank.co.in', 'paypal.com', 'www.paypal.com', 'app.wise.com']) assert.ok(isBlockedHost(h, list), h);
  for (const h of ['notpaypal.com', 'paypal.com.evil.org', 'likewise.com', 'example.com', '']) assert.ok(!isBlockedHost(h, list), h);
});

test('only ordinary web pages can be opened', () => {
  assert.equal(normalizeUrl('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000/');
  for (const u of ['javascript:alert(1)', 'file:///C:/x', 'chrome://settings', 'data:text/html,x', 'https://u:p@example.com', 'hello world', '']) {
    assert.throws(() => normalizeUrl(u), undefined, u);
  }
  assert.ok(isRestrictedUrl('chrome://newtab/') && isRestrictedUrl('https://chromewebstore.google.com/x') && isRestrictedUrl(undefined));
  assert.ok(!isRestrictedUrl('https://example.com'));
});

test('risky clicks need confirmation, ordinary ones do not', () => {
  for (const name of ['Buy now', 'Place your order', 'Send', 'Delete', 'Post', 'Confirm', 'Proceed to checkout', 'Unsubscribe', 'Pay ₹499']) {
    assert.ok(clickRisk({ name, role: 'button' }), name);
  }
  for (const name of ['Search', 'Next page', 'Posts', 'Add to cart', 'Menu', 'Sender list', 'Payments overview']) {
    assert.equal(clickRisk({ name, role: 'button' }), '', name);
  }
  const long = ' a very long product name that goes on and on for more than sixty characters';
  assert.ok(clickRisk({ name: 'Buy now:' + long, role: 'button' }));
  assert.equal(clickRisk({ name: 'How to send' + long, role: 'link' }), '');
  assert.ok(clickRisk({ name: 'Continue', submitsForm: true }));
  assert.equal(clickRisk({ name: 'Go', submitsForm: true, searchLike: true }), '');
  assert.ok(clickRisk({ opaqueFrame: true }) && clickRisk(null));
});

test('Enter is risky in message boxes but not in search boxes', () => {
  assert.ok(keyRisk('Enter', { editable: true }));
  assert.ok(keyRisk('ctrl+Enter', { editable: true }));
  assert.equal(keyRisk('Enter', { editable: true, searchLike: true }), '');
  assert.ok(keyRisk('Space', { name: 'Delete', role: 'button' }));
  assert.equal(keyRisk('Space', { editable: true }), '');
  assert.equal(keyRisk('ArrowDown', { editable: true }), '');
});
