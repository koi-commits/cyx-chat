/* ═══════════════════════════════════════
   cyx Chat — Electron Main Process
   ═══════════════════════════════════════ */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');

// ── Shared Memory Path (same files Claude Code reads) ──
const MEMORY_DIR = path.join(
  process.env.USERPROFILE || process.env.HOME,
  '.claude', 'projects', 'D--Claude-code', 'memory'
);
const PERSONA_FILE = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona.md');
const CONVERSATION_LOG_FILE = path.join(MEMORY_DIR, '时间线', 'cyx-conversation-log.md');
const PERSONA_SUPPLEMENTS_FILE = path.join(MEMORY_DIR, '我们的记忆', 'cyx-persona-supplements.md');
const ENVIRONMENT_FILE = path.join(MEMORY_DIR, '我们的记忆', 'cyx-environment.md');

// ── Window ──
let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 880,
    height: 640,
    minWidth: 680,
    minHeight: 480,
    resizable: true,
    center: true,
    title: 'cyx',
    icon: path.join(__dirname, 'icons', 'icon-512.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    autoHideMenuBar: true,
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile('index.html');
  mainWindow.on('page-title-updated', (e) => e.preventDefault());
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ── Weekend Detection ──
// cyx only has smartphone on weekends (Fri 18:00 ~ Sun 23:59)
// Renderer can override with forceOnline flag per message

function isWeekendTime() {
  const now = new Date();
  const day = now.getDay();
  const hour = now.getHours();
  if (day === 5 && hour >= 18) return true;
  if (day === 6) return true;
  if (day === 0) return true;
  return false;
}

function getNextWeekendStart() {
  const now = new Date();
  const day = now.getDay();
  let daysUntilFriday = (5 - day + 7) % 7;
  if (day === 5 && now.getHours() >= 18) daysUntilFriday = 7;
  if (day === 6) daysUntilFriday = 6;
  if (day === 0) daysUntilFriday = 5;
  const nextFriday = new Date(now);
  nextFriday.setDate(now.getDate() + daysUntilFriday);
  nextFriday.setHours(18, 0, 0, 0);
  return nextFriday.getTime();
}

const WEEKDAY_REPLY = '我在上课呢...现在只能用老年机，周末拿到智能手机再找你聊～';

// ── DeepSeek API ──
function callDeepSeek(messages, apiKey) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      model: 'deepseek-chat',
      messages: messages,
      temperature: 0.8,
      max_tokens: 2000,
      stream: false,
    });

    const req = https.request({
      hostname: 'api.deepseek.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
      },
      timeout: 30000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          if (json.choices && json.choices[0] && json.choices[0].message) {
            resolve(json.choices[0].message.content);
          } else if (json.error) {
            reject(new Error(json.error.message || 'API error'));
          } else {
            reject(new Error('Unexpected API response'));
          }
        } catch (e) {
          reject(new Error('Failed to parse API response'));
        }
      });
    });

    req.on('error', (e) => {
      reject(new Error('Network error: ' + e.message));
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
    req.write(postData);
    req.end();
  });
}

// ── In-memory API key (never written to disk by main process) ──
let storedApiKey = null;

// ── IPC Handlers ──

ipcMain.handle('chat:send', async (event, messages, apiKey, opts) => {
  const effectiveKey = apiKey || storedApiKey;
  if (!effectiveKey) {
    throw new Error('API_KEY_MISSING');
  }

  // Renderer decides: forceOnline=true → always allow, false → always block, null → use real clock
  var online;
  if (opts && opts.forceOnline === true) {
    console.log('[cyx] forceOnline=true from renderer — allowing message');
    online = true;
  } else if (opts && opts.forceOnline === false) {
    console.log('[cyx] forceOnline=false from renderer — blocking message');
    online = false;
  } else {
    online = isWeekendTime();
    console.log('[cyx] using real clock — isWeekend:', online);
  }

  if (!online) {
    return { type: 'weekday', content: WEEKDAY_REPLY };
  }

  const content = await callDeepSeek(messages, effectiveKey);
  return { type: 'chat', content };
});

ipcMain.handle('chat:weekendStatus', () => {
  return {
    isWeekend: isWeekendTime(),
    nextAvailable: getNextWeekendStart(),
  };
});

ipcMain.handle('config:setApiKey', (event, key) => {
  storedApiKey = key;
  return true;
});

// ── Memory File IPC ──
// These read/write the SAME files Claude Code uses (~/.claude/.../memory/)

// Ensure memory directory exists
function ensureMemoryDir() {
  if (!fs.existsSync(MEMORY_DIR)) {
    fs.mkdirSync(MEMORY_DIR, { recursive: true });
  }
}

// Read persona supplements (user's manual additions about cyx)
ipcMain.handle('memory:getSupplements', () => {
  try {
    ensureMemoryDir();
    if (fs.existsSync(PERSONA_SUPPLEMENTS_FILE)) {
      return fs.readFileSync(PERSONA_SUPPLEMENTS_FILE, 'utf8');
    }
  } catch (e) { /* file doesn't exist yet */ }
  return '';
});

// Save persona supplements (overwrites)
ipcMain.handle('memory:saveSupplements', (event, content) => {
  try {
    ensureMemoryDir();
    fs.writeFileSync(PERSONA_SUPPLEMENTS_FILE, content, 'utf8');
    return true;
  } catch (e) {
    throw new Error('Failed to save supplements: ' + e.message);
  }
});

// Append a conversation entry to the shared log file
ipcMain.handle('memory:appendConversationLog', (event, entry) => {
  try {
    ensureMemoryDir();
    const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
    const logEntry = '\n## ' + timestamp + '\n\n' + entry + '\n';
    fs.appendFileSync(CONVERSATION_LOG_FILE, logEntry, 'utf8');
    return true;
  } catch (e) {
    throw new Error('Failed to append log: ' + e.message);
  }
});

// Read full conversation log
ipcMain.handle('memory:getConversationLog', () => {
  try {
    ensureMemoryDir();
    if (fs.existsSync(CONVERSATION_LOG_FILE)) {
      return fs.readFileSync(CONVERSATION_LOG_FILE, 'utf8');
    }
  } catch (e) { /* */ }
  return '';
});

// Read persona file (the authoritative character definition)
ipcMain.handle('memory:getPersona', () => {
  try {
    ensureMemoryDir();
    if (fs.existsSync(PERSONA_FILE)) {
      return fs.readFileSync(PERSONA_FILE, 'utf8');
    }
  } catch (e) { /* */ }
  return '';
});

// Environment context (time/events/situation settings)
ipcMain.handle('memory:getEnvironment', () => {
  try {
    ensureMemoryDir();
    if (fs.existsSync(ENVIRONMENT_FILE)) {
      return fs.readFileSync(ENVIRONMENT_FILE, 'utf8');
    }
  } catch (e) { /* */ }
  return '';
});

ipcMain.handle('memory:saveEnvironment', (event, content) => {
  try {
    ensureMemoryDir();
    fs.writeFileSync(ENVIRONMENT_FILE, content, 'utf8');
    return true;
  } catch (e) {
    throw new Error('Failed to save environment: ' + e.message);
  }
});
