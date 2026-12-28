// === НАСТРОЙКИ ONESIGNAL ===
const ONESIGNAL_APP_ID = "cda089b6-7dce-4193-8641-847d1bed4ec5";
const ONESIGNAL_REST_KEY = "os_v2_app_zwqitnt5zzazhbsbqr6rx3koyxeum7eowepec4ugyd5r23d74nswdy2h2mqejjd3ohohgtrzzm6gyhkxwmvioirq57ctmnpkcg6o7ca";

const stun1 = ['stun', 'l', 'google', 'com'].join('.');
const stun2 = ['stun', 'cloudflare', 'com'].join('.');
const turnHost = ['openrelay', 'metered', 'ca'].join('.');

const rtcConfig = {
  iceServers: [
    { urls: 'stun:' + stun1 + ':19302' },
    { urls: 'stun:' + stun2 + ':3478' },
    {
      urls: [
        'turn:' + turnHost + ':80',
        'turn:' + turnHost + ':443',
        'turn:' + turnHost + ':443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ]
};

let pc = null;
let channel = null;
let cryptoKey = null;
let pollTimer = null;
let scannerTimer = null;
let localStream = null;
let incomingFiles = {};
let activeRoom = null;
let contacts = [];
let notifiedRooms = {};
let myPushId = localStorage.getItem('p2p_my_push_id') || null;

// Инициализация OneSignal
window.OneSignalDeferred = window.OneSignalDeferred || [];
OneSignalDeferred.push(async function(OneSignal) {
  await OneSignal.init({
    appId: ONESIGNAL_APP_ID,
  });

  OneSignal.User.PushSubscription.addEventListener("change", (event) => {
    if (event.current.id) {
      myPushId = event.current.id;
      localStorage.setItem('p2p_my_push_id', myPushId);
      addLog('Фоновые пуш-уведомления готовы к работе!');
      syncAllPushIds();
    }
  });

  if (OneSignal.User.PushSubscription.id) {
    myPushId = OneSignal.User.PushSubscription.id;
    localStorage.setItem('p2p_my_push_id', myPushId);
  }
});

window.onload = () => {
  const savedDb = localStorage.getItem('p2p_db_url');
  if (savedDb) document.getElementById('db-url').value = savedDb;

  try {
    contacts = JSON.parse(localStorage.getItem('p2p_contacts') || '[]');
  } catch {
    contacts = [];
  }
  renderContacts();

  // Автоматический вход в комнату при открытии из пуш-уведомления
  const urlParams = new URLSearchParams(window.location.search);
  const roomFromPush = urlParams.get('room');
  if (roomFromPush) {
    window.history.replaceState({}, document.title, window.location.pathname);
    setTimeout(() => {
      connectToContact(roomFromPush);
    }, 600);
  }

  // Фоновый сканер комнат каждые 3.5 секунды
  scannerTimer = setInterval(scanAllRooms, 3500);
};

// --- ЗВУК И СИСТЕМНЫЕ УВЕДОМЛЕНИЯ ---
function requestNotifPermission() {
  if (window.OneSignalDeferred) {
    OneSignalDeferred.push(async function(OneSignal) {
      await OneSignal.Notifications.requestPermission();
      if (OneSignal.User.PushSubscription.id) {
        myPushId = OneSignal.User.PushSubscription.id;
        localStorage.setItem('p2p_my_push_id', myPushId);
        addLog('Фоновые пуш-уведомления включены!');
        syncAllPushIds();
      }
    });
  } else {
    addLog('OneSignal ещё загружается, попробуй через пару секунд');
  }
}

// Обмен Push ID с собеседниками через Firebase
async function syncRoomPushIds(room) {
  const dbUrl = document.getElementById('db-url').value.trim().replace(/\/$/, '');
  if (!dbUrl || !myPushId) return null;

  const pushEndpoint = `${dbUrl}/push_ids/${encodeURIComponent(room)}.json`;
  try {
    const res = await fetch(pushEndpoint);
    const data = (await res.json()) || {};

    if (!data[myPushId]) {
      await fetch(pushEndpoint, {
        method: 'PATCH',
        body: JSON.stringify({ [myPushId]: true })
      });
    }

    const peerIds = Object.keys(data).filter(id => id !== myPushId);
    return peerIds.length > 0 ? peerIds[0] : null;
  } catch {
    return null;
  }
}

async function syncAllPushIds() {
  for (let c of contacts) {
    const peerId = await syncRoomPushIds(c.room);
    if (peerId) {
      c.peerPushId = peerId;
    }
  }
  localStorage.setItem('p2p_contacts', JSON.stringify(contacts));
}

// Отправка Push-уведомления через OneSignal
async function sendPushToPeer(peerPushId, roomName) {
  if (!peerPushId || !ONESIGNAL_REST_KEY || ONESIGNAL_REST_KEY.includes("ВСТАВЬТЕ")) return;

  const baseUrl = window.location.href.split('?')[0];
  const targetUrl = `${baseUrl}?room=${encodeURIComponent(roomName)}`;

  try {
    await fetch("https://onesignal.com", {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Authorization": `Key ${ONESIGNAL_REST_KEY}`
      },
      body: JSON.stringify({
        app_id: ONESIGNAL_APP_ID,
        include_subscription_ids: [peerPushId],
        headings: { "en": "Входящий вызов", "ru": "Входящий вызов" },
        contents: { "en": `Собеседник ждёт в комнате «${roomName}»`, "ru": `Собеседник ждёт в комнате «${roomName}»` },
        url: targetUrl
      })
    });
    addLog('Пуш-уведомление отправлено на устройство собеседника');
  } catch (e) {
    addLog('Не удалось отправить пуш: ' + e.message);
  }
}

function playBeep(isCall = false) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(isCall ? 880 : 620, ctx.currentTime);
    if (isCall) {
      osc.frequency.setValueAtTime(1100, ctx.currentTime + 0.15);
    }
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (isCall ? 0.4 : 0.2));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (isCall ? 0.4 : 0.2));
  } catch {}
}

function triggerAlert(title, body, isCall = false) {
  playBeep(isCall);
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    new Notification(title, { body });
  }
}

// --- СПИСОК КОМНАТ (КОНТАКТОВ) ---
async function addContact() {
  const dbUrl = document.getElementById('db-url').value.trim().replace(/\/$/, '');
  const room = document.getElementById('new-room-name').value.trim();
  const pass = document.getElementById('new-room-pass').value.trim();

  if (!dbUrl || !room || !pass) {
    addLog('Укажи ссылку на базу, имя комнаты и пароль!');
    return;
  }
  localStorage.setItem('p2p_db_url', dbUrl);

  const peerPushId = await syncRoomPushIds(room);

  const existing = contacts.findIndex(c => c.room === room);
  if (existing >= 0) {
    contacts[existing].pass = pass;
    if (peerPushId) contacts[existing].peerPushId = peerPushId;
  } else {
    contacts.push({ room, pass, status: 'Ожидание', peerPushId });
  }

  localStorage.setItem('p2p_contacts', JSON.stringify(contacts));
  document.getElementById('new-room-name').value = '';
  document.getElementById('new-room-pass').value = '';
  renderContacts();
}

function removeContact(room) {
  contacts = contacts.filter(c => c.room !== room);
  localStorage.setItem('p2p_contacts', JSON.stringify(contacts));
  renderContacts();
}

function renderContacts() {
  const list = document.getElementById('contacts-list');
  list.innerHTML = '';
  contacts.forEach((c) => {
    const div = document.createElement('div');
    const isRinging = c.status && c.status.includes('Ждёт');
    div.className = 'contact-item' + (isRinging ? ' ringing' : '') + (activeRoom === c.room ? ' active' : '');

    div.innerHTML = `
      <div class="contact-info" onclick="connectToContact('${c.room.replace(/'/g, "\\'")}')">
        <b>Комната: ${c.room}</b>
        <span class="contact-status">${c.status || 'Нажми для входа'}</span>
      </div>
      <button class="del-btn" onclick="removeContact('${c.room.replace(/'/g, "\\'")}')">✕</button>
    `;
    list.appendChild(div);
  });
}

async function scanAllRooms() {
  const dbUrl = document.getElementById('db-url').value.trim().replace(/\/$/, '');
  if (!dbUrl || contacts.length === 0) return;

  let updated = false;
  for (let c of contacts) {
    if (c.room === activeRoom && channel && channel.readyState === 'open') {
      if (c.status !== 'В сети (прямой канал)') {
        c.status = 'В сети (прямой канал)';
        updated = true;
      }
      continue;
    }

    try {
      const res = await fetch(`${dbUrl}/rooms/${encodeURIComponent(c.room)}.json`);
      const data = await res.json();
      if (data && data.offer && !data.answer) {
        if (!c.status.includes('Ждёт')) {
          c.status = '📞 Ждёт в комнате! Нажми для ответа';
          updated = true;
          if (!notifiedRooms[c.room]) {
            notifiedRooms[c.room] = true;
            triggerAlert('Входящий вызов / сообщение', `Собеседник ждёт в комнате «${c.room}»`, true);
          }
        }
      } else {
        if (c.status !== 'Тихо') {
          c.status = 'Тихо';
          notifiedRooms[c.room] = false;
          updated = true;
        }
      }
    } catch {}
  }

  if (updated) renderContacts();
}

function connectToContact(roomName) {
  const contact = contacts.find(c => c.room === roomName);
  if (!contact) return;
  notifiedRooms[roomName] = false;
  joinRoom(contact.room, contact.pass);
}

// --- ШИФРОВАНИЕ (AES-GCM) ---
async function deriveKey(password, room) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('salt-' + room), iterations: 100000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptString(str) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(str);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, encoded);
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(cipher), iv.length);
  let binary = '';
  for (let i = 0; i < combined.length; i++) binary += String.fromCharCode(combined[i]);
  return btoa(binary);
}


