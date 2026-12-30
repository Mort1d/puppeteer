// Logs the requests that keep a restored page busy if it was left right after
// it was loaded.
import http from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';

import puppeteer from 'puppeteer';

let icon = 204;
const server = http.createServer((req, res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  if (pathname === '/favicon.ico') {
    res.writeHead(icon, {'content-type': 'image/png'});
    res.end();
    return;
  }
  res.writeHead(200, {'content-type': 'text/html'});
  res.end(`<title>${pathname}</title>`);
});
await new Promise(resolve => {
  server.listen(0, resolve);
});
const {port} = server.address();
const a = `http://localhost:${port}`;

const browser = await puppeteer.launch();
console.log(await browser.version());
for (icon of [204, 404]) {
  for (const pause of [0, 50, 500]) {
    const results = {};
    let sample;
    for (let n = 0; n < 12; n++) {
      const page = await browser.newPage();
      const client = page._client();
      const urls = new Map();
      const events = [];
      client.on('Network.requestWillBeSent', event => {
        const name = new URL(event.request.url).pathname;
        urls.set(event.requestId, name);
        events.push(`sent(${name})`);
      });
      for (const event of [
        'responseReceived',
        'loadingFinished',
        'loadingFailed',
      ]) {
        client.on(`Network.${event}`, ({requestId}) => {
          events.push(`${event}(${urls.get(requestId)})`);
        });
      }
      client.on('Page.frameNavigated', event => {
        events.push(
          `${event.type}(${new URL(event.frame.url).pathname})`.toUpperCase(),
        );
      });
      await page.goto(a + '/page-1');
      await sleep(pause);
      await page.goto(a + '/page-2');
      await sleep(300);
      await page.goBack();
      const result = await page
        .waitForNetworkIdle({idleTime: 200, timeout: 2500})
        .then(
          () => 'idle',
          () => 'HANGS',
        );
      results[result] = (results[result] ?? 0) + 1;
      if (result === 'HANGS') {
        sample ??= events;
      }
      await page.close();
    }
    console.log(`icon ${icon}, left after ${pause} ms:`, JSON.stringify(results));
    if (sample) {
      console.log('   ', sample.join(' '));
    }
  }
}
await browser.close();
server.closeAllConnections();
server.close();
