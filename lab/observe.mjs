// Logs which pending requests Chrome resumes when it restores a page from the
// back/forward cache.
import http from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';

import puppeteer from 'puppeteer';

let delay = 0;
const hits = [];
const server = http.createServer(async (req, res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  const slow = pathname.startsWith('/slow');
  if (slow) {
    hits.push(pathname);
    await sleep(delay);
  }
  const type = pathname.endsWith('.js')
    ? 'text/javascript'
    : pathname.endsWith('.css')
      ? 'text/css'
      : pathname.endsWith('.png') || pathname.endsWith('.ico')
        ? 'image/png'
        : slow
          ? 'text/plain'
          : 'text/html';
  res.writeHead(pathname === '/favicon.ico' ? 404 : 200, {
    'access-control-allow-origin': '*',
    'content-type': type,
  });
  res.end(type === 'text/html' ? '<!doctype html><link rel="icon" href="data:,"><p>page' : '');
});
await new Promise(resolve => {
  server.listen(0, resolve);
});
const {port} = server.address();
const a = `http://localhost:${port}`;
const b = `http://127.0.0.1:${port}`;

const kinds = {
  'fetch()': '/slow',
  XMLHttpRequest: '/slow-xhr',
  'sendBeacon()': '/slow-beacon',
  'fetch(keepalive)': '/slow-keepalive',
  '<img>': '/slow.png',
  '<script>': '/slow.js',
  '<link rel=stylesheet>': '/slow.css',
  '<link rel=prefetch>': '/slow-prefetch',
  '<link rel=icon>': '/slow.ico',
  'worker fetch()': '/slow-worker',
  'worker script': '/slow-worker.js',
};
const send = (kind, path) => {
  const element = (name, props) => {
    document.head.append(Object.assign(document.createElement(name), props));
  };
  switch (kind) {
    case 'fetch()':
      void fetch(path).catch(() => {});
      break;
    case 'fetch(keepalive)':
      void fetch(path, {keepalive: true}).catch(() => {});
      break;
    case 'XMLHttpRequest': {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', path);
      xhr.send();
      break;
    }
    case 'sendBeacon()':
      navigator.sendBeacon(path, 'x');
      break;
    case '<img>':
      element('img', {src: path});
      break;
    case '<script>':
      element('script', {src: path});
      break;
    case '<link rel=stylesheet>':
      element('link', {rel: 'stylesheet', href: path});
      break;
    case '<link rel=prefetch>':
      element('link', {rel: 'prefetch', href: path});
      break;
    case '<link rel=icon>':
      document.querySelector('link[rel=icon]').remove();
      element('link', {rel: 'icon', href: path});
      break;
    case 'worker fetch()':
      window.worker = new Worker(
        URL.createObjectURL(new Blob([`fetch("${location.origin}${path}")`])),
      );
      break;
    case 'worker script':
      window.worker = new Worker(path);
      break;
  }
};

const browser = await puppeteer.launch();
console.log(await browser.version());
for (const [name, ms, away] of [
  ['the response arrives after the page is restored', 1200, 100],
  ['the response arrives while the page is in the cache', 400, 900],
]) {
  delay = ms;
  console.log(`\n== ${name}`);
  for (const [kind, path] of Object.entries(kinds)) {
    const page = await browser.newPage();
    await page.goto(a + '/start');
    await sleep(100);
    const client = page._client();
    const ids = new Map();
    const events = [];
    let restored = '';
    client.on('Network.requestWillBeSent', event => {
      if (event.request.url.endsWith(path)) {
        ids.set(event.requestId, `${event.type}/${event.initiator.type}`);
      }
    });
    client.on('Page.frameNavigated', event => {
      restored = event.type;
      events.push(event.type === 'Navigation' ? 'left' : 'restored');
    });
    client.on('Page.backForwardCacheNotUsed', event => {
      restored += ` (${event.notRestoredExplanations.map(({reason}) => reason)})`;
    });
    for (const event of ['responseReceived', 'loadingFinished', 'loadingFailed']) {
      client.on(`Network.${event}`, ({requestId}) => {
        if (ids.has(requestId)) {
          events.push(event);
        }
      });
    }
    hits.length = 0;
    await page.evaluate(send, kind, path);
    for (let i = 0; i < 100 && !hits.length; i++) {
      await sleep(10);
    }
    await page.goto(b + '/other');
    await sleep(away);
    await page.goBack();
    const result = await page
      .waitForNetworkIdle({idleTime: 200, timeout: 3000})
      .then(
        () => 'idle',
        () => 'HANGS',
      );
    console.log(
      ' ',
      kind.padEnd(22),
      result.padEnd(6),
      restored.padEnd(24),
      ([...ids.values()].join(',') || 'no request').padEnd(18),
      events.join(' '),
    );
    await page.close();
  }
}
await browser.close();
server.closeAllConnections();
server.close();
