import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCSS } from '../src/css/compile.js';

test('伪元素规则没写 content 时不得用 content:none 覆盖前一条', () => {
  const compiled = compileCSS([
    '.elixir-bar i::after { content: ""; transform: scaleX(var(--p, 0)); }',
    '.elixir-bar i::after { background: linear-gradient(#f0a6ff, #b93cf0); }'
  ].join(' '));
  assert.equal(compiled.pseudoRules.length, 2);
  assert.equal(compiled.pseudoRules[0].content.type, 'string');
  assert.equal(compiled.pseudoRules[0].content.value, '');
  assert.equal(Object.prototype.hasOwnProperty.call(compiled.pseudoRules[1], 'content'), false);
});

test('样式表未声明的运行时自定义属性（即使带兜底）保留 var() 到运行时', () => {
  const compiled = compileCSS([
    '.elixir-bar i::after { content: ""; transform: scaleX(var(--p, 0)); }',
    '.box { width: calc(10px + var(--unknown-size, 4px)); background: var(--unknown-color, #fff); }'
  ].join(' '));
  assert.equal(compiled.pseudoRules[0].style.transform, 'scaleX(var(--p, 0))');
  assert.equal(compiled.rules[0].style.width, 'calc(10px + var(--unknown-size, 4px))');
  assert.equal(compiled.rules[0].style.background, 'var(--unknown-color, #fff)');
});