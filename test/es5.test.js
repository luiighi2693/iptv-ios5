'use strict';
// El Safari de iOS 5 no entiende nada posterior a ES5: el JavaScript de la página del iPad
// tiene que parsear como ES5 (sin let/const, arrow functions, template strings, etc.).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

// jugar.html también: en un dispositivo viejo tiene que correr para decir que no se puede jugar.
for (const page of ['index.html', 'jugar.html']) {
  test(`el JavaScript de public/${page} es ES5`, () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length > 0);
    for (const code of scripts) assert.doesNotThrow(() => acorn.parse(code, { ecmaVersion: 5 }));
  });
}
