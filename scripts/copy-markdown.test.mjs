import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../copy-markdown.js', import.meta.url), 'utf8');

function page({ exec = () => true, writeText, load = true, render = () => 'Page', elements = {} } = {}) {
  const timers = new Set();
  const scripts = [];
  const children = [];
  const clone = {
    querySelector: () => null,
    querySelectorAll: selector => elements[selector] || [],
  };
  const article = { textContent: 'Page', cloneNode: () => clone };
  const body = {
    appendChild(el) { children.push(el); el.parentNode = body; },
    removeChild(el) { children.splice(children.indexOf(el), 1); },
  };
  const document = {
    body,
    head: {
      appendChild(el) { scripts.push(el); el.parentNode = this; },
      removeChild(el) { scripts.splice(scripts.indexOf(el), 1); },
    },
    createElement: tag => ({ tag, style: {}, setAttribute() {}, select() {} }),
    getElementById: id => children.find(el => el.id === id),
    querySelector: () => article,
    execCommand: exec,
  };
  class TurndownService {
    addRule(name, rule) { this[name] = rule; }
    turndown(node) { return render(this, node); }
  }
  const window = { location: { href: 'https://example.org/' } };
  if (load) window.TurndownService = TurndownService;
  runInNewContext(script, {
    document, window, navigator: { clipboard: writeText && { writeText } },
    MutationObserver: class { observe() {} },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  return { button: children[0], children, scripts, timers, window, TurndownService };
}

for (const exec of [() => false, () => { throw new Error('Denied'); }]) {
  test('fallback failure removes the textarea and reports failure: ' + exec, async () => {
    const { button, children } = page({ exec });
    await button.onclick();
    assert.match(button.innerHTML, /Failed to copy/);
    assert.deepEqual(children, [button]);
  });
}

for (const success of [true, false]) {
  test('clipboard rejection reports fallback result ' + success, async () => {
    let command;
    const { button, children } = page({
      writeText: async () => { throw new Error('Denied'); },
      exec(name) { command = name; return success; },
    });
    await button.onclick();
    assert.equal(command, 'copy');
    assert.match(button.innerHTML, success ? /Copied!/ : /Failed to copy/);
    assert.deepEqual(children, [button]);
  });
}

test('failed core script is removed and retried, GFM is optional', async () => {
  const { button, window, scripts, TurndownService } = page({ load: false });
  const first = button.onclick();
  scripts[0].onerror();
  await first;
  assert.match(button.innerHTML, /Failed to copy/);
  assert.equal(scripts.length, 0);
  const retry = button.onclick();
  window.TurndownService = TurndownService;
  scripts[0].onload();
  scripts[1].onerror();
  await retry;
  assert.match(button.innerHTML, /Copied!/);
});

test('a later click cancels the reset and supersedes a pending clipboard write', async () => {
  let resolve;
  let calls = 0;
  const { button, timers, children } = page({
    writeText: async () => {
      if (++calls === 2) await new Promise(done => { resolve = done; });
      else if (calls === 3) throw new Error('Denied');
    },
    exec: () => false,
  });
  await button.onclick();
  assert.equal(timers.size, 1);
  const pending = button.onclick();
  assert.equal(timers.size, 0);
  assert.match(button.innerHTML, /Loading/);
  await new Promise(done => setImmediate(done));
  await button.onclick();
  resolve();
  await pending;
  assert.match(button.innerHTML, /Failed to copy/);
  assert.equal(timers.size, 1);
  [...timers][0]();
  assert.match(button.innerHTML, /Copy as Markdown/);
  children.pop();
  await button.onclick();
  assert.equal(calls, 3);
});

test('cleanup preserves code verbatim, heading content and final links, and joins prose paths', async () => {
  const code = '```\nCopy\ncURL\nOption 1\nGET\n\nExample\n\n\n\u200b[](#x)\n##\n\nTitle';
  const tildes = '  ~~~txt\n' + code + '\n  ~~~~';
  const end = '#### Authorizations\n\nDetails\n\n[Next](/guide)';
  let copied;
  const { button } = page({
    render(service) {
      const block = service.fencedCodeBlock.replacement('', {
        querySelector: () => ({ textContent: code, className: 'language-md' }),
      });
      return tildes + '\n# Heading\n\uE0000\uE000' + block +
        'POST\n\n/\n\nv1\n\n/\n\nimages\n\n/\n\ngenerations\n\nCopy\n\n' + end;
    },
    writeText: async text => { copied = text; },
  });
  await button.onclick();
  assert.ok(copied.includes(tildes));
  assert.ok(copied.includes('\uE0000\uE000'));
  assert.ok(copied.includes('````md\n' + code + '\n````'));
  assert.ok(copied.endsWith('POST /v1/images/generations\n\n' + end));
});

test('only attribution, pagination and duplicate API content are removed', async () => {
  function element(textContent, parentElement) {
    return {
      textContent, parentElement, removed: false,
      getAttribute: () => 'https://mintlify.com/docs',
      remove() { this.removed = true; },
    };
  }
  const wrapper = element('Powered by Mintlify');
  const large = element('Powered by Mintlify ' + 'content '.repeat(20));
  const links = [element('Mintlify', wrapper), element('Docs', large), element('POWERED BY Mintlify', large)];
  const pagination = ['#pagination', '[data-layout-item="pagination"]', '[aria-label="Pagination"]'];
  const section = element('API');
  const elements = {
    a: links, 'a[href*="mintlify.com"]': links,
    ...Object.fromEntries(pagination.map(key => [key, [element('Next')]])),
    '.api-section': [section],
    'h2, h3, p': [{ textContent: 'API', closest: () => section }],
  };
  const { button } = page({ elements });
  await button.onclick();
  assert.equal(section.removed, false);
  assert.equal(wrapper.removed, true);
  assert.equal(links[2].removed, true);
  assert.equal(large.removed, false);
  assert.equal(links[1].removed, false);
  for (const key of pagination) assert.equal(elements[key][0].removed, true);
  elements['h2, h3, p'].push({ textContent: 'Manual', closest: () => null });
  await button.onclick();
  assert.equal(section.removed, true);
});
