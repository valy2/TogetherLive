const $ = selector => document.querySelector(selector);
let token = localStorage.getItem('tl_token') || '';
let me = null;
let socket = null;
let currentRoom = null;
let localStream = new MediaStream();
const peers = new Map();
const iceConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let toastTimer;

function toast(message) {
  const element = $('#toast');
  if (!element) return;
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 3000);
}
function authHeaders() {
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...authHeaders(), ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Eroare ${response.status}`);
  return data;
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function showAuth(clearToken = true) {
  if (clearToken) {
    token = '';
    localStorage.removeItem('tl_token');
  }
  if (socket) socket.disconnect();
  socket = null;
  cleanupRoom(false);
  me = null;
  $('#auth-view').classList.remove('hidden');
  $('#app-view').classList.add('hidden');
  $('#header-user').textContent = '';
}
function showApp() {
  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  $('#header-user').textContent = `${me.name} · ${me.country}`;
  document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', me.role !== 'admin'));
  $('#profile-card').innerHTML = `<h3>${escapeHtml(me.name)}</h3><p>${escapeHtml(me.email)}</p><p>Țară: ${escapeHtml(me.country)}</p><p>Rol: ${me.role === 'admin' ? 'Administrator' : 'Membru'}</p>`;
  connectSocket();
  loadRooms();
}
async function authenticate(endpoint, form) {
  const data = Object.fromEntries(new FormData(form));
  const result = await api(endpoint, { method: 'POST', body: JSON.stringify(data) });
  token = result.token;
  localStorage.setItem('tl_token', token);
  me = result.user;
  showApp();
  form.reset();
}
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('#auth-error').textContent = '';
  try { await authenticate('/api/login', event.currentTarget); }
  catch (error) { $('#auth-error').textContent = error.message; }
});
$('#register-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('#auth-error').textContent = '';
  try { await authenticate('/api/register', event.currentTarget); }
  catch (error) { $('#auth-error').textContent = error.message; }
});
document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(tab => tab.classList.toggle('active', tab === button));
  $('#login-form').classList.toggle('hidden', button.dataset.tab !== 'login');
  $('#register-form').classList.toggle('hidden', button.dataset.tab !== 'register');
  $('#auth-error').textContent = '';
}));

async function loadRooms() {
  try {
    const { rooms } = await api('/api/rooms');
    $('#room-list').innerHTML = rooms.map(room => `<article class="room-card"><h3>${escapeHtml(room.name)}</h3><p>${escapeHtml(room.description || 'Cameră de conversație')}</p><button class="primary" data-room="${room.id}">Intră în cameră</button></article>`).join('');
    document.querySelectorAll('[data-room]').forEach(button => {
      button.addEventListener('click', () => {
        const room = rooms.find(item => item.id === Number(button.dataset.room));
        if (room) joinRoom(room.id, room.name);
      });
    });
  } catch (error) { toast(error.message); }
}
$('#refresh-rooms').addEventListener('click', loadRooms);

function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });
  socket.on('connect_error', error => toast(error.message || 'Conexiunea live a eșuat.'));
  socket.on('chat-message', message => addMessage(message.name, message.text));
  socket.on('room-peers', list => list.forEach(peer => createPeer(peer.peerId)));
  socket.on('peer-joined', peer => {
    createPeer(peer.peerId);
    toast(`${peer.user?.name || 'Un membru'} a intrat în cameră`);
  });
  socket.on('peer-left', ({ peerId }) => removePeer(peerId));
  socket.on('offer', async ({ from, offer }) => {
    const peer = createPeer(from);
    const pc = peer.pc;
    const readyForOffer = !peer.makingOffer && (pc.signalingState === 'stable' || peer.settingRemoteAnswer);
    const collision = !readyForOffer;
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) return;
    try {
      if (collision) await pc.setLocalDescription({ type: 'rollback' });
      await pc.setRemoteDescription(offer);
      await flushCandidates(peer);
      await pc.setLocalDescription();
      socket.emit('answer', { to: from, answer: pc.localDescription });
    } catch (error) { console.warn('Eroare la oferta WebRTC:', error); }
  });
  socket.on('answer', async ({ from, answer }) => {
    const peer = peers.get(from);
    if (!peer) return;
    try {
      peer.settingRemoteAnswer = true;
      await peer.pc.setRemoteDescription(answer);
      peer.settingRemoteAnswer = false;
      await flushCandidates(peer);
    } catch (error) { peer.settingRemoteAnswer = false; console.warn('Eroare la răspuns WebRTC:', error); }
  });
  socket.on('ice-candidate', async ({ from, candidate }) => {
    const peer = peers.get(from);
    if (!peer || !candidate) return;
    try {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(candidate);
      else peer.pendingCandidates.push(candidate);
    } catch (error) { if (!peer.ignoreOffer) console.warn('ICE candidate:', error); }
  });
}
async function flushCandidates(peer) {
  while (peer.pendingCandidates.length) {
    const candidate = peer.pendingCandidates.shift();
    try { await peer.pc.addIceCandidate(candidate); } catch (error) { if (!peer.ignoreOffer) console.warn(error); }
  }
}
function createPeer(peerId) {
  if (peers.has(peerId)) return peers.get(peerId);
  const pc = new RTCPeerConnection(iceConfig);
  const peer = {
    pc,
    polite: String(socket.id) > String(peerId),
    makingOffer: false,
    settingRemoteAnswer: false,
    ignoreOffer: false,
    pendingCandidates: [],
    remoteStream: new MediaStream()
  };
  peers.set(peerId, peer);
  pc.addTransceiver('audio', { direction: 'sendrecv' });
  pc.addTransceiver('video', { direction: 'sendrecv' });
  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      if (socket?.connected && currentRoom) socket.emit('offer', { to: peerId, offer: pc.localDescription });
    } catch (error) { console.warn('Negociere WebRTC:', error); }
    finally { peer.makingOffer = false; }
  };
  pc.onicecandidate = event => {
    if (event.candidate && socket?.connected) socket.emit('ice-candidate', { to: peerId, candidate: event.candidate });
  };
  pc.ontrack = event => {
    const track = event.track;
    if (!peer.remoteStream.getTracks().some(item => item.id === track.id)) peer.remoteStream.addTrack(track);
    let wrapper = document.getElementById(`remote-${peerId}`);
    if (!wrapper) {
      wrapper = document.createElement('div');
      wrapper.className = 'video-box';
      wrapper.id = `remote-${peerId}`;
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      const label = document.createElement('span');
      label.textContent = 'Participant';
      wrapper.append(video, label);
      $('#remote-videos').append(wrapper);
    }
    const video = wrapper.querySelector('video');
    video.srcObject = peer.remoteStream;
    video.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) removePeer(peerId);
  };
  return peer;
}
function removePeer(peerId) {
  const peer = peers.get(peerId);
  if (peer) peer.pc.close();
  peers.delete(peerId);
  document.getElementById(`remote-${peerId}`)?.remove();
}
async function joinRoom(id, name) {
  if (!socket?.connected) return toast('Se conectează serverul. Încearcă din nou în câteva secunde.');
  cleanupRoom(true);
  currentRoom = id;
  $('#current-room-name').textContent = name;
  $('#live-area').classList.remove('hidden');
  $('#chat-messages').innerHTML = '';
  socket.emit('join-room', { roomId: id });
  try {
    const data = await api(`/api/rooms/${id}/messages`);
    if (currentRoom === id) {
      $('#chat-messages').innerHTML = '';
      data.messages.forEach(message => addMessage(message.name, message.text));
    }
  } catch (error) { toast(error.message); }
  $('#live-area').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function addMessage(name, text) {
  const box = $('#chat-messages');
  const row = document.createElement('div');
  row.className = 'message';
  const author = document.createElement('b');
  author.textContent = name;
  const body = document.createElement('span');
  body.textContent = text;
  row.append(author, body);
  box.append(row);
  box.scrollTop = box.scrollHeight;
}
$('#chat-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = event.currentTarget.elements.message;
  const value = input.value.trim();
  if (value && socket?.connected && currentRoom) {
    socket.emit('chat-message', { text: value });
    input.value = '';
  }
});

async function toggleMedia(kind, button) {
  const activeTrack = localStream.getTracks().find(track => track.kind === kind && track.readyState === 'live');
  if (activeTrack) {
    activeTrack.stop();
    localStream.removeTrack(activeTrack);
    for (const peer of peers.values()) {
      const transceiver = peer.pc.getTransceivers().find(item => item.receiver.track.kind === kind);
      if (transceiver) await transceiver.sender.replaceTrack(null);
    }
    button.textContent = kind === 'video' ? 'Pornește camera' : 'Pornește microfonul';
  } else {
    if (!navigator.mediaDevices?.getUserMedia) return toast('Camera și microfonul necesită HTTPS sau localhost și permisiuni în browser.');
    try {
      const stream = await navigator.mediaDevices.getUserMedia(kind === 'video' ? { video: true, audio: false } : { video: false, audio: true });
      const track = stream.getTracks()[0];
      localStream.addTrack(track);
      for (const peer of peers.values()) {
        const transceiver = peer.pc.getTransceivers().find(item => item.receiver.track.kind === kind);
        if (transceiver) await transceiver.sender.replaceTrack(track);
      }
      button.textContent = kind === 'video' ? 'Oprește camera' : 'Oprește microfonul';
    } catch (error) {
      toast(error.name === 'NotAllowedError' ? 'Ai refuzat accesul. Permite camera sau microfonul în setările browserului.' : 'Nu pot accesa dispozitivul. Verifică permisiunile și conexiunea HTTPS.');
    }
  }
  $('#local-video').srcObject = localStream.getTracks().some(track => track.kind === 'video') ? localStream : null;
}
$('#camera-btn').addEventListener('click', () => toggleMedia('video', $('#camera-btn')));
$('#mic-btn').addEventListener('click', () => toggleMedia('audio', $('#mic-btn')));
function cleanupRoom(emitLeave = true) {
  if (emitLeave && socket?.connected && currentRoom) socket.emit('leave-room');
  for (const peerId of peers.keys()) removePeer(peerId);
  localStream.getTracks().forEach(track => track.stop());
  localStream = new MediaStream();
  $('#local-video').srcObject = null;
  $('#remote-videos').innerHTML = '';
  $('#live-area').classList.add('hidden');
  $('#camera-btn').textContent = 'Pornește camera';
  $('#mic-btn').textContent = 'Pornește microfonul';
  currentRoom = null;
}
$('#leave-room').addEventListener('click', () => cleanupRoom(true));

document.querySelectorAll('.side-link[data-panel]').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.side-link[data-panel]').forEach(item => item.classList.toggle('active', item === button));
  ['rooms', 'profile', 'admin'].forEach(panel => $(`#${panel}-panel`).classList.toggle('hidden', panel !== button.dataset.panel));
  if (button.dataset.panel === 'admin') loadAdmin();
}));
async function loadAdmin() {
  if (me?.role !== 'admin') return;
  try {
    const { users } = await api('/api/admin/users');
    $('#admin-users').innerHTML = users.map(user => `<div class="user-row"><span>${escapeHtml(user.name)}<br><small>${escapeHtml(user.email)} · ${escapeHtml(user.country)}</small></span><button class="secondary" data-block="${user.id}" data-state="${user.blocked ? 0 : 1}">${user.blocked ? 'Deblochează' : 'Blochează'}</button></div>`).join('') || '<p class="muted">Nu există membri.</p>';
    document.querySelectorAll('[data-block]').forEach(button => button.addEventListener('click', async () => {
      try {
        await api(`/api/admin/users/${button.dataset.block}/block`, { method: 'POST', body: JSON.stringify({ blocked: button.dataset.state === '1' }) });
        await loadAdmin();
      } catch (error) { toast(error.message); }
    }));
    const { countries } = await api('/api/admin/countries');
    $('#blocked-countries').innerHTML = countries.map(country => `<div class="country-row"><span>${escapeHtml(country)}</span><button class="secondary" data-unblock-country="${encodeURIComponent(country)}">Deblochează</button></div>`).join('') || '<p class="muted">Nu există țări blocate.</p>';
    document.querySelectorAll('[data-unblock-country]').forEach(button => button.addEventListener('click', async () => {
      try { await api(`/api/admin/countries/${button.dataset.unblockCountry}`, { method: 'DELETE' }); await loadAdmin(); }
      catch (error) { toast(error.message); }
    }));
  } catch (error) { toast(error.message); }
}
$('#country-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api('/api/admin/countries', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
    event.currentTarget.reset();
    await loadAdmin();
  } catch (error) { toast(error.message); }
});
$('#room-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api('/api/rooms', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
    event.currentTarget.reset();
    toast('Camera a fost creată.');
    await loadRooms();
  } catch (error) { toast(error.message); }
});
$('#logout').addEventListener('click', () => showAuth(true));

(async () => {
  if (!token) return showAuth(false);
  try {
    const data = await api('/api/me');
    me = data.user;
    showApp();
  } catch { showAuth(true); }
})();
