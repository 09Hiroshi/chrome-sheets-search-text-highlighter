/*
 * Integration test for the actual extension content scripts in Chromium.
 * Node 22+ and a Chromium build supporting --load-extension are required.
 * Run: CHROME_BIN=/path/to/chromium node tests/highlight.browser.test.cjs
 * If only headless-shell is available, SHEET_TEST_INJECT=1 runs the same main-world
 * script directly, but does not verify manifest-driven extension loading.
 * The Sheets URL is fulfilled locally via DevTools; no Google account or network is used.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const extension = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sheets-highlight-test-'));
const html = '<!doctype html><meta charset="utf-8"><style>' +
  '#waffle-rich-text-editor, #t-formula-bar-input { display:block; min-height:24px; white-space:pre-wrap; }' +
  '</style><input class="docs-findinput-input">' +
  '<div id="waffle-rich-text-editor" contenteditable="true"></div>' +
  '<div id="t-formula-bar-input" contenteditable="true"></div>';
const browser = spawn(process.env.CHROME_BIN || 'chromium', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-background-networking',
  '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, '--disable-extensions-except=' + extension,
  '--load-extension=' + extension, 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });

let stderr = '';
let browserError;
browser.on('error', error => { browserError = error; });
browser.stderr.on('data', chunk => { stderr += chunk; });

async function waitForDevTools() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (match) return Number(match[1]);
    if (browserError) throw browserError;
    if (browser.exitCode !== null || browser.signalCode !== null) throw Error('Chromium exited: ' + stderr);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('Chromium did not start DevTools: ' + stderr);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const promise = pending.get(message.id);
      if (!promise) return;
      pending.delete(message.id);
      if (message.error) promise.reject(Error(JSON.stringify(message.error)));
      else promise.resolve(message.result);
    } else {
      for (const listener of listeners.get(message.method) || []) listener(message.params);
    }
  });
  return {
    send(method, params = {}) {
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(listener);
    },
    close() { socket.close(); }
  };
}

async function main() {
  const port = await waitForDevTools();
  const target = await fetch('http://127.0.0.1:' + port + '/json/new?about%3Ablank', { method: 'PUT' }).then(r => r.json());
  const cdp = await connect(target.webSocketDebuggerUrl);
  cdp.on('Fetch.requestPaused', event => {
    const params = event.request.url.startsWith('https://docs.google.com/spreadsheets/')
      ? { requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: Buffer.from(html).toString('base64') }
      : { requestId: event.requestId, errorReason: 'BlockedByClient' };
    cdp.send(params.responseCode ? 'Fetch.fulfillRequest' : 'Fetch.failRequest', params).catch(console.error);
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__sheetTestMessages = []; window.addEventListener("message", e => window.__sheetTestMessages.push(e.data));' });
  if (process.env.SHEET_TEST_INJECT === '1') {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: fs.readFileSync(path.join(extension, 'highlight.js'), 'utf8') });
  }
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  const loaded = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Fixture page did not load')), 15000);
    cdp.on('Page.loadEventFired', () => { clearTimeout(timer); resolve(); });
  });
  await cdp.send('Page.navigate', { url: 'https://docs.google.com/spreadsheets/test-fixture' });
  await loaded;

  async function evaluate(expression) {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text + ': ' + JSON.stringify(result.exceptionDetails.exception));
    return result.result.value;
  }
  async function scenario(editor, formula, query) {
    const args = JSON.stringify({ editor, formula, query });
    return evaluate('(async () => {' +
      'const data = ' + args + ';' +
      'const editor = document.querySelector("#waffle-rich-text-editor");' +
      'const formula = document.querySelector("#t-formula-bar-input");' +
      'const input = document.querySelector("input.docs-findinput-input");' +
      'editor.innerHTML = data.editor; formula.innerHTML = data.formula;' +
      'input.value = data.query; input.dispatchEvent(new Event("input", {bubbles:true}));' +
      'await new Promise(resolve => setTimeout(resolve, 260));' +
      'const highlight = CSS.highlights.get("sheet-search-exact-match-v1");' +
      'return highlight ? [...highlight].map(range => ({ text:range.toString(), ' +
      'start:range.startContainer.parentElement.id, startOffset:range.startOffset, ' +
      'end:range.endContainer.parentElement.id, endOffset:range.endOffset, rects:range.getClientRects().length })) : [];' +
      '})()');
  }

  const entryPointLoaded = await evaluate('(async () => { await new Promise(r => setTimeout(r, 300)); return window.__sheetTestMessages.some(m => m?.channel === "sheets-search-text-highlighter-color-v1" && m?.type === "request-color"); })()');
  assert.equal(entryPointLoaded, true, 'highlight.js did not start; this Chromium may not support --load-extension');
  const split = await scenario('<span id="a" style="color:red">前検</span><span id="b" style="color:blue">索後</span>', '', '検索');
  assert.deepEqual(split, [{ text: '検索', start: 'a', startOffset: 1, end: 'b', endOffset: 1, rects: 2 }], 'colored spans form one DOM Range');
  let ranges = await scenario('<span id="one" style="color:red">前検索後</span>', '', '検索');
  assert.deepEqual(ranges.map(r => r.text), ['検索'], 'whole text in one color');
  ranges = await scenario('<span id="a">Cat c</span><span id="b">at CAT</span>', '', 'cat');
  assert.deepEqual(ranges.map(r => r.text), ['Cat', 'cat', 'CAT'], 'multiple case-insensitive matches');
  assert.deepEqual([ranges[1].start, ranges[1].startOffset, ranges[1].end, ranges[1].endOffset], ['a', 4, 'b', 2]);
  ranges = await scenario('<span id="a">a+</span><span id="b">b.*[x]</span> a+bZZx', '', 'a+b.*[x]');
  assert.deepEqual(ranges.map(r => r.text), ['a+b.*[x]'], 'regular-expression characters are literal');
  ranges = await scenario('<span id="a">前猫</span><span id="b">😀後</span>', '', '猫😀');
  assert.deepEqual([ranges[0].text, ranges[0].startOffset, ranges[0].endOffset], ['猫😀', 1, 2], 'UTF-16 offsets for Japanese and supplementary characters');

  for (const [name, markup, query] of [
    ['BR', '<span>ab</span><br><span>cd</span>', 'bc'],
    ['newline', '<span>ab\ncd</span>', 'bc'],
    ['newline in query', '<span>ab\ncd</span>', 'b\nc'],
    ['block', '<div>ab</div><div>cd</div>', 'bc'],
    ['inline-block', '<span>ab</span><span style="display:inline-block">cd</span>', 'bc'],
    ['display none', '<span>ab</span><span style="display:none">hidden</span><span>cd</span>', 'bc'],
    ['visibility hidden', '<span>ab</span><span style="visibility:hidden">hidden</span><span>cd</span>', 'bc'],
    ['opacity zero', '<span>ab</span><span style="opacity:0">hidden</span><span>cd</span>', 'bc'],
    ['hidden ancestor', '<span>ab</span><span style="opacity:0"><b>hidden</b></span><span>cd</span>', 'bc'],
    ['zero-sized text', '<span>ab</span><span style="font-size:0">hidden</span><span>cd</span>', 'bc'],
    ['canvas', '<span>ab</span><canvas>hidden</canvas><span>cd</span>', 'bc'],
    ['SVG', '<span>ab</span><svg width="50" height="20"><text x="0" y="15">hidden</text></svg><span>cd</span>', 'bc']
  ]) {
    assert.deepEqual(await scenario(markup, '', query), [], name + ' is a boundary');
  }
  ranges = await scenario('<span>ab</span><span style="display:contents"><b>cd</b></span>', '', 'bc');
  assert.deepEqual(ranges.map(r => r.text), ['bc'], 'display:contents preserves inline continuity');
  ranges = await scenario('<span>ab</span>', '<span>cd</span>', 'bc');
  assert.deepEqual(ranges, [], 'separate editor and formula roots are not joined');
  ranges = await scenario('<span>needle</span>', '<span>needle</span>', 'needle');
  assert.deepEqual(ranges.map(r => r.text), ['needle', 'needle'], 'editor and formula bar both participate');
  assert.deepEqual(await scenario('<span>needle</span>', '', ''), [], 'empty query clears the registry');

  await scenario('<span>needle</span>', '', 'needle');
  const color = await evaluate('(async () => { window.postMessage({channel:"sheets-search-text-highlighter-color-v1", type:"color", color:"#101010"}, location.origin); await new Promise(r => setTimeout(r, 30)); return document.querySelector("style[data-sheet-search-exact-highlight]").textContent; })()');
  assert.match(color, /background-color: #101010; color: #ffffff/, 'chosen color and contrast remain in effect');
  cdp.close();
  console.log('PASS: ' + (process.env.SHEET_TEST_INJECT === '1' ? 'main-world script injected' : 'extension loaded') + ' in Chromium; colored boundaries, same color, multiple matches, literals, Unicode, line/block/hidden boundaries, formula bar, empty query and color');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  browser.kill('SIGTERM');
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
