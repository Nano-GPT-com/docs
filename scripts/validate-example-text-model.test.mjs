import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const modelId = 'openai/gpt-6.1-sol';
const validator = new URL('./validate-example-text-model.mjs', import.meta.url);
const validatorPath = fileURLToPath(validator);

const pricing = { prompt: 2, completion: 10, cacheReadInputPer1kTokens: 0.0001, cacheWriteInputPer1kTokens: 0.0025 };

function runFixture({
  cacheRead = 0.1,
  clientHost = 'https://api.nano-gpt.com',
  openApiHost = 'https://api.nano-gpt.com',
  mintlifyHost = 'https://api.nano-gpt.com',
  clientModel = '{{example-text-model}}',
  embeddedHostNotice = false,
  mediaHost = 'https://api.nano-gpt.com',
  omitMediaServer = false,
  mediaOperationHost,
  rootHost = 'https://api.nano-gpt.com',
  mediaOverrides = {},
  notable = false,
  primary = [{ id: modelId, pricing }],
  secondary = [{ id: 'openai/gpt-5.6-sol' }],
  editPaths = () => {},
  editConfig = () => {},
  bindings = [],
  fence = '```json\n',
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'nanogpt-doc-model-guard-'));
  try {
    mkdirSync(join(directory, 'api-reference'));
    mkdirSync(join(directory, 'integrations'));
    writeFileSync(join(directory, 'docs.json'), JSON.stringify({ variables: { 'example-text-model': notable ? 'openai/gpt-latest' : modelId }, api: { baseUrl: `${mintlifyHost}/api` } }));
    const mediaPath = {
      ...(omitMediaServer ? {} : { servers: [{ url: `${mediaHost}/api` }] }),
      post: mediaOperationHost ? { servers: [{ url: `${mediaOperationHost}/api` }] } : {},
    };
    const textPaths = ['/v1/chat/completions', '/v1/completions', '/talk-to-gpt', '/v1/messages', '/v1/responses'];
    const mediaPaths = ['/generate-video', '/v1/images/edits', '/v1/moderations', '/v1/embeddings'];
    const spec = {
      servers: [{ url: `${rootHost}/api` }], example: modelId,
      paths: {
        ...Object.fromEntries(textPaths.map((path) => [path, { servers: [{ url: `${openApiHost}/api` }], post: {} }])),
        ...Object.fromEntries(mediaPaths.map((path) => [path, mediaOverrides[path] || mediaPath])),
      },
    };
    editPaths(spec.paths);
    writeFileSync(join(directory, 'api-reference/openapi.json'), JSON.stringify(spec));
    bindings.forEach((value, i) => writeFileSync(join(directory, `binding-${i}.mdx`), `---\r\nopenapi: ${value}\r\n---\r\n`));
    const cost = { input: 2, output: 10, cacheWrite: 2.5 };
    if (cacheRead !== null) cost.cacheRead = cacheRead;
    const config = { models: { providers: { nanogpt: { baseUrl: `${clientHost}/api/v1`, models: [{ id: clientModel, cost }] } } } };
    for (const name of ['clawdbot', 'openclaw']) {
      const copy = structuredClone(config);
      editConfig(copy, name);
      const embeddedCode = embeddedHostNotice ? "\x60\x60\x60javascript\nimport ExampleModelHostNotice from '/snippets/example-model-host-notice.mdx';\n<ExampleModelHostNotice />\n\x60\x60\x60\n" : '';
      writeFileSync(join(directory, `integrations/${name}.mdx`), `${fence}${JSON.stringify(copy)}\n\x60\x60\x60\n${embeddedCode}`);
    }
    writeFileSync(join(directory, 'catalog.cjs'), `
const https = require('node:https');
const { EventEmitter } = require('node:events');
https.get = (url, options, callback) => {
  const request = new EventEmitter();
  request.destroy = () => {};
  setImmediate(() => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.setEncoding = () => {};
    response.resume = () => {};
    callback(response);
    const data = new URL(url).hostname === 'api.nano-gpt.com'
      ? ${JSON.stringify(primary)}
      : ${JSON.stringify(secondary)};
    response.emit('data', JSON.stringify({ data }));
    response.emit('end');
  });
  return request;
};
`);
    if (notable) {
      const script = fileURLToPath(new URL('./sync-notable-model-ids.mjs', import.meta.url));
      mkdirSync(join(directory, 'api-reference/endpoint'));
      const file = join(directory, 'api-reference/endpoint/models.mdx');
      writeFileSync(file, '{/* AUTO-GENERATED: notable-model-ids:start */}\n{/* AUTO-GENERATED: notable-model-ids:end */}');
      const result = spawnSync(process.execPath, ['--require', './catalog.cjs', script], { cwd: directory, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(file, 'utf8');
    }
    const result = spawnSync(process.execPath, ['--require', './catalog.cjs', validatorPath], { cwd: directory, encoding: 'utf8' });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('accepts matching model, host, and copied client prices', () => {
  assert.equal(runFixture().status, 0);
});

test('rejects the older model cache price after updating the shared model', () => {
  const result = runFixture({ cacheRead: 0.2 });
  assert.equal(result.status, 1);
  assert.match(result.output, /cost.cacheRead must match the catalog rate 0.1/);
});

test('rejects missing copied client prices', () => {
  const result = runFixture({ cacheRead: null });
  assert.equal(result.status, 1);
  assert.match(result.output, /cost.cacheRead must match the catalog rate/);
});

test('rejects a client host that has not received the recommended model', () => {
  const result = runFixture({ clientHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /configures https:\/\/nano-gpt\.com, which does not list/);
});

test('rejects an OpenAPI text host that has not received the recommended model', () => {
  const result = runFixture({ openApiHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /unavailable on the OpenAPI text host/);
});

test('rejects a copied client model absent from the live catalog', () => {
  const result = runFixture({ clientModel: 'retired-model' });
  assert.equal(result.status, 1);
  assert.match(result.output, /configures an unavailable model: retired-model/);
});

test('rejects a Mintlify playground host that has not received the recommended model', () => {
  const result = runFixture({ mintlifyHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /unavailable on the Mintlify API host/);
});

test('rejects documentation components embedded in executable SDK examples', () => {
  const result = runFixture({ embeddedHostNotice: true });
  assert.equal(result.status, 1);
  assert.match(result.output, /embeds a documentation host notice in executable sample code/);
});

test('rejects moving media path defaults to the website host', () => {
  const result = runFixture({ mediaHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /must default to the direct media API host/);
});

test('rejects media operations inheriting the website text default', () => {
  const result = runFixture({ omitMediaServer: true, rootHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /must default to the direct media API host/);
});

test('rejects website operation overrides of direct media path defaults', () => {
  const result = runFixture({ mediaOperationHost: 'https://nano-gpt.com' });
  assert.equal(result.status, 1);
  assert.match(result.output, /must default to the direct media API host/);
});

test('accepts media operations inheriting the direct root host', () => {
  assert.equal(runFixture({ omitMediaServer: true }).status, 0);
});

for (const path of ['/v1/moderations', '/v1/embeddings']) {
  test(`rejects website defaults for inline uploads to ${path}`, () => {
    const result = runFixture({ mediaOverrides: { [path]: { servers: [{ url: 'https://nano-gpt.com/api' }], post: {} } } });
    assert.equal(result.status, 1);
    assert.match(result.output, /must default to the direct media API host/);
    assert.ok(result.output.includes(path));
  });
}

function rejects(options, pattern) {
  const result = runFixture(options);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, pattern);
}

test('rejects paused models in primary and secondary catalogs', () => {
  const paused = { id: modelId, pricing, available: false };
  rejects({ primary: [paused] }, /not in GET/);
  rejects({ openApiHost: 'https://nano-gpt.com', secondary: [paused] }, /unavailable on the OpenAPI/);
  rejects({ primary: [{ id: modelId, pricing }, { ...paused, id: 'client' }], clientModel: 'client' }, /unavailable model: client/);
});

test('each integration must validate models, including titled CRLF JSON blocks', () => {
  assert.equal(runFixture({ fence: '```json config.json  \r\n' }).status, 0);
  rejects({ editConfig(config, name) {
    if (name === 'openclaw') delete config.models;
  } }, /openclaw.mdx has no NanoGPT models/);
  rejects({ editConfig(config) { delete config.models.providers.nanogpt.models[0].cost; } }, /requires a cost object/);
  rejects({ primary: [{ id: modelId }] }, /requires a pricing object/);
});

test('checks every configured model against the provider host without a placeholder', () => {
  rejects({
    primary: [{ id: modelId, pricing }, { id: 'client', pricing }, { id: 'second', pricing }],
    clientModel: 'client',
    secondary: [{ id: 'client' }, { id: 'second', available: false }],
    editConfig(config, name) {
      if (name !== 'openclaw') return;
      const provider = config.models.providers.nanogpt;
      provider.baseUrl = 'https://nano-gpt.com/api/v1';
      provider.models.push({ ...provider.models[0], id: 'second' });
    },
  }, /openclaw.mdx configures .*which does not list second/);
});

for (const key of Object.keys(pricing)) {
  test(`rejects non-numeric pricing.${key}`, () => {
    rejects({ primary: [{ id: modelId, pricing: { ...pricing, [key]: 'NaN' } }] }, new RegExp(key + ' must be finite'));
  });
}

test('text paths must have a POST operation and a valid /api server', () => {
  rejects({ editPaths(paths) { delete paths['/v1/messages']; } }, /Missing OpenAPI POST/);
  rejects({ editPaths(paths) { delete paths['/v1/messages'].post; } }, /Missing OpenAPI POST/);
  for (const url of ['https://api.nano-gpt.com/wrong', undefined, 'invalid']) {
    rejects({ editPaths(paths) { paths['/v1/messages'].post.servers = [{ url }]; } }, /requires a server URL/);
  }
});

test('image generation must use the direct root including operation overrides', () => {
  const image = url => ({ editPaths(paths) {
    paths['/v1/images/generations'] = { servers: [{ url: 'https://api.nano-gpt.com' }], post: { servers: [{ url }] } };
  } });
  assert.equal(runFixture(image('https://api.nano-gpt.com')).status, 0);
  rejects(image('https://nano-gpt.com'), /images\/generations must default/);
});

test('reports all unresolved frontmatter operations with or without quotes', () => {
  rejects({ bindings: ["'GET /missing'", '"POST /missing2"', 'GET /v1/messages'] },
    /GET \/missing\n.*POST \/missing2\n.*GET \/v1\/messages/);
  assert.equal(runFixture({ bindings: ['POST /v1/messages'] }).status, 0);
});

test('notable models deduplicate a canonical ID already in the family', () => {
  const source = readFileSync(new URL('./sync-notable-model-ids.mjs', import.meta.url), 'utf8');
  const primary = Array.from(source.matchAll(/'([\w.-]+\/[\w.-]+)'/g), match => ({ id: match[1] }));
  const block = runFixture({ notable: true, primary });
  assert.equal(block.match(/<code>\{exampleTextModel\}<\/code>/g)?.length, 1);
});
