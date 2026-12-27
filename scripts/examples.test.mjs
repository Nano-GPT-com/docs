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
        if self.status_code != 200:
            raise RuntimeError("download failed")

def post(url, headers, json):
    assert "output_file" not in json
    ext = json.get("response_format") or ("wav" if json["model"] == "Kokoro-82m" else "mp3")
    recorded_formats.append(ext)
    if json["model"].startswith("Elevenlabs"):
        return Response("application/json; charset=utf-8")
    return Response("audio/" + ext, ext.encode())

requests = SimpleNamespace(post=post, get=lambda url: Response("audio/mpeg", b"mp3"))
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
requests.get = lambda url: failed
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
