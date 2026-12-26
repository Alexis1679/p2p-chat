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
let currentFacingMode = 'user';

window.onload = () => {
  const savedDb = localStorage.getItem('p2p_db_url');
  if (savedDb) document.getElementById('db-url').value = savedDb;

  try {
    contacts = JSON.parse(localStorage.getItem('p2p_contacts') || '[]');
  } catch {
    contacts = [];
  }
  renderContacts();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  scannerTimer = setInterval(scanAllRooms, 3500);
};

function requestNotifPermission() {
  if (!('Notification' in window)) {
    addLog('Браузер не поддерживает системные уведомления');
    return;
  }
  Notification.requestPermission().then((perm) => {
    addLog(perm === 'granted' ? 'Уведомления включены!' : 'Уведомления отклонены в настройках браузера');
  });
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

function addContact() {
  const dbUrl = document.getElementById('db-url').value.trim().replace(/\/$/, '');
  const room = document.getElementById('new-room-name').value.trim();
  const pass = document.getElementById('new-room-pass').value.trim();

  if (!dbUrl || !room || !pass) {
    addLog('Укажи ссылку на базу, имя комнаты и пароль!');
    return;
  }
  localStorage.setItem('p2p_db_url', dbUrl);

  const existing = contacts.findIndex(c => c.room === room);
  if (existing >= 0) {
    contacts[existing].pass = pass;
  } else {
    contacts.push({ room, pass, status: 'Ожидание' });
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

async function decryptString(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const iv = bytes.slice(0, 12);
  const data = bytes.slice(12);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, data);
  return new TextDecoder().decode(decrypted);
}

async function joinRoom(room, pass) {
  const dbUrl = document.getElementById('db-url').value.trim().replace(/\/$/, '');
  if (!dbUrl || !room || !pass) return;

  localStorage.setItem('p2p_db_url', dbUrl);
  activeRoom = room;
  document.getElementById('active-room-label').innerText = room;
  renderContacts();

  cryptoKey = await deriveKey(pass, room);
  const roomEndpoint = `${dbUrl}/rooms/${encodeURIComponent(room)}.json`;

  addLog(`Вход в комнату «${room}»...`);
  if (pollTimer) clearInterval(pollTimer);
  if (pc) pc.close();
  endCallUI();

  pc = new RTCPeerConnection(rtcConfig);
  pc.ontrack = (e) => {
    const remoteVid = document.getElementById('remote-video');
    document.getElementById('media-box').style.display = 'block';
    if (e.streams && e.streams[0]) {
      remoteVid.srcObject = e.streams[0];
    } else {
      if (!remoteVid.srcObject) remoteVid.srcObject = new MediaStream();
      remoteVid.srcObject.addTrack(e.track);
    }
    remoteVid.play().catch(() => {});
  };

  try {
    const res = await fetch(roomEndpoint);
    const roomData = await res.json();

    if (roomData && roomData.offer && !roomData.answer) {
      addLog('Собеседник уже ждёт, подключаемся...');
      pc.ondatachannel = (e) => {
        channel = e.channel;
        setupChannel(roomEndpoint);
      };

      const offerJson = await decryptString(roomData.offer);
      await pc.setRemoteDescription(JSON.parse(offerJson));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      await waitIceGathering();
      const encryptedAnswer = await encryptString(JSON.stringify(pc.localDescription));
      await fetch(roomEndpoint, {
        method: 'PATCH',
        body: JSON.stringify({ answer: encryptedAnswer })
      });
    } else {
      addLog('Комната открыта. Ожидаем собеседника...');
      channel = pc.createDataChannel('chat');
      setupChannel(roomEndpoint);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      await waitIceGathering();
      const encryptedOffer = await encryptString(JSON.stringify(pc.localDescription));
      await fetch(roomEndpoint, {
        method: 'PUT',
        body: JSON.stringify({ offer: encryptedOffer, created: Date.now() })
      });

      pollTimer = setInterval(async () => {
        const check = await fetch(roomEndpoint);
        const data = await check.json();
        if (data && data.answer) {
          clearInterval(pollTimer);
          const answerJson = await decryptString(data.answer);
          await pc.setRemoteDescription(JSON.parse(answerJson));
        }
      }, 2000);
    }
  } catch (err) {
    addLog('Ошибка входа (проверь пароль или сеть): ' + err.message);
  }
}

function waitIceGathering() {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const check = () => {
      if (pc.iceGatheringState === 'complete') {
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(resolve, 2500);
  });
}
function setupChannel(roomEndpoint) {
  channel.onopen = async () => {
    addLog('Прямая защищённая связь установлена!');
    renderContacts();
    if (roomEndpoint) await fetch(roomEndpoint, { method: 'DELETE' });
  };
  channel.onclose = () => {
    addLog('Собеседник отключился');
    endCallUI();
    renderContacts();
  };
  channel.onmessage = async (e) => {
    try {
      const rawJson = await decryptString(e.data);
      const packet = JSON.parse(rawJson);

      if (packet.type === 'text') {
        addMessage(packet.text, 'peer');
        triggerAlert(`Новое сообщение (${activeRoom})`, packet.text, false);
      } else if (packet.type === 'file-chunk') {
        handleIncomingFileChunk(packet);
      } else if (packet.type === 'renegotiate-offer') {
        triggerAlert(`Входящий звонок (${activeRoom})`, 'Нажмите, чтобы ответить', true);
        const wantsVideo = packet.sdp && packet.sdp.sdp && packet.sdp.sdp.includes('m=video');

        if (wantsVideo && (!localStream || localStream.getVideoTracks().length === 0)) {
          try {
            localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { facingMode: currentFacingMode } });
            document.getElementById('local-video').srcObject = localStream;
            localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
          } catch {
            try {
              localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
              localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
            } catch {}
          }
        }

        await pc.setRemoteDescription(packet.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await sendPacket({ type: 'renegotiate-answer', sdp: pc.localDescription });
        document.getElementById('media-box').style.display = 'block';
      } else if (packet.type === 'renegotiate-answer') {
        await pc.setRemoteDescription(packet.sdp);
      } else if (packet.type === 'end-call') {
        endCallUI();
        addLog('Собеседник завершил звонок');
      }
    } catch {
      addLog('Ошибка обработки пакета');
    }
  };
}

async function sendPacket(obj) {
  if (!channel || channel.readyState !== 'open') return;
  const encrypted = await encryptString(JSON.stringify(obj));
  channel.send(encrypted);
}

async function sendMsg() {
  const input = document.getElementById('msg-input');
  const text = input.value.trim();
  if (!text || !channel || channel.readyState !== 'open') return;

  await sendPacket({ type: 'text', text });
  addMessage(text, 'me');
  input.value = '';
}

async function sendFile(file) {
  if (!file || !channel || channel.readyState !== 'open') {
    addLog('Сначала выбери комнату и дождись собеседника!');
    return;
  }

  const fileId = Math.random().toString(36).slice(2, 9);
  const chunkSize = 16384;
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const totalChunks = Math.ceil(bytes.length / chunkSize);

  addLog(`Отправка файла: ${file.name} (${Math.round(file.size / 1024)} КБ)...`);

  for (let i = 0; i < totalChunks; i++) {
    const slice = bytes.slice(i * chunkSize, (i + 1) * chunkSize);
    let bin = '';
    for (let j = 0; j < slice.length; j++) bin += String.fromCharCode(slice[j]);

    await sendPacket({
      type: 'file-chunk',
      fileId,
      name: file.name,
      mime: file.type,
      index: i,
      total: totalChunks,
      data: btoa(bin)
    });

    if (channel.bufferedAmount > 1048576) {
      await new Promise(r => setTimeout(r, 50));
    }
  }

  const localUrl = URL.createObjectURL(file);
  addFileMessage(file.name, file.type, localUrl, 'me');
  document.getElementById('file-input').value = '';
}

function handleIncomingFileChunk(pkt) {
  if (!incomingFiles[pkt.fileId]) {
    incomingFiles[pkt.fileId] = { chunks: new Array(pkt.total), received: 0, name: pkt.name, mime: pkt.mime };
    addLog(`Приём файла: ${pkt.name}...`);
  }

  const entry = incomingFiles[pkt.fileId];
  const bin = atob(pkt.data);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);

  entry.chunks[pkt.index] = arr;
  entry.received++;

  if (entry.received === pkt.total) {
    const blob = new Blob(entry.chunks, { type: pkt.mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    addFileMessage(entry.name, entry.mime, url, 'peer');
    triggerAlert(`Получен файл (${activeRoom})`, entry.name, false);
    delete incomingFiles[pkt.fileId];
  }
}

function addFileMessage(name, mime, url, type) {
  const chat = document.getElementById('chat');
  const div = document.createElement('div');
  div.className = 'msg ' + type;

  if (mime && mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    div.appendChild(img);
  }

  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.innerText = '📥 Скачать: ' + name;
  div.appendChild(link);

  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

async function startCall(withVideo) {
  if (!channel || channel.readyState !== 'open') {
    addLog('Сначала выбери комнату и дождись собеседника!');
    return;
  }

  let audioOnlyFallback = false;

  try {
    if (withVideo) {
      try {
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { facingMode: currentFacingMode } });
      } catch {
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        audioOnlyFallback = true;
        addLog('Камера не найдена — включён режим приёма видео + твой микрофон');
      }
    } else {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }

    document.getElementById('media-box').style.display = 'block';
    document.getElementById('local-video').srcObject = localStream;
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    if (audioOnlyFallback) {
      pc.addTransceiver('video', { direction: 'recvonly' });
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await sendPacket({ type: 'renegotiate-offer', sdp: pc.localDescription });
    addLog(withVideo && !audioOnlyFallback ? 'Видеозвонок запущен...' : 'Звонок запущен...');
  } catch (err) {
    addLog('Нет доступа к микрофону/камере: ' + err.message);
  }
}

async function switchCamera() {
  if (!localStream || !pc) return;
  const oldVideoTrack = localStream.getVideoTracks()[0];
  if (!oldVideoTrack) {
    addLog('Видеокамера не активна');
    return;
  }

  const currentDeviceId = oldVideoTrack.getSettings().deviceId;
  currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';

  oldVideoTrack.stop();

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');

    let constraints = { video: { facingMode: currentFacingMode } };

    if (videoDevices.length > 1) {
      const currentIndex = videoDevices.findIndex(d => d.deviceId === currentDeviceId);
      const nextDevice = videoDevices[(currentIndex + 1) % videoDevices.length];
      constraints = { video: { deviceId: { exact: nextDevice.deviceId } } };
    }

    const newStream = await navigator.mediaDevices.getUserMedia(constraints);
    const newVideoTrack = newStream.getVideoTracks()[0];

    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
    if (sender) {
      await sender.replaceTrack(newVideoTrack);
    }

    localStream.removeTrack(oldVideoTrack);
    localStream.addTrack(newVideoTrack);
    document.getElementById('local-video').srcObject = localStream;
    addLog('Камера переключена');
  } catch (err) {
    addLog('Ошибка переключения камеры: ' + err.message);
  }
}

async function endCall() {
  await sendPacket({ type: 'end-call' });
  endCallUI();
  addLog('Звонок завершён');
}

function endCallUI() {
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  document.getElementById('local-video').srcObject = null;
  document.getElementById('remote-video').srcObject = null;
  document.getElementById('media-box').style.display = 'none';
}

function addMessage(text, type) {
  const chat = document.getElementById('chat');
  const div = document.createElement('div');
  div.className = 'msg ' + type;
  div.innerText = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function addLog(text) {
  const chat = document.getElementById('chat');
  const div = document.createElement('div');
  div.className = 'sys';
  div.innerText = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}
