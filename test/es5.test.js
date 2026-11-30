'use strict';
// El Safari de iOS 5 no entiende nada posterior a ES5: el JavaScript de la página del iPad
// tiene que parsear como ES5 (sin let/const, arrow functions, template strings, etc.).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

test('el JavaScript de public/index.html es ES5', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const code of scripts) assert.doesNotThrow(() => acorn.parse(code, { ecmaVersion: 5 }));
});
