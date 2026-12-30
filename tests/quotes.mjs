/**
 * Checks the study material against Microsoft Learn: every question's quote must
 * still be on the page it cites, and every link must open.
 *
 *   npm run test:quotes
 *
 * Microsoft edits its documentation often, so run this before a release. It needs
 * the network, which is why it is not part of `npm run check`.
 */
import { createServer } from 'vite';

const CONCURRENCY = 10;
const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;

/** Load the content through Vite, so the TypeScript sources need no build step. */
async function loadContent() {
  const vite = await createServer({
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { ALL_QUESTIONS } = await vite.ssrLoadModule('/src/data/questions/index.ts');
    const { OFFICIAL_RESOURCES } = await vite.ssrLoadModule('/src/data/resources.ts');
    return { questions: ALL_QUESTIONS, resources: OFFICIAL_RESOURCES };
  } finally {
    await vite.close();
  }
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: '-', ndash: '-', hellip: '...',
};

/** Compare wording only: ignore case, spacing, code and bold marks, and dash or quote style. */
const normalise = (text) =>
  text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name] ?? whole)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();

const pageText = (html) =>
  normalise(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ''));

/** Fetch a page, retrying when the site is busy or the connection drops. */
async function fetchPage(url) {
  let problem = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.ok) return { html: await response.text() };
      problem = `HTTP ${response.status}`;
      // Some sites, such as the Azure portal, turn scripts away but open in a browser.
      if (response.status === 401 || response.status === 403) return { problem, refused: true };
      if (response.status !== 429 && response.status < 500) break;
    } catch (error) {
      problem = error.name === 'TimeoutError' ? 'timed out' : (error.cause?.code ?? error.message);
    }
    if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }
  return { problem };
}

const { questions, resources } = await loadContent();

// Many questions cite the same page, so fetch each page once.
const pages = new Map();
const cite = (url, id, quote) => {
  const page = url.split('#')[0];
  if (!pages.has(page)) pages.set(page, []);
  pages.get(page).push({ id, quote });
};
for (const q of questions) cite(q.reference.url, q.id, q.reference.quote);
for (const r of resources) cite(r.url, `resource ${r.id}`);

const broken = [];
const refused = [];
const changed = [];
const queue = [...pages];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [url, citations] = next;
      const { html, problem, refused: turnedAway } = await fetchPage(url);
      if (problem) {
        const list = turnedAway && !citations.some((c) => c.quote) ? refused : broken;
        list.push({ url, problem, ids: citations.map((c) => c.id) });
        continue;
      }
      const text = pageText(html);
      for (const { id, quote } of citations) {
        if (quote && !text.includes(normalise(quote))) changed.push({ id, url, quote });
      }
    }
  }),
);

for (const { url, problem } of refused) console.log(`  SKIP  ${url} - ${problem}, check it in a browser`);
for (const { url, problem, ids } of broken) console.log(`  FAIL  ${url} - ${problem} (${ids.join(', ')})`);
for (const { id, url, quote } of changed) console.log(`  FAIL  ${id} - quote not found on ${url}\n        "${quote}"`);

console.log(
  `\n${questions.length} quotes and ${pages.size} pages checked: ${changed.length} quotes changed, ${broken.length} pages failed to open`,
);
process.exit(broken.length + changed.length ? 1 : 0);
