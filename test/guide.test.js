'use strict';
// Programación: horarios XMLTV, guías XMLTV (i.mjh.nz y cualquier otra) y la grilla de Pluto,
// todo al mismo formato: { start, stop, title, subtitle, desc } con start/stop en ms.

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseXmltvTime, parseXmltv, upcoming, plutoTimelines } = require('../lib/guide');

const T = (iso) => Date.parse(iso);

test('parseXmltvTime: con zona, sin zona, sin segundos e inválidos', () => {
  assert.equal(parseXmltvTime('20261129001433 +0000'), T('2026-11-29T00:14:33Z'));
  assert.equal(parseXmltvTime('20261129001433 -0300'), T('2026-11-29T03:14:33Z'));
  assert.equal(parseXmltvTime('20261129001433 +0530'), T('2026-11-28T18:44:33Z'));
  assert.equal(parseXmltvTime('20261129001433+0100'), T('2026-11-28T23:14:33Z')); // sin espacio
  assert.equal(parseXmltvTime('20261129001433'), T('2026-11-29T00:14:33Z')); // sin zona: UTC
  assert.equal(parseXmltvTime('202611290014 +0000'), T('2026-11-29T00:14:00Z')); // sin segundos
  for (const bad of ['', null, undefined, 'mañana', '2026-11-29T00:14:33Z', '2026112']) assert.ok(Number.isNaN(parseXmltvTime(bad)), String(bad));
});

const XML = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv generator-info-name="x">
  <channel id="a"><display-name>Canal A</display-name></channel>
  <programme channel="a" start="20261129010540 +0000" stop="20261129020000 +0000">
    <title>Segundo</title>
  </programme>
  <programme channel="a" start="20261128232258 +0000" stop="20261129001433 +0000">
    <title>The Blacklist</title>
    <desc>Mientras el equipo rastrea a un médico, Liz y Jennifer unen sus fuerzas.</desc>
  </programme>
  <programme channel="a" start="20261129001433 +0000" stop="20261129010540 +0000">
    <title lang="en">Tom &amp; Jerry</title>
    <title lang="es">Tom y Jerry &#8212; &quot;clásicos&quot;</title>
    <sub-title lang="es">El gato &lt;y&gt; el ratón</sub-title>
    <desc lang="es"><![CDATA[Episodio con <cosas> & más]]></desc>
  </programme>
  <programme channel="b" start="20261129000000 +0000" stop="20261129010000 +0000"><title>Otro canal</title><sub-title>OTRO CANAL</sub-title></programme>
  <programme start="20261129020000 -0300" channel="b" stop="20261129030000 -0300"><title>Atributos en otro orden</title></programme>
  <programme channel="a" start="20261129030000 +0000" stop="20261129030000 +0000"><title>Dura cero: se descarta</title></programme>
  <programme channel="a" start="roto" stop="20261129050000 +0000"><title>Hora inválida: se descarta</title></programme>
  <programme channel="a" start="20261130000000 +0000" stop="20261130010000 +0000"><title>Fuera de la ventana</title></programme>
</tv>`;

test('parseXmltv: programas por canal, ordenados, con entidades, CDATA y título en español', () => {
  const guide = parseXmltv(XML, { from: T('2026-11-28T00:00:00Z'), to: T('2026-11-29T12:00:00Z') });
  assert.deepEqual([...guide.keys()].sort(), ['a', 'b']);
  const a = guide.get('a');
  assert.deepEqual(a.map((p) => p.title), ['The Blacklist', 'Tom y Jerry — "clásicos"', 'Segundo']);
  assert.equal(a[0].start, T('2026-11-28T23:22:58Z'));
  assert.equal(a[0].stop, T('2026-11-29T00:14:33Z'));
  assert.equal(a[0].desc, 'Mientras el equipo rastrea a un médico, Liz y Jennifer unen sus fuerzas.');
  assert.equal(a[0].subtitle, '');
  assert.equal(a[1].subtitle, 'El gato <y> el ratón');
  assert.equal(a[1].desc, 'Episodio con <cosas> & más');
  assert.equal(a[2].desc, '');
  assert.deepEqual(guide.get('b').map((p) => [p.title, p.start]), [['Otro canal', T('2026-11-29T00:00:00Z')], ['Atributos en otro orden', T('2026-11-29T05:00:00Z')]]);
  assert.equal(guide.get('b')[0].subtitle, '', 'sub-title igual al título');
});

test('parseXmltv: sólo los canales pedidos y sólo lo que se superpone con la ventana', () => {
  const guide = parseXmltv(XML, { channels: new Set(['a', 'zzz']), from: T('2026-11-29T00:30:00Z'), to: T('2026-11-29T01:10:00Z') });
  assert.deepEqual([...guide.keys()], ['a']); // 'zzz' no tiene programas: no aparece
  assert.deepEqual(guide.get('a').map((p) => p.title), ['Tom y Jerry — "clásicos"', 'Segundo']);
  assert.equal(parseXmltv('', {}).size, 0);
  assert.equal(parseXmltv('<tv></tv>', {}).size, 0);
});

test('upcoming: desde el que está al aire, hasta N horas y como máximo M programas', () => {
  const guide = parseXmltv(XML, { from: 0, to: Infinity });
  const a = guide.get('a');
  const now = T('2026-11-29T00:30:00Z');
  // 12 h: "Fuera de la ventana" arranca al día siguiente y queda afuera.
  assert.deepEqual(upcoming(a, now, { hours: 12, max: 20 }).map((p) => p.title), ['Tom y Jerry — "clásicos"', 'Segundo']);
  assert.deepEqual(upcoming(a, now, { hours: 48, max: 20 }).map((p) => p.title), ['Tom y Jerry — "clásicos"', 'Segundo', 'Fuera de la ventana']);
  assert.deepEqual(upcoming(a, now, { hours: 48, max: 1 }).map((p) => p.title), ['Tom y Jerry — "clásicos"']);
  // Hueco en la grilla: arranca por el próximo.
  assert.deepEqual(upcoming(a, T('2026-11-29T02:30:00Z'), { hours: 48, max: 5 }).map((p) => p.title), ['Fuera de la ventana']);
  // Ya pasó todo.
  assert.deepEqual(upcoming(a, T('2026-12-05T00:00:00Z'), { hours: 12, max: 5 }), []);
  assert.deepEqual(upcoming([], now, {}), []);
  assert.deepEqual(upcoming(undefined, now, {}), []);
});

test('plutoTimelines: la respuesta de /v2/guide/timelines al mismo formato', () => {
  const json = {
    data: [
      {
        channelId: 'p1',
        timelines: [
          { start: '2026-11-29T20:15:00.000Z', stop: '2026-11-29T22:30:00.000Z', title: 'Miss Congeniality', episode: { name: 'Miss Congeniality', description: 'Sandra Bullock es una agente del FBI.' } },
          { start: '2026-11-29T18:00:00.000Z', stop: '2026-11-29T20:15:00.000Z', title: 'Bob Esponja', episode: { name: 'Fiesta de helado', description: '' } },
        ],
      },
      { channelId: 'p4', timelines: [{ start: '2026-11-29T20:15:00.000Z', stop: '2026-11-29T22:30:00.000Z', title: 'Star trek (2009) (ESP)', episode: { name: 'Star Trek (2009) (ESP) ' } }] },
      { channelId: 'p2', timelines: [] },
      { channelId: 'p3' },
    ],
  };
  const guide = plutoTimelines(json);
  assert.deepEqual(guide.get('p1'), [
    { start: T('2026-11-29T18:00:00Z'), stop: T('2026-11-29T20:15:00Z'), title: 'Bob Esponja', subtitle: 'Fiesta de helado', desc: '' },
    { start: T('2026-11-29T20:15:00Z'), stop: T('2026-11-29T22:30:00Z'), title: 'Miss Congeniality', subtitle: '', desc: 'Sandra Bullock es una agente del FBI.' },
  ]);
  assert.equal(guide.get('p4')[0].subtitle, '', 'el episodio repite el título con otras mayúsculas');
  assert.equal(guide.has('p2'), false);
  assert.equal(guide.has('p3'), false);
  assert.equal(plutoTimelines(null).size, 0);
  assert.equal(plutoTimelines({}).size, 0);
});
