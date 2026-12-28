// Regular expressions in the host (patch 0073, engine/src/HostRegExp.cpp): with BL_HOST_REGEXP=all
// every pattern of the page runs in a RegExp of the host's worker, with the default (auto) only
// those measured expensive. Both give the same results as Chromium for captures, named groups,
// indices, the flags g, y, m, s, u, v and i, lookbehind, Latin-1 and UTF-16 input, replace,
// split and a cookie regexp that backtracks a lot (20min.ch). A pattern measured expensive keeps
// running in the host after a memory release deleted its bytecode (its cost belongs to its source
// and flags), instead of being measured in the interpreter again, and a pattern first called on
// short input goes to the host for long input.
//
//   node tests/core/regexp-test.mjs [engine-dir]
import {
  browserCpu,
  check,
  collect,
  evalPage,
  finish,
  inWorkers,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

// Runs in the engine page and in Chromium: one line per case
function regexpCases() {
  const out = [];
  const s =
    'The Quick brown fox, 2026-11-03; jumps über 𝒳 the lazy dog.\nSecond line: foo=bar; baz=qux';
  const cookie = `${Array.from({ length: 60 }, (_, i) => `c${i}=${'x'.repeat(40)}`).join('; ')}; dataLayerLogger=on`;
  const run = (name, fn) => {
    try {
      out.push(`${name}:${JSON.stringify(fn())}`);
    } catch (e) {
      out.push(`${name}!${e.name}`);
    }
  };
  run('exec', () => /(\d{4})-(\d\d)-(\d\d)/.exec(s));
  run('named', () => s.match(/(?<y>\d{4})-(?<m>\d\d)/).groups);
  run('indices', () => /(?<w>q\w+)/di.exec(s).indices);
  run('global', () => s.match(/o\w?/g));
  run('matchAll', () => [...s.matchAll(/(\w+)=(\w+)/g)].map((m) => [m.index, m[1], m[2]]));
  run('replace', () => s.replace(/(\w+)=(\w+)/g, '$2=$1'));
  run('replaceFn', () => s.replace(/[aeiou]/gi, (m, i) => m.toUpperCase() + i));
  run('split', () => s.split(/\s*[;,]\s*/));
  run('sticky', () => {
    const r = /\w+/y;
    r.lastIndex = 4;
    return [r.exec(s)?.[0], r.lastIndex];
  });
  run('stickyMiss', () => {
    const r = /\w+/y;
    r.lastIndex = 3;
    return [r.exec(s), r.lastIndex];
  });
  run('multiline', () => s.match(/^\w+/gm));
  run('dotAll', () => [/line.(\w+)$/s.test(s), /fox.*Second/s.test(s), /fox.*Second/.test(s)]);
  run('unicode', () => s.match(/\p{L}+/gu).slice(0, 8));
  run('surrogate', () => /(.)\s+the/u.exec(s));
  run('insidePair', () =>
    ['gu', 'iyu', 'gv', 'yv', 'g', 'y'].map((flags) => {
      const regexp = new RegExp('\ud83d\ude00x', flags);
      regexp.lastIndex = 1;
      return [regexp.exec('\ud83d\ude00x')?.index, regexp.lastIndex];
    }),
  );
  run('surrogateLegacy', () => /(.)\s+the/.exec(s));
  run('unicodeSets', () => s.match(/[\p{L}--[a-z]]+/gv));
  run('lookbehind', () => s.match(/(?<=foo=)\w+/)[0]);
  run('negativeLookbehind', () => s.match(/(?<!\w)b\w+/g));
  run('backreference', () => /(\w)\1/.exec('aabbcc'));
  run('alternativeGroups', () => /(a)|(b)/.exec('b'));
  run('lastIndex', () => {
    const r = /o/g;
    r.exec(s);
    r.exec(s);
    return r.lastIndex;
  });
  run('noMatch', () => /zzz(\d)/.exec(s));
  run('emptyMatches', () => 'abc'.replace(/x*/g, '-'));
  run('ignoreCase', () => [/ÜBER/i.test(s), /QUICK BROWN/i.test(s)]);
  run('latin1', () => /é(\w)/.exec('cafés'));
  run('test', () => [/fox/.test(s), /cat/.test(s)]);
  run('search', () => s.search(/dog/));
  run('long', () => `${'ab'.repeat(5000)}X`.match(/(ab)+X/)[0].length);
  run('cookie', () => {
    let match = null;
    // Repeated: the default mode hands it to the host after a few measured calls
    for (let i = 0; i < 12; i++) match = cookie.match(/(^|[^;]+)\s*dataLayerLogger\s*=\s*([^;]+)/);
    return [match.index, match[1].length, match[2]];
  });
  run('cookieMissing', () => cookie.match(/(^|[^;]+)\s*sessionId\s*=\s*([^;]+)/));
  // Patterns that start with fixed characters (patch 0362 looks for those with vector instructions):
  // matches at every place of texts of every length around the 16 bytes of a vector
  run('literals', () => {
    let seed = 1;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const text = (letters, n) =>
      Array.from({ length: n }, () => letters[random(letters.length)]).join('');
    const escape = (t) => t.replace(/[.*+?/]/g, '\\$&');
    let sum = 0;
    let matches = 0;
    for (const letters of ['abAB.', 'ab\u00e9\u00c9/', 'ab\u00ff\u0178', 'aA\u0436\u0416k\u212a'])
      for (let i = 0; i < 400; i++) {
        const input = text(letters, random(70));
        const start = random(input.length + 1);
        const literal = escape(
          random(4) ? input.slice(start, start + 1 + random(20)) : text(letters, 1 + random(3)),
        );
        const source = literal + ['', '', '.b?', '(a|b)+', '$'][random(5)];
        for (const flags of ['g', 'gi', 'gim', 'giu']) {
          const regexp = new RegExp(source || 'a', flags);
          regexp.lastIndex = random(5);
          for (let match; (match = regexp.exec(input)); matches++) {
            sum = (sum * 31 + match.index * 7 + match[0].length) % 1000000007;
            if (!match[0]) regexp.lastIndex++;
          }
        }
      }
    return [matches, sum];
  });
  run('syntaxError', () => new RegExp('(?<a>x)(?<a>y)'));
  return out.join('\n');
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>RegExp</title><script>
${regexpCases.toString()}
console.log('RESULT cases=' + encodeURIComponent(regexpCases()));
</script>`;
const { url: siteURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});

const expected = regexpCases().split('\n');
const stack = await startStack();
const browser = await launch();
for (const mode of ['all', 'auto']) {
  const page = await browser.newPage();
  const results = collect(page);
  await openHost(page, stack.app({ url: siteURL, env: `BL_HOST_REGEXP=${mode}` }));
  const raw = await results.wait('cases');
  const lines = raw ? decodeURIComponent(raw).split('\n') : [];
  check(`${mode}: every case ran`, lines.length === expected.length, `${lines.length}`);
  const differ = expected.filter((line, i) => lines[i] !== line);
  check(
    `${mode}: results like Chromium`,
    raw !== null && !differ.length,
    differ.map((line) => `${line} | ${lines[expected.indexOf(line)]}`).join(' ; '),
  );
  await page.close();
}

// Compare one interpreted match with the average host time per match. A pair of calls would
// mix the interpreter and host in the baseline. The first long session matches also include host
// compilation, so time ten together and check separately that every one reached the host.
//
// Use five different keys for independent cold starts. Longer fields after the first 200
// characters of the 4 KB cookie keep the cost of interpretation above the page's 1 ms clock
// resolution. The short input stays small: with a whole millisecond clock in the engine its
// calls measured 0 ms and the pattern stayed in the interpreter even on long input (#631).
const RELEASE_PAGE = String.raw`<!doctype html><meta charset="utf-8"><title>Release</title><script>
const prefix = Array.from({ length: 40 }, (_, i) => 'c' + i + '=' + 'x'.repeat(i < 5 ? 40 : 110)).join('; ');
const perMatch = (n, source, text) => {
  const start = performance.now();
  for (let i = 0; i < n; i++) text.match(new RegExp(source));
  return (performance.now() - start) / n;
};
const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
const samples = Array.from({ length: 5 }, (_, i) => {
  const cookie = prefix + '; dataLayerLogger' + i + '=on; sessionToken' + i + '=t';
  const logger = '(^|[^;]+)\\s*dataLayerLogger' + i + '\\s*=\\s*([^;]+)';
  const session = '(^|[^;]+)\\s*sessionToken' + i + '\\s*=\\s*([^;]+)';
  const measured = perMatch(1, logger, cookie);
  perMatch(9, logger, cookie);
  const hosted = perMatch(2, logger, cookie);
  perMatch(4, session, cookie.slice(0, 200));
  const grown = perMatch(10, session, cookie);
  return { measured, hosted, grown, logger, cookie };
});
console.log('RESULT before=' + ['measured', 'hosted', 'grown'].map(key => median(samples.map(s => s[key]))).join(','));
window.after = () => console.log('RESULT after=' + median(samples.map(s => perMatch(2, s.logger, s.cookie))));
</script>`;
const { url: releaseURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(RELEASE_PAGE);
});
{
  const page = await browser.newPage();
  const results = collect(page);
  await openHost(page, stack.app({ url: 'about:blank' }));
  // Count the actual matches too. Even the first call on long input must reach the host.
  await inWorkers(page, () => {
    const exec = RegExp.prototype.exec;
    self.blRegExpCounts = { logger: 0, session: 0 };
    RegExp.prototype.exec = function (text) {
      if (text?.length > 200) {
        if (this.source.includes('sessionToken')) self.blRegExpCounts.session++;
        if (this.source.includes('dataLayerLogger')) self.blRegExpCounts.logger++;
      }
      return exec.call(this, text);
    };
  });
  await load(page, releaseURL);
  const [measured, hosted, grown] = ((await results.wait('before')) ?? '').split(',').map(Number);
  check(
    'measured calls cost more than calls in the host',
    measured > hosted * 3,
    `${measured} ${hosted}`,
  );
  check(
    'a regexp measured on short input goes to the host for long input',
    grown * 3 < measured,
    `${measured} ${grown}`,
  );
  const hostCounts = async () =>
    (await inWorkers(page, () => self.blRegExpCounts)).find((count) => count?.logger);
  const counts = await hostCounts();
  check('the host ran every long session match', counts?.session === 5 * 10, counts?.session);
  check(
    'only the first logger match ran in the interpreter',
    counts?.logger === 5 * 11,
    counts?.logger,
  );
  // Like under memory pressure: WebCore::releaseMemory, which deletes the code of every RegExp
  await page.evaluate(() => window.blTest.memory(3));
  await page.evaluate(() => window.blTest.eval('after()'));
  const after = Number((await results.wait('after')) ?? NaN);
  // Not measured in the interpreter again: far below the first calls (the pattern is compiled
  // again, a few ms at most)
  check(
    'after a memory release it runs in the host at once',
    after * 3 < measured,
    `${measured} ${hosted} ${after}`,
  );
  const released = await hostCounts();
  check('the host ran both matches after a release', released?.logger === 5 * 13, released?.logger);
  await page.close();
}

// The scanners in ad frames look for some 1400 fixed texts in the 50 KB of each ad, every pattern once
const SCAN_PAGE = String.raw`<!doctype html><meta charset="utf-8"><title>Scan</title><script>
const markup = Array.from({ length: 1000 }, (_, i) => '<a href="https://ads.example/c/' + i + '">item\u2026</a>\n').join('');
const patterns = Array.from({ length: 1400 }, (_, i) => new RegExp('cdn' + i + '\\.example\\u002dads\\.com\\/creative' + i, 'im'));
window.scan = () => {
  const start = performance.now();
  const found = patterns.filter((pattern) => pattern.test(markup)).length;
  console.log('RESULT scan=' + [found, markup.length, Math.round(performance.now() - start)]);
};
console.log('RESULT ready=1');
</script>`;
const { url: scanURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(SCAN_PAGE);
});
{
  const page = await browser.newPage();
  const results = collect(page);
  await openHost(page, stack.app({ url: scanURL }));
  check('scan page ready', (await results.wait('ready')) === '1');
  // Keep the worker alive through both clock readings. Measure the first call of each pattern,
  // ending on its result instead of including the polling interval of results.wait().
  const done = page.waitForEvent('console', {
    predicate: (msg) => msg.text().includes('RESULT scan='),
  });
  const cpu = browserCpu(stack);
  await evalPage(page, 'scan()');
  await done;
  const elapsed = cpu();
  const [found, length, ms] = (results.get('scan') ?? '').split(',').map(Number);
  check(
    '1400 fixed texts in one ad take less than 200 ms of work',
    found === 0 && length === 45890 && Number.isFinite(ms) && (elapsed ?? ms) < 200,
    `${length} characters, ${ms} ms wall, ${elapsed === null ? 'no CPU clock' : Math.round(elapsed) + ' ms CPU'}`,
  );
  await page.close();
}

await browser.close();
finish();
