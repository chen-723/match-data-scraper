// main.js - V7.3 高效时间过滤版 + 收藏数据合并
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');   // ★ 必须引入 Worker
/* 必须最先执行 设置playwright路径*/
if (app.isPackaged) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(
    process.resourcesPath,
    'playwright-browsers'
  );
  console.log('[TOP] 提前设置 PLAYWRIGHT_BROWSERS_PATH:', process.env.PLAYWRIGHT_BROWSERS_PATH);
}
const { chromium } = require('playwright-core');

async function startApp() {
    const { default: pLimit } = await import('p-limit');
    const UPDATE_INTERVAL_MS = 25 * 60 * 1000;

    // ====== 共享数据 ======
    let scrapedMatchData = [];
    let processedData = [];
    let isScraping = false;
    let lastUpdateTime = null;
    let browserInstance = null;
    let browserContext = null;
    let mainWindow;

    // ====== 工具函数 ======
    function mergeOdds(baseOdds = [], newOdds = []) {
        const map = new Map();
        baseOdds.forEach(o => map.set(`${o.company_name}-${o.sub_type}`, o));
        newOdds.forEach(o => map.set(`${o.company_name}-${o.sub_type}`, o));
        return Array.from(map.values());
    }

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
                userAgent:
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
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
                console.warn(`  -> [RETRY] 导航失败 ${url} (第 ${i + 1} 次): ${error.message.split('\n')[0]}`);
                if (i === retries - 1) throw error;
                await new Promise(r => setTimeout(r, 2000));
            }
        }
    }

    // ====== 抓取逻辑 scrapeAllMatches （保持你原来的代码） ======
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

    // ====== Electron 窗口 ======
    function createWindow() {
        mainWindow = new BrowserWindow({
            width: 1600,
            height: 900,
            webPreferences: {
                preload: path.join(__dirname, 'preload.js'),
            },
        });
        mainWindow.loadFile('index.html');
    }

    // ====== 收藏比赛独立 Worker ======
    let favoriteWorker = null;
    const favoriteMatchIds = new Set();

    function startFavoriteWorker() {
        if (favoriteWorker) {
            console.log('[Main] FavoriteWorker 已经在运行。');
            return;
        }

        let playwrightCorePath, pLimitPath;
        if (app.isPackaged) {
            playwrightCorePath = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'playwright-core');
            pLimitPath = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'p-limit', 'index.js');
        } else {
            playwrightCorePath = path.dirname(require.resolve('playwright-core'));
            pLimitPath = require.resolve('p-limit');
        }

        const workerPath = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'favoriteWorker.js')
            : path.join(__dirname, 'favoriteWorker.js');

        favoriteWorker = new Worker(workerPath, {
            workerData: { ids: [...favoriteMatchIds], playwrightCorePath, pLimitPath },
        });

        console.log('[Main] FavoriteWorker 启动成功');

        favoriteWorker.on('message', (favData) => {
            if (Array.isArray(favData)) {
                console.log(`[Main] 收到 FavoriteWorker 数据 ${favData.length} 条，合并中...`);
                favData.forEach(fav => {
                    const idx = scrapedMatchData.findIndex(m => m.match_id_on_site === fav.match_id_on_site);
                    if (idx >= 0) {
                        scrapedMatchData[idx].all_odds_details = mergeOdds(
                            scrapedMatchData[idx].all_odds_details,
                            fav.all_odds_details
                        );
                    } else {
                        scrapedMatchData.push(fav);
                    }
                });
                lastUpdateTime = new Date();
                if (mainWindow && mainWindow.webContents) {
                    mainWindow.webContents.send('matches-data-update', {
                        last_update: lastUpdateTime.toISOString(),
                        data: scrapedMatchData,
                    });
                }
            }
        });

        favoriteWorker.on('error', (err) => {
            console.error('[Main] FavoriteWorker 发生错误:', err);
            favoriteWorker = null;
        });

        favoriteWorker.on('exit', (code) => {
            console.warn(`[Main] FavoriteWorker 退出，code=${code}`);
            favoriteWorker = null;
        });
    }

    ipcMain.on('update-favorites', (_, ids) => {
        favoriteMatchIds.clear();
        ids.forEach(id => favoriteMatchIds.add(id));
        if (favoriteWorker) {
            favoriteWorker.postMessage({ type: 'setIds', ids: [...favoriteMatchIds] });
        } else if (favoriteMatchIds.size) {
            startFavoriteWorker();
        } else {
            if (favoriteWorker) {
                favoriteWorker.terminate();
                favoriteWorker = null;
            }
        }
    });

    // ====== 启动 ======
    app.whenReady().then(async () => {
        createWindow();
        await initializeSharedBrowser();
        if (browserInstance) {
            scrapeAllMatches();
            setInterval(scrapeAllMatches, UPDATE_INTERVAL_MS);
        }
        startFavoriteWorker();   // ★ 自动启动收藏 Worker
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
