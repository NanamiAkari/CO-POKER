const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/server');

test('serves fresh HTML and cacheable static assets with correct MIME types', async () => {
  const server = createServer({ port: 0 });
  const address = await server.listen();
  try {
    const html = await fetch(`http://127.0.0.1:${address.port}/?v=1`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('cache-control'), /no-cache/);
    const homeHtml = await html.text();
    assert.match(homeHtml, /seat-layout\.css/);
    assert.match(homeHtml, /selection-guard\.css/);
    assert.match(homeHtml, /match-point-music\.js/);

    for (const cssFile of ['seat-layout.css', 'selection-guard.css', 'player-marks.css', 'portrait.css', 'round-panels.css']) {
      const css = await fetch(`http://127.0.0.1:${address.port}/${cssFile}?v=1`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /^text\/css/);
      assert.match(css.headers.get('cache-control'), /no-cache/);
      if (cssFile === 'selection-guard.css') {
        const rules = await css.text();
        assert.match(rules, /\.game-canvas[\s\S]*user-select:\s*none/);
        assert.match(rules, /\.chat-log[\s\S]*user-select:\s*text/);
      }
    }

    for (const file of ['vendor/qrcode.js', 'round-tools.js', 'round-panels.js']) {
      assert.ok(homeHtml.indexOf(file) > 0 && homeHtml.indexOf(file) < homeHtml.indexOf('game-client.js'));
      const response = await fetch(`http://127.0.0.1:${address.port}/${file}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /^text\/javascript/);
    }
    const marksScript = await fetch(`http://127.0.0.1:${address.port}/player-marks.js?v=1`);
    assert.equal(marksScript.status, 200);
    assert.match(marksScript.headers.get('content-type'), /^text\/javascript/);
    assert.match(await marksScript.text(), /PlayerMarks/);

    const coin = await fetch(`http://127.0.0.1:${address.port}/assets/coin-1.svg?v=1`);
    assert.equal(coin.status, 200);
    assert.match(coin.headers.get('content-type'), /^image\/svg\+xml/);
    assert.match(coin.headers.get('cache-control'), /max-age=300/);
    assert.equal(coin.headers.get('x-content-type-options'), 'nosniff');

    for (const name of ['tomato', 'tomato-splat', 'egg', 'egg-splat', 'slipper', 'cappuccino', 'milk-jug']) {
      const icon = await fetch(`http://127.0.0.1:${address.port}/assets/${name}.svg`);
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);
      assert.match(await icon.text(), /<svg/);
    }

    for (const name of ['tomato-splat.wav', 'tomato-throw.wav', 'cup-clink.wav', 'coffee-pour.wav', 'egg-crack.wav', 'slipper-slap.wav']) {
      const audio = await fetch(`http://127.0.0.1:${address.port}/assets/${name}?v=1`);
      assert.equal(audio.status, 200);
      assert.match(audio.headers.get('content-type'), /^audio\/wav/);
      assert.match(audio.headers.get('cache-control'), /max-age=300/);
      const bytes = new Uint8Array(await audio.arrayBuffer());
      assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RIFF');
      assert.equal(new TextDecoder().decode(bytes.slice(8, 12)), 'WAVE');
      assert.ok(bytes.length > 40, `${name} must contain audio frames`);
    }

    const musicScript = await fetch(`http://127.0.0.1:${address.port}/match-point-music.js?v=1`);
    assert.equal(musicScript.status, 200);
    assert.match(musicScript.headers.get('content-type'), /^text\/javascript/);
    assert.match(await musicScript.text(), /MatchPointMusic/);

    for (const name of ['match-point.mp3', 'win-match-point.mp3', 'lose-match-point.mp3']) {
      const track = await fetch(`http://127.0.0.1:${address.port}/assets/bgm/${name}?v=1`);
      assert.equal(track.status, 200);
      assert.match(track.headers.get('content-type'), /^audio\/mpeg/);
      assert.match(track.headers.get('cache-control'), /max-age=300/);
      assert.ok((await track.arrayBuffer()).byteLength > 100000, `the ${name} cue must be served`);
    }
  } finally {
    await server.close();
  }
});

test('each match-point track is an MP3 with byte ranges, suffixes and seek support', async t => {
  const server = createServer();
  const address = await server.listen();
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + address.port;
  for (const track of ['match-point', 'win-match-point', 'lose-match-point']) {
    const url = base + '/assets/bgm/' + track + '.mp3?v=20261218-levels';
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.match(head.headers.get('content-type'), /^audio\/mpeg/);
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    const length = Number(head.headers.get('content-length'));
    assert.ok(length > 10000);
    const range = bytes => fetch(url, { headers: { Range: 'bytes=' + bytes } });
    const intro = await range('0-15');
    assert.equal(intro.status, 206);
    assert.equal(intro.headers.get('content-range'), 'bytes 0-15/' + length);
    const data = Buffer.from(await intro.arrayBuffer());
    assert.equal(data.length, 16);
    assert.ok(data.toString('ascii', 0, 3) === 'ID3' || (data[0] === 255 && (data[1] & 224) === 224));
    const tail = await range('-40');
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('content-range'), 'bytes ' + (length-40) + '-' + (length-1) + '/' + length);
    const tailData = await tail.arrayBuffer();
    assert.equal(tailData.byteLength, 40);
    const resume = await range((length - 40) + '-');
    assert.equal(resume.status, 206);
    assert.deepEqual(await resume.arrayBuffer(), tailData);
    const outside = await range(length + '-');
    assert.equal(outside.status, 416);
    assert.equal(outside.headers.get('content-range'), 'bytes */' + length);
  }
});
