import { chromium } from 'playwright';
import * as fs from 'fs';

// ============ 配置 ============

const CONFIG = {
  teamUrl: 'https://nova.yuque.com/wg5tth',
  stateFile: '/root/.openclaw/workspace/config/yuque-state.json',
  promptFile: '/root/.openclaw/workspace/config/comment-prompt.txt',
  pauseFile: '/root/.openclaw/workspace/config/yuque-paused.flag', // 暂停标记
  cookies: [
    { name: '_yuque_session', value: 'YOUR_COOKIE_HERE', domain: '.yuque.com', path: '/' },
    { name: 'lang', value: 'zh-cn', domain: '.yuque.com', path: '/' },
    { name: 'yuque_ctoken', value: 'YOUR_CTOKEN_HERE', domain: '.yuque.com', path: '/' },
    { name: 'current_theme', value: 'default', domain: '.yuque.com', path: '/' },
  ],
  llm: {
    apiUrl: 'https://api.deepseek.com/chat/completions',
    apiKey: process.env.LLM_API_KEY || '',
    model: 'deepseek-chat',
  },
  dailyLimit: 50,
  minContentLength: 50,
  maxDocsPerRun: 5,
};

// ============ 工具函数 ============

// 随机延迟 1-3 秒
function randomDelay(): Promise<void> {
  const ms = 1000 + Math.random() * 2000;
  return new Promise(r => setTimeout(r, ms));
}

// 随机延迟 500-1500 毫秒（短延迟）
function shortDelay(): Promise<void> {
  const ms = 500 + Math.random() * 1000;
  return new Promise(r => setTimeout(r, ms));
}

// 写入日志
function log(message: string) {
  const timestamp = new Date().toLocaleString('zh-CN');
  console.log(`[${timestamp}] ${message}`);
}

// 检查暂停标记
function isPaused(): boolean {
  return fs.existsSync(CONFIG.pauseFile);
}

// 设置暂停
function setPaused(reason: string) {
  fs.writeFileSync(CONFIG.pauseFile, `${new Date().toISOString()}: ${reason}`);
  log(`⚠️ 已暂停: ${reason}`);
}

// 清除暂停
function clearPaused() {
  if (fs.existsSync(CONFIG.pauseFile)) {
    fs.unlinkSync(CONFIG.pauseFile);
    log('✅ 已恢复运行');
  }
}

// ============ 状态管理 ============

interface State {
  processedDocs: Record<string, { time: string; title: string }>;
  lastCheck: string;
  dailyCount: number;
  dailyDate: string;
  errorCount: number; // 连续错误次数
}

function loadState(): State {
  try {
    if (fs.existsSync(CONFIG.stateFile)) {
      const data = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
      const today = new Date().toISOString().split('T')[0];
      if (data.dailyDate !== today) {
        data.dailyCount = 0;
        data.dailyDate = today;
        data.errorCount = 0; // 新的一天重置错误计数
      }
      return data;
    }
  } catch (e) {}
  return { processedDocs: {}, lastCheck: '', dailyCount: 0, dailyDate: new Date().toISOString().split('T')[0], errorCount: 0 };
}

function saveState(state: State) {
  fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
}

// ============ LLM ============

async function generateComment(content: string): Promise<{ success: boolean; comment: string }> {
  const prompt = fs.readFileSync(CONFIG.promptFile, 'utf-8').trim();
  try {
    const res = await fetch(CONFIG.llm.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${CONFIG.llm.apiKey}` },
      body: JSON.stringify({
        model: CONFIG.llm.model,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: `文档内容:\n\n${content.substring(0, 3000)}` },
        ],
        max_tokens: 200,
        temperature: 0.7,
      }),
    });
    
    if (res.status === 429) {
      log('❌ LLM API 频率限制');
      return { success: false, comment: '' };
    }
    
    const data = await res.json() as any;
    const comment = data.choices?.[0]?.message?.content || '';
    return { success: !!comment, comment };
  } catch (e) {
    log(`❌ LLM 错误: ${(e as Error).message}`);
    return { success: false, comment: '' };
  }
}

// ============ 主逻辑 ============

async function main() {
  const startTime = Date.now();
  log('🤖 语雀自动评论系统启动\n');

  // 检查暂停状态
  if (isPaused()) {
    const reason = fs.readFileSync(CONFIG.pauseFile, 'utf-8');
    log(`⏸️ 系统已暂停: ${reason}`);
    return;
  }

  const state = loadState();

  // 检查每日上限
  if (state.dailyCount >= CONFIG.dailyLimit) {
    log(`⚠️ 今日已达上限 (${CONFIG.dailyLimit})`);
    return;
  }

  // 连续错误检查
  if (state.errorCount >= 3) {
    setPaused('连续 3 次错误');
    return;
  }

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await context.addCookies(CONFIG.cookies);

  let processedCount = 0;
  let loginValid = true;

  try {
    // 1. Cookie 健康检查 - 访问团队首页验证登录
    log('🔍 验证登录状态...');
    await page.goto(CONFIG.teamUrl, { waitUntil: 'networkidle', timeout: 30000 });
    
    // 检查是否被重定向到登录页
    const currentUrl = page.url();
    if (currentUrl.includes('login') || currentUrl.includes('signup')) {
      loginValid = false;
      log('❌ Cookie 已过期，需要重新登录');
      setPaused('Cookie 已过期，请更新 Cookie');
      state.errorCount++;
      saveState(state);
      return;
    }
    
    log('✅ 登录状态正常');
    await shortDelay();

    // 2. 获取最新文档
    log('📚 获取最新文档...');
    await randomDelay();

    const latestDocs = await page.evaluate(() => {
      const docs: { url: string; title: string }[] = [];
      document.querySelectorAll('a[href*="/wg5tth/"]').forEach((link: any) => {
        const href = link.href;
        const text = (link.textContent || '').trim();
        if (href.match(/\/wg5tth\/[a-z0-9]+\/[a-z0-9]+$/)) {
          const title = text.split('\n')[0].substring(0, 50);
          docs.push({ url: href, title });
        }
      });
      const seen = new Set();
      return docs.filter(d => {
        if (seen.has(d.url)) return false;
        seen.add(d.url);
        return true;
      });
    });

    log(`✅ 发现 ${latestDocs.length} 篇文档\n`);

    // 3. 筛选新文档
    const newDocs = latestDocs.filter(d => {
      const docId = d.url.split('/').pop() || d.url;
      return !state.processedDocs[docId];
    }).slice(0, CONFIG.maxDocsPerRun);

    log(`🆕 发现 ${newDocs.length} 篇新文档\n`);

    if (newDocs.length === 0) {
      log('暂无新文档');
      state.errorCount = 0; // 正常运行，重置错误计数
      saveState(state);
      return;
    }

    // 4. 处理新文档
    for (const doc of newDocs) {
      const docId = doc.url.split('/').pop() || doc.url;
      
      log(`📝 ${doc.title}`);
      log(`   ${doc.url}`);

      try {
        await page.goto(doc.url, { waitUntil: 'networkidle', timeout: 20000 });
        await randomDelay();

        // 检查是否被重定向（权限问题/文档已删除）
        if (page.url().includes('login')) {
          log('   ⚠️ 无法访问此文档\n');
          state.processedDocs[docId] = { time: new Date().toISOString(), title: doc.title };
          saveState(state);
          continue;
        }

        const content = await page.evaluate(() => {
          for (const sel of ['.ne-viewer', '.lake-content', 'article']) {
            const el = document.querySelector(sel);
            if (el) return el.textContent?.trim() || '';
          }
          return document.body.textContent?.trim() || '';
        });

        if (content.length < CONFIG.minContentLength) {
          log(`   ⏭️ 内容太短 (${content.length}字)\n`);
          state.processedDocs[docId] = { time: new Date().toISOString(), title: doc.title };
          saveState(state);
          continue;
        }

        // 调用 LLM 生成评论
        const { success: llmSuccess, comment } = await generateComment(content);
        if (!llmSuccess || !comment) {
          log('   ❌ 评论生成失败\n');
          state.processedDocs[docId] = { time: new Date().toISOString(), title: doc.title };
          saveState(state);
          continue;
        }

        log(`   💬 ${comment.substring(0, 60)}...`);

        // 发布评论
        await page.evaluate(() => {
          const c = document.querySelector('.ne-comment') || document.querySelector('[class*="comment"]');
          c?.scrollIntoView({ block: 'center' });
        });
        await shortDelay();

        const input = await page.$('div[contenteditable="true"]');
        if (input) {
          await input.click();
          await shortDelay();
          await input.fill(comment);
          await shortDelay();
          
          const btn = await page.$('button:has-text("回复")');
          if (btn) {
            await btn.click();
            await randomDelay();
            log('   ✅ 已发布\n');
            state.dailyCount++;
            processedCount++;
            state.errorCount = 0; // 成功，重置错误计数
          } else {
            log('   ⚠️ 找不到回复按钮\n');
          }
        } else {
          log('   ⚠️ 找不到评论输入框\n');
        }

        state.processedDocs[docId] = { time: new Date().toISOString(), title: doc.title };
        saveState(state);

        // 每处理完一篇，休息一下
        await randomDelay();

      } catch (e) {
        const errMsg = (e as Error).message;
        log(`   ❌ ${errMsg}\n`);
        
        // 检查是否是关键错误
        if (errMsg.includes('net::ERR') || errMsg.includes('Timeout')) {
          state.errorCount++;
          saveState(state);
          
          if (state.errorCount >= 3) {
            setPaused(`网络错误: ${errMsg}`);
            break;
          }
        }
        
        state.processedDocs[docId] = { time: new Date().toISOString(), title: doc.title };
        saveState(state);
      }
    }

  } catch (e) {
    const errMsg = (e as Error).message;
    log(`❌ 运行错误: ${errMsg}`);
    state.errorCount++;
    saveState(state);
    
    if (state.errorCount >= 3) {
      setPaused(`运行错误: ${errMsg}`);
    }
  } finally {
    await browser.close();
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    log(`\n✅ 完成 | 本次: ${processedCount} 篇 | 今日: ${state.dailyCount}/${CONFIG.dailyLimit} | 耗时: ${elapsed}s`);
    
    if (state.errorCount > 0) {
      log(`⚠️ 连续错误: ${state.errorCount}/3`);
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });