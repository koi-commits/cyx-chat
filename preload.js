/* ═══════════════════════════════════════
   cyx Chat — Preload Script
   ═══════════════════════════════════════ */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatAPI', {
  // Send messages to cyx → { type: 'chat'|'weekday', content: string }
  // opts: { forceOnline: true|false|null } — overrides weekend detection
  sendMessage: (messages, apiKey, opts) => ipcRenderer.invoke('chat:send', messages, apiKey, opts),

  // Get current weekend status → { isWeekend: bool, nextAvailable: timestamp }
  getWeekendStatus: () => ipcRenderer.invoke('chat:weekendStatus'),

  // Store API key in main process memory
  setApiKey: (key) => ipcRenderer.invoke('config:setApiKey', key),

});

// Memory file API — reads/writes the SAME files Claude Code uses
contextBridge.exposeInMainWorld('memoryAPI', {
  // Persona supplements (user's manual additions)
  getSupplements: () => ipcRenderer.invoke('memory:getSupplements'),
  saveSupplements: (content) => ipcRenderer.invoke('memory:saveSupplements', content),

  // Conversation log
  appendConversationLog: (entry) => ipcRenderer.invoke('memory:appendConversationLog', entry),
  getConversationLog: () => ipcRenderer.invoke('memory:getConversationLog'),

  // Read the authoritative persona file
  getPersona: () => ipcRenderer.invoke('memory:getPersona'),

  // Environment context (time/events/situation)
  getEnvironment: () => ipcRenderer.invoke('memory:getEnvironment'),
  saveEnvironment: (content) => ipcRenderer.invoke('memory:saveEnvironment', content),
});
