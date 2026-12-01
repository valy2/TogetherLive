require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const cors = require('cors');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.JWT_SECRET || '';
if (SECRET.length < 24) {
  console.error('Configurează JWT_SECRET (minimum 24 caractere) în .env');
  process.exit(1);
}

const allowedOrigin = process.env.PUBLIC_ORIGIN || true;
const io = new Server(server, { cors: { origin: allowedOrigin } });
const db = new Database(path.join(__dirname, 'data.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    country TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    blocked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_by INTEGER,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    room_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS blocked_countries (country TEXT PRIMARY KEY);
`);

const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const adminPassword = String(process.env.ADMIN_PASSWORD || '');
if (adminEmail && adminPassword) {
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail);
  if (!existing) {
    db.prepare('INSERT INTO users(name,email,password,country,role) VALUES(?,?,?,?,?)')
      .run('Administrator', adminEmail, bcrypt.hashSync(adminPassword, 12), 'România', 'admin');
  } else {
    db.prepare("UPDATE users SET role='admin' WHERE email=?").run(adminEmail);
  }
}
if (db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n === 0) {
  db.prepare('INSERT INTO rooms(name,description) VALUES(?,?)')
    .run('Camera principală', 'Bine ai venit în Together Live!');
}

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: allowedOrigin }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

const publicUser = u => ({
  id: u.id, name: u.name, email: u.email, country: u.country,
  role: u.role, blocked: Boolean(u.blocked)
});
function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(payload.id);
    if (!user || user.blocked || isBlockedCountry(user.country)) {
      return res.status(401).json({ error: 'Cont indisponibil sau fără acces' });
    }
    req.user = publicUser(user);
    next();
  } catch {
    res.status(401).json({ error: 'Autentificare necesară' });
  }
}
function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Acces rezervat administratorului' });
  next();
}
function isBlockedCountry(country) {
  return Boolean(db.prepare('SELECT country FROM blocked_countries WHERE lower(country)=lower(?)').get(String(country || '').trim()));
}

app.post('/api/register', (req, res) => {
  const { name, email, password, country } = req.body || {};
  const cleanName = String(name || '').trim().slice(0, 50);
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCountry = String(country || '').trim().slice(0, 60);
  if (!cleanName || !cleanEmail || !cleanCountry || String(password || '').length < 8) {
    return res.status(400).json({ error: 'Completează toate câmpurile. Parola trebuie să aibă minimum 8 caractere.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ error: 'Adresa de e-mail nu este validă.' });
  if (isBlockedCountry(cleanCountry)) return res.status(403).json({ error: 'Înregistrările din această țară sunt momentan restricționate.' });
  try {
    const info = db.prepare('INSERT INTO users(name,email,password,country) VALUES(?,?,?,?)')
      .run(cleanName, cleanEmail, bcrypt.hashSync(String(password), 12), cleanCountry);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
    res.status(201).json({ token: jwt.sign({ id: user.id }, SECRET, { expiresIn: '7d' }), user: publicUser(user) });
  } catch (error) {
    if (String(error.code || '').includes('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'Adresa de e-mail este deja folosită.' });
    console.error(error);
    res.status(500).json({ error: 'Nu am putut crea contul.' });
  }
});

app.post('/api/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'E-mail sau parolă incorectă' });
  if (user.blocked) return res.status(403).json({ error: 'Contul este blocat' });
  if (isBlockedCountry(user.country)) return res.status(403).json({ error: 'Accesul din țara contului este restricționat' });
  res.json({ token: jwt.sign({ id: user.id }, SECRET, { expiresIn: '7d' }), user: publicUser(user) });
});

app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));
app.get('/api/rooms', auth, (req, res) => {
  res.json({ rooms: db.prepare('SELECT id,name,description FROM rooms ORDER BY id').all() });
});
app.get('/api/rooms/:id/messages', auth, (req, res) => {
  const roomId = Number(req.params.id);
  if (!Number.isInteger(roomId) || !db.prepare('SELECT id FROM rooms WHERE id=?').get(roomId)) {
    return res.status(404).json({ error: 'Camera nu există.' });
  }
  const messages = db.prepare(`SELECT m.id,m.text,m.created_at,u.name
    FROM messages m JOIN users u ON u.id=m.user_id
    WHERE m.room_id=? ORDER BY m.id DESC LIMIT 100`).all(roomId).reverse();
  res.json({ messages });
});
app.post('/api/rooms', auth, admin, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const description = String(req.body?.description || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'Numele camerei este obligatoriu' });
  const result = db.prepare('INSERT INTO rooms(name,description,created_by) VALUES(?,?,?)').run(name, description, req.user.id);
  res.status(201).json({ id: result.lastInsertRowid });
});
app.get('/api/admin/users', auth, admin, (req, res) => {
  res.json({ users: db.prepare('SELECT id,name,email,country,role,blocked,created_at FROM users ORDER BY id DESC').all() });
});
app.post('/api/admin/users/:id/block', auth, admin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'ID invalid.' });
  if (id === req.user.id) return res.status(400).json({ error: 'Nu îți poți bloca propriul cont' });
  const result = db.prepare('UPDATE users SET blocked=? WHERE id=?').run(req.body?.blocked ? 1 : 0, id);
  if (!result.changes) return res.status(404).json({ error: 'Utilizatorul nu există.' });
  if (req.body?.blocked) {
    for (const [socketId, profile] of online.entries()) {
      if (profile.id === id) io.sockets.sockets.get(socketId)?.disconnect(true);
    }
  }
  res.json({ ok: true });
});
app.get('/api/admin/countries', auth, admin, (req, res) => {
  res.json({ countries: db.prepare('SELECT country FROM blocked_countries ORDER BY country').all().map(row => row.country) });
});
app.post('/api/admin/countries', auth, admin, (req, res) => {
  const country = String(req.body?.country || '').trim().slice(0, 60);
  if (!country) return res.status(400).json({ error: 'Țara este obligatorie' });
  db.prepare('INSERT OR IGNORE INTO blocked_countries(country) VALUES(?)').run(country);
  for (const [socketId, profile] of online.entries()) {
    if (profile.country.toLowerCase() === country.toLowerCase()) io.sockets.sockets.get(socketId)?.disconnect(true);
  }
  res.json({ ok: true });
});
app.delete('/api/admin/countries/:country', auth, admin, (req, res) => {
  db.prepare('DELETE FROM blocked_countries WHERE lower(country)=lower(?)').run(decodeURIComponent(req.params.country));
  res.json({ ok: true });
});

const online = new Map();
io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token || '', SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(payload.id);
    if (!user || user.blocked || isBlockedCountry(user.country)) return next(new Error('Cont fără acces'));
    socket.user = { id: user.id };
    socket.profile = publicUser(user);
    next();
  } catch {
    next(new Error('Autentificare necesară'));
  }
});

io.on('connection', socket => {
  online.set(socket.id, socket.profile);

  socket.on('join-room', async ({ roomId } = {}) => {
    const id = Number(roomId);
    if (!Number.isInteger(id) || !db.prepare('SELECT id FROM rooms WHERE id=?').get(id)) return;
    if (socket.data.roomId) {
      const oldRoom = `room:${socket.data.roomId}`;
      socket.to(oldRoom).emit('peer-left', { peerId: socket.id });
      await socket.leave(oldRoom);
    }
    const roomName = `room:${id}`;
    await socket.join(roomName);
    socket.data.roomId = id;
    const members = Array.from(io.sockets.adapter.rooms.get(roomName) || []).filter(peerId => peerId !== socket.id);
    socket.emit('room-peers', members.map(peerId => ({ peerId, user: online.get(peerId) })).filter(item => item.user));
    socket.to(roomName).emit('peer-joined', { peerId: socket.id, user: socket.profile });
  });

  socket.on('leave-room', async () => {
    if (!socket.data.roomId) return;
    const roomName = `room:${socket.data.roomId}`;
    socket.to(roomName).emit('peer-left', { peerId: socket.id });
    await socket.leave(roomName);
    socket.data.roomId = null;
  });

  socket.on('chat-message', ({ text } = {}) => {
    const value = String(text || '').trim().slice(0, 1000);
    const roomId = socket.data.roomId;
    if (!value || !roomId) return;
    const result = db.prepare('INSERT INTO messages(room_id,user_id,text) VALUES(?,?,?)').run(roomId, socket.user.id, value);
    io.to(`room:${roomId}`).emit('chat-message', {
      id: result.lastInsertRowid, text: value, name: socket.profile.name,
      created_at: new Date().toISOString()
    });
  });

  for (const event of ['offer', 'answer', 'ice-candidate']) {
    socket.on(event, payload => {
      const target = String(payload?.to || '');
      if (!target || !socket.data.roomId) return;
      const targetSocket = io.sockets.sockets.get(target);
      if (!targetSocket || targetSocket.data.roomId !== socket.data.roomId) return;
      const safePayload = event === 'ice-candidate'
        ? { candidate: payload.candidate }
        : { [event]: payload[event] };
      if (!safePayload[event] && event !== 'ice-candidate') return;
      io.to(target).emit(event, { from: socket.id, ...safePayload });
    });
  }

  socket.on('disconnect', () => {
    online.delete(socket.id);
    if (socket.data.roomId) socket.to(`room:${socket.data.roomId}`).emit('peer-left', { peerId: socket.id });
  });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
server.listen(PORT, () => console.log(`Together Live rulează pe portul ${PORT}`));
