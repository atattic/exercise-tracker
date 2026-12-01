// 未達標 LINE 提醒：讀取 Firestore 的打卡資料，把本週還沒達標的人發到 LINE 群組。
// 由 GitHub Actions 每週日 12:00（台灣時間）執行，也可以在 Actions 頁面手動執行測試。
//
// 需要的環境變數（放在 GitHub repo 的 Settings → Secrets and variables → Actions）：
//   LINE_CHANNEL_ACCESS_TOKEN  LINE 官方帳號的 Channel access token（Secret）
//   LINE_GROUP_ID              要發送的 LINE 群組 ID，C 開頭（Secret）
//   FIREBASE_PROJECT_ID        Firebase 專案 ID（Variable）
//   FIREBASE_API_KEY           Firebase 網頁 API 金鑰（Secret）
//   SITE_URL                   打卡網站網址，會附在訊息最後（Variable，可省略）
// 測試用：
//   DRY_RUN=1                  只印出訊息，不發送到 LINE
//   DATA_FILE=xxx.json         改讀本機的資料檔（下載備份的 JSON 格式），不連 Firestore
//   TODAY=2026-12-06           指定「今天」的日期（台灣時間）

import { readFile } from 'node:fs/promises';

// ── 規則（與 index.html 一致）──
const NEED = 3;

const env = process.env;
const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

// 台灣時間的「今天」（以 UTC 物件表示日期，避免伺服器時區影響）
function taipeiToday() {
  if (env.TODAY) { const [y, m, d] = env.TODAY.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
  const t = new Date(Date.now() + 8 * 3600 * 1000);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
}

// Firestore REST 回傳的型別格式 → 一般 JS 物件
function fromFs(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs);
  if ('mapValue' in v) return fromFields(v.mapValue.fields || {});
  return null;
}
const fromFields = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, fromFs(v)]));

async function loadData() {
  if (env.DATA_FILE) return JSON.parse(await readFile(env.DATA_FILE, 'utf8'));
  const { FIREBASE_PROJECT_ID: pid, FIREBASE_API_KEY: key } = env;
  if (!pid || !key) throw new Error('缺少 FIREBASE_PROJECT_ID 或 FIREBASE_API_KEY');
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(pid)}/databases/(default)/documents/exercise/shared?key=${encodeURIComponent(key)}`;
  // 若 API 金鑰有限制「只能從網站使用」，帶上網站網址當作來源，才不會被擋
  const res = await fetch(url, env.SITE_URL ? { headers: { Referer: env.SITE_URL } } : {});
  if (!res.ok) throw new Error(`讀取 Firestore 失敗：HTTP ${res.status} ${await res.text()}`);
  return fromFields((await res.json()).fields || {});
}

function buildMessage(data, today) {
  const dow = today.getUTCDay();                       // 0=週日
  const mon = new Date(today); mon.setUTCDate(today.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(mon); d.setUTCDate(mon.getUTCDate() + i); return d; });
  const wk = fmt(mon);
  const members = data.members || [], checkins = data.checkins || {}, leaves = data.leaves || {};

  const behind = [], done = [], onLeave = [];
  for (const m of members) {
    if ((m.joinWk || '0000') > wk) continue;           // 本週還沒加入
    if (leaves[m.id]?.[wk]) { onLeave.push(m.name); continue; }
    const ck = days.filter(d => checkins[m.id]?.[fmt(d)] === 'checked').length;
    if (ck >= NEED) done.push(m.name);
    else behind.push({ name: m.name, ck, need: NEED - ck });
  }
  behind.sort((a, b) => a.need - b.need || a.name.localeCompare(b.name, 'zh-Hant'));

  const lines = [];
  if (!behind.length) {
    if (env.SKIP_WHEN_ALL_DONE === '1') return null;
    lines.push('🎉 本週全員達標！', '💙金庫這週沒有進帳，大家太強了 💪');
  } else {
    lines.push('⏰ 本週還沒達標');
    for (const b of behind) lines.push(`・${b.name} 差 ${b.need} 次（目前 ${b.ck} 次）`);
    lines.push('💙記得要去運動，還要來打卡 💪');
  }
  const foot = [`✅ 已達標 ${done.length} 人`];
  if (onLeave.length) foot.push(`🩹 請假 ${onLeave.length} 人`);
  lines.push(foot.join('・'));
  if (env.SITE_URL) lines.push(`👉 ${env.SITE_URL}`);
  return lines.join('\n');
}

// 預覽模式用：不發訊息，只確認 token 有效、機器人在群組裡（這兩個查詢不會消耗訊息額度）
async function checkLine() {
  const h = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
  const bot = await fetch('https://api.line.me/v2/bot/info', { headers: h });
  if (!bot.ok) throw new Error(`LINE token 無效：HTTP ${bot.status} ${await bot.text()}`);
  console.log(`LINE 機器人：${(await bot.json()).displayName} ✓`);
  const grp = await fetch(`https://api.line.me/v2/bot/group/${encodeURIComponent(env.LINE_GROUP_ID)}/summary`, { headers: h });
  if (!grp.ok) throw new Error(`找不到 LINE 群組（群組 ID 錯誤，或機器人不在群組裡）：HTTP ${grp.status} ${await grp.text()}`);
  console.log(`LINE 群組：${(await grp.json()).groupName} ✓`);
  console.log('LINE 設定正常，取消勾選「只預覽訊息」再執行一次就會真的發送。');
}

async function pushLine(text) {
  const { LINE_CHANNEL_ACCESS_TOKEN: token, LINE_GROUP_ID: to } = env;
  if (!token || !to) throw new Error('缺少 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID');
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages: [{ type: 'text', text: text.slice(0, 5000) }] }),
  });
  if (!res.ok) throw new Error(`LINE 發送失敗：HTTP ${res.status} ${await res.text()}`);
}

const data = await loadData();
const msg = buildMessage(data, taipeiToday());
if (!msg) { console.log('本週全員達標，依設定不發送。'); process.exit(0); }
console.log(msg);
if (env.DRY_RUN === '1') {
  console.log('\n（DRY_RUN：未發送到 LINE）');
  if (env.LINE_CHANNEL_ACCESS_TOKEN && env.LINE_GROUP_ID) await checkLine();
  process.exit(0);
}
await pushLine(msg);
console.log('\n已發送到 LINE 群組 ✓');
