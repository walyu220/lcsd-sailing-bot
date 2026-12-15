const fs = require('fs');
const path = require('path');
const axios = require('axios');
require('dotenv').config();

const STATE_FILE = path.join(__dirname, 'notified_state.json');
const NOTIFY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天過期，與原本 Redis 相同
const HEARTBEAT_INTERVAL_DAYS = 25; // 每 25 天更新一次心跳，防止 GitHub Actions 60 天無活動自動停用
const MAX_MESSAGE_LEN = 800;
const MAX_CHUNKS_PER_RUN = 3;
const showIncomingDateWithQuota = true;

function getHongKongDateString(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Hong_Kong',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);
}

function daysBetween(dateStrA, dateStrB) {
    if (!dateStrA || !dateStrB) return Infinity;
    const msA = Date.parse(`${dateStrA}T00:00:00Z`);
    const msB = Date.parse(`${dateStrB}T00:00:00Z`);
    if (Number.isNaN(msA) || Number.isNaN(msB)) return Infinity;
    return Math.floor((msB - msA) / (24 * 60 * 60 * 1000));
}

function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            return {
                notified: parsed && typeof parsed.notified === 'object' && parsed.notified !== null ? parsed.notified : {},
                lastHeartbeat: typeof parsed?.lastHeartbeat === 'string' ? parsed.lastHeartbeat : null,
            };
        }
    } catch (err) {
        console.warn('⚠️ 讀取 notified_state.json 失敗，將重新初始化:', err.message);
    }
    return { notified: {}, lastHeartbeat: null };
}

function saveState(state) {
    const sortedNotified = {};
    for (const key of Object.keys(state.notified).sort()) {
        sortedNotified[key] = state.notified[key];
    }
    const payload = {
        notified: sortedNotified,
        lastHeartbeat: state.lastHeartbeat,
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function checkLcsdOpenData() {
    const now = Date.now();
    const todayHK = getHongKongDateString();
    console.log(`[${new Date().toISOString()}] (HKT: ${todayHK}) 開始檢查風帆名額...`);
    const apiUrl = 'https://data.smartplay.lcsd.gov.hk/rest/cms/api/v1/publ/contents/open-data/activity-prog/file';

    const state = loadState();
    let stateChanged = false;

    // 清理已過期的通知紀錄
    for (const [code, expiresAt] of Object.entries(state.notified)) {
        if (typeof expiresAt !== 'number' || expiresAt <= now) {
            delete state.notified[code];
            stateChanged = true;
        }
    }

    const response = await axios.get(apiUrl, { timeout: 30000 });
    const allActivities = response.data;

    if (!Array.isArray(allActivities)) {
        throw new Error('LCSD API 回傳格式非陣列');
    }

    // 1. 篩選風帆及日期邏輯（採用香港日期 YYYY-MM-DD 比對）
    const matchedActivities = allActivities.filter(act => {
        if (act.TC_ACT_TYPE_NAME !== '風帆') return false;

        const ballotEndDateText = act.BALLOT_END_DATE || '';
        const ballotEndDateMatch = ballotEndDateText.match(/(\d{4}-\d{2}-\d{2})/);
        const ballotEndDateStr = ballotEndDateMatch ? ballotEndDateMatch[1] : null;

        const isIncomingDate = ballotEndDateStr ? ballotEndDateStr < todayHK : false;
        const remainingQuota = act.quotaRemaining !== undefined ? act.quotaRemaining : act.PLACES_LEFT;
        const hasRemainingPlaces = Number(remainingQuota) > 0;

        return !showIncomingDateWithQuota || (isIncomingDate && hasRemainingPlaces);
    });

    console.log(`符合條件的風帆班共 ${matchedActivities.length} 個`);

    const newItems = [];
    const currentMatchedCodes = new Set();

    // 2. 核心比對邏輯：檢查哪些班未通知過
    for (const act of matchedActivities) {
        const code = act.ACTIVITY_NO;
        currentMatchedCodes.add(code);

        if (!state.notified[code]) {
            const remainingQuota = act.quotaRemaining !== undefined ? act.quotaRemaining : act.PLACES_LEFT;
            newItems.push({
                code,
                text: `⛵ *${act.TC_PGM_NAME}*\n🆔 Code: ${code}\n📍 地點: ${act.TC_VENUE}\n📊 剩餘名額: ${remainingQuota} 個\n📅 抽籤截止: ${act.BALLOT_END_DATE || '無'}\n---`,
            });
        }
    }

    // 3. 分批發送整合後的 WhatsApp，發送成功才標記已通知
    if (newItems.length > 0) {
        console.log(`發現 ${newItems.length} 個新餘額，準備發送 WhatsApp...`);
        const messageHeader = `🌟 【康文署風帆班】發現新餘額！\n\n`;
        const messageFooter = `\n🔗 快速報名: https://www.smartplay.lcsd.gov.hk/`;

        const chunks = [];
        let currentBody = '';
        let currentCodes = [];

        for (const item of newItems) {
            const candidate = messageHeader + currentBody + item.text + '\n' + messageFooter;
            if (currentBody && candidate.length > MAX_MESSAGE_LEN) {
                chunks.push({ body: currentBody, codes: currentCodes });
                currentBody = item.text + '\n';
                currentCodes = [item.code];
            } else {
                currentBody += item.text + '\n';
                currentCodes.push(item.code);
            }
        }
        if (currentBody) {
            chunks.push({ body: currentBody, codes: currentCodes });
        }

        const chunksToSend = chunks.slice(0, MAX_CHUNKS_PER_RUN);
        const omittedCount = chunks.slice(MAX_CHUNKS_PER_RUN).reduce((sum, c) => sum + c.codes.length, 0);

        for (let i = 0; i < chunksToSend.length; i++) {
            const chunk = chunksToSend[i];
            const extraNote = (i === chunksToSend.length - 1 && omittedCount > 0)
                ? `\n(另外仲有 ${omittedCount} 個班未顯示，請直接上 SmartPLAY 查看)\n`
                : '';
            const finalMessage = messageHeader + chunk.body + extraNote + messageFooter;
            const ok = await sendWhatsApp(finalMessage);
            if (ok) {
                for (const code of chunk.codes) {
                    state.notified[code] = now + NOTIFY_TTL_MS;
                }
                if (i === chunksToSend.length - 1 && omittedCount > 0) {
                    for (const skippedChunk of chunks.slice(MAX_CHUNKS_PER_RUN)) {
                        for (const code of skippedChunk.codes) {
                            state.notified[code] = now + NOTIFY_TTL_MS;
                        }
                    }
                }
                stateChanged = true;
            }
            if (i < chunksToSend.length - 1) {
                await sleep(3000);
            }
        }
    } else {
        console.log('沒有新的放位班別。');
    }

    // 4. 清理狀態：如果之前有位的活動現在沒位了，從紀錄刪除，下次再放位時可以再通知
    for (const code of Object.keys(state.notified)) {
        if (!currentMatchedCodes.has(code)) {
            delete state.notified[code];
            stateChanged = true;
        }
    }

    // 5. 心跳檢查：每 25 天更新一次 lastHeartbeat，確保 Repo 保持活躍唔會被 GitHub 自動停用
    if (!state.lastHeartbeat || daysBetween(state.lastHeartbeat, todayHK) >= HEARTBEAT_INTERVAL_DAYS) {
        state.lastHeartbeat = todayHK;
        stateChanged = true;
        console.log(`💓 更新心跳日期為 ${todayHK}`);
    }

    if (stateChanged || !fs.existsSync(STATE_FILE)) {
        saveState(state);
        console.log('💾 已更新 notified_state.json');
    }
}

async function sendWhatsApp(text) {
    const phone = process.env.PHONE_NUMBER;
    const apiKey = process.env.CALLMEBOT_API_KEY;
    if (!phone || !apiKey) {
        throw new Error('缺少 PHONE_NUMBER 或 CALLMEBOT_API_KEY 環境變數');
    }
    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apiKey)}`;

    try {
        const res = await axios.get(url, { timeout: 20000 });
        const body = String(res.data || '');
        if (res.status === 200 && body.includes('Message queued')) {
            console.log('🚀 狀態變更！WhatsApp 提示已發送！');
            return true;
        }
        console.error(`❌ CallMeBot 回傳異常 (HTTP ${res.status}):`, body.slice(0, 300));
        return false;
    } catch (error) {
        console.error('❌ CallMeBot 傳送失敗:', error.message);
        return false;
    }
}

checkLcsdOpenData().catch(error => {
    console.error('❌ 執行失敗:', error.message);
    process.exit(1);
});