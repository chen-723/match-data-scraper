// favoriteWorker.js
//爬收藏界面的
const path = require('path');
const { chromium } = require('playwright-core');
// import { chromium } from 'playwright';
const { parentPort, workerData } = require('worker_threads');
const Module = require('module');
const originalResolveFilename = Module._resolveFilename;

/* ---------- 兜底：让 require('playwright-core') 一定能找到 ---------- */
if (require('worker_threads').workerData.playwrightCoreEntry) {
  const Module = require('module');
  const orig = Module._resolveFilename;
  Module._resolveFilename = function (r, p, i) {
    return r === 'playwright-core'
      ? require('worker_threads').workerData.playwrightCoreEntry
      : orig(r, p, i);
  };
}
/* ------------------------------------------------------------------ */

if (workerData.playwrightCorePath) {
  Module._resolveFilename = function (request, parent, isMain) {
    if (request === 'playwright-core') {
      return require.resolve(path.join(workerData.playwrightCorePath, 'index.js'));
    }
    return originalResolveFilename(request, parent, isMain);
  };
}

let pLimit;
import('p-limit').then(m => pLimit = m.default);

const LIMIT = async () => {
  if (!pLimit) await new Promise(r => setTimeout(r, 100));
  return pLimit(3);
};

/* ---------- 兜底：捕获所有未处理的同步/异步错 ---------- */
process.on('uncaughtException', err => {
  console.error('[FavoriteWorker] 未捕获异常:', err);
  parentPort.postMessage({ error: true, stack: err.stack });
  process.exit(1);
});
process.on('unhandledRejection', reason => {
  console.error('[FavoriteWorker] 未捕获拒绝:', reason);
  parentPort.postMessage({ error: true, stack: reason && reason.stack });
  process.exit(1);
});

(async () => {
  try {
    await run();
  } catch (e) {
    console.error('[FavoriteWorker] run() 抛出:', e);
    parentPort.postMessage({ error: true, stack: e.stack });
    process.exit(1);
  }
})();

async function run() {
  /* ====== 下面是原来的全部代码（不用改）====== */
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
  });
  await context.setDefaultTimeout(30_000);
  await context.route('**/*', r => {
    const t = r.request().resourceType();
    if (['image', 'stylesheet', 'font', 'media'].includes(t)) r.abort(); else r.continue();
  });

  const ids = new Set(workerData.ids);
  const INTERVAL = 58_000;

  parentPort.on('message', msg => {
    if (msg.type === 'setIds') ids.clear(); msg.ids.forEach(id => ids.add(id));
  });

  async function tick() {
    if (!ids.size) return;
    const tasks = [...ids].map(id => LIMIT().then(l => l(() => crawlOne(id, context))));
    const res = await Promise.allSettled(tasks);
    const ok = res.filter(r => r.status === 'fulfilled' && !r.value.error).map(r => r.value);
    if (ok.length) parentPort.postMessage(ok);
  }

  setInterval(tick, INTERVAL);
  tick();
}

/* ---------- 爬一场（单盘+多盘） ---------- */
async function crawlOne(matchIdOnSite, context) {
  const page = await context.newPage();
  try {
    const allOddsDetails = [];
    // 单盘
    const singleUrl = `https://vip.titan007.com/changeDetail/handicap.aspx?id=${matchIdOnSite}&companyID=3&l=0`;
    console.log(`  抓取收藏  id=${matchIdOnSite}`);
        
    await page.goto(singleUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('#odds2 > table');
    const singleRows = await page.$$eval('#odds2 > table > tbody > tr', rows =>
      rows.slice(1).map(tr => {
        const td = Array.from(tr.querySelectorAll('td'));
        return {
          time: td[0]?.textContent.trim(),
          score: td[1]?.textContent.trim(),
          home_odds: td[2]?.textContent.trim(),
          handicap: td[3]?.textContent.trim(),
          away_odds: td[4]?.textContent.trim(),
          change_time: td[5]?.textContent.trim(),
          status: td[6]?.textContent.trim()
        };
      })
    );
    allOddsDetails.push({ company_name: 'Crown', odds_type: '亚', sub_type: '单盘', odds_history: singleRows });

    // 多盘 n=2..4
    for (let n = 2; n <= 4; n++) {
      const multiUrl = `https://vip.titan007.com/changeDetail/multiHandicap.aspx?id=${matchIdOnSite}&companyID=3&n=${n}&l=0`;
      await page.goto(multiUrl, { waitUntil: 'domcontentloaded' });
      if (page.url().includes('handicap.aspx')) break;
      const multiRows = await page.$$eval('#odds2 > table > tbody > tr', rows =>
        rows.slice(1).map(tr => {
          const td = Array.from(tr.querySelectorAll('td'));
          return {
            time: '', score: '',
            home_odds: td[0]?.textContent.trim(),
            handicap: td[1]?.textContent.trim(),
            away_odds: td[2]?.textContent.trim(),
            change_time: td[3]?.textContent.trim(),
            status: td[4]?.textContent.trim()
          };
        })
      ).catch(() => []);
      if (multiRows.length) {
        allOddsDetails.push({ company_name: 'Crown', odds_type: '亚', sub_type: `多盘 (n=${n})`, odds_history: multiRows });
      } else break;
    }

    return { match_id_on_site: matchIdOnSite, all_odds_details: allOddsDetails };
  } finally {
    await page.close();
  }
}