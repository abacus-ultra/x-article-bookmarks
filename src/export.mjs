import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import TurndownService from 'turndown';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const argv = yargs(hideBin(process.argv))
  .option('out', { type: 'string', default: path.resolve(process.cwd(), 'out'), describe: 'Output directory' })
  .option('days-back', { type: 'number', default: 60, describe: 'How many days back to scan bookmarks (best-effort)' })
  .option('max-scrolls', { type: 'number', default: 300, describe: 'Maximum scroll iterations on bookmarks' })
  .option('headless', { type: 'boolean', default: false, describe: 'Run browser headless (not recommended for X)' })
  .option('user-data-dir', { type: 'string', default: path.resolve(process.cwd(), '.user-data'), describe: 'Persistent profile dir (keeps login)' })
  .option('slow-mo', { type: 'number', default: 0, describe: 'Slow motion (ms) for debugging' })
  .option('max-articles', { type: 'number', default: 500, describe: 'Stop after exporting this many articles' })
  .strict()
  .parse();

const X_BOOKMARKS_URL = 'https://x.com/i/bookmarks';

function isoDaysAgo(days) {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString();
}

function safeSlug(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'article';
}

function uniq(arr) {
  return Array.from(new Set(arr));
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

async function writeFileAtomic(filename, content) {
  const tmp = filename + '.tmp';
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, filename);
}

async function waitForUserLogin(page) {
  // Heuristic: presence of account switcher / profile button.
  // We avoid hard selectors; just wait until bookmarks page isn't showing login gate.
  for (;;) {
    const url = page.url();
    if (url.includes('/i/bookmarks')) {
      // If not logged in, X often shows a sign-in dialog and no timeline.
      const hasTimeline = await page.locator('div[aria-label="Timeline: Bookmarks"], main').count().catch(() => 0);
      const hasLoginText = await page.getByText('Sign in to X', { exact: false }).count().catch(() => 0);
      if (hasTimeline > 0 && hasLoginText === 0) return;
    }
    console.log('Waiting for you to be logged into X... (complete login in the opened browser window)');
    await page.waitForTimeout(2000);
  }
}

async function extractArticleLinksFromVisibleBookmarks(page) {
  // Strategy: within bookmark timeline, collect anchor hrefs that look like X Articles.
  // X Articles URLs vary; we accept common patterns.
  const hrefs = await page.evaluate(() => {
    const out = [];
    const timeline = document.querySelector('div[aria-label="Timeline: Bookmarks"]') || document.querySelector('main');
    if (!timeline) return out;
    const anchors = timeline.querySelectorAll('a[href]');
    for (const a of anchors) {
      const href = a.getAttribute('href');
      if (!href) continue;
      // normalize
      out.push(href);
    }
    return out;
  });

  const full = hrefs
    .map((h) => (h.startsWith('http') ? h : `https://x.com${h}`))
    .filter((h) => {
      const u = h.toLowerCase();
      return (
        u.includes('x.com/i/article') ||
        u.includes('x.com/i/articles') ||
        u.includes('/articles/')
      );
    });

  return uniq(full);
}

async function extractOldestVisibleBookmarkDatetime(page) {
  // Best-effort: find the last <time datetime="..."> in the bookmarks timeline.
  return await page.evaluate(() => {
    const timeline = document.querySelector('div[aria-label="Timeline: Bookmarks"]') || document.querySelector('main');
    if (!timeline) return null;
    const times = Array.from(timeline.querySelectorAll('time[datetime]'));
    if (!times.length) return null;
    const last = times[times.length - 1];
    return last.getAttribute('datetime');
  });
}

async function htmlToMarkdown(html) {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced'
  });
  // keep line breaks for simple formatting
  turndown.keep(['br']);
  return turndown.turndown(html);
}

async function exportOneArticle(context, articleUrl, outDir) {
  const page = await context.newPage();
  await page.goto(articleUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Try to locate the article content; X typically renders an <article> element.
  await page.waitForTimeout(1000);

  const data = await page.evaluate(() => {
    const title = document.querySelector('h1')?.textContent?.trim() || document.title;
    const articleEl = document.querySelector('article') || document.querySelector('main');
    const html = articleEl ? articleEl.innerHTML : document.body.innerHTML;
    // attempt author
    const author = document.querySelector('a[href^="/" i][role="link"]')?.textContent?.trim() || '';
    return { title, html, author };
  });

  const mdBody = await htmlToMarkdown(data.html);
  const slug = safeSlug(data.title);
  const idMatch = articleUrl.match(/(\d{5,})/);
  const id = idMatch ? idMatch[1] : String(Math.floor(Date.now() / 1000));
  const filename = path.join(outDir, `${id}-${slug}.md`);

  const md = `---\nsource_url: ${articleUrl}\nexported_at: ${new Date().toISOString()}\nauthor_hint: ${JSON.stringify(data.author || '')}\n---\n\n# ${data.title}\n\n${mdBody}\n`;

  await writeFileAtomic(filename, md);
  await page.close();

  return { articleUrl, filename, title: data.title };
}

async function main() {
  const cutoffIso = isoDaysAgo(argv['days-back']);

  await ensureDir(argv.out);
  const articlesDir = path.join(argv.out, 'articles');
  await ensureDir(articlesDir);

  console.log('Launching persistent Chromium profile at:', argv['user-data-dir']);
  const context = await chromium.launchPersistentContext(argv['user-data-dir'], {
    headless: argv.headless,
    slowMo: argv['slow-mo'],
    viewport: { width: 1400, height: 900 }
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(X_BOOKMARKS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await waitForUserLogin(page);

  const seen = new Set();
  const exported = [];

  for (let i = 0; i < argv['max-scrolls']; i++) {
    const links = await extractArticleLinksFromVisibleBookmarks(page);
    for (const link of links) {
      if (seen.has(link)) continue;
      seen.add(link);
      if (exported.length >= argv['max-articles']) break;

      try {
        const r = await exportOneArticle(context, link, articlesDir);
        exported.push(r);
        console.log(`Exported (${exported.length}):`, r.title);
      } catch (e) {
        console.warn('Failed exporting', link, e?.message || e);
      }
    }

    if (exported.length >= argv['max-articles']) break;

    const oldest = await extractOldestVisibleBookmarkDatetime(page);
    if (oldest && oldest < cutoffIso) {
      console.log('Reached cutoff (oldest visible bookmark is older than days-back).');
      break;
    }

    // scroll down
    await page.mouse.wheel(0, 2400);
    await page.waitForTimeout(800);
  }

  const indexPath = path.join(argv.out, 'index.json');
  await writeFileAtomic(indexPath, JSON.stringify({ cutoffIso, exported }, null, 2));

  console.log('Done. Exported:', exported.length);
  console.log('Output:', argv.out);

  await context.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
