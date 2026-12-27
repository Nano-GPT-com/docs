import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { gzipSync, gunzipSync } from 'node:zlib';

function snippet(page, marker, language = 'python') {
  const text = readFileSync(new URL(`../api-reference/${page}.mdx`, import.meta.url), 'utf8');
  const matches = [...text.matchAll(/^```(\w+)[^\n]*\n([\s\S]*?)^```\s*$/gm)]
    .filter(([, lang, body]) => lang === language && body.includes(marker));
  assert.equal(matches.length, 1, `${page}: ${marker}`);
  return matches[0][2];
}

function python(...blocks) {
  const cwd = mkdtempSync(join(tmpdir(), 'docs-examples-'));
  try {
    const result = spawnSync('python3', ['-I', '-'], {
      cwd, timeout: 15000, input: blocks.join('\n'), encoding: 'utf8',
      env: { PATH: process.env.PATH, NANOGPT_API_KEY: 'offline' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const audio = `
import sys
from pathlib import Path
from types import SimpleNamespace

downloads = []
recorded_formats = []
class Response:
    status_code = 200
    def __init__(self, mime, data=b''):
        self.headers = {"content-type": mime}
        self.content = data
    def json(self):
        return {"audioUrl": "https://example.org/audio"}
    def raise_for_status(self):
        downloads.append(self)
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

def post(url, headers, json, **kwargs):
    assert "output_file" not in json
    ext = json.get("response_format") or ("wav" if json["model"] == "Kokoro-82m" else "mp3")
    recorded_formats.append(ext)
    if json["model"].startswith("Elevenlabs"):
        return Response("application/json; charset=utf-8")
    return Response("audio/" + ext, ext.encode())

requests = SimpleNamespace(post=post, get=lambda url, **kw: Response("audio/mpeg", b"mp3"))
sys.modules["requests"] = requests

def verify_files(count):
    files = list(Path(".").iterdir())
    assert len(files) == len(recorded_formats) == count, (files, recorded_formats)
    for file in files:
        assert file.suffix == "." + file.read_text(), file
`;

for (const [page, markers, count] of [
  ['text-to-speech', ['def generate_multilingual_samples', 'def generate_with_voice_controls', 'formats_demo ='], 16],
  ['endpoint/tts', ['for sample in samples', '# Stable, consistent voice', 'for fmt in formats'], 14],
]) {
  const basic = snippet(page, 'def text_to_speech');
  test(`${page} saves distinct audio with matching extensions`, () => {
    python(audio, basic, ...markers.map(marker => snippet(page, marker)), `
verify_files(${count})
assert len(downloads) == ${page === 'endpoint/tts' ? 2 : 3}
assert Path("output.wav").read_bytes() == b"wav"
`);
  });

  test(`${page} handles MIME types, format fallback and failed downloads`, () => {
    python(audio, basic, `
for mime, ext in [("wav", "wav"), ("mpeg", "mp3"), ("ogg", "opus"), ("opus", "opus"),
                  ("flac", "flac"), ("aac", "aac"), ("unknown", "pcm")]:
    requests.post = lambda *a, **kw: Response("audio/" + mime + "; codecs=test", b"bytes")
    assert text_to_speech("Test", response_format="pcm") == "output." + ext
requests.post = lambda *a, **kw: Response("application/json")
failed = Response("audio/mpeg")
failed.status_code = 404
requests.get = lambda url, **kw: failed
try:
    text_to_speech("Test", output_file="missing.mp3")
    assert False
except RuntimeError:
    assert not Path("missing.mp3").exists()
`);
  });
}

const ttsClass = snippet('text-to-speech', 'class NanoGPTTTS');
test('TTS class uses the response content type and reports downloaded and binary files', () => {
  python(audio, ttsClass, `
verify_files(6)
assert tts.model_info["Kokoro-82m"]["binary_response"] is True
assert len(downloads) == 1
assert [r["result"]["local_file"] for r in batch_results] == [f"batch_output_{i}.mp3" for i in range(1, 4)]
assert tts.batch_synthesize(["Hi"], save_files=True)[0]["result"] == {"local_file": "batch_output_1.wav", "size": 3}
assert tts.batch_synthesize(["Hi"], "tts-1", response_format="flac", save_files=True)[0]["result"]["local_file"] == "batch_output_1.flac"
data = tts._handle_response(Response("application/json"), "Kokoro-82m", "remote.mp3")
assert data["local_file"] == "remote.mp3" and len(downloads) == 2
assert tts._handle_response(Response("audio/wav", b"wav"), "Elevenlabs-Turbo-V2.5", None)["audio_data"] == b"wav"
`);
});

test('chunker preserves punctuation, delimiters and hard limits', () => {
  python(audio, ttsClass.split('# Usage examples')[0], snippet('text-to-speech', 'def optimize_text_for_model'), `
assert len(long_text) > 4096 and len(chunks) > 1
verify_files(len(chunks))
for text in ["", "x"*4097, "x"*4096, "Hello?!  World...\\n" * 800, "One. " + "z"*9000 + "!"]:
    pieces = optimize_text_for_model(text, "tts-1")
    assert "".join(pieces) == text
    assert all(1 <= len(part) <= 4096 for part in pieces)
assert optimize_text_for_model("x"*4097, "tts-1") == ["x"*4096, "x"]
`);
});

for (const page of ['embeddings', 'endpoint/embeddings']) {
  test(`${page} retrieves facts by cosine similarity before completing chat`, () => {
    python(`
from types import SimpleNamespace as NS
vectors = iter([[100, 100], [1, 0], [1, 0]])
embeddings = NS(create=lambda **kw: NS(data=[NS(embedding=next(vectors))]))
client = NS(embeddings=embeddings, chat=NS(completions=NS(create=lambda **kw: kw)))
`, snippet(page, 'knowledge_base ='), `
assert relevant_facts == [knowledge_base[1]["text"], knowledge_base[0]["text"]]
assert relevant_facts[0] in chat_response["messages"][0]["content"]
assert find_similar_texts(query_embedding, knowledge_base, 1) == relevant_facts[:1]
assert find_similar_texts([0, 0], knowledge_base)
`);
  });
}

const compression = 'miscellaneous/request-compression';
test('requests compresses JSON and uses the environment key', () => {
  python(`
import sys
from types import SimpleNamespace
sys.modules["requests"] = SimpleNamespace(post=lambda url, **kwargs: kwargs)
`, snippet(compression, 'requests.post'), `
assert response["headers"]["Authorization"] == "Bearer offline"
assert response["headers"]["Content-Encoding"] == "gzip"
assert json.loads(gzip.decompress(response["data"])) == payload
`);
});

test('SDK transport forwards extensions and closes its inner transport', () => {
  python(`
import sys
from types import SimpleNamespace as NS
class Request:
    def __init__(self, method, url, headers, content, extensions=None):
        self.method, self.url, self.headers = method, url, headers
        self.content, self.extensions = content, extensions
    def read(self):
        return self.content
class Inner:
    closed = False
    def handle_request(self, request):
        return request
    def close(self):
        self.closed = True
sys.modules["httpx"] = NS(BaseTransport=object, HTTPTransport=Inner, Client=NS, Request=Request, Response=object)
sys.modules["openai"] = NS(OpenAI=lambda **kw: NS(**kw, chat=NS(completions=NS(create=NS))))
`, snippet(compression, 'class GzipJsonTransport'), `
assert client.api_key == "offline"
transport = client.http_client.transport
extensions = {"timeout": {"read": 4}}
request = Request("POST", "/", {"Content-Type": "application/json", "content-length": "2"}, b"{}", extensions)
sent = transport.handle_request(request)
assert sent.extensions == extensions
assert "content-length" not in sent.headers and sent.headers["content-encoding"] == "gzip"
assert gzip.decompress(sent.content) == request.content
transport.close()
assert transport._inner.closed
`);
});

test('gzipFetch removes stale content length when compressing JSON', async () => {
  const source = snippet(compression, 'const gzipFetch', 'javascript');
  const gzipFetch = runInNewContext(source.slice(source.indexOf('const gzipFetch'), source.indexOf('const client')) + '\ngzipFetch', {
    gzipSync, Buffer, Headers, fetch: async (url, init) => init,
  });
  const body = JSON.stringify({ message: 'Hello' });
  const sent = await gzipFetch('/', { body, headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } });
  assert.equal(sent.headers.has('content-length'), false);
  assert.equal(sent.headers.get('content-encoding'), 'gzip');
  assert.equal(gunzipSync(sent.body).toString(), body);
});

const jobs = `
import time
time.sleep = lambda seconds: None
def reply(data, code=200):
    response = Response("application/json")
    response.json = lambda: data
    response.status_code = code
    return response

ticket = {"status": "pending", "runId": "job1", "model": "Elevenlabs-Turbo-V2.5"}
def fails(call, message):
    try:
        call()
    except (RuntimeError, TimeoutError, ValueError) as error:
        assert message in str(error), error
    else:
        raise AssertionError("Unexpected success")
`;

const classCode = ttsClass.split('# Usage examples')[0];

test('TTS preserves the original timeout without repeating a paid submission', () => {
  python(audio, jobs, classCode, snippet('text-to-speech', 'def robust_tts_request').split('# Usage')[0], `
for phase in ("submit", "poll", "download"):
    error = TimeoutError(phase)
    posts = []
    def submit(*a, **kw):
        posts.append(kw)
        if phase == "submit":
            raise error
        return reply(ticket if phase == "poll" else {"audioUrl": "https://example.org/audio"})
    def get(url, **kw):
        assert ("/tts/status" in url) == (phase == "poll")
        raise error
    requests.post, requests.get = submit, get
    try:
        robust_tts_request("Hi", model=ticket["model"], output_file="missing.mp3")
        assert False
    except TimeoutError as caught:
        assert caught is error
    assert len(posts) == 1 and not Path("missing.mp3").exists()
`);
});

for (const [page, code, call] of [
  ...['text-to-speech', 'endpoint/tts'].map(page => [page,
    snippet(page, 'def text_to_speech').split(/# (Basic|Example) usage/)[0], 'text_to_speech']),
  ['TTS class', classCode, 'NanoGPTTTS("offline").synthesize'],
]) {
  test(`${page} polls 200 and 202 tickets and stops on errors`, () => {
    python(audio, jobs, code, `
for code in (200, 202):
    posts, polls = [], []
    def submit(*a, **kw):
        posts.append(kw)
        return reply(ticket, code)
    def get(url, **kw):
        if url.endswith("/tts/status"):
            assert kw["params"]["runId"] == "job1" and kw["params"]["model"] == ticket["model"]
            polls.append(url)
            return reply(ticket if len(polls) == 1 else {"status": "completed", "audioUrl": "https://example.org/audio"})
        assert url == "https://example.org/audio" and "headers" not in kw
        return Response("audio/mpeg", b"speech")
    requests.post, requests.get = submit, get
    synthesize = lambda: ${call}("Hi", model=ticket["model"], output_file="done.mp3")
    synthesize()
    assert len(posts) == 1 and len(polls) == 2 and Path("done.mp3").read_bytes() == b"speech"
    requests.get = lambda *a, **kw: reply({"status": "error", "error": "rejected"})
    fails(synthesize, "rejected")
    requests.get = lambda *a, **kw: reply(ticket, 503)
    fails(synthesize, "HTTP 503")
    requests.get = lambda *a, **kw: reply(ticket)
    fails(synthesize, "job1")
    assert len(posts) == 4
`);
  });
}

function javascript(source, expression, fetch) {
  return runInNewContext(`${source}\n${expression}`, {
    fetch, URLSearchParams, AbortSignal, setTimeout: resolve => resolve(),
  }, { timeout: 1000 });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

for (const [page, name, call] of [
  ['text-to-speech', 'submitThenPollTTS', 'submitThenPollTTS({text: "Hi"})'],
  ['endpoint/tts', 'textToSpeech', 'submitTTS({text: "Hi"})'],
]) {
  test(`${page} JavaScript follows pending JSON on either success code`, async () => {
    let source = snippet(page, `function ${name}`, 'javascript').split('// Usage')[0];
    if (page === 'endpoint/tts') source += snippet(page, 'function submitTTS', 'javascript');
    for (const status of [200, 202]) {
      const calls = [];
      const result = await javascript(source, call, (url, options) => {
        calls.push(options.method || 'GET');
        if (calls.length === 1) return json({ status: 'pending', runId: 'job1' }, status);
        assert.match(url, /tts\/status\?runId=job1&model=Elevenlabs/);
        return json(calls.length === 2 ? { status: 'pending' } : { status: 'completed', audioUrl: 'ready' });
      });
      assert.equal(result, 'ready');
      assert.deepEqual(calls, ['POST', 'GET', 'GET']);
    }
    await assert.rejects(javascript(source, call, (_, options) => options.method === 'POST'
      ? json({ status: 'pending', runId: 'job1' }) : json({}, 503)), /503/);
  });
}

for (const [page, marker, end, call] of [
  ['endpoint/transcribe', 'def transcribe_with_speakers', '\nresult =', 'transcribe_with_speakers("audio")'],
  ['endpoint/transcribe-status', 'def wait_for_completion', '# Usage', 'wait_for_completion("job1", ticket)'],
  ['speech-to-text', 'def transcribe_with_diarization', '# Example usage', 'transcribe_with_diarization("audio")'],
  ['speech-to-text', 'class NanoGPTTranscriber', '# Usage examples', 'NanoGPTTranscriber("offline").transcribe(audio_url="audio")'],
]) {
  test(`${marker} recognizes nested failures and top-level completion`, () => {
    python(audio, jobs, snippet(page, marker).split(end)[0], `
for failed in (True, False):
    posts, polls = [], []
    def submit(url, **kw):
        if url.endswith("/transcribe"):
            posts.append(url)
            return reply(ticket, 202)
        assert url.endswith("/transcribe/status") and kw["json"]["runId"] == "job1"
        polls.append(url)
        assert len(polls) <= 2
        if len(polls) == 1:
            return reply({"data": {"status": "IN_PROGRESS"}})
        if failed:
            return reply({"data": {"status": "FAILED", "error": "No speech"}})
        return reply({"status": "completed", "transcription": "Speaker 1: Hi"})
    requests.post = submit
    call = lambda: ${call}
    if failed:
        fails(call, "No speech")
    else:
        assert call()["transcription"] == "Speaker 1: Hi"
    assert len(posts) == ${page === 'endpoint/transcribe-status' ? 0 : 1} and len(polls) == 2
`);
  });
}

test('JavaScript transcription stops immediately on nested FAILED', async () => {
  const source = snippet('endpoint/transcribe-status', 'function waitForCompletion', 'javascript').split('// Usage')[0];
  let polls = 0;
  await assert.rejects(javascript(source, 'waitForCompletion("job1", {})', (url, options) => {
    assert.ok(url.endsWith('/transcribe/status'));
    assert.equal(JSON.parse(options.body).runId, 'job1');
    return json({ data: ++polls === 1 ? { status: 'IN_PROGRESS' } : { status: 'FAILED', error: 'No speech' } });
  }), /No speech/);
  assert.equal(polls, 2);
});

for (const page of ['video-generation', 'endpoint/video-status', 'endpoint/video-status-unified', 'endpoint/tts-status']) {
  test(`${page} Bash reports failure and expiry with nonzero exits`, () => {
    const source = snippet(page, '# Poll an existing job', 'bash');
    const tts = page === 'endpoint/tts-status';
    function poll(status, expected, fail = false) {
      const body = tts ? { status, audioUrl: 'ready' } : { data: { status, output: { video: { url: 'ready' } } } };
      const result = spawnSync('bash', ['-c', `
        curl() {
          [[ "$*" == *"=job1"* && "$*" == *"/status"* && "$*" == *"-f"* ]] || return 42
          echo poll >&2
          ${fail ? 'return 22' : 'echo "$BODY"'}
        }
        sleep() { :; }
        ${source}
      `], { encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, BODY: JSON.stringify(body), RUN_ID: 'job1', MODEL: 'example' } });
      assert.ifError(result.error);
      assert.equal(result.status, expected, result.stderr);
      assert.equal(result.stdout.trim(), expected === 0 ? 'ready' : '');
      assert.equal(result.stderr.match(/^poll$/gm)?.length, expected === 2 ? (tts ? 60 : 120) : 1);
      if (expected === 2) assert.match(result.stderr, /expired.*job1/);
    }
    poll(tts ? 'pending' : 'IN_PROGRESS', 2);
    poll(tts ? 'error' : 'FAILED', 1);
    poll(tts ? 'completed' : 'COMPLETED', 0);
    poll('COMPLETED', 1, true);
  });
}

test('video submission checks HTTP, immediate results and job IDs before polling', async () => {
  const source = snippet('video-generation', 'function pollVideoStatus', 'javascript')
    + snippet('video-generation', 'function generateVideoFromUrl', 'javascript');
  async function generate(body, status = 200) {
    let posts = 0;
    try {
      return await javascript(source, 'generateVideoFromUrl("image")', (url, options) => {
        if (options.method === 'POST') {
          posts++;
          return json(body, status);
        }
        assert.match(url, /requestId=job1/);
        return json({ data: { status: 'IN_PROGRESS' } });
      });
    } finally {
      assert.equal(posts, 1);
    }
  }
  assert.equal(await generate({ video_url: 'ready' }), 'ready');
  await assert.rejects(generate({ runId: 'job1' }, 500), /500/);
  await assert.rejects(generate({ runId: ' ' }), /Missing/);
  await assert.rejects(generate({ runId: 'job1' }, 202), /expired.*job1/);
});

for (const marker of ['# 1) Submit', '"imageDataUrl": "data:image/jpeg;base64,/9j/4AAQ...', '"imageUrl": "https://images.unsplash.com/photo-1504196606672-aef5c9cefc92?w=1024"']) {
  test(`video Bash submission validates the ticket for ${marker.split(':')[0]}`, () => {
    const source = snippet('video-generation', marker, 'bash');
    for (const [body, expected] of [
      [{ status: 'pending', runId: 'job1' }, 'Run ID: job1'],
      [{ status: 'completed', video_url: 'ready' }, 'ready'],
      [{ status: 'FAILED', runId: 'job1' }, ''],
      [{ runId: ' ' }, ''],
      [null, ''],
    ]) {
      const result = spawnSync('bash', ['-c', `
        curl() { echo submit >&2; [[ "$BODY" != null ]] || return 28; echo "$BODY"; }
        ${source}
      `], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, BODY: JSON.stringify(body) } });
      assert.ifError(result.error);
      assert.equal(result.status, expected ? 0 : 1, result.stderr);
      assert.equal(result.stdout.trim(), expected);
      assert.equal(result.stderr.trim(), 'submit');
    }
  });
}
