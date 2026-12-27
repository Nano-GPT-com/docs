#!/usr/bin/env node

import fs from 'node:fs/promises';

const DOCS_CONFIG_PATH = 'docs.json';
const OPENAPI_PATH = 'api-reference/openapi.json';
const MODEL_SNIPPET_PATH = 'snippets/example-text-model.mdx';

const OPENAPI_TARGETS = [
  { path: ['components', 'schemas', 'ChatCompletionRequest', 'properties', 'model', 'examples', 3], suffix: ':online/exa-instant' },
  { path: ['components', 'schemas', 'ChatCompletionRequest', 'properties', 'model', 'examples', 4], suffix: ':online/exa-deep-reasoning' },
  { path: ['components', 'schemas', 'TalkToGptRequest', 'properties', 'model', 'examples', 3], suffix: ':online/exa-instant' },
  { path: ['components', 'schemas', 'ModelsResponse', 'properties', 'data', 'items', 'properties', 'id', 'example'], suffix: '' },
  { path: ['components', 'schemas', 'ModelsLegacyResponse', 'properties', 'models', 'items', 'example'], suffix: '' },
];

function getAtPath(value, path) {
  return path.reduce((current, segment) => current?.[segment], value);
}

// JSON.parse already checked the syntax. Walk tokens so whitespace, escapes and
// identical strings at unrelated paths survive the edit byte for byte.
function replaceTargets(text, changes) {
  const tokens = text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g);
  const next = () => tokens.next().value;
  const byPath = new Map(changes.map(change => [JSON.stringify(change.path), change]));
  const edits = [];

  function visit(token, path) {
    const value = token[0];
    if (value === '{' || value === '[') {
      let child = next();
      let index = 0;
      while (child[0] !== '}' && child[0] !== ']') {
        if (value === '{') {
          const key = JSON.parse(child[0]);
          next(); // colon
          visit(next(), [...path, key]);
        } else {
          visit(child, [...path, index++]);
        }
        child = next();
        if (child[0] === ',') child = next();
      }
      return;
    }
    const change = byPath.get(JSON.stringify(path));
    if (change) {
      if (value[0] !== '"' || change.found) throw new Error(`Ambiguous target: ${path.join('.')}`);
      change.found = true;
      edits.push({ start: token.index, end: token.index + value.length, replacement: JSON.stringify(change.expected) });
    }
  }

  visit(next(), []);
  for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + replacement + text.slice(end);
  }
  return text;
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const docsConfig = JSON.parse(await fs.readFile(DOCS_CONFIG_PATH, 'utf8'));
  const exampleModel = docsConfig?.variables?.['example-text-model'];
  const exampleModelName = docsConfig?.variables?.['example-text-model-name'];

  if (!exampleModel || !exampleModelName) {
    throw new Error('Missing docs.json example-text-model or example-text-model-name variable');
  }

  const expectedSnippet = `export const exampleTextModel = ${JSON.stringify(exampleModel)};\nexport const exampleTextModelName = ${JSON.stringify(exampleModelName)};\n`;
  const currentSnippet = await fs.readFile(MODEL_SNIPPET_PATH, 'utf8').catch(() => '');

  const openApiText = await fs.readFile(OPENAPI_PATH, 'utf8');
  const openApi = JSON.parse(openApiText);
  const failures = [];
  for (const { path, suffix } of OPENAPI_TARGETS) {
    const current = getAtPath(openApi, path);
    if (typeof current !== 'string') throw new Error(`Expected OpenAPI string at ${path.join('.')}`);
    const expected = exampleModel + suffix;
    if (current !== expected) failures.push({ path, current, expected });
  }

  if (failures.length === 0 && currentSnippet === expectedSnippet) {
    console.log(`OpenAPI examples match docs.json example-text-model: ${exampleModel}`);
    return;
  }

  if (failures.length > 0) {
    console.error('OpenAPI example model fields are out of sync with docs.json:');
    for (const failure of failures) {
      console.error(`- ${failure.path.join('.')}: ${failure.current} (expected ${failure.expected})`);
    }
  }
  if (currentSnippet !== expectedSnippet) {
    console.error(`${MODEL_SNIPPET_PATH} is out of sync with docs.json.`);
  }
  if (checkOnly) {
    console.error('Run: node scripts/sync-example-text-model.mjs');
    process.exit(1);
  }

  if (failures.length > 0) {
    const nextOpenApiText = replaceTargets(openApiText, failures);
    const updated = JSON.parse(nextOpenApiText);
    for (const { path, suffix } of OPENAPI_TARGETS) {
      if (getAtPath(updated, path) !== exampleModel + suffix) {
        throw new Error(`Failed to sync ${path.join('.')}`);
      }
    }
    await fs.writeFile(OPENAPI_PATH, nextOpenApiText);
  }
  await fs.writeFile(MODEL_SNIPPET_PATH, expectedSnippet);
  console.log(`Updated derived examples from docs.json example-text-model.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
