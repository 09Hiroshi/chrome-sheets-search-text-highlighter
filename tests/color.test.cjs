const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const popupHtml = read('popup.html');
const colors = [...popupHtml.matchAll(/type="radio" name="highlight-color" value="(#[0-9a-f]{6})"/g)].map(m => m[1]);
const tick = () => new Promise(resolve => setImmediate(resolve));

function contrastRatio(background, foreground) {
  const luminance = color => {
    const channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const values = [luminance(background), luminance(foreground)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function storageMock(initial = {}) {
  const data = { ...initial };
  const listeners = [];
  let rejectNext = false;
  let nextGate = null;
  let writes = 0;
  const chrome = { storage: {
    local: {
      async get(defaults) { return { ...defaults, ...data }; },
      async set(values) {
        const gate = nextGate;
        nextGate = null;
        if (gate) await gate;
        await Promise.resolve();
        if (rejectNext) { rejectNext = false; throw Error('storage failure'); }
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: data[key], newValue: value };
          data[key] = value;
        }
        writes += 1;
        for (const listener of listeners) listener(changes, 'local');
      }
    },
    onChanged: { addListener(listener) { listeners.push(listener); } }
  } };
  return {
    chrome, data,
    get writes() { return writes; },
    failNext() { rejectNext = true; },
    holdNext() {
      let release;
      nextGate = new Promise(resolve => { release = resolve; });
      return release;
    }
  };
}

function control(value = '') {
  return {
    value, checked: false, disabled: false, textContent: '', style: {}, dataset: {}, listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    fire(type) { if (this.listeners[type]) this.listeners[type]({ target: this }); }
  };
}

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, due: now + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.due <= end)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
        if (!next) break;
        now = next[1].due;
        timers.delete(next[0]);
        next[1].callback();
      }
      now = end;
    }
  };
}

function openPopup(storage) {
  const radios = colors.map(control);
  const settings = control();
  const preview = control();
  const status = control();
  const clock = fakeClock();
  const elements = { '#color-settings': settings, '#preview-text': preview, '#status': status };
  const document = {
    querySelector(selector) { return elements[selector] || null; },
    querySelectorAll() { return radios; }
  };
  vm.runInNewContext(read('popup.js'), { document, chrome: storage.chrome, console,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { radios, settings, preview, status, clock };
}

async function openSheet(storage, order) {
  const listeners = [];
  const styles = [];
  const parent = { appendChild(style) { style.isConnected = true; styles.push(style); } };
  const editor = { isConnected: true, getClientRects: () => [1], childNodes: [{ nodeType: 3, data: 'a needle' }] };
  const search = { isConnected: true, value: 'needle', getClientRects: () => [1] };
  const document = {
    head: parent, documentElement: parent,
    querySelector(selector) {
      if (selector === 'input.docs-findinput-input') return search;
      if (selector === '#waffle-rich-text-editor') return editor;
      return null;
    },
    createElement() { return { dataset: {}, isConnected: false, textContent: '', contains: () => false }; },
    createRange() { return { setStart() {}, setEnd() {}, getClientRects: () => [{ width: 1, height: 1 }] }; },
    addEventListener() {}
  };
  const win = {
    location: { origin: 'https://docs.google.com' },
    CSS: { highlights: new Map() }, NodeFilter: { SHOW_TEXT: 4 },
    Highlight: class Highlight { constructor(...ranges) { this.ranges = ranges; } },
    getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1' }; },
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    postMessage(data, origin) {
      queueMicrotask(() => listeners.forEach(fn => fn({ source: win, origin, data })));
    }
  };
  const ctx = { window: win, document, chrome: storage.chrome, console,
    requestAnimationFrame: cb => setImmediate(cb), setTimeout() {},
    MutationObserver: class { observe() {} } };
  const first = order === 'main-first' ? 'highlight.js' : 'color-bridge.js';
  const second = order === 'main-first' ? 'color-bridge.js' : 'highlight.js';
  vm.runInNewContext(read(first), ctx);
  await tick();
  vm.runInNewContext(read(second), ctx);
  await tick();
  await tick();
  assert.equal(styles.length, 1, 'a highlight style is created');
  assert.equal(win.CSS.highlights.get('sheet-search-exact-match-v1').ranges.length, 1);
  return { win, style: styles[0] };
}

async function main() {
  assert.equal(colors.length, 8);
  assert.equal(new Set(colors).size, 8);
  assert.equal(colors[0], '#ffe082');
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal(manifest.content_scripts.find(s => s.js.includes('color-bridge.js')).world, 'ISOLATED');
  assert.equal(manifest.content_scripts.find(s => s.js.includes('highlight.js')).world, 'MAIN');
  for (const item of manifest.content_scripts) for (const file of item.js) assert.ok(fs.existsSync(path.join(root, file)));

  const storage = storageMock();
  const first = await openSheet(storage, 'bridge-first');
  const second = await openSheet(storage, 'main-first');
  const popup = openPopup(storage);
  await tick();
  assert.equal(popup.settings.disabled, false);
  assert.equal(popup.radios[0].checked, true);
  assert.equal(popup.status.textContent, '', 'opening the popup must not report a new save');
  assert.match(first.style.textContent, /background-color: #ffe082; color: #000000/);

  // A save must not be announced until storage actually succeeds.
  const releaseFirst = storage.holdNext();
  popup.radios[1].checked = true;
  popup.radios[1].fire('change');
  await tick();
  assert.equal(popup.status.textContent, '');
  assert.equal(storage.data.highlightColor, undefined);
  releaseFirst();
  await tick();
  assert.equal(storage.data.highlightColor, popup.radios[1].value);
  assert.equal(popup.status.textContent, '色を保存しました / Color saved');

  for (const radio of popup.radios) {
    radio.checked = true;
    radio.fire('change');
    await tick();
    assert.equal(storage.data.highlightColor, radio.value);
    assert.equal(popup.status.textContent, '色を保存しました / Color saved');
    assert.ok(first.style.textContent.includes(`background-color: ${radio.value};`));
    assert.ok(second.style.textContent.includes(`background-color: ${radio.value};`));
    assert.ok(contrastRatio(radio.value, popup.preview.style.color) >= 4.5);
  }

  // A later choice replaces the previous four-second dismissal timer.
  popup.clock.advance(3000);
  popup.radios[0].checked = true;
  popup.radios[0].fire('change');
  await tick();
  popup.clock.advance(1000);
  assert.equal(popup.status.textContent, '色を保存しました / Color saved');
  popup.clock.advance(3000);
  assert.equal(popup.status.textContent, '', 'successful feedback disappears after four seconds');

  const reopened = openPopup(storage);
  await tick();
  assert.equal(reopened.radios[0].checked, true, 'the last preset persists on reopening');
  assert.equal(reopened.preview.style.backgroundColor, popup.radios[0].value);
  assert.equal(reopened.status.textContent, '', 'reopening does not pretend a new save happened');

  // Removing the color picker must not overwrite colors saved by an older version.
  const oldStorage = storageMock({ highlightColor: '#101010' });
  const oldPopup = openPopup(oldStorage);
  await tick();
  assert.equal(oldStorage.data.highlightColor, '#101010');
  assert.equal(oldStorage.writes, 0, 'opening does not overwrite an existing custom color');
  assert.equal(oldPopup.radios.some(radio => radio.checked), false);
  assert.equal(oldPopup.preview.style.backgroundColor, '#101010');
  assert.equal(oldPopup.preview.style.color, '#ffffff');
  assert.ok(contrastRatio('#101010', oldPopup.preview.style.color) >= 4.5);
  const third = await openSheet(oldStorage, 'bridge-first');
  assert.match(third.style.textContent, /background-color: #101010; color: #ffffff/);
  oldPopup.radios[2].checked = true;
  oldPopup.radios[2].fire('change');
  await tick();
  assert.equal(oldStorage.data.highlightColor, oldPopup.radios[2].value);
  assert.ok(third.style.textContent.includes(`background-color: ${oldPopup.radios[2].value};`));

  // Coalesce rapid choices while a write is in flight, and report only after the last succeeds.
  const releaseSlow = storage.holdNext();
  popup.radios[1].checked = true;
  popup.radios[1].fire('change');
  popup.radios[5].checked = true;
  popup.radios[5].fire('change');
  popup.radios[7].checked = true;
  popup.radios[7].fire('change');
  await tick();
  assert.equal(popup.status.textContent, '');
  assert.equal(storage.data.highlightColor, popup.radios[0].value);
  releaseSlow();
  await tick();
  assert.equal(storage.data.highlightColor, popup.radios[7].value, 'rapid changes retain the last choice');
  assert.equal(popup.status.textContent, '色を保存しました / Color saved');
  assert.ok(first.style.textContent.includes(`background-color: ${popup.radios[7].value};`));
  assert.ok(second.style.textContent.includes(`background-color: ${popup.radios[7].value};`));

  first.win.postMessage({ channel: 'sheets-search-text-highlighter-color-v1', type: 'color', color: '#fff; color:red' }, first.win.location.origin);
  await tick();
  assert.ok(first.style.textContent.includes(`background-color: ${popup.radios[7].value};`), 'invalid colors cannot enter CSS');

  const lastSaved = storage.data.highlightColor;
  storage.failNext();
  popup.radios[1].checked = true;
  popup.radios[1].fire('change');
  await tick();
  assert.match(popup.status.textContent, /保存できませんでした/);
  assert.doesNotMatch(popup.status.textContent, /Color saved/);
  assert.equal(storage.data.highlightColor, lastSaved);
  assert.equal(popup.preview.style.backgroundColor, lastSaved, 'a failed save restores the actual color');
  assert.equal(popup.radios[7].checked, true, 'a failed save restores the actual selected preset');
  popup.clock.advance(10000);
  assert.match(popup.status.textContent, /保存できませんでした/, 'save errors remain visible');
  console.log('PASS: 8 presets, prior custom color, contrast, live updates, persistence, save feedback, timing, rapid changes, invalid input and storage failure');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
