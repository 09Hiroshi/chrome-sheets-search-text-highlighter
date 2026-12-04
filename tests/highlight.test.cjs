const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class TextNode {
  constructor(data) { this.nodeType = 3; this.data = data; this.textContent = data; this.parentElement = null; }
}
class Element {
  constructor(tagName, children = [], style = {}, id = '') {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.childNodes = children;
    this.style = style;
    this.id = id;
    this.isConnected = true;
    this.dataset = {};
    for (const child of children) child.parentElement = this;
  }
  getClientRects() { return this.noGeometry ? [] : [1]; }
  appendChild(child) { child.parentElement = this; child.isConnected = true; this.childNodes.push(child); }
  contains(node) { return node === this; }
}
const text = value => new TextNode(value);
const el = (tag, children, style, id) => new Element(tag, children, style, id);
const root = el('html', []);
const head = el('head', []);
const editor = el('div', []);
const formula = el('div', []);
const search = el('input', []);
root.appendChild(head);
root.appendChild(search);
root.appendChild(editor);
root.appendChild(formula);
let geometry = true;
const listeners = {};
const ranges = new Map();

function descendantText(node) {
  if (node.nodeType === 3) return [node];
  return node.childNodes.flatMap(descendantText);
}
const document = {
  head, documentElement: root,
  querySelector(selector) {
    if (selector === 'input.docs-findinput-input') return search;
    if (selector === '#waffle-rich-text-editor') return editor;
    if (selector === '#t-formula-bar-input, .docs-sheet-formula-bar-input') return formula;
    return null;
  },
  createElement(tag) { return el(tag, []); },
  createTreeWalker(node) {
    const nodes = descendantText(node);
    return { nextNode() { return nodes.shift() || null; } };
  },
  createRange() {
    return {
      setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
      setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
      getClientRects() { return geometry && !this.startContainer.parentElement?.noGeometry ? [{ width: 1, height: 1 }] : []; }
    };
  },
  addEventListener(type, fn) { listeners[type] = fn; }
};
const win = {
  location: { origin: 'https://docs.google.com' },
  NodeFilter: { SHOW_TEXT: 4 },
  CSS: { highlights: ranges },
  Highlight: class Highlight { constructor(...items) { this.ranges = items; } },
  getComputedStyle(node) {
    return {
      display: ['DIV', 'HTML', 'HEAD'].includes(node.tagName) ? 'block' : 'inline',
      visibility: 'visible', opacity: '1', contentVisibility: 'visible', ...node.style
    };
  },
  addEventListener() {}, postMessage() {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'highlight.js'), 'utf8'), {
  document, window: win, requestAnimationFrame: fn => fn(), setTimeout() {},
  MutationObserver: class { observe() {} }
});

function run(editorChildren, formulaChildren, query) {
  editor.childNodes = editorChildren;
  formula.childNodes = formulaChildren;
  for (const child of editorChildren) child.parentElement = editor;
  for (const child of formulaChildren) child.parentElement = formula;
  search.value = query;
  listeners.input();
  return ranges.get('sheet-search-exact-match-v1')?.ranges || [];
}
function endpoints(range) {
  return [range.startContainer.data, range.startOffset, range.endContainer.data, range.endOffset];
}

let result = run([el('span', [text('前検')], { color: 'red' }), el('span', [text('索後')], { color: 'blue' })], [], '検索');
assert.equal(result.length, 1, 'match crosses a color boundary');
assert.deepEqual(endpoints(result[0]), ['前検', 1, '索後', 1]);
result = run([el('span', [text('前検索後')], { color: 'red' })], [], '検索');
assert.deepEqual(endpoints(result[0]), ['前検索後', 1, '前検索後', 3], 'whole string in one color');
result = run([el('span', [text('Cat c')]), el('span', [text('at CAT')])], [], 'cat');
assert.equal(result.length, 3, 'multiple case-insensitive matches');
assert.deepEqual(endpoints(result[1]), ['Cat c', 4, 'at CAT', 2]);
result = run([el('span', [text('left')]), el('span', [text('right')])], [], 'left');
assert.deepEqual(endpoints(result[0]), ['left', 0, 'left', 4], 'match ending on a node boundary');
result = run([el('span', [text('left')]), el('span', [text('right')])], [], 'right');
assert.deepEqual(endpoints(result[0]), ['right', 0, 'right', 5], 'match starting on a node boundary');
result = run([el('span', [text('a+')]), el('span', [text('b.*[x] a+bZZx')])], [], 'a+b.*[x]');
assert.equal(result.length, 1, 'regex syntax remains literal');
assert.deepEqual(endpoints(result[0]), ['a+', 0, 'b.*[x] a+bZZx', 6]);
result = run([el('span', [text('前猫')]), el('span', [text('😀後')])], [], '猫😀');
assert.deepEqual(endpoints(result[0]), ['前猫', 1, '😀後', 2], 'offsets are UTF-16');
result = run([el('span', [text('\ud83d')]), el('span', [text('\ude00')])], [], '😀');
assert.deepEqual(endpoints(result[0]), ['\ud83d', 0, '\ude00', 1], 'surrogate pair may span nodes');

for (const [name, children, query] of [
  ['BR', [text('ab'), el('br', []), text('cd')], 'bc'],
  ['newline', [text('ab\ncd')], 'bc'],
  ['CRLF', [text('ab\r\ncd')], 'b\r\nc'],
  ['block', [el('div', [text('ab')]), el('div', [text('cd')])], 'bc'],
  ['inline-block', [text('ab'), el('span', [text('cd')], { display: 'inline-block' })], 'bc'],
  ['display none', [text('ab'), el('span', [text('hidden')], { display: 'none' }), text('cd')], 'bc'],
  ['visibility hidden', [text('ab'), el('span', [text('hidden')], { visibility: 'hidden' }), text('cd')], 'bc'],
  ['opacity zero', [text('ab'), el('span', [text('hidden')], { opacity: '0' }), text('cd')], 'bc'],
  ['hidden ancestor', [text('ab'), el('span', [el('b', [text('hidden')])], { opacity: '0' }), text('cd')], 'bc'],
  ['no text geometry', [text('ab'), Object.assign(el('span', [text('hidden')]), { noGeometry: true }), text('cd')], 'bc'],
  ['canvas', [text('ab'), el('canvas', [text('hidden')]), text('cd')], 'bc'],
  ['SVG', [text('ab'), Object.assign(el('svg', [text('hidden')]), { tagName: 'svg' }), text('cd')], 'bc']
]) assert.equal(run(children, [], query).length, 0, name + ' is a boundary');
assert.equal(run([el('span', [text('secret')], { display: 'none' })], [], 'secret').length, 0, 'hidden text itself is not matched');
result = run([text('ab'), el('span', [el('b', [text('cd')])], { display: 'contents' })], [], 'bc');
assert.equal(result.length, 1, 'display:contents preserves inline continuity');
assert.equal(run([text('ab')], [text('cd')], 'bc').length, 0, 'do not join editor and formula');
assert.equal(run([text('needle')], [text('needle')], 'needle').length, 2, 'editor and formula are both searched');
assert.equal(run([text('needle')], [], '').length, 0, 'empty search clears existing highlights');
geometry = false;
assert.equal(run([text('needle')], [], 'needle').length, 0, 'do not estimate geometry');
geometry = true;
search.noGeometry = true;
assert.equal(run([text('needle')], [], 'needle').length, 0, 'hidden search clears highlights');
console.log('PASS: content-script entry point, color boundaries, same color, multiple matches, literal search, Unicode, line/block/hidden boundaries, formula bar, empty query and geometry');
