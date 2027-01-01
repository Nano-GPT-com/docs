import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

// Run from a NanoGPT checkout (which supplies Ajv):
// node --test public-docs/scripts/api-contract.test.mjs
const require = createRequire(resolve(process.cwd(), 'package.json'));
const Ajv2020 = require('ajv/dist/2020').default;
const spec = JSON.parse(readFileSync(new URL('../api-reference/openapi.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, validateFormats: false });
ajv.addSchema({ ...spec, $id: 'urn:nanogpt:docs' });
const schema = name => ajv.compile({ $ref: `urn:nanogpt:docs#/components/schemas/${name}` });
const guide = name => readFileSync(new URL(`../api-reference/endpoint/${name}.mdx`, import.meta.url), 'utf8');

test('Tinfoil guide is discoverable and its placeholder pattern distinguishes identifiers', () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const route = 'api-reference/miscellaneous/tinfoil-pii-redaction';
  const pages = JSON.parse(read('docs.json')).navigation.groups.flatMap(group => group.pages);
  assert.equal(pages.filter(page => page === route).length, 1);
  for (const page of ['introduction', 'api-reference/text-generation', 'api-reference/miscellaneous/pii-redaction']) {
    assert.ok(read(`${page}.mdx`).includes(`](/${route})`), page);
  }
  const guideText = read(`${route}.mdx`);
  assert.match(guideText, /^---\ntitle: "Tinfoil PII Redaction"\ndescription: ".+"\n---/);
  const pattern = new RegExp(guideText.match(/```regex\n(.+)\n```/)[1]);
  for (const token of ['⟦PERSON_k3x9q⟧', '⟦SECRET_23456789abc⟧']) assert.match(token, pattern);
  for (const text of ['PERSON_COUNT', '⟦PERSON_COUNT⟧', '⟦IP_abcd⟧', '⟦URL_lo01z⟧', '⟦APIKEY_k3x9qabc⟧']) {
    assert.doesNotMatch(text, pattern);
  }
});

test('chat tools validate through request, response, and replay', () => {
  const request = schema('ChatCompletionRequest');
  const response = schema('ChatCompletionResponse');
  const properties = spec.components.schemas.ChatCompletionRequest.properties;
  for (const name of ['tools', 'tool_choice', 'parallel_tool_calls']) assert.ok(properties[name], name);
  assert.ok(properties.tools.items.properties.function.properties.parameters);
  assert.ok(properties.tool_choice.oneOf.some(option => option.enum?.includes('required')));
  const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  for (const content of [null, undefined]) {
    const assistant = { role: 'assistant', content, tool_calls: [call] };
    assert.equal(request({ model: 'test', tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }], tool_choice: 'required', parallel_tool_calls: false, messages: [
      { role: 'user', content: 'Look it up' }, assistant,
      { role: 'tool', tool_call_id: 'call_1', content: 'result' },
    ] }), true, JSON.stringify(request.errors));
    assert.equal(response({ id: 'chatcmpl-test', object: 'chat.completion', created: 1800000000,
      model: 'test', choices: [{ index: 0, message: assistant, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), true, JSON.stringify(response.errors));
  }
  assert.equal(request({ model: 'test', messages: [{ role: 'user', content: null }] }), false);
  assert.equal(request({ model: 'test', messages: [{ role: 'tool', content: 'missing id' }] }), false);
  assert.equal(request({ model: 'test', messages: [{ role: 'developer', configuration_update: { reasoning: { effort: 'high' } } }] }), true);
});

test('legacy completions advertise supported controls only', () => {
  const props = spec.components.schemas.CompletionRequest.properties;
  assert.match(props.model.description, /not supported on this endpoint; use \/v1\/chat\/completions/);
  assert.ok(props.model.examples.every(model => !/:online|:memory/.test(model)));
  for (const key of ['mirostat_mode', 'mirostat_tau', 'mirostat_eta']) assert.equal(props[key], undefined);
});

test('transcription guide documents async status and run-id translation', () => {
  const text = guide('audio-transcriptions');
  for (const required of ['HTTP 202', 'run_id', 'runId', '/api/transcribe/status', 'result["transcription"]', 'headers=headers', 'do not resubmit']) {
    assert.ok(text.includes(required), required);
  }
});

test('media guides use their own discovery catalogs', () => {
  assert.ok(guide('audio-transcriptions').includes('/api/v1/models?output_modalities=transcription&detailed=true'));
  assert.ok(guide('video-generation').includes('/api/v1/video-models'));
  for (const name of ['audio-transcriptions', 'video-generation']) assert.ok(!guide(name).includes('/api/v1/models?detailed=true'));
});

// Execute the published Python example with mocked HTTP and time; no network.
test('async polling example handles nested failures, pending delay and retryable 503', () => {
  const source = guide('audio-transcriptions').match(/```python\n([\s\S]*?)```/)[1];
  const harness = `
import builtins, contextlib, io, os, sys, time, types
source, mode = sys.argv[1:]
os.environ['NANOGPT_API_KEY'] = 'fixture-key'
clock = [0]
waits = []
time.monotonic = lambda: clock[0]
def sleep(seconds):
    waits.append(seconds)
    clock[0] += seconds
time.sleep = sleep
original_open = builtins.open
builtins.open = lambda name, *a, **kw: io.BytesIO(b'audio') if name == 'audio.mp3' else original_open(name, *a, **kw)
class Response:
    def __init__(self, code, body, headers=None):
        self.status_code, self.body, self.headers = code, body, headers or {}
    def json(self): return self.body
    def raise_for_status(self):
        if self.status_code >= 400: raise RuntimeError('HTTP failure')
responses = [Response(202, {'status': 'pending', 'run_id': 'job-1', 'request_id': 'job-1'})]
if mode == 'success':
    responses += [Response(503, {}, {'Retry-After': '7'}), Response(200, {'data': {'status': 'IN_PROGRESS'}}, {'X-Poll-After': '5'}), Response(200, {'status': 'completed', 'transcription': 'hello'})]
else:
    responses += [Response(200, {'data': {'status': 'FAILED', 'error': 'No speech detected in audio'}})]
count = [0]
def post(url, **kwargs):
    assert kwargs['headers'] == {'Authorization': 'Bearer fixture-key'}
    if count[0] > 0:
        assert url.endswith('/api/transcribe/status')
        assert kwargs['json'] == {'runId': 'job-1'}
    count[0] += 1
    return responses.pop(0)
sys.modules['requests'] = types.SimpleNamespace(post=post)
out = io.StringIO()
try:
    with contextlib.redirect_stdout(out): exec(source, {})
except RuntimeError as error:
    assert mode == 'failure' and str(error) == 'No speech detected in audio', str(error)
else:
    assert mode == 'success' and out.getvalue().strip() == 'hello'
assert not responses
assert waits == ([7.0, 5.0] if mode == 'success' else [])
`;
  for (const mode of ['success', 'failure']) {
    const result = spawnSync('python3', ['-c', harness, source, mode], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('Coding Router guide is discoverable and OpenAPI accepts tier, score, and plugin controls', () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const route = 'api-reference/miscellaneous/coding-router';
  const pages = JSON.parse(read('docs.json')).navigation.groups.flatMap(group => group.pages);
  assert.equal(pages.filter(page => page === route).length, 1);
  for (const page of [
    'api-reference/text-generation',
    'api-reference/endpoint/chat-completion',
    'api-reference/endpoint/responses',
    'api-reference/endpoint/messages',
  ]) {
    assert.ok(read(`${page}.mdx`).includes(`](/${route})`), page);
  }
  const guideText = read(`${route}.mdx`);
  assert.match(guideText, /^---\ntitle: "Coding Router"\ndescription: ".+"\n---/);
  for (const token of [
    'coding-router',
    'coding-router:low',
    'coding-router:medium',
    'coding-router:high',
    'coding-router:max',
    'min_coding_score',
    'pareto-router',
    'GET /api/v1/generation?id=...',
  ]) {
    assert.ok(guideText.includes(token), token);
  }
  assert.ok(!guideText.includes('/api/v1/generations'), 'generation lookup endpoint is singular /api/v1/generation');
  const request = schema('ChatCompletionRequest');
  assert.equal(request({
    model: 'coding-router',
    coding_router_tier: 'max',
    min_coding_score: 0.66,
    plugins: [{ id: 'pareto-router', min_coding_score: 0.33 }],
    messages: [{ role: 'user', content: 'Write a parser' }],
  }), true, JSON.stringify(request.errors));
  assert.equal(request({
    model: 'coding-router',
    min_coding_score: 1.5,
    messages: [{ role: 'user', content: 'Write a parser' }],
  }), false);
  assert.equal(request({
    model: 'coding-router',
    coding_router_tier: 'premium',
    messages: [{ role: 'user', content: 'Write a parser' }],
  }), false);
  const responsesRequest = schema('ResponsesCreateRequest');
  assert.equal(responsesRequest({
    model: 'coding-router',
    input: 'Write a parser',
    plugins: [{ id: 'pareto-router', tier: 'medium' }],
  }), true, JSON.stringify(responsesRequest.errors));
});

test('token counting and usage schemas match documented cross-endpoint fields', () => {
  assert.ok(spec.paths['/v1/messages/count_tokens']?.post, 'OpenAPI exposes POST /v1/messages/count_tokens');
  assert.equal(spec.paths['/v1/responses/input_tokens'], undefined, 'internal /v1/responses/input_tokens stays undocumented');

  const countReq = schema('AnthropicCountTokensRequest');
  const countRes = schema('AnthropicCountTokensResponse');
  const countErr = schema('AnthropicCountTokensErrorResponse');
  assert.equal(countReq({
    model: 'anthropic/claude-sonnet-5.5',
    system: 'You are concise.',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [],
    tool_choice: null,
  }), true, JSON.stringify(countReq.errors));
  assert.equal(countReq({ messages: [{ role: 'user', content: 'Hello' }] }), false);
  assert.equal(countRes({ input_tokens: 123 }), true, JSON.stringify(countRes.errors));
  assert.equal(countRes({ input_tokens: 0 }), false);
  assert.equal(countErr({
    type: 'error',
    error: { type: 'invalid_request_error', message: 'Missing or invalid model' },
  }), true, JSON.stringify(countErr.errors));
  assert.equal(countErr({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'Image cache breakpoints require a foreground native OpenAI Responses message with an image URL.',
      code: 'unsupported_prompt_cache_control',
      param: 'messages[0].content[1].cache_control',
    },
  }), true, JSON.stringify(countErr.errors));
  assert.equal(countErr({ error: 400, message: 'legacy shape' }), false);

  const chatRes = schema('ChatCompletionResponse');
  assert.equal(chatRes({
    id: 'chatcmpl-usage',
    object: 'chat.completion',
    created: 1800000000,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 150,
      input_tokens: 30,
      completion_tokens: 20,
      total_tokens: 170,
      prompt_tokens_details: { cached_tokens: 120, audio_tokens: 0 },
      completion_tokens_details: {
        reasoning_tokens: 12,
        audio_tokens: 0,
        accepted_prediction_tokens: 0,
        rejected_prediction_tokens: 0,
      },
      reasoning_tokens: 12,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 120,
      citation_tokens: 0,
      num_search_queries: 0,
      cost: 0.000169,
      currency: 'NANO',
    },
  }), true, JSON.stringify(chatRes.errors));

  const msgRes = schema('AnthropicMessage');
  assert.equal(msgRes({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'anthropic/claude-sonnet-5.5',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 30,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 120,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      service_tier: 'standard',
    },
  }), true, JSON.stringify(msgRes.errors));

  const respRes = schema('ResponsesResponse');
  assert.equal(respRes({
    id: 'resp_1',
    object: 'response',
    created_at: 1800000000,
    model: 'openai/gpt-5.1',
    status: 'completed',
    output: [],
    output_text: 'ok',
    usage: {
      input_tokens: 150,
      output_tokens: 20,
      total_tokens: 170,
      input_tokens_details: {
        cached_tokens: 120,
        audio_tokens: 0,
        cache_write_tokens: 0,
        cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
      },
      output_tokens_details: { reasoning_tokens: 12 },
    },
  }), true, JSON.stringify(respRes.errors));
  assert.equal(respRes({
    id: 'resp_queued',
    object: 'response',
    created_at: 1800000000,
    model: 'openai/gpt-5.1',
    status: 'queued',
    output: [],
    usage: null,
  }), true, JSON.stringify(respRes.errors));
});
