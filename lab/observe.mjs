// Logs the raw network events of Chrome in cases where it reports little.
import http from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';

import puppeteer from 'puppeteer';

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': '*',
  'access-control-allow-headers': '*',
};
const hits = [];
const server = http.createServer(async (req, res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  hits.push(`${req.method} ${pathname}`);
  const answer = (status, headers, body = '') => {
    res.writeHead(status, {...cors, ...headers});
    res.end(body);
  };
  if (req.method === 'OPTIONS') {
    return answer(204);
  }
  switch (pathname) {
    case '/hop-1':
      return answer(307, {location: '/hop-2'});
    case '/hop-2':
      return answer(200, {'content-type': 'text/plain'}, 'ok');
    case '/redirects-later':
      await sleep(600);
      return answer(302, {location: '/answers-later'});
    case '/answers-later':
      await sleep(600);
      return answer(200, {'content-type': 'text/plain'}, 'ok');
    case '/never':
      return;
    case '/favicon.ico':
      return answer(204);
  }
  answer(200, {'content-type': 'text/html'}, `<title>${pathname}</title>`);
});
await new Promise(resolve => {
  server.listen(0, resolve);
});
const {port} = server.address();
const a = `http://localhost:${port}`;
const b = `http://127.0.0.1:${port}`;

const browser = await puppeteer.launch();
console.log(await browser.version());

const NETWORK_EVENTS = [
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Fetch.requestPaused',
];
function record(client, filter = () => true) {
  const events = [];
  const start = Date.now();
  for (const name of NETWORK_EVENTS) {
    client.on(name, event => {
      if (filter(name, event)) {
        events.push({name: name.split('.')[1], time: Date.now() - start, event});
      }
    });
  }
  return events;
}

console.log('\n== A. The preflight requests of a redirected request');
for (const intercept of [false, true]) {
  const page = await browser.newPage();
  await page.goto(a + '/start');
  if (intercept) {
    await page.setRequestInterception(true);
    page.on('request', request => {
      void request.continue();
    });
  }
  const events = record(page._client(), (name, event) => {
    return !(event.request?.url ?? '').endsWith('/favicon.ico');
  });
  await page.evaluate(async url => {
    await (await fetch(url, {method: 'PUT'})).text();
  }, b + '/hop-1');
  await sleep(300);
  console.log(`interception: ${intercept}`);
  for (const {name, event} of events) {
    const {requestId, request, initiator, redirectResponse, type} = event;
    console.log(
      ' ',
      name.padEnd(17),
      requestId.padEnd(12),
      request ? `${request.method} ${new URL(request.url).pathname}` : '',
      name === 'requestWillBeSent'
        ? `type=${type} redirect=${Boolean(redirectResponse)} initiator=${JSON.stringify({type: initiator.type, requestId: initiator.requestId})}`
        : '',
    );
  }
  await page.close();
}

console.log('\n== B. A redirected keepalive request whose document is gone');
const senders = {
  'fetch(keepalive)': url => {
    void fetch(url, {keepalive: true}).catch(() => {});
  },
  'sendBeacon()': url => {
    navigator.sendBeacon(url, 'x');
  },
  'fetch()': url => {
    void fetch(url).catch(() => {});
  },
};
const actions = {
  'nothing happens': async () => {},
  'iframe is removed': async page => {
    await page.evaluate(() => {
      document.querySelector('iframe').remove();
    });
  },
  'iframe navigates': async (page, frame, origin) => {
    await frame.goto(origin + '/other');
  },
  'page navigates, same site': async page => {
    await page.goto(a + '/other');
  },
  'page navigates, cross site': async page => {
    await page.goto(b + '/other');
  },
};
for (const [senderName, send] of Object.entries(senders)) {
  for (const origin of [a, b]) {
    for (const [actionName, action] of Object.entries(actions)) {
      const page = await browser.newPage();
      await page.goto(a + '/start');
      const element = await page.evaluateHandle(async url => {
        const iframe = document.createElement('iframe');
        iframe.src = url;
        await new Promise(resolve => {
          iframe.onload = resolve;
          document.body.append(iframe);
        });
        return iframe;
      }, origin + '/inner');
      const frame = await element.contentFrame();
      const ids = new Set();
      const filter = (name, event) => {
        if (/-later$/.test(event.request?.url ?? '')) {
          ids.add(event.requestId);
        }
        return ids.has(event.requestId);
      };
      const lists = [record(page._client(), filter)];
      if (frame.client !== page._client()) {
        lists.push(record(frame.client, filter));
      }
      hits.length = 0;
      await frame.evaluate(send, origin + '/redirects-later');
      while (!hits.some(hit => hit.endsWith('/redirects-later'))) {
        await sleep(10);
      }
      const before = lists.map(list => list.length);
      await action(page, frame, origin);
      await sleep(1800);
      const after = lists.flatMap((list, index) => list.slice(before[index]));
      console.log(
        `${senderName}, ${origin === a ? 'same-site' : 'cross-site'} iframe, ${actionName}:`,
        after
          .map(({name, time, event}) => {
            return `${name}@${time}${event.redirectResponse ? '(redirect)' : ''}${event.loaderId !== undefined && event.loaderId === event.requestId ? '(loaderId=requestId)' : ''}`;
          })
          .join(' ') || '-',
        '| server:',
        hits.filter(hit => hit.endsWith('-later')).join(', '),
      );
      await page.close();
    }
  }
}

console.log('\n== C. Requests that are not intercepted, with interception');
{
  const page = await browser.newPage();
  await page.goto(a + '/start');
  await page.setRequestInterception(true);
  const shown = [];
  page.on('request', request => {
    shown.push(request.url().slice(0, 12));
    void request.continue();
  });
  const events = record(page._client());
  await page.evaluate(async () => {
    const url = URL.createObjectURL(new Blob(['x'], {type: 'text/plain'}));
    await (await fetch(url)).text();
    await (await fetch('data:text/plain,x')).text();
    const image = new Image();
    image.src = url;
    await new Promise(resolve => {
      image.onerror = image.onload = resolve;
    });
  });
  await sleep(300);
  for (const {name, event} of events) {
    console.log(' ', name.padEnd(17), event.requestId, event.request?.url.slice(0, 12) ?? '');
  }
  console.log('  request events of Puppeteer:', shown.join(', ') || '-');
  await page.close();
}

console.log('\n== D. The number of pages in the back/forward cache');
{
  const page = await browser.newPage();
  const count = 9;
  for (let i = 1; i <= count; i++) {
    await page.goto(`${a}/page-${i}`);
    await page.evaluate(() => {
      void fetch('/never').catch(() => {});
    });
    await sleep(100);
  }
  const types = [];
  page._client().on('Page.frameNavigated', ({frame, type}) => {
    types.push(`${new URL(frame.url).pathname} ${type}`);
  });
  for (let i = 1; i < count; i++) {
    await page.goBack();
    await sleep(200);
  }
  for (const type of types) {
    console.log(' ', type);
  }
  await page.close();
}

await browser.close();
server.closeAllConnections();
server.close();
