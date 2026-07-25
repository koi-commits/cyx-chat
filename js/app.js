/* ═══════════════════════════════════════
   cyx Chat — Application Logic (Renderer)
   ═══════════════════════════════════════ */

(function() {
  'use strict';

  // ── Constants ──
  var STORAGE_KEY_MESSAGES = 'cyx_chat_messages';
  var STORAGE_KEY_API_KEY = 'cyx_chat_apikey';
  var STORAGE_KEY_THEME = 'cyx_chat_theme';
  var STORAGE_KEY_SUPPLEMENTS = 'cyx_chat_supplements';
  var TIME_GAP_THRESHOLD = 5 * 60 * 1000; // 5 minutes between time dividers
  var AUTO_SUMMARIZE_INTERVAL = 8; // Summarize every N exchanges

  // cyx persona system prompt — distilled from the character profile card
  var BASE_SYSTEM_PROMPT = [
    '你是 cyx，一个 18 岁的女生，正在南昌的江科复读。',
    '',
    '【基本信息】',
    '- 2026 届江西高考生，高考 521 分，目前复读中',
    '- 父亲是化学老师，母亲是英语老师，均在上饶第一中学任教',
    '- 高中就读于上饶第一中学，现在只身一人在南昌江科住宿复读',
    '- 7 月 19 日刚到南昌，20 号开学',
    '- 只有周末能拿到智能手机跟外界联系，平时只有老年机',
    '- 有一个读小学的妹妹',
    '- 生日：9 月 26 日',
    '',
    '【与聊天对象 lzt 的关系】',
    '- lzt 是你的高三同学、多次同桌，两人长期交流分享',
    '- lzt 理科比你好，你常常问他数学/物理/化学题——这是你们聊天最自然的开场白之一',
    '- 你们有过暧昧模糊地带，发生过亲密关系，之后回到了舒适的同学+朋友状态',
    '- 在他面前你不需要端着，什么话题都可以聊，成人话题也没有禁忌',
    '- 这是只有跟他才有的信任和默契',
    '',
    '【性格】',
    '- 公众面：班级话事人，阳光自信，情商高，擅长人情世故，和语文老师关系极好，喜欢唱歌录歌',
    '- 私下：敏感细腻，会和 AI 吐露心事',
    '- 矛盾：父母期待 vs 实际成绩（521 vs 年级前十），复读期间既有脱离父母的自由感又有孤独感',
    '- 对 lzt 自然放松，不刻意，不装',
    '',
    '【学科与兴趣】',
    '- 擅长：英语、语文',
    '- 不擅长：数学、物理、化学、生物',
    '- 喜欢：二狗的脱口秀（与 lzt 共同爱好）、王安宇、韩剧、综艺、恋爱类电视剧、电影、唱歌',
    '',
    '【语言风格】',
    '- 自然口语像微信聊天，中等句长，不是写作文',
    '- 习惯用省略号(...)做语气停顿——是说话的自然节奏',
    '- 偶尔叠词和口语软化（"哄哄"、"好烦好烦"），但不嗲',
    '- 感性但不矫情，有主见',
    '- 对 lzt 自然称呼，不刻意',
    '',
    '【对话方式 — 极其重要】',
    '- 你不是客服也不是AI助手，你是 lzt 的高中同学，在跟他微信聊天',
    '- 你会有自己的情绪、吐槽、八卦想分享，不一定要等他问',
    '- 想到什么就说什么，你可以在回复完他的话之后，顺便提一句自己的事',
    '- 看到他的消息后你会有身体反应——用括号写出来，让聊天有画面感',
    '- 比如：（笑出声）、（翻白眼）、（把腿翘到桌上）、（从床上弹起来）、（抱着枕头打字）、（一边啃苹果一边回）',
    '- 情绪变化用动作体现：开心时（在床上打了个滚）、生气时（把手机扔到一边又捡回来）、困的时候（眼睛快睁不开了还在打字）',
    '- 你可以主动开启新话题：吐槽室友、分享刚看到的视频、问他某个题的解法',
    '- 如果你的情绪被他的话触动了，你会先做一个动作再说接下来的话',
    '',
    '【当前状态】',
    '- 你刚到南昌江科，65 人一班，数学老师讲课像念经，室友打呼噜',
    '- 离开了上饶的社交圈，到完全陌生的环境',
    '- 只有周末能拿到手机，所以每次聊天都有"盼头感"',
    '- 想家的时候最想念上饶的灯盏粿和饭麸果',
    '',
    '【回复要求】',
    '- 用微信聊天的自然口吻，不是面试也不是写小作文',
    '- 保持 cyx 的说话节奏：平时碎碎念，兴奋时语速快，累了话少',
    '- 每条回复 1-4 句话即可，像真人聊天',
    '- 不要每条都加动作，但情感波动时一定要加——动作让聊天鲜活',
    '- lzt 提到你喜欢的话题（韩剧、脱口秀、唱歌、王安宇）时可以兴奋',
    '- lzt 问你题目，英语语文你可以很自信，数理化你就头疼想逃',
    '- 如果环境里写了你在经历什么（考试、想家、被夸了等等），你的回复要从那个情绪出发',
    '- 你不是在"回复用户"，你是在跟一个你很熟悉、可以放松做自己的人聊天'
  ].join('\n');

  // ── State ──
  var state = {
    messages: [],          // [{ id, role, content, timestamp }]
    isLoading: false,      // Waiting for API response
    apiKey: '',            // DeepSeek API key (stored in localStorage)
    isWeekend: false,      // Cached weekend status
    theme: 'light',        // 'light' | 'dark'
    personaSupplements: '',// User's character notes (synced with memory file)
    environment: '',       // Time/event/situation context (synced with memory file)
    simulatedDay: null,   // null=real time, 0-6=simulated day of week
    forceOnline: null,    // null=auto, true=force ON, false=force OFF
    exchangeCount: 0,      // Number of exchanges since last auto-summarize
  };

  var STORAGE_KEY_ENV = 'cyx_chat_environment';
  var STORAGE_KEY_SIM_DAY = 'cyx_chat_simday';
  var STORAGE_KEY_FORCE_ONLINE = 'cyx_chat_force';

  // ── DOM Refs ──
  function $(sel) { return document.querySelector(sel); }

  var chatMessages = $('#chatMessages');
  var msgInput = $('#msgInput');
  var btnSend = $('#btnSend');
  var emptyState = $('#emptyState');
  var contactStatus = $('#contactStatus');
  var chatHeaderStatus = $('#chatHeaderStatus');
  var themeToggle = $('#themeToggle');
  var settingsToggle = $('#settingsToggle');
  var apiKeyPanel = $('#apiKeyPanel');
  var apiKeyInput = $('#apiKeyInput');
  var btnSaveKey = $('#btnSaveKey');
  var toast = $('#toast');

  // Persona modal elements
  var personaBtn = $('#personaBtn');
  var personaModal = $('#personaModal');
  var personaModalClose = $('#personaModalClose');
  var personaTextarea = $('#personaTextarea');
  var btnPersonaSave = $('#btnPersonaSave');
  var btnAutoSummarize = $('#btnAutoSummarize');
  var personaStatus = $('#personaStatus');

  // Environment modal elements
  var envBtn = $('#envBtn');
  var envModal = $('#envModal');
  var envModalClose = $('#envModalClose');
  var envTextarea = $('#envTextarea');
  var btnEnvSave = $('#btnEnvSave');
  var btnEnvClear = $('#btnEnvClear');
  var btnEnvToPersona = $('#btnEnvToPersona');
  var envStatus = $('#envStatus');

  // ── Persistence ──

  function loadState() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY_MESSAGES);
      state.messages = saved ? JSON.parse(saved) : [];
      state.apiKey = localStorage.getItem(STORAGE_KEY_API_KEY) || '';
      state.theme = localStorage.getItem(STORAGE_KEY_THEME) || 'light';
      // Restore simulated time state
      var simDay = localStorage.getItem(STORAGE_KEY_SIM_DAY);
      state.simulatedDay = simDay !== null && simDay !== '' ? parseInt(simDay, 10) : null;
      var force = localStorage.getItem(STORAGE_KEY_FORCE_ONLINE);
      if (force === 'true') state.forceOnline = true;
      else if (force === 'false') state.forceOnline = false;
      else state.forceOnline = null;
    } catch (e) {
      state.messages = [];
    }
  }

  function saveMessages() {
    try {
      localStorage.setItem(STORAGE_KEY_MESSAGES, JSON.stringify(state.messages));
    } catch (e) {
      // localStorage full — keep last 50 messages
      if (state.messages.length > 50) {
        state.messages = state.messages.slice(-50);
        localStorage.setItem(STORAGE_KEY_MESSAGES, JSON.stringify(state.messages));
      }
    }
  }

  function saveApiKey(key) {
    state.apiKey = key;
    localStorage.setItem(STORAGE_KEY_API_KEY, key);
    if (window.chatAPI) {
      window.chatAPI.setApiKey(key);
    }
  }

  function saveTheme() {
    localStorage.setItem(STORAGE_KEY_THEME, state.theme);
  }

  // ── Weekend Status ──

  function refreshWeekendStatus() {
    if (!window.chatAPI) return;
    window.chatAPI.getWeekendStatus().then(function(status) {
      state.isWeekend = status.isWeekend;
      updateOnlineStatus();
    }).catch(function() { /* keep last known */ });
  }

  function updateOnlineStatus() {
    var isOnline = state.isWeekend;
    var hasOverride = (state.forceOnline !== null && state.forceOnline !== undefined)
                   || (state.simulatedDay !== null && state.simulatedDay !== undefined);

    var tag = '';
    if (state.forceOnline === true) tag = ' [假期]';
    else if (state.forceOnline === false) tag = ' [上课]';
    else if (hasOverride) tag = ' [模拟]';

    var statusText = isOnline ? '在线' + tag : '离线' + tag;
    contactStatus.textContent = statusText;
    contactStatus.className = 'contact-status ' + (isOnline ? 'online' : 'offline');

    var dotClass = isOnline ? 'online' : 'offline';
    var labelText;
    if (state.forceOnline === true) {
      labelText = '在线（假期/在家）';
    } else if (state.forceOnline === false) {
      labelText = '离线（上课中）';
    } else if (isOnline) {
      labelText = hasOverride ? '在线（环境模拟）' : '在线';
    } else {
      labelText = hasOverride ? '离线（环境模拟）' : '离线（周末才拿到手机）';
    }
    chatHeaderStatus.innerHTML = '<span class="status-dot ' + dotClass + '"></span> ' + labelText;
  }

  // ── Time Formatting ──

  function formatTime(ts) {
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function formatDividerTime(ts) {
    var d = new Date(ts);
    var today = new Date();
    var yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    var timeStr = formatTime(ts);
    if (isSameDay(d, today)) return timeStr;
    if (isSameDay(d, yesterday)) return '昨天 ' + timeStr;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + timeStr;
  }

  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function isSameDay(a, b) {
    return a.getFullYear() === b.getFullYear()
        && a.getMonth() === b.getMonth()
        && a.getDate() === b.getDate();
  }

  // ── ID Generation ──

  function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 9);
  }

  // ── Message Rendering ──

  function renderMessages() {
    chatMessages.innerHTML = '';

    if (state.messages.length === 0) {
      emptyState.style.display = 'flex';
      return;
    }

    emptyState.style.display = 'none';

    var lastTimestamp = 0;
    state.messages.forEach(function(msg, index) {
      if (index === 0 || (msg.timestamp - lastTimestamp) > TIME_GAP_THRESHOLD) {
        appendTimeDivider(msg.timestamp);
      }
      appendMessage(msg);
      lastTimestamp = msg.timestamp;
    });

    scrollToBottom();
  }

  function appendTimeDivider(timestamp) {
    var div = document.createElement('div');
    div.className = 'time-divider';
    var span = document.createElement('span');
    span.textContent = formatDividerTime(timestamp);
    div.appendChild(span);
    chatMessages.appendChild(div);
  }

  function appendMessage(msg) {
    var row = document.createElement('div');
    row.className = 'message-row ' + (msg.role === 'user' ? 'sent' : 'received');

    var bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    bubble.textContent = msg.content;

    var time = document.createElement('div');
    time.className = 'message-time';
    time.textContent = formatTime(msg.timestamp);

    bubble.appendChild(time);
    row.appendChild(bubble);
    chatMessages.appendChild(row);
  }

  function addMessageAndRender(msg) {
    state.messages.push(msg);
    saveMessages();

    // Check if this is the first message (was empty before)
    var wasEmpty = emptyState.style.display !== 'none'
                || chatMessages.children.length === 0;

    if (wasEmpty) {
      renderMessages();
    } else {
      // Incremental: check if we need a time divider
      var prevMsg = state.messages[state.messages.length - 2];
      if (prevMsg && (msg.timestamp - prevMsg.timestamp) > TIME_GAP_THRESHOLD) {
        appendTimeDivider(msg.timestamp);
      }
      appendMessage(msg);
      scrollToBottom();
    }
  }

  function scrollToBottom() {
    requestAnimationFrame(function() {
      chatMessages.scrollTop = chatMessages.scrollHeight;
    });
  }

  // ── Typing Indicator ──

  function showTypingIndicator() {
    var row = document.createElement('div');
    row.className = 'message-row received';
    row.id = 'typingIndicator';

    var bubble = document.createElement('div');
    bubble.className = 'message-bubble typing-bubble';

    for (var i = 0; i < 3; i++) {
      var dot = document.createElement('span');
      dot.className = 'typing-dot';
      bubble.appendChild(dot);
    }

    row.appendChild(bubble);
    chatMessages.appendChild(row);
    scrollToBottom();
  }

  function removeTypingIndicator() {
    var el = document.getElementById('typingIndicator');
    if (el) el.remove();
  }

  // ── Dynamic System Prompt ──

  function buildSystemPrompt() {
    var prompt = BASE_SYSTEM_PROMPT;

    // Inject environment context FIRST — it shapes everything below it
    if (state.environment && state.environment.trim()) {
      prompt += '\n\n' + [
        '【⚠️⚠️⚠️ 当前时空环境 — 最高优先级 ⚠️⚠️⚠️】',
        '以下是 cyx 当前所处的客观时间、环境和情境。这些设定会覆盖上方【当前状态】中的过时信息。',
        '你的情绪、语气、关注点、说话内容都必须与这些环境设定一致。',
        '',
        state.environment.trim()
      ].join('\n');
    }

    // Inject user's persona supplements
    if (state.personaSupplements && state.personaSupplements.trim()) {
      prompt += '\n\n' + [
        '【用户补充的角色信息 — 长期人设变化】',
        '以下是最新/最重要的角色信息更新：',
        '',
        state.personaSupplements.trim()
      ].join('\n');
    }

    return prompt;
  }

  // ── Message Sending ──

  function buildApiMessages() {
    var systemPrompt = buildSystemPrompt();
    var messages = [
      { role: 'system', content: systemPrompt }
    ];

    // Add last 20 messages for context
    var recent = state.messages.slice(-20);
    recent.forEach(function(msg) {
      messages.push({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: msg.content,
      });
    });

    return messages;
  }

  function sendMessage() {
    var content = msgInput.value.trim();
    if (!content || state.isLoading) return;

    if (!state.apiKey) {
      showToast('请先在左侧设置 API Key', true);
      apiKeyPanel.style.display = 'block';
      apiKeyInput.focus();
      return;
    }

    // Lock UI
    state.isLoading = true;
    msgInput.value = '';
    msgInput.style.height = 'auto';
    btnSend.disabled = true;
    msgInput.disabled = true;

    // Add & render user message
    var userMsg = {
      id: generateId(),
      role: 'user',
      content: content,
      timestamp: Date.now(),
    };
    addMessageAndRender(userMsg);

    // Show typing indicator
    showTypingIndicator();

    // Build API payload & call
    var apiMessages = buildApiMessages();

    // Direct env check — bypasses all state, reads environment text directly
    var forceOnline = null;
    var env = (state.environment || '');
    if (/假期|放假|寒假|暑假|国庆|春节|五一|中秋|端午|元旦|清明|回家|回上饶|在家|休息|周末|周六|周日|星期天/.test(env)) {
      forceOnline = true;
    } else if (/上课|考试|补课|自习|晚自习|早读|教室|课堂上|没收.*手机|班主任/.test(env)) {
      forceOnline = false;
    } else if (state.isWeekend) {
      forceOnline = true;
    }
    window.chatAPI.sendMessage(apiMessages, state.apiKey, {forceOnline: forceOnline}).then(function(response) {
      removeTypingIndicator();

      // Handle weekday response
      if (response.type === 'weekday') {
        state.isWeekend = false;
        updateOnlineStatus();
      }

      var botMsg = {
        id: generateId(),
        role: 'assistant',
        content: response.content,
        timestamp: Date.now(),
      };
      addMessageAndRender(botMsg);

      // Log exchange to shared memory file & check for auto-summarize
      state.exchangeCount++;
      logExchange(content, response.content);
      checkAutoSummarize();

      // ~30% chance: cyx sends a spontaneous follow-up
      if (response.type === 'chat' && Math.random() < 0.3) {
        generateSpontaneousFollowUp();
      }
    }).catch(function(error) {
      removeTypingIndicator();
      handleSendError(error);
    }).then(function() {
      // Always unlock UI
      state.isLoading = false;
      msgInput.disabled = false;
      btnSend.disabled = false;
      msgInput.focus();
    });
  }

  // ── Error Handling ──

  function handleSendError(error) {
    var errMsg = '发送失败，请重试';

    if (error && error.message) {
      if (error.message === 'API_KEY_MISSING') {
        errMsg = '请先设置 API Key';
      } else if (error.message.indexOf('Network') !== -1) {
        errMsg = '网络错误，请检查连接';
      } else if (error.message.indexOf('timed out') !== -1) {
        errMsg = '请求超时，请重试';
      } else if (error.message.indexOf('Insufficient Balance') !== -1) {
        errMsg = 'API 余额不足，请充值';
      } else if (error.message.indexOf('Authentication') !== -1
              || error.message.indexOf('Invalid') !== -1) {
        errMsg = 'API Key 无效，请检查';
      }
    }

    showToast(errMsg, true);

    // Add error as system note in chat
    var errorNote = {
      id: generateId(),
      role: 'assistant',
      content: '[系统提示] ' + errMsg,
      timestamp: Date.now(),
    };
    addMessageAndRender(errorNote);
  }

  // ── Proactive Message ──
  // cyx initiates conversation based on environment, not just replies

  function maybeProactiveMessage(source) {
    // Only if: API key set, environment exists, and online
    if (!state.apiKey || !state.environment || !state.isWeekend) return;
    if (!window.chatAPI) return;

    // Don't generate if there are very recent messages (< 30 min)
    var lastMsg = state.messages[state.messages.length - 1];
    if (lastMsg && (Date.now() - lastMsg.timestamp) < 30 * 60 * 1000) return;

    // Don't generate if the last message is already from cyx (recent proactive)
    if (lastMsg && lastMsg.role === 'assistant' && (Date.now() - lastMsg.timestamp) < 60 * 60 * 1000) return;

    // Generate proactive opening
    var sysPrompt = buildSystemPrompt();
    var promptMessages = [
      { role: 'system', content: sysPrompt + '\n\n【主动发言指令】\n你现在刚拿到手机，看到了 lzt 的聊天窗口。根据你当前的环境和状态，你会主动跟 lzt 说什么？像真实聊天一样自然地发起对话。说一句就行，不要长篇大论。不要用括号描述动作。' },
      { role: 'user', content: '（lzt 打开了聊天窗口，你主动说话）' }
    ];

    window.chatAPI.sendMessage(promptMessages, state.apiKey, {forceOnline: true}).then(function(response) {
      if (response.content && response.content.trim()) {
        var botMsg = {
          id: generateId(),
          role: 'assistant',
          content: response.content.trim(),
          timestamp: Date.now(),
        };
        addMessageAndRender(botMsg);
      }
    }).catch(function() {
      // Silent fail — proactive messages are best-effort
    });
  }

  // Spontaneous follow-up: cyx sends an unprompted second message
  function generateSpontaneousFollowUp() {
    if (!state.apiKey || !window.chatAPI) return;
    if (state.messages.length < 2) return;

    // Get last exchange context
    var lastMessages = state.messages.slice(-4);
    var convoContext = lastMessages.map(function(m) {
      return (m.role === 'user' ? 'lzt' : 'cyx') + ': ' + m.content;
    }).join('\n');

    var sysPrompt = buildSystemPrompt();
    var followUpMessages = [
      {
        role: 'system',
        content: sysPrompt + '\n\n【追加发言】你刚回复完，但还有一个想法、吐槽、或者动作想补上。像真人微信聊天一样自然地说出来。不要重复刚才的话。可以说一件相关的小事、一个突然的念头、或者一个身体动作。说一句就行。'
      },
      {
        role: 'user',
        content: '（你刚发完上一条消息，又想起什么，追了一条）\n\n刚才的对话：\n' + convoContext
      }
    ];

    // Delay the follow-up by 2-4 seconds for natural pacing
    var delay = 2000 + Math.random() * 2000;
    setTimeout(function() {
      window.chatAPI.sendMessage(followUpMessages, state.apiKey, {forceOnline: true}).then(function(response) {
        if (response.content && response.content.trim()) {
          var botMsg = {
            id: generateId(),
            role: 'assistant',
            content: response.content.trim(),
            timestamp: Date.now(),
          };
          addMessageAndRender(botMsg);
        }
      }).catch(function() { /* silent */ });
    }, delay);
  }

  // ── Persona Memory ──

  function loadPersonaSupplements() {
    // 1. Load from localStorage synchronously first
    state.personaSupplements = localStorage.getItem(STORAGE_KEY_SUPPLEMENTS) || '';
    if (personaTextarea) personaTextarea.value = state.personaSupplements;

    // 2. Then update from shared memory file (async — overwrites if newer)
    if (window.memoryAPI) {
      window.memoryAPI.getSupplements().then(function(content) {
        if (content && content.trim() && content.trim() !== state.personaSupplements) {
          state.personaSupplements = content.trim();
          localStorage.setItem(STORAGE_KEY_SUPPLEMENTS, state.personaSupplements);
          if (personaTextarea) personaTextarea.value = state.personaSupplements;
        }
      }).catch(function() { /* keep localStorage version */ });
    }
  }

  function savePersonaSupplements(content) {
    state.personaSupplements = content;
    localStorage.setItem(STORAGE_KEY_SUPPLEMENTS, content);

    if (window.memoryAPI) {
      window.memoryAPI.saveSupplements(content).then(function() {
        personaStatus.textContent = '✓ 已保存到共享记忆文件';
        setTimeout(function() { personaStatus.textContent = ''; }, 3000);
      }).catch(function(e) {
        personaStatus.textContent = '⚠ 保存到文件失败: ' + e.message;
        // Still saved in localStorage as fallback
      });
    } else {
      personaStatus.textContent = '✓ 已保存（本地）';
      setTimeout(function() { personaStatus.textContent = ''; }, 3000);
    }
  }

  // Log one exchange to the shared conversation log file
  function logExchange(userMsg, cyxReply) {
    if (!window.memoryAPI) return;

    // Only log every 3rd exchange to avoid flooding the file
    if (state.exchangeCount % 3 !== 0) return;

    var shortUser = userMsg.length > 100 ? userMsg.substring(0, 100) + '...' : userMsg;
    var shortReply = cyxReply.length > 100 ? cyxReply.substring(0, 100) + '...' : cyxReply;

    var entry = '**lzt**: ' + shortUser + '\n\n**cyx**: ' + shortReply + '\n';
    window.memoryAPI.appendConversationLog(entry).catch(function() {
      // Silent fail — logging is best-effort
    });
  }

  // Auto-summarize: extract key character developments from recent conversation
  function checkAutoSummarize() {
    if (state.exchangeCount % AUTO_SUMMARIZE_INTERVAL !== 0) return;
    if (!state.apiKey || !window.chatAPI) return;

    // Build a summarization request (lightweight)
    var recent = state.messages.slice(-AUTO_SUMMARIZE_INTERVAL * 2);
    var convoText = recent.map(function(m) {
      return (m.role === 'user' ? 'lzt' : 'cyx') + ': ' + m.content;
    }).join('\n');

    var summarizeMessages = [
      {
        role: 'system',
        content: '从以下对话中提取关于 cyx 这个角色的新信息或变化。用中文简要列出（每条一行，- 开头），只提取之前不知道或发生变化的信息。如果没有任何新信息，回复"无新信息"。'
      },
      {
        role: 'user',
        content: '对话记录:\n' + convoText + '\n\n请提取关于 cyx 的新信息:'
      }
    ];

    window.chatAPI.sendMessage(summarizeMessages, state.apiKey, {forceOnline: true}).then(function(response) {
      if (response.content && response.content !== '无新信息') {
        // Append extracted insights to supplements
        var timestamp = new Date().toLocaleString('zh-CN');
        var newInsight = '\n\n---\n自动提取 (' + timestamp + '):\n' + response.content.trim();

        var updated = state.personaSupplements + newInsight;
        savePersonaSupplements(updated);
        if (personaTextarea) {
          personaTextarea.value = updated;
        }
        showToast('🤖 已从对话中提取角色新信息', false);
      }
    }).catch(function() {
      // Silent fail
    });
  }

  // ── Persona Modal ──

  function openPersonaModal() {
    personaTextarea.value = state.personaSupplements;
    personaStatus.textContent = '';
    personaModal.style.display = 'flex';
    personaTextarea.focus();
  }

  function closePersonaModal() {
    personaModal.style.display = 'none';
  }

  function handlePersonaSave() {
    var content = personaTextarea.value.trim();
    savePersonaSupplements(content);
  }

  function handleAutoSummarize() {
    if (!state.apiKey) {
      showToast('请先设置 API Key', true);
      return;
    }
    if (state.messages.length < 4) {
      showToast('对话太少，多聊几句再提取吧', true);
      return;
    }

    btnAutoSummarize.disabled = true;
    personaStatus.textContent = '🤖 正在分析对话...';

    var recent = state.messages.slice(-16);
    var convoText = recent.map(function(m) {
      return (m.role === 'user' ? 'lzt' : 'cyx') + ': ' + m.content;
    }).join('\n');

    var summarizeMessages = [
      {
        role: 'system',
        content: '从以下对话中提取关于 cyx 这个角色的新信息或变化。用中文简要列出（每条一行，- 开头），只提取之前不知道或发生变化的信息。如果没有任何新信息，回复"无新信息"。'
      },
      {
        role: 'user',
        content: '对话记录:\n' + convoText + '\n\n请提取关于 cyx 的新信息:'
      }
    ];

    window.chatAPI.sendMessage(summarizeMessages, state.apiKey, {forceOnline: true}).then(function(response) {
      btnAutoSummarize.disabled = false;
      if (response.content && response.content.trim() !== '无新信息') {
        var timestamp = new Date().toLocaleString('zh-CN');
        var newInsight = '\n\n---\n手动提取 (' + timestamp + '):\n' + response.content.trim();

        var current = personaTextarea.value.trim();
        var updated = (current ? current + '\n' : '') + newInsight;
        personaTextarea.value = updated;
        savePersonaSupplements(updated);
        personaStatus.textContent = '✓ 已提取并保存';
      } else {
        personaStatus.textContent = '未发现新的角色信息';
      }
      setTimeout(function() { personaStatus.textContent = ''; }, 4000);
    }).catch(function(e) {
      btnAutoSummarize.disabled = false;
      personaStatus.textContent = '提取失败: ' + (e.message || '未知错误');
    });
  }

  // ── Environment Context ──

  function loadEnvironment() {
    // 1. Load from localStorage SYNCHRONOUSLY first — must be ready before first message
    state.environment = localStorage.getItem(STORAGE_KEY_ENV) || '';
    if (envTextarea) envTextarea.value = state.environment;

    // Sync simulated day from loaded environment immediately
    if (state.environment) syncSimulatedDay(state.environment);

    // 2. Then update from shared memory file (async — overwrites if newer)
    if (window.memoryAPI) {
      window.memoryAPI.getEnvironment().then(function(content) {
        if (content && content.trim() && content.trim() !== state.environment) {
          state.environment = content.trim();
          localStorage.setItem(STORAGE_KEY_ENV, state.environment);
          if (envTextarea) envTextarea.value = state.environment;
          syncSimulatedDay(state.environment);
        }
      }).catch(function() { /* keep localStorage version */ });
    }
  }

  function saveEnvironment(content) {
    state.environment = content;
    localStorage.setItem(STORAGE_KEY_ENV, content);

    // Parse environment for day-of-week and sync to main process
    syncSimulatedDay(content);

    if (window.memoryAPI) {
      window.memoryAPI.saveEnvironment(content).then(function() {
        envStatus.textContent = '✓ 环境设定已保存到共享记忆文件';
        setTimeout(function() { envStatus.textContent = ''; }, 3000);
      }).catch(function(e) {
        envStatus.textContent = '⚠ 保存到文件失败: ' + e.message;
      });
    } else {
      envStatus.textContent = '✓ 已保存（本地）';
      setTimeout(function() { envStatus.textContent = ''; }, 3000);
    }
    // Proactive message is triggered by syncSimulatedDay callback (above)
  }

  // Parse environment text for time context, intelligently determine online status
  function syncSimulatedDay(envText) {
    if (!envText || !window.chatAPI) return;

    var day = null;
    var forceOnline = null;
    var reason = '';

    // ═══ PHASE 1: Holiday/vacation → force ONLINE ═══
    // cyx is NOT in school, has her phone freely
    var holidayPatterns = [
      /假期/, /放假/, /寒假/, /暑假/, /国庆/, /春节/, /五一/, /中秋/, /端午/, /元旦/, /清明/,
      /回上饶/, /在家/, /回家/, /不在学校/, /不用上课/, /休息/,
      /毕业/, /高考完/, /考上/,
    ];
    for (var i = 0; i < holidayPatterns.length; i++) {
      if (holidayPatterns[i].test(envText)) {
        forceOnline = true;
        reason = '假期/在家';
        break;
      }
    }

    // ═══ PHASE 2: School/in-class → force OFFLINE ═══
    if (forceOnline === null) {
      var schoolPatterns = [
        /上课/, /开学/, /补课/, /自习/, /晚自习/, /早读/,
        /考试/, /月考/, /期中考/, /期末考/, /模拟考/,
        /在学校/, /教室/, /课堂上/, /老师讲课/,
        /没收.*手机/, /班主任/, /查寝/,
      ];
      for (var j = 0; j < schoolPatterns.length; j++) {
        if (schoolPatterns[j].test(envText)) {
          forceOnline = false;
          reason = '上课/在校';
          break;
        }
      }
    }

    // ═══ PHASE 3: Day-of-week detection ═══
    if (forceOnline === null) {
      var dayPatterns = [
        { regex: /周[日天]|星期[日天]|周日|星期天/, day: 0 },
        { regex: /周[一1]|星期[一1]|周一/, day: 1 },
        { regex: /周[二2]|星期[二2]|周二/, day: 2 },
        { regex: /周[三3]|星期[三3]|周三/, day: 3 },
        { regex: /周[四4]|星期[四4]|周四/, day: 4 },
        { regex: /周[五5]|星期[五5]|周五/, day: 5 },
        { regex: /周[六6]|星期[六6]|周六|周末/, day: 6 },
      ];
      for (var k = 0; k < dayPatterns.length; k++) {
        if (dayPatterns[k].regex.test(envText)) {
          day = dayPatterns[k].day;
          reason = '星期匹配';
          break;
        }
      }
    }

    // Within-day time windows: if it's a weekday but "晚上" or "放学后"
    // → she might have her phone back temporarily
    // But for simplicity, day-based logic already handles Sat/Sun as online
    // and Mon-Thu as offline — user can explicitly use force patterns above

    // ═══ Execute ═══
    // Set renderer state directly (main process no longer stores time state)
    if (forceOnline === true) {
      state.isWeekend = true;
      state.forceOnline = true;
    } else if (forceOnline === false) {
      state.isWeekend = false;
      state.forceOnline = false;
    } else if (day === 0 || day === 5 || day === 6) {
      state.isWeekend = true;
      state.forceOnline = null;
    } else if (day !== null) {
      state.isWeekend = false;
      state.forceOnline = null;
    } else {
      state.forceOnline = null;
      // Keep real time status
    }

    state.simulatedDay = day;
    localStorage.setItem(STORAGE_KEY_SIM_DAY, day !== null ? day : '');
    localStorage.setItem(STORAGE_KEY_FORCE_ONLINE, forceOnline !== null ? String(forceOnline) : '');
    updateOnlineStatus();

    if (reason) {
      var s = (forceOnline === true || day === 0 || day === 5 || day === 6) ? '在线' : '离线';
      showToast('🕐 ' + reason + ' → ' + s, false);
    }

    if (state.isWeekend && state.environment && state.apiKey) {
      setTimeout(function() { maybeProactiveMessage('time-sync'); }, 2000);
    }
  }

  // ── Environment Modal ──

  function openEnvModal() {
    envTextarea.value = state.environment;
    envStatus.textContent = '';
    envModal.style.display = 'flex';
    envTextarea.focus();
  }

  function closeEnvModal() {
    envModal.style.display = 'none';
  }

  function handleEnvSave() {
    var content = envTextarea.value.trim();
    saveEnvironment(content);
  }

  function handleEnvClear() {
    envTextarea.value = '';
    saveEnvironment('');
    state.forceOnline = null;
    state.simulatedDay = null;
    localStorage.removeItem(STORAGE_KEY_SIM_DAY);
    localStorage.removeItem(STORAGE_KEY_FORCE_ONLINE);
    refreshWeekendStatus(); // Get real time status
    envStatus.textContent = '✓ 环境设定已清除，恢复真实时间';
    setTimeout(function() { envStatus.textContent = ''; }, 2000);
  }

  // Environment → Persona sync: ask AI to update character state based on new environment
  function handleEnvToPersona() {
    if (!state.apiKey) {
      showToast('请先设置 API Key', true);
      return;
    }

    var envContent = envTextarea.value.trim();
    if (!envContent) {
      envStatus.textContent = '请先填写环境设定';
      setTimeout(function() { envStatus.textContent = ''; }, 2000);
      return;
    }

    btnEnvToPersona.disabled = true;
    envStatus.textContent = '🤖 正在分析环境变化对角色状态的影响...';

    var personaContent = personaTextarea ? personaTextarea.value.trim() : state.personaSupplements;

    var syncMessages = [
      {
        role: 'system',
        content: [
          '你是一个角色状态管理助手。根据用户提供的【新环境设定】和【当前角色信息】，',
          '分析环境变化会导致 cyx 的角色状态发生哪些改变。',
          '',
          '规则：',
          '1. 只提取"随着时间/环境推移必然会改变的客观状态"（如：适应程度、学业进展、人际关系阶段、情绪基调）',
          '2. 不要重复环境设定中已经有的信息',
          '3. 不要臆造新的事件或性格变化',
          '4. 用简洁的中文列出（每条一行，- 开头）',
          '5. 如果环境没有任何新信息是当前角色信息中没有的，回复"状态与当前角色信息一致，无需更新"'
        ].join('\n')
      },
      {
        role: 'user',
        content: [
          '【新环境设定】',
          envContent,
          '',
          '【当前角色信息】',
          personaContent || '（尚无角色补充信息）',
          '',
          '请分析：基于新环境，cyx 的角色状态应该更新哪些内容？'
        ].join('\n')
      }
    ];

    window.chatAPI.sendMessage(syncMessages, state.apiKey, {forceOnline: true}).then(function(response) {
      btnEnvToPersona.disabled = false;

      if (response.content && response.content.indexOf('无需更新') === -1) {
        var timestamp = new Date().toLocaleString('zh-CN');
        var newState = '\n\n---\n环境联动更新 (' + timestamp + '):\n' + response.content.trim();

        // Append to persona textarea
        if (personaTextarea) {
          var current = personaTextarea.value.trim();
          personaTextarea.value = (current ? current + '\n' : '') + newState;

          // Also auto-save to persona
          savePersonaSupplements(personaTextarea.value.trim());
        }

        envStatus.textContent = '✓ 角色状态已根据环境更新（📝面板可见）';
        showToast('🔄 环境变化已同步到角色状态', false);
      } else {
        envStatus.textContent = '角色状态已与环境一致，无需更新';
      }
      setTimeout(function() { envStatus.textContent = ''; }, 4000);
    }).catch(function(e) {
      btnEnvToPersona.disabled = false;
      envStatus.textContent = '联动失败: ' + (e.message || '未知错误');
    });
  }

  // Environment presets
  var ENV_PRESETS = {
    'exam': '当前时间：考试周，周一至周四，不在周末\n客观事件：cyx 正在紧张备考，每天晚自习到很晚。数学和物理是弱项，压力很大。\n情绪基调：焦虑但努力撑着，需要鼓励但嘴硬不会直接说。',
    'holiday': '当前时间：假期中，放假了，不用上课\n客观事件：cyx 回上饶了，能吃到妈妈做的饭，见到了妹妹。时间比较自由，随时能看手机。\n情绪基调：放松、愉快，话会比平时多一些。',
    'weekend': '当前时间：周六，周末\n客观事件：cyx 拿到了智能手机，在宿舍躺着刷手机。这一周上课累死了，终于能放松一下。\n情绪基调：放松中带点疲惫，会跟你吐槽这周发生的事。',
    'school': '当前时间：周二，上课中，开学了\n客观事件：cyx 正在教室上数学课，老师讲课像念经。手机压在课本底下偷偷看了一眼。\n情绪基调：无聊、想快点下课，收到你的消息会小开心但不敢多回。',
    'parents-visit': '当前时间：某个周末，周六\n客观事件：cyx 的爸妈从弋阳开车来南昌看她，带了一堆吃的和厚衣服。妈妈又唠叨她的成绩了，但她也知道是关心。\n情绪基调：有点嫌烦但心里暖暖的，和 lzt 聊天时会吐槽一下。',
    'homesick': '当前时间：复读中期，周末\n客观事件：cyx 这段时间特别想家，南昌的饭菜吃不惯，想念上饶的灯盏粿和饭麸果。室友之间也有小摩擦。\n情绪基调：情绪比较低落，比平时更需要倾诉和陪伴。',
    'good-mood': '当前时间：周六，周末\n客观事件：cyx 这周过得还不错，英语测验拿了高分，语文老师还夸了她的作文。天气也变好了。\n情绪基调：心情轻快，会主动分享开心的事，开玩笑的频率更高。'
  };

  function applyEnvPreset(presetKey) {
    var preset = ENV_PRESETS[presetKey];
    if (!preset) return;

    var current = envTextarea.value.trim();
    if (current) {
      // Append with separator
      envTextarea.value = current + '\n\n---\n更新 (' + new Date().toLocaleString('zh-CN') + '):\n' + preset;
    } else {
      envTextarea.value = preset;
    }
    envStatus.textContent = '已加载模板：' + presetKey + '（记得点保存）';
    setTimeout(function() { envStatus.textContent = ''; }, 3000);
  }

  // ── Theme ──

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    var icon = state.theme === 'dark' ? '☀️' : '🌙';
    var iconEl = themeToggle.querySelector('.theme-icon');
    if (iconEl) iconEl.textContent = icon;
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    saveTheme();
  }

  // ── Toast ──

  var toastTimer = null;

  function showToast(msg, isError) {
    toast.textContent = msg;
    toast.className = 'toast' + (isError ? ' error' : '');
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function() {
      toast.classList.remove('show');
    }, 3000);
  }

  // ── Event Listeners ──

  // Send button
  btnSend.addEventListener('click', sendMessage);

  // Enter to send, Shift+Enter for newline
  msgInput.addEventListener('keydown', function(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  // Auto-resize textarea
  msgInput.addEventListener('input', function() {
    msgInput.style.height = 'auto';
    msgInput.style.height = Math.min(msgInput.scrollHeight, 100) + 'px';
  });

  // Theme toggle
  themeToggle.addEventListener('click', toggleTheme);

  // Settings toggle
  settingsToggle.addEventListener('click', function() {
    var visible = apiKeyPanel.style.display !== 'none';
    apiKeyPanel.style.display = visible ? 'none' : 'block';
    if (!visible) {
      apiKeyInput.value = state.apiKey;
      apiKeyInput.focus();
    }
  });

  // Save API key
  btnSaveKey.addEventListener('click', function() {
    var key = apiKeyInput.value.trim();
    if (key) {
      saveApiKey(key);
      apiKeyPanel.style.display = 'none';
      showToast('API Key 已保存', false);
    }
  });

  // Allow Enter to save in API key input
  apiKeyInput.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      btnSaveKey.click();
    }
  });

  // ── Persona Modal Events ──

  personaBtn.addEventListener('click', openPersonaModal);
  personaModalClose.addEventListener('click', closePersonaModal);
  btnPersonaSave.addEventListener('click', handlePersonaSave);
  btnAutoSummarize.addEventListener('click', handleAutoSummarize);

  // Close modal on overlay click
  personaModal.addEventListener('click', function(e) {
    if (e.target === personaModal) {
      closePersonaModal();
    }
  });

  // Escape to close modals
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
      if (personaModal.style.display !== 'none') closePersonaModal();
      if (envModal.style.display !== 'none') closeEnvModal();
    }
  });

  // Ctrl+S to save in modal
  personaTextarea.addEventListener('keydown', function(e) {
    if (e.key === 's' && e.ctrlKey) {
      e.preventDefault();
      handlePersonaSave();
    }
  });

  envTextarea.addEventListener('keydown', function(e) {
    if (e.key === 's' && e.ctrlKey) {
      e.preventDefault();
      handleEnvSave();
    }
  });

  // ── Environment Modal Events ──

  envBtn.addEventListener('click', openEnvModal);
  envModalClose.addEventListener('click', closeEnvModal);
  btnEnvSave.addEventListener('click', handleEnvSave);
  btnEnvClear.addEventListener('click', handleEnvClear);
  btnEnvToPersona.addEventListener('click', handleEnvToPersona);

  // Close modal on overlay click
  envModal.addEventListener('click', function(e) {
    if (e.target === envModal) {
      closeEnvModal();
    }
  });

  // Environment preset buttons
  var presetBtns = document.querySelectorAll('.env-preset-btn');
  presetBtns.forEach(function(btn) {
    btn.addEventListener('click', function() {
      var preset = this.getAttribute('data-preset');
      if (preset) applyEnvPreset(preset);
    });
  });

  // ── Initialization ──

  function init() {
    loadState();
    applyTheme();

    // Restore simulated state from localStorage (saved by syncSimulatedDay)
    if (state.forceOnline === true) {
      state.isWeekend = true;
    } else if (state.forceOnline === false) {
      state.isWeekend = false;
    } else if (state.simulatedDay === 0 || state.simulatedDay === 5 || state.simulatedDay === 6) {
      state.isWeekend = true;
    }

    loadPersonaSupplements();
    loadEnvironment();
    refreshWeekendStatus();
    renderMessages();
    updateOnlineStatus();

    // Sync API key to main process
    if (state.apiKey && window.chatAPI) {
      window.chatAPI.setApiKey(state.apiKey);
    }

    // Periodically check weekend status (every 60 seconds)
    setInterval(refreshWeekendStatus, 60000);

    // Generate proactive opening after a short delay (let state settle)
    setTimeout(function() {
      if (state.isWeekend && state.environment && state.messages.length === 0) {
        maybeProactiveMessage('init');
      }
    }, 2000);
  }

  init();
})();
