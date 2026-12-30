/**
 * @license
 * Copyright 2026 Google Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// Logs what Chrome and Puppeteer do in cases that are hard to see in a test.
import http from 'node:http';
import inspector from 'node:inspector/promises';
import {setTimeout as sleep} from 'node:timers/promises';

import puppeteer from 'puppeteer';

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': '*',
  'access-control-allow-headers': '*',
};
const hits = [];
const server = http.createServer((req, res) => {
  const {pathname, search} = new URL(req.url, 'http://localhost');
  hits.push(`${req.method} ${pathname}`);
  const answer = (status, headers, body = '') => {
    res.writeHead(status, {...cors, ...headers});
    res.end(body);
  };
  if (pathname === '/never') {
    return;
  }
  if (req.method === 'OPTIONS') {
    return answer(204);
  }
  switch (pathname) {
    case '/hop-1':
      return answer(307, {location: '/hop-2' + search});
    case '/hop-2':
      return answer(200, {'content-type': 'text/plain'}, 'ok');
    case '/favicon.ico':
      return answer(204);
    case '/worker.js':
      return answer(
        200,
        {'content-type': 'text/javascript'},
        'onmessage = ({data}) => fetch(data, {method: "PUT"}).catch(() => {});',
      );
  }
  answer(200, {'content-type': 'text/html'}, `<title>${pathname}</title>`);
});
await new Promise(resolve => {
  server.listen(0, resolve);
});
const {port} = server.address();
const a = `http://localhost:${port}`;
const b = `http://127.0.0.1:${port}`;
const requested = async hit => {
  while (!hits.includes(hit)) {
    await sleep(5);
  }
  hits.length = 0;
};
const idle = async page => {
  return await page.waitForNetworkIdle({idleTime: 100, timeout: 700}).then(
    () => {
      return 'idle';
    },
    () => {
      return 'waits';
    },
  );
};

// Reads the sizes of the private maps of an object.
const session = new inspector.Session();
session.connect();
const privateOf = async objectId => {
  const {privateProperties = []} = await session.post('Runtime.getProperties', {
    objectId,
    ownProperties: true,
  });
  return new Map(
    privateProperties.map(({name, value}) => {
      return [name, value];
    }),
  );
};
const trackerSizes = async page => {
  globalThis.inspectedPage = page;
  let {result: object} = await session.post('Runtime.evaluate', {
    expression: 'inspectedPage',
  });
  for (const name of [
    '#frameManager',
    '#networkManager',
    '#pendingRequestTracker',
  ]) {
    object = (await privateOf(object.objectId)).get(name);
    if (!object) {
      return 'no tracker';
    }
  }
  return Array.from(await privateOf(object.objectId))
    .filter(([, value]) => {
      return value.subtype === 'map';
    })
    .map(([name, value]) => {
      return `${name} ${value.description}`;
    })
    .join(', ');
};

const browser = await puppeteer.launch();
console.log(await browser.version());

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
  const initiators = [];
  page._client().on('Network.requestWillBeSent', event => {
    if (event.request.method === 'OPTIONS') {
      const {type, requestId} = event.initiator;
      initiators.push(
        `${new URL(event.request.url).pathname} ${JSON.stringify({type, requestId})}`,
      );
    }
  });
  await page.evaluate(async url => {
    await (await fetch(url, {method: 'PUT'})).text();
  }, `${b}/hop-1?${intercept}`);
  await sleep(200);
  console.log(`interception: ${intercept}:`, initiators.join(', '));
  await page.close();
}

console.log('\n== B. The end of a request whose preflight request is pending');
const cases = {
  'fetch() is aborted': [
    async (page, url) => {
      await page.evaluate(url => {
        window.controller = new AbortController();
        const {signal} = window.controller;
        void fetch(url, {method: 'PUT', signal}).catch(() => {});
      }, url);
    },
    async page => {
      await page.evaluate(() => {
        window.controller.abort();
      });
    },
  ],
  'XMLHttpRequest is aborted': [
    async (page, url) => {
      await page.evaluate(url => {
        window.xhr = new XMLHttpRequest();
        window.xhr.open('PUT', url);
        window.xhr.send();
      }, url);
    },
    async page => {
      await page.evaluate(() => {
        window.xhr.abort();
      });
    },
  ],
  'worker is terminated': [
    async (page, url) => {
      await page.evaluate(url => {
        window.worker = new Worker('/worker.js');
        window.worker.postMessage(url);
      }, url);
    },
    async page => {
      await page.evaluate(() => {
        window.worker.terminate();
      });
    },
  ],
  'iframe is removed': [
    async (page, url) => {
      await page.evaluate(async url => {
        const iframe = document.createElement('iframe');
        iframe.src = '/inner';
        await new Promise(resolve => {
          iframe.onload = resolve;
          document.body.append(iframe);
        });
        void iframe.contentWindow.fetch(url, {method: 'PUT'}).catch(() => {});
      }, url);
    },
    async page => {
      await page.evaluate(() => {
        document.querySelector('iframe').remove();
      });
    },
  ],
  'page is left': [
    async (page, url) => {
      await page.evaluate(url => {
        void fetch(url, {method: 'PUT'}).catch(() => {});
      }, url);
    },
    async page => {
      await page.goto(a + '/other');
    },
  ],
};
for (const intercept of [false, true]) {
  for (const [name, [send, end]] of Object.entries(cases)) {
    const page = await browser.newPage();
    await page.goto(a + '/start');
    if (intercept) {
      await page.setRequestInterception(true);
      page.on('request', request => {
        void request.continue();
      });
    }
    const events = [];
    for (const event of ['request', 'requestfinished', 'requestfailed']) {
      page.on(event, request => {
        if (request.url().endsWith('/never')) {
          events.push(`${event}(${request.method()})`);
        }
      });
    }
    hits.length = 0;
    await send(page, b + '/never');
    await requested('OPTIONS /never');
    await sleep(100);
    const before = await idle(page);
    await end(page);
    console.log(
      `interception: ${intercept}, ${name}:`.padEnd(48),
      `${before} -> ${await idle(page)}`.padEnd(15),
      events.join(' '),
    );
    await page.close();
  }
}

console.log('\n== C. Requests of restored pages');
// Chrome opens at most six connections to one host, so every page gets another
// one for its pending request.
for (const [name, send] of Object.entries({
  'no pending requests': async () => {},
  'a pending request to the same host': async page => {
    await page.evaluate(() => {
      void fetch('/never').catch(() => {});
    });
    await requested('GET /never');
  },
  'a pending request to another host': async (page, i) => {
    await page.evaluate(url => {
      void fetch(url, {mode: 'no-cors'}).catch(() => {});
    }, `http://host-${i}.localhost:${port}/never`);
    await requested('GET /never');
  },
})) {
  const page = await browser.newPage();
  const count = 9;
  for (let i = 1; i <= count; i++) {
    hits.length = 0;
    await page.goto(`${a}/page-${i}`);
    await send(page, i);
  }
  const client = page._client();
  let reasons = [];
  client.on('Page.backForwardCacheNotUsed', event => {
    reasons = event.notRestoredExplanations.map(({type, reason}) => {
      return `${type}:${reason}`;
    });
  });
  let type;
  client.on('Page.frameNavigated', event => {
    type = event.type;
  });
  console.log(`  ${name}:`);
  for (let i = count - 1; i >= 1; i--) {
    reasons = [];
    await page.goBack();
    console.log(
      `    page-${i}`,
      type.padEnd(24),
      (await idle(page)).padEnd(6),
      reasons.join(', '),
    );
  }
  await page.close();
}

console.log('\n== D. A tab that opens many pages');
{
  const page = await browser.newPage();
  for (let i = 1; i <= 40; i++) {
    hits.length = 0;
    await page.goto(`${i % 2 ? a : b}/page-${i}`);
    await page.evaluate(
      url => {
        void fetch('/never').catch(() => {});
        void fetch(url, {method: 'PUT'}).catch(() => {});
        const iframe = document.createElement('iframe');
        document.body.append(iframe);
        void iframe.contentWindow.fetch('/never').catch(() => {});
      },
      `${i % 2 ? b : a}/never`,
    );
    await requested('OPTIONS /never');
    await page.evaluate(() => {
      document.querySelector('iframe').remove();
    });
  }
  await page.goto(a + '/last');
  console.log(
    '  after 40 pages:',
    await idle(page),
    '|',
    await trackerSizes(page),
  );

  await page.setRequestInterception(true);
  page.on('request', request => {
    void request.continue();
  });
  await page.evaluate(async () => {
    const url = URL.createObjectURL(new Blob(['x']));
    for (let i = 0; i < 40; i++) {
      await (await fetch(url)).text();
    }
  });
  await sleep(200);
  console.log(
    '  after 40 blob: requests with interception:',
    await trackerSizes(page),
  );
  await page.close();
}

await browser.close();
session.disconnect();
server.closeAllConnections();
server.close();
