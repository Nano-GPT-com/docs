import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sync = fileURLToPath(new URL('./sync-example-text-model.mjs', import.meta.url));
const instant = ':online/exa-instant';
const deep = ':online/exa-deep-reasoning';

function spec(id) {
  return {
    unrelated: ['old', 'old' + instant, 'escaped " braces } ['],
    components: { schemas: {
      ChatCompletionRequest: { properties: { model: { examples: [1, null, false, id + instant, id + deep] } } },
      TalkToGptRequest: { properties: { model: { examples: [{}, [], true, id + instant] } } },
      ModelsResponse: { properties: { data: { items: { properties: { id: { example: id } } } } } },
      ModelsLegacyResponse: { properties: { models: { items: { example: id } } } },
    } },
  };
}

function serialize(value) {
  return JSON.stringify(value, null, '\t').replaceAll('\n', '\r\n') + '  \r\n';
}

function fixture(t, input) {
  const cwd = mkdtempSync(join(tmpdir(), 'docs-model-sync-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'api-reference'));
  mkdirSync(join(cwd, 'snippets'));
  const path = join(cwd, 'api-reference/openapi.json');
  writeFileSync(path, serialize(input));
  writeFileSync(join(cwd, 'docs.json'), JSON.stringify({
    variables: { 'example-text-model': 'new/model', 'example-text-model-name': 'New' },
  }));
  return {
    read: () => readFileSync(path, 'utf8'),
    run: (...args) => spawnSync(process.execPath, [sync, ...args], { cwd, encoding: 'utf8' }),
  };
}

test('updates exactly five strings without reformatting or changing identical IDs', t => {
  const { read, run } = fixture(t, spec('old'));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(), serialize(spec('new/model')));
  assert.equal(run('--check').status, 0);
});

for (const missing of [true, false]) {
  test(`refuses ${missing ? 'missing' : 'non-string'} example index 4 before writing`, t => {
    const input = spec('old');
    const examples = input.components.schemas.ChatCompletionRequest.properties.model.examples;
    if (missing) examples.pop();
    else examples[4] = null;
    const { read, run } = fixture(t, input);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ChatCompletionRequest.properties.model.examples.4/);
    assert.equal(read(), serialize(input));
  });
}

test('check detects a missing suffix and sync restores it', t => {
  const input = spec('new/model');
  input.components.schemas.TalkToGptRequest.properties.model.examples[3] = 'new/model';
  const { read, run } = fixture(t, input);
  const check = run('--check');
  assert.equal(check.status, 1);
  assert.match(check.stderr, /expected new\/model:online\/exa-instant/);
  assert.equal(read(), serialize(input));
  assert.equal(run().status, 0);
  assert.equal(read(), serialize(spec('new/model')));
});
