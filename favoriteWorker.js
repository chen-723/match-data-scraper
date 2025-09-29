// favoriteWorker.js - 修正版本 (重点解决打包路径问题)

const path = require('path');
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(__dirname, '..', 'playwright-browsers');
const { parentPort, workerData } = require('worker_threads');
console.log('[FavoriteWorker] 浏览器路径:', process.env.PLAYWRIGHT_BROWSERS_PATH);
// 注意：这里不再需要 Module 和 originalResolveFilename
const { pathToFileURL } = require('url');

console.log('[FavoriteWorker] 文件已加载，workerData:', workerData);

// =========================================================================
// ★★★ 核心修正0: 移除多余的 require() 和 Module._resolveFilename 劫持 ★★★
//       因为主进程已经提供了确切路径，这里直接 require 即可。
//       Playwright-core 已经通过 workerData.playwrightCorePath 在 main.js 中处理了。
// =========================================================================

console.log('[FavoriteWorker] 尝试 require("playwright-core") 使用 workerData 路径...');
// 直接使用 workerData 中传递的 playwrightCorePath
// 确保这个路径是正确的、可直接用于 require 的路径
const { chromium } = require(path.join(workerData.playwrightCorePath, 'index.js'));
console.log('[FavoriteWorker] playwright-core 加载成功');

/* ---------- 动态引入 p-limit（现在是 ESM） ---------- */
let pLimit;
async function getLimit() {
  if (!pLimit) {
    console.log('[FavoriteWorker] 正在动态加载 p-limit, 路径 =', workerData.pLimitPath);
    try {
      // 使用 pathToFileURL 将文件路径转换为 URL，因为 import() 需要 URL
      const mod = await import(pathToFileURL(workerData.pLimitPath).href);
      console.log('[FavoriteWorker] p-limit 加载成功');
      pLimit = mod.default;
    } catch (e) {
      console.error('[FavoriteWorker] p-limit 加载失败:', e);
      throw e;
    }
  }
  return pLimit; // 返回 pLimit 函数本身，外部再调用 pLimit(3)
}
const LIMIT = async () => {
    const pLimitInstance = await getLimit();
    return pLimitInstance(3); // 这里才是真正的并发限制
}

/* ---------- 全局异常兜底 (保持不变) ---------- */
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

/* ---------- 主逻辑 (稍微调整) ---------- */
(async () => {
  try {
    console.log('[FavoriteWorker] run() 即将启动，初始 ids:', workerData.ids);
    await run();
    console.log('[FavoriteWorker] run() 结束（一般不会走到这，因为 tick 是 setInterval）');
  } catch (e) {
    console.error('[FavoriteWorker] run() 抛出:', e);
    parentPort.postMessage({ error: true, stack: e.stack });
    process.exit(1);
  }
})();

async function run() {
  console.log('[FavoriteWorker] 启动 Chromium...');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  console.log('[FavoriteWorker] Chromium 启动成功');

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
  });
  await context.setDefaultTimeout(30_000);
  await context.route('**/*', r => {
    const t = r.request().resourceType();
    if (['image', 'stylesheet', 'font', 'media'].includes(t)) r.abort();
    else r.continue();
  });
  console.log('[FavoriteWorker] Browser context 初始化完成');

  // 将 ids 变成一个 Set，确保唯一性并方便管理
  const ids = new Set(workerData.ids || []); // 确保 ids 存在且是 Set
  const INTERVAL = 58_000;

  parentPort.on('message', msg => {
    console.log('[FavoriteWorker] 收到主进程消息:', msg);
    if (msg.type === 'setIds') {
      ids.clear();
      (msg.ids || []).forEach(id => ids.add(id)); // 确保 msg.ids 存在
      // 收到新 ID 列表后，立即执行一次 tick，而不是等到下一个 INTERVAL
      // 但要避免在 Worker 刚启动时连续执行两次 tick
      // 可以考虑清除当前的 setInterval 并在 tick 结束后重新设置
      // 或者只在 ids 列表实际发生变化时才调用 tick()
      // 这里为了简单起见，仅更新 Set。因为 setInterval 会继续运行。
      console.log(`[FavoriteWorker] ID 列表已更新，当前 ${ids.size} 个收藏。`);
    } else if (msg.type === 'stop') { // 添加一个停止 Worker 的消息类型
      console.log('[FavoriteWorker] 收到停止消息，即将终止 Worker。');
      browser.close();
      process.exit(0);
    }
  });

  async function tick() {
    console.log('[FavoriteWorker] tick() 开始, 当前 ids.size =', ids.size);
    if (!ids.size) {
        console.log('[FavoriteWorker] 无收藏ID，跳过本次 tick。');
        // 可选：如果长时间没有ID，可以向主进程报告并请求停止 Worker
        // parentPort.postMessage({ type: 'no_id_found' });
        return;
    };
    const tasks = [...ids].map(async id => {
      const limit = await LIMIT(); // 调用 LIMIT() 获取并发函数
      return limit(() => crawlOne(id, context));
    });
    const res = await Promise.allSettled(tasks);
    const ok = res
      .filter(r => r.status === 'fulfilled' && !r.value.error)
      .map(r => r.value);
    if (ok.length) {
      console.log('[FavoriteWorker] tick() 成功返回', ok.length, '条数据');
      parentPort.postMessage(ok);
    } else {
        console.log('[FavoriteWorker] 本次 tick 没有成功获取到数据。');
    }
  }

  setInterval(tick, INTERVAL);
  // Worker 启动后立即执行一次 tick
  tick();
}

/* ---------- 爬一场（单盘+多盘） (保持不变) ---------- */
async function crawlOne(matchIdOnSite, context) {
  // ... 与你提供的代码完全一致
  console.log(`[FavoriteWorker] crawlOne(${matchIdOnSite}) 开始`);
  const page = await context.newPage();
  try {
    const allOddsDetails = [];
    const singleUrl = `https://vip.titan007.com/changeDetail/handicap.aspx?id=${matchIdOnSite}&companyID=3&l=0`;
    console.log(`  抓取收藏  id=${matchIdOnSite} url=${singleUrl}`);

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
    allOddsDetails.push({
      company_name: 'Crown',
      odds_type: '亚',
      sub_type: '单盘',
      odds_history: singleRows
    });

    for (let n = 2; n <= 4; n++) {
      const multiUrl = `https://vip.titan007.com/changeDetail/multiHandicap.aspx?id=${matchIdOnSite}&companyID=3&n=${n}&l=0`;
      await page.goto(multiUrl, { waitUntil: 'domcontentloaded' });
      if (page.url().includes('handicap.aspx')) break;
      const multiRows = await page.$$eval('#odds2 > table > tbody > tr', rows =>
        rows.slice(1).map(tr => {
          const td = Array.from(tr.querySelectorAll('td'));
          return {
            time: '',
            score: '',
            home_odds: td[0]?.textContent.trim(),
            handicap: td[1]?.textContent.trim(),
            away_odds: td[2]?.textContent.trim(),
            change_time: td[3]?.textContent.trim(),
            status: td[4]?.textContent.trim()
          };
        })
      ).catch(() => []);
      if (multiRows.length) {
        allOddsDetails.push({
          company_name: 'Crown',
          odds_type: '亚',
          sub_type: `多盘 (n=${n})`,
          odds_history: multiRows
        });
      } else break;
    }

    console.log(`[FavoriteWorker] crawlOne(${matchIdOnSite}) 完成`);
    return { match_id_on_site: matchIdOnSite, all_odds_details: allOddsDetails };
  } finally {
    if (page && !page.isClosed()) await page.close(); // 确保页面已关闭
  }
}
