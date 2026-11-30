import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isFallbackTriggerError,
  OfflineError,
  ProviderAuthError,
  ProviderLimitError,
  SubscriptionLimitError,
} from './errors.ts';

test('ProviderLimitError formats message with subscription limit prefix and triggers fallback', () => {
  const err = new ProviderLimitError('google', '429 RESOURCE_EXHAUSTED', 1500);
  assert.match(err.message, /^subscription limit: google: 429 RESOURCE_EXHAUSTED$/);
  assert.equal(err.name, 'ProviderLimitError');
  assert.equal(err.provider, 'google');
  assert.equal(err.retryAfterMs, 1500);
  assert.equal(isFallbackTriggerError(err), true);
});

test('SubscriptionLimitError is an instance of ProviderLimitError with legacy message', () => {
  const err = new SubscriptionLimitError('quota hit');
  assert.ok(err instanceof ProviderLimitError);
  assert.equal(err.name, 'SubscriptionLimitError');
  assert.equal(err.message, 'subscription limit: quota hit');
  assert.equal(isFallbackTriggerError(err), true);
});

test('isFallbackTriggerError matches legacy subscription-limit message strings and ignores generic errors', () => {
  assert.equal(isFallbackTriggerError(new Error('subscription limit: legacy banner')), true);
  assert.equal(isFallbackTriggerError(new Error('network timeout')), false);
  assert.equal(isFallbackTriggerError(null), false);
});

test('ProviderAuthError and OfflineError do NOT trigger fallback', () => {
  const auth = new ProviderAuthError('agy', 'authentication required');
  assert.match(auth.message, /^provider auth error: agy: authentication required$/);
  assert.equal(auth.name, 'ProviderAuthError');
  assert.equal(auth.provider, 'agy');
  assert.equal(isFallbackTriggerError(auth), false);

  const authWithLimitPhrase = new ProviderAuthError('agy', 'subscription limit token expired');
  assert.equal(isFallbackTriggerError(authWithLimitPhrase), false);

  const off = new OfflineError('reasoning');
  assert.match(off.message, /offline \(network unavailable\)/);
  assert.equal(off.name, 'OfflineError');
  assert.equal(isFallbackTriggerError(off), false);

  const offWithLimitPhrase = new OfflineError('subscription limit');
  assert.equal(isFallbackTriggerError(offWithLimitPhrase), false);
});
