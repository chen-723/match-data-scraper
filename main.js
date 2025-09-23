// main.js - V7.3 高效时间过滤版
// 核心增强: 增加了赛前时间过滤器，以提升抓取效率。
// 1. 主列表抓取现在会完整解析比赛日期和时间 (MM-DD HH:mm)。
// 2. 在将比赛加入待处理队列前，会进行一次时间检查。
// 3. 如果 (当前时间 > 比赛开始时间 + 2小时)，该比赛将被跳过。
// 4. 这极大地减少了对已开赛过久、无意义比赛的资源消耗，使抓取更聚焦于目标数据。

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

if (app.isPackaged) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(process.resourcesPath, 'playwright-browsers');
}
const { chromium } = require('playwright-core');
// import { chromium } from 'playwright';

async function startApp() {
    
    const { default: pLimit } = await import('p-limit');
    const UPDATE_INTERVAL_MS = 25 * 60 * 1000;
    let scrapedMatchData = [];
    let processedData   = [];//这里
    let isScraping = false;
    let lastUpdateTime = null;
    let browserInstance = null;
    let browserContext = null;
    let mainWindow;

    function sendStatusToFrontend(message, color) {
        if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send('scraping-status-update', { message, color });
        }
    }

    async function initializeSharedBrowser() {
       if (browserInstance) return;
        try {
            console.log('正在初始化共享 Playwright 浏览器实例...');
            sendStatusToFrontend('正在初始化浏览器核心...', '#3498db');
            browserInstance = await chromium.launch({
                headless: true,
                args: ['--no-sandbox', '--disable-setuid-sandbox']
            });
            browserContext = await browserInstance.newContext({
               userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
            });
            await browserContext.setDefaultTimeout(90000); 
            await browserContext.route('**/*', route => {
                const resourceType = route.request().resourceType();
                if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)) {
                    route.abort();
                } else {
                    route.continue();
                }
            });
            console.log('共享 Playwright 浏览器实例初始化成功。');
        } catch (error) {
            const errorMessage = `Playwright 浏览器核心初始化失败。\n\n${error.stack}`;
            console.error(errorMessage);
            dialog.showErrorBox('核心组件错误', errorMessage);
            app.quit();
        }
    }

    async function gotoWithRetry(page, url, options, retries = 3) {
        for (let i = 0; i < retries; i++) {
            try {
                return await page.goto(url, { ...options, timeout: 25000 });
            } catch (error) {
                console.warn(`  -> [RETRYABLE-WARN] 导航到 ${url} 失败 (第 ${i + 1} 次尝试): ${error.message.split('\n')[0]}`);
                if (i === retries - 1) { 
                    console.error(`  -> [FATAL-GOTO] 导航到 ${url} 在 ${retries} 次尝试后彻底失败。`);
                    throw error; 
                }
                await new Promise(resolve => setTimeout(resolve, 2000)); 
            }
        }
    }

    async function scrapeAllMatches() {
        if (isScraping) {
            console.log('抓取正在进行中，跳过本次计划任务。');
            return;
        }
        isScraping = true;
        console.log('\n--- 开始新一轮数据抓取... ---');
        sendStatusToFrontend('开始更新数据...', '#3498db');
        const startTime = new Date();
        
        const concurrencyLimit = 5; 
        const limit = pLimit(concurrencyLimit);
       
        let mainPage = null; 
        const pagePool = [];

        try {
            await initializeSharedBrowser();
            if (!browserInstance) { throw new Error("浏览器实例未能成功初始化。"); }
            
            mainPage = await browserContext.newPage();
            
            for (let i = 0; i < concurrencyLimit; i++) {
                pagePool.push(await browserContext.newPage());
            }

            // 修改开始
            const now = new Date();
            const currentHour = now.getHours();
            const datesToScrape = [];

            if (currentHour < 11) { // 11点前爬取昨天和今天
                const yesterday = new Date(now);
                yesterday.setDate(now.getDate() - 1);
                datesToScrape.push(yesterday);
                datesToScrape.push(now);
                console.log('当前时间在上午11点之前，URL将使用昨天和今天的日期。');
            } else { // 11点后爬取今天和明天
                const tomorrow = new Date(now);
                tomorrow.setDate(now.getDate() + 1);
                datesToScrape.push(now);
                datesToScrape.push(tomorrow);
                console.log('当前时间在上午11点或之后，URL将使用今天和明天的日期。');
            }

            let allFilteredMatches = [];

            for (const dateToUse of datesToScrape) {
                const year = dateToUse.getFullYear();
                const month = String(dateToUse.getMonth() + 1).padStart(2, '0');
                const day = String(dateToUse.getDate()).padStart(2, '0');
                const dateString = `${year}${month}${day}`;
                const targetUrl = `https://bf.titan007.com/football/Next_${dateString}.htm`;
                
                console.log(`正在抓取日期：${dateString}，URL: ${targetUrl}`);
                
                // 为每个日期创建一个新的页面，或者重用 mainPage
                // 如果是重用 mainPage，要确保每次导航前状态是干净的
                await gotoWithRetry(mainPage, targetUrl, { waitUntil: 'domcontentloaded' });
        
                await mainPage.waitForSelector('xpath=//*[@id="table_live"]', { state: 'visible', timeout: 30000 });
                await mainPage.locator('xpath=//div[@id="showload"]').waitFor({ state: 'hidden', timeout: 30000 });
        
                const matchRows = await mainPage.locator('xpath=//*[@id="table_live"]/tbody/tr[@id]').all();
                console.log(`页面初步找到 ${matchRows.length} 场比赛，开始进行筛选...`);
        
                for (const row of matchRows) {
                    const rowClass = await row.getAttribute('class');
                    if (rowClass && (rowClass.includes('td_list_topBg') || rowClass.includes('List_bj') || rowClass.includes('List_bj_bg'))) continue;
        
                    const [handicapText, goalsText, fullMatchTimeText, leagueName, homeTeam, awayTeam] = await Promise.all([
                        row.locator('xpath=./td[8]').textContent(),
                        row.locator('xpath=./td[9]').textContent(),
                        row.locator('xpath=./td[2]').textContent(), // 将包含 "9-9 15:00"
                        row.locator('xpath=./td[1]').textContent(),
                        row.locator('xpath=./td[4]').textContent(),
                        row.locator('xpath=./td[6]').textContent(),
                    ]);

                    if (!handicapText.trim() || !goalsText.trim()) continue;
                    
                    // ==================== 核心修改: 时间解析与过滤 ====================
                    const dateAndTimeMatch = fullMatchTimeText.trim().match(/(\d{1,2})-(\d{1,2})\s+(\d{2}:\d{2})/);
                    if (!dateAndTimeMatch) {
                        continue; // 如果时间格式不匹配，直接跳过
                    }

                    const [, parsedMonth, parsedDay, parsedTime] = dateAndTimeMatch;
                    const [hours, minutes] = parsedTime.split(':').map(Number);
                    const currentYear = dateToUse.getFullYear(); // 使用当前遍历的日期的年份
                    // 注意: JavaScript 的月份是 0-indexed (0=一月, 1=二月, etc.)
                    const matchStartTime = new Date(currentYear, parseInt(parsedMonth) - 1, parseInt(parsedDay), hours, minutes);

                    // 应用过滤器: 如果当前时间 > (比赛开始时间 + 2小时)，则跳过
                    const currentTime = new Date();
                    const cutoffTime = new Date(matchStartTime.getTime() + 2 * 60 * 60 * 1000); 

                    if (currentTime > cutoffTime) {
                        console.log(`  -> [FILTER] Skipping match: ${homeTeam.trim()} vs ${awayTeam.trim()} (starts at ${matchStartTime.toLocaleString()}). It is past the 2-hour cutoff.`);
                        continue; // 跳过这场比赛
                    }
                    // ====================================================================
                    
                    const asiaLinkEl = row.locator('xpath=./td[10]/a[contains(text(), "亚")]');
                    if (await asiaLinkEl.count() === 0) continue;
                    
                    const onclickAttr = await asiaLinkEl.getAttribute('onclick');
                    const idMatch = onclickAttr ? onclickAttr.match(/\d+/) : null;
                    if (!idMatch || !idMatch[0]) continue;
                    
                    allFilteredMatches.push({
                        matchIdOnSite: idMatch[0],
                        matchStartTime: matchStartTime, // 直接传递完整的 Date 对象
                        leagueName: leagueName.trim(),
                        homeTeam: homeTeam.trim(),
                        awayTeam: awayTeam.trim(),
                    });
                }
            }
            // 修改结束
            
            console.log(`筛选完毕，共 ${allFilteredMatches.length} 场比赛需要获取详情。`);

            if (allFilteredMatches.length === 0) {
                 sendStatusToFrontend(`筛选完成，没有找到符合条件的比赛。`, '#f39c12');
                 scrapedMatchData = [];
                 lastUpdateTime = new Date();
                 if (mainWindow) { mainWindow.webContents.send('matches-data-update', { last_update: lastUpdateTime.toISOString(), data: scrapedMatchData }); }
            } else {
                sendStatusToFrontend(`已筛选出 ${allFilteredMatches.length} 场比赛，正在高速获取详情...`, '#27ae60');

                // 使用 Set 来确保 matchIdOnSite 的唯一性，防止不同日期爬取到重复比赛
                const uniqueMatches = new Map();
                for (const match of allFilteredMatches) {
                    uniqueMatches.set(match.matchIdOnSite, match);
                }
                const finalMatchesToProcess = Array.from(uniqueMatches.values());

                const matchTasks = finalMatchesToProcess.map((matchInfo) => {
                    return limit(async () => {
                        const workerPage = pagePool.pop();
                        try {
                            return await processMatchOdds(matchInfo, workerPage, gotoWithRetry);
                        } finally {
                            pagePool.push(workerPage);
                        }
                    });
                });
                
                const results = await Promise.all(matchTasks);
                const successfulResults = results.filter(r => r && !r.error);
                scrapedMatchData = successfulResults;
                lastUpdateTime = new Date();
                if (mainWindow) { mainWindow.webContents.send('matches-data-update', { last_update: lastUpdateTime.toISOString(), data: scrapedMatchData }); }
            }

        } catch (error) {
            console.error('在整体抓取过程中发生错误:', error);
            sendStatusToFrontend(`数据更新失败: ${error.message.split('\n')[0]}`, '#e74c3c');
        } finally {
            if (mainPage && !mainPage.isClosed()) await mainPage.close();
            for (const page of pagePool) {
                if(page && !page.isClosed()) await page.close();
            }

            isScraping = false;
            const endTime = new Date();
            const duration = (endTime - startTime) / 1000;
            console.log(`--- 本轮抓取流程在 ${duration.toFixed(2)} 秒内完成。 ---`);
            const timeString = new Date().toTimeString().split(' ')[0];
            sendStatusToFrontend(`最后更新于: ${timeString}`, 'var(--text-secondary-color)');
        }
    }
    
// 修改 processMatchOdds 函数以接收完整的 Date 对象
async function processMatchOdds(matchInfo, workerPage, goto) { 
    try {
        // 直接使用传递过来的完整 Date 对象，不再需要繁琐的重组
        const matchDate = matchInfo.matchStartTime;

        const allOddsDetails = [];

        // 1. 抓取单盘数据
        const detailUrl = `https://vip.titan007.com/changeDetail/handicap.aspx?id=${matchInfo.matchIdOnSite}&companyID=3&l=0`;
        await goto(workerPage, detailUrl, { waitUntil: 'domcontentloaded' });
        await workerPage.waitForSelector('#odds2 > table', { state: 'visible' });
        const tableRowsData = await workerPage.$$eval('#odds2 > table > tbody > tr', rows => 
            rows.slice(1).map(row => { 
                const tds = Array.from(row.querySelectorAll('td')); 
                return { 
                    time: tds[0]?.textContent.trim(), score: tds[1]?.textContent.trim(), 
                    home_odds: tds[2]?.textContent.trim(), handicap: tds[3]?.textContent.trim(), 
                    away_odds: tds[4]?.textContent.trim(), change_time: tds[5]?.textContent.trim(), 
                    status: tds[6]?.textContent.trim() 
                }; 
            })
        );
        allOddsDetails.push({ company_name: "Crown", odds_type: "亚", sub_type: "单盘", odds_history: tableRowsData });
        
        // 2. 直接、乐观地尝试抓取多盘数据
        let multiHandicapDataFound = false;
        for (let n = 2; n <= 4; n++) {
            const multiDetailUrl = `https://vip.titan007.com/changeDetail/multiHandicap.aspx?id=${matchInfo.matchIdOnSite}&companyID=3&n=${n}&l=0`;
            await goto(workerPage, multiDetailUrl, { waitUntil: 'domcontentloaded' });

            if (workerPage.url().includes('handicap.aspx')) {
                break;
            }
            
            const multiTableRowsData = await workerPage.$$eval('#odds2 > table > tbody > tr', rows => 
                rows.slice(1).map(row => { 
                    const tds = Array.from(row.querySelectorAll('td')); 
                    return { 
                        time: '', score: '', 
                        home_odds: tds[0]?.textContent.trim(), handicap: tds[1]?.textContent.trim(), 
                        away_odds: tds[2]?.textContent.trim(), change_time: tds[3]?.textContent.trim(), 
                        status: tds[4]?.textContent.trim() 
                    }; 
                })
            ).catch(() => []); 

            if (multiTableRowsData.length > 0) {
                allOddsDetails.push({ 
                    company_name: "Crown", 
                    odds_type: "亚", 
                    sub_type: `多盘 (n=${n})`, 
                    odds_history: multiTableRowsData 
                });
                multiHandicapDataFound = true;
            } else {
                break; 
            }
        }
        
        if (multiHandicapDataFound) {
            console.log(`  -> [MULTI-ODDS SUCCESS] Successfully scraped multi-handicap odds for Match ID: ${matchInfo.matchIdOnSite} (${matchInfo.homeTeam} vs ${matchInfo.awayTeam})`);
        }
        
        return { 
            match_id_on_site: matchInfo.matchIdOnSite, 
            league_name: matchInfo.leagueName, 
            match_time: matchDate.toISOString(), // 使用精确的比赛时间
            home_team: matchInfo.homeTeam, 
            away_team: matchInfo.awayTeam, 
            all_odds_details: allOddsDetails 
        };
   } catch (matchError) {
        console.error(`  -> [ERROR] 处理比赛ID ${matchInfo.matchIdOnSite} 时失败: ${matchError.message.split('\n')[0]}`);
        return { match_id_on_site: matchInfo.matchIdOnSite, error: true };
   }
}

    function createWindow() {
        mainWindow = new BrowserWindow({
            width: 1600,
            height: 900,
            webPreferences: {
                preload: path.join(__dirname, 'preload.js')
            }
        });
        mainWindow.loadFile('index.html');
        // mainWindow.webContents.openDevTools();
    }

    app.whenReady().then(async () => {
        createWindow();
        await initializeSharedBrowser(); 
        if (browserInstance) {
            scrapeAllMatches();
            setInterval(scrapeAllMatches, UPDATE_INTERVAL_MS);
        }
    });

    app.on('window-all-closed', async () => {
        if (browserInstance) await browserInstance.close();
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
}

try {
    startApp();
} catch (e) {
    dialog.showErrorBox('致命的启动前错误', `${e.message}\n${e.stack}`);
    app.quit();
}


/* ========== 收藏比赛独立爬虫 ========== */
/* ========== 收藏比赛独立爬虫 ========== */
const { Worker } = require('worker_threads');
let favoriteWorker = null;
const favoriteMatchIds = new Set();
// 确保 scrapedMatchData 和 processedData 在 main.js 的顶层作用域可访问
// 或者通过 closure 传递给 startApp 函数内部，这里假设它们在 startApp 内部定义且可访问
// ... (startApp函数定义开始) ...
// let scrapedMatchData = [];
// let processedData   = [];
// let mainWindow;
// ... (startApp函数定义结束) ...


/* 工具：拿窗口 */
function getMainWindow() {
  // 确保这个函数在 main.js 的顶部或者在 startApp 作用域内可以访问到 mainWindow
  // 如果 mainWindow 是 startApp 作用域内的局部变量，这个函数需要改造
  // 或者直接在 startApp 函数内部调用 mainWindow.webContents.send
  return BrowserWindow.getAllWindows()?.[0];
}

// 你的 applyPatchToScrapedData 是注释掉的，暂时不考虑

function startFavoriteWorker() {
  if (favoriteWorker) {
    console.log('[Main] FavoriteWorker 已经在运行。');
    return;
  }

  try {
    let playwrightCorePath;
    let pLimitPath;

    if (app.isPackaged) {
      // 打包环境
      playwrightCorePath = path.join(
        process.resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        'playwright-core'
      );
      pLimitPath = path.join(
        process.resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        'p-limit',
        'index.js'
      );
    } else {
      // 开发环境
      playwrightCorePath = path.dirname(require.resolve('playwright-core'));
      pLimitPath = require.resolve('p-limit');
    }

    // Worker 路径（确保 favoriteWorker.js 被 asarUnpack 解包）
    // 注意：这里的路径需要在 main.js 实际运行环境中正确指向 favoriteWorker.js
    const workerPath = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'favoriteWorker.js')
      : path.join(__dirname, 'favoriteWorker.js');

    favoriteWorker = new Worker(workerPath, {
      workerData: {
        ids: [...favoriteMatchIds],
        playwrightCorePath,
        pLimitPath
      }
    });

    console.log('[Main] FavoriteWorker 启动成功（文件模式）');

    // ★★★ 核心修正：监听 Worker 的消息 ★★★
    favoriteWorker.on('message', (message) => {
    console.log('[Main] 收到 FavoriteWorker 数据:', message);
    const currentMainWindow = getMainWindow();
    if (currentMainWindow && currentMainWindow.webContents && message && Array.isArray(message)) {
        console.log('[Main] 正在发送收藏数据到渲染进程 (通过 favorite-matches-update)...'); // 添加日志以确认
        currentMainWindow.webContents.send('favorite-matches-update', message); // ★★★ 修正这里：统一事件名 
    } else if (message && message.error) {
            console.error('[Main] FavoriteWorker 报告错误:', message.stack);
            if (currentMainWindow && currentMainWindow.webContents) {
                currentMainWindow.webContents.send('scraping-status-update', { message: `收藏数据更新失败: ${message.stack.split('\n')[0]}`, color: '#e74c3c' });
            }
        }
    });

    favoriteWorker.on('error', (err) => {
        console.error('[Main] FavoriteWorker 发生错误:', err);
        const currentMainWindow = getMainWindow();
        if (currentMainWindow && currentMainWindow.webContents) {
            currentMainWindow.webContents.send('scraping-status-update', { message: `收藏 Worker 错误: ${err.message}`, color: '#e74c3c' });
        }
        favoriteWorker = null; // 确保在错误时清除 Worker 引用以便可以重启
    });

    favoriteWorker.on('exit', (code) => {
        console.warn(`[Main] FavoriteWorker 已退出，退出码: ${code}`);
        const currentMainWindow = getMainWindow();
        if (code !== 0) { // 非正常退出
            if (currentMainWindow && currentMainWindow.webContents) {
                currentMainWindow.webContents.send('scraping-status-update', { message: `收藏 Worker 异常退出 (${code})，正在尝试重启...`, color: '#e74c3c' });
            }
            // 只有当有收藏ID时才尝试重启
            if (favoriteMatchIds.size > 0) {
                console.log('[Main] 收藏 Worker 异常退出，尝试在5秒后重启...');
                setTimeout(startFavoriteWorker, 5000); // 5秒后尝试重启
            }
        } else {
             // 正常退出，如果是因为没有收藏ID而退出，则不尝试重启
             if (currentMainWindow && currentMainWindow.webContents) {
                currentMainWindow.webContents.send('scraping-status-update', { message: '收藏 Worker 已停止。', color: 'var(--text-secondary-color)' });
            }
        }
        favoriteWorker = null; // 确保在退出时清除 Worker 引用
    });

  } catch (err) {
    console.error('[Main] 启动 FavoriteWorker 失败:', err);
    const currentMainWindow = getMainWindow();
    if (currentMainWindow && currentMainWindow.webContents) {
      currentMainWindow.webContents.send('scraping-status-update', { message: `启动收藏 Worker 失败: ${err.message}`, color: '#e74c3c' });
    }
  }
}

// ipcMain.on('update-favorites', ...) 这个函数是触发 Worker 启动或更新 ID 的关键
ipcMain.on('update-favorites', (_, ids) => {
  favoriteMatchIds.clear();
  ids.forEach(id => favoriteMatchIds.add(id));
  if (favoriteWorker) {
    // Worker 存在，更新 IDs
    favoriteWorker.postMessage({ type: 'setIds', ids: [...favoriteMatchIds] });
  } else if (favoriteMatchIds.size) {
    // Worker 不存在且有收藏ID，启动 Worker
    startFavoriteWorker();
  } else {
      // Worker 不存在且没有收藏ID，确保 Worker 被停止或不启动
      if (favoriteWorker) {
          favoriteWorker.terminate(); // 停止 Worker
          favoriteWorker = null;
      }
      console.log('[Main] 无收藏比赛，FavoriteWorker 未启动或已停止。');
  }
});

