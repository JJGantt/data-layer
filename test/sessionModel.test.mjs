// Which agent and Claude model a start_session runs, and that the model reaches the open_session command.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sessionChoice, openPayload, asModel } from '../dist/desk.js';

const ROOT = { path: '~', name: 'root' };

describe('sessionChoice', () => {
  test('omitted, the model is the default (Opus on the hosts) and the agent is the fallback', () => {
    assert.deepEqual(sessionChoice(undefined, undefined, 'claude'), { agent: 'claude', model: null });
    assert.deepEqual(sessionChoice(undefined, '', 'codex'), { agent: 'codex', model: null });
  });
  test('a named model is kept, in any case', () => {
    assert.deepEqual(sessionChoice(undefined, 'fable', 'claude'), { agent: 'claude', model: 'fable' });
    assert.deepEqual(sessionChoice('claude', ' Sonnet ', 'claude'), { agent: 'claude', model: 'sonnet' });
  });
  test('a named model means Claude even when the default agent is Codex', () => {
    assert.deepEqual(sessionChoice(undefined, 'haiku', 'codex'), { agent: 'claude', model: 'haiku' });
  });
  test('an unknown model is refused rather than run as the default', () => {
    assert.throws(() => sessionChoice(undefined, 'gpt-5', 'claude'), { name: 'ValidationError', message: /opus, fable, sonnet, haiku/ });
    assert.throws(() => sessionChoice(undefined, 'opus; rm -rf ~', 'claude'), { name: 'ValidationError' });
  });
  test('a model with Codex named is refused', () => {
    assert.throws(() => sessionChoice('codex', 'fable', 'claude'), { name: 'ValidationError', message: /Codex session has none/ });
  });
});

describe('openPayload', () => {
  test('carries the model for a Claude session', () => {
    assert.equal(openPayload(ROOT, 'pi', { prompt: 'x', model: 'fable' }).model, 'fable');
  });
  test('carries none when omitted, so the host starts its default', () => {
    assert.equal('model' in openPayload(ROOT, 'pi', { prompt: 'x' }), false);
  });
  test('never carries one on a Codex session', () => {
    const p = openPayload(ROOT, 'mac', { prompt: 'x', agent: 'codex', model: 'fable' });
    assert.equal(p.agent, 'codex');
    assert.equal('model' in p, false);
  });
});

test('asModel takes only the listed models', () => {
  assert.equal(asModel('opus'), 'opus');
  assert.equal(asModel('claude-opus-5-5'), null);
  assert.equal(asModel(null), null);
});
