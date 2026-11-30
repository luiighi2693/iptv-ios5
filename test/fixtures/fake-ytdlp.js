#!/usr/bin/env node
'use strict';
// yt-dlp falso: anota cada llamada en FAKE_YTDLP_LOG y responde JSON como --flat-playlist -J
// según la URL (el último argumento): búsqueda de videos, búsqueda de canales o videos de un canal.
const fs = require('fs');

const args = process.argv.slice(2);
if (args.includes('-U')) {
  process.stdout.write('yt-dlp is up to date\n');
  process.exit(0);
}
if (process.env.FAKE_YTDLP_LOG) fs.appendFileSync(process.env.FAKE_YTDLP_LOG, JSON.stringify(args) + '\n');
const target = args[args.length - 1];
const pad = (text, n) => (text.replace(/[^A-Za-z0-9]/g, '') + 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxx').slice(0, n);
const channelId = (name) => 'UC' + pad(name, 22);
const out = (value) => {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
};

let m = /^ytsearch(\d+):(.*)$/.exec(target);
if (m) {
  const q = m[2];
  const entries = [1, 2, 3].map((i) => ({
    id: pad(q, 9) + '0' + i,
    title: `${q} ${i}`,
    duration: 600 + i,
    channel: `Canal ${q}`,
    channel_id: channelId(q),
  }));
  entries.push({ id: pad(q, 9) + '09', title: `${q} en vivo`, duration: null, channel: `Canal ${q}`, channel_id: channelId(q) });
  out({ _type: 'playlist', title: q, entries });
}

m = /results\?search_query=([^&]*)&sp=EgIQAg/.exec(target);
if (m) {
  const q = decodeURIComponent(m[1].replace(/\+/g, ' '));
  out({
    _type: 'playlist',
    title: q,
    entries: [1, 2].map((i) => ({
      id: channelId(`${q}${i}`),
      title: `Canal ${q} ${i}`,
      ie_key: 'YoutubeTab',
      channel_follower_count: 1000 * i,
      thumbnails: [{ url: `//yt3.ggpht.com/avatar-${q}-${i}` }],
    })),
  });
}

m = /\/channel\/(UC[\w-]{22})\/videos$/.exec(target);
if (m && !m[1].startsWith('UCroto')) {
  const id = m[1];
  out({
    _type: 'playlist',
    title: `Canal ${id} - Vídeos`,
    channel: `Canal ${id}`,
    channel_id: id,
    thumbnails: [
      { id: 'banner_uncropped', url: 'https://yt3.googleusercontent.com/banner' },
      { id: 'avatar_uncropped', url: `https://yt3.googleusercontent.com/avatar-${id}` },
    ],
    entries: [
      { id: 'canalvideo1', title: 'Último video', duration: 125 },
      { id: 'canalvideo2', title: 'Anterior', duration: 3601 },
      { id: 'canalvivo01', title: 'En vivo ahora', duration: null },
    ],
  });
}

process.stderr.write(`ERROR: [youtube:tab] ${target}: This channel does not exist\n`);
process.exit(1);
