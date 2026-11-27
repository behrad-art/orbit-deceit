const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

const STATIONS = [
  { id: 'nav',     name: 'ناوبری',   x: 180, y: 140 },
  { id: 'med',     name: 'درمان',    x: 820, y: 140 },
  { id: 'elec',    name: 'برق',      x: 180, y: 560 },
  { id: 'reactor', name: 'راکتور',   x: 820, y: 560 },
  { id: 'comm',    name: 'ارتباطات', x: 500, y: 350 }
];

const KILL_COOLDOWN = 20000;
const SABOTAGE_TIME = 30000;
const MEETING_TIME = 30000;

function makeCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function publicRoom(room) {
  const players = Object.values(room.players).map(p => ({
    id: p.id,
    name: p.name,
    color: p.color,
    skin: p.skin,
    character: p.character,
    x: p.x,
    y: p.y,
    alive: p.alive,
    tasks: (p.tasks || []).length
  }));

  let done = 0;
  let total = 0;

  for (const p of Object.values(room.players)) {
    if (p.role === 'crew') {
      total += STATIONS.length;
      done += (p.tasks || []).length;
    }
  }

  return {
    code: room.code,
    state: room.state,
    host: room.host,
    players,
    tasksDone: done,
    tasksTotal: total,
    bodies: room.bodies,
    sabotage: room.sabotage
      ? { active: room.sabotage.active, remaining: Math.max(0, Math.ceil((room.sabotage.ends - Date.now()) / 1000)) }
      : null,
    winner: room.winner || null,
    reason: room.reason || null,
    meetingEnds: room.meetingEnds || null
  };
}

function broadcast(room) {
  io.to(room.code).emit('room', publicRoom(room));
}

function addPlayer(socket, data) {
  const room = rooms[socket.data.room];
  if (!room) return;
  room.players[socket.id] = {
    id: socket.id,
    name: String(data.name || 'بازیکن').slice(0, 16),
    color: data.color || '#ff4d4d',
    skin: data.skin || 'default',
    character: data.character || 'آرین',
    x: 500 + Math.random() * 100 - 50,
    y: 350 + Math.random() * 100 - 50,
    alive: true,
    tasks: [],
    role: null,
    lastKill: 0
  };
}

function resetPositions(room) {
  for (const p of Object.values(room.players)) {
    p.x = 500 + Math.random() * 140 - 70;
    p.y = 350 + Math.random() * 140 - 70;
  }
}

function endGame(room, winner, reason) {
  if (room.state === 'ended') return;
  room.state = 'ended';
  room.winner = winner;
  room.reason = reason;
  if (room.meetingTimer) {
    clearTimeout(room.meetingTimer);
    room.meetingTimer = null;
  }
  broadcast(room);
}

function checkTasks(room) {
  let total = 0;
  let done = 0;
  for (const p of Object.values(room.players)) {
    if (p.role === 'crew') {
      total += STATIONS.length;
      done += (p.tasks || []).length;
    }
  }
  if (total > 0 && done >= total) {
    endGame(room, 'crew', 'همه وظایف انجام شد');
    return true;
  }
  return false;
}

function checkWin(room) {
  if (room.state !== 'playing') return false;
  const alive = Object.values(room.players).filter(p => p.alive);
  const imp = alive.filter(p => p.role === 'impostor').length;
  const crew = alive.filter(p => p.role === 'crew').length;

  if (imp === 0) { endGame(room, 'crew', 'همه خیانتکارها حذف شدند'); return true; }
  if (imp >= crew) { endGame(room, 'impostor', 'تعداد خیانتکارها برابر خدمه شد'); return true; }
  return false;
}

function startMeeting(room, reason) {
  if (room.state !== 'playing') return;
  room.state = 'meeting';
  room.votes = {};
  room.meetingEnds = Date.now() + MEETING_TIME;
  broadcast(room);
  if (room.meetingTimer) clearTimeout(room.meetingTimer);
  room.meetingTimer = setTimeout(() => finalizeMeeting(room), MEETING_TIME);
}

function finalizeMeeting(room) {
  if (room.state !== 'meeting') return;
  const counts = {};
  for (const v of Object.values(room.votes)) counts[v] = (counts[v] || 0) + 1;

  let max = 0, target = null, tie = false;
  for (const [k, v] of Object.entries(counts)) {
    if (v > max) { max = v; target = k; tie = false; }
    else if (v === max) tie = true;
  }

  let msg = 'رأی کافی نبود؛ کسی اخراج نشد.';
  if (target && target !== 'skip' && !tie && room.players[target]?.alive) {
    room.players[target].alive = false;
    msg = room.players[target].name + ' اخراج شد.';
  } else if (target === 'skip' && !tie) {
    msg = 'اکثریت رأی به رد کردن دادند.';
  }

  room.state = 'playing';
  room.votes = {};
  room.bodies = [];
  room.meetingEnds = null;
  resetPositions(room);
  broadcast(room);
  io.to(room.code).emit('meetingEnd', { message: msg });
  if (!checkWin(room)) checkTasks(room);
}

io.on('connection', socket => {
  socket.on('createRoom', data => {
    let code;
    do { code = makeCode(); } while (rooms[code]);

    const room = {
      code, host: socket.id, players: {}, state: 'lobby',
      bodies: [], sabotage: null, votes: {}, meetingTimer: null,
      meetingEnds: null, winner: null, reason: null
    };
    rooms[code] = room;
    socket.data.room = code;
    socket.join(code);
    addPlayer(socket, data);
    socket.emit('joined', { id: socket.id, code });
    broadcast(room);
  });

  socket.on('joinRoom', data => {
    const code = String(data.room || '').trim().toUpperCase();
    const room = rooms[code];
    if (!room) return socket.emit('toast', 'اتاق پیدا نشد.');
    if (room.state !== 'lobby') return socket.emit('toast', 'این اتاق وسط بازی است.');
    socket.data.room = code;
    socket.join(code);
    addPlayer(socket, data);
    socket.emit('joined', { id: socket.id, code });
    broadcast(room);
  });

  socket.on('start', () => {
    const room = rooms[socket.data.room];
    if (!room || room.host !== socket.id || room.state !== 'lobby') return;
    const ids = Object.keys(room.players);
    if (ids.length < 2) return socket.emit('toast', 'حداقل ۲ بازیکن لازم است.');

    for (const id of ids) {
      const p = room.players[id];
      p.role = null; p.alive = true; p.tasks = []; p.lastKill = 0;
    }

    const impCount = ids.length >= 8 ? 2 : 1;
    shuffle([...ids]).slice(0, impCount).forEach(id => { room.players[id].role = 'impostor'; });
    for (const id of ids) {
      if (!room.players[id].role) room.players[id].role = 'crew';
      io.to(id).emit('role', { role: room.players[id].role, character: room.players[id].character });
    }

    room.state = 'playing';
    room.bodies = []; room.sabotage = null; room.votes = {};
    room.winner = null; room.reason = null;
    resetPositions(room);
    broadcast(room);
  });

  socket.on('move', data => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    p.x = Math.max(0, Math.min(1000, Number(data.x) || 0));
    p.y = Math.max(0, Math.min(700, Number(data.y) || 0));
    const out = {};
    for (const q of Object.values(room.players)) out[q.id] = { x: q.x, y: q.y, alive: q.alive };
    io.to(room.code).emit('positions', out);
  });

  socket.on('task', stationId => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || p.role !== 'crew') return;
    const st = STATIONS.find(s => s.id === stationId);
    if (!st) return;
    if (dist(p, st) > 70) return;

    if (st.id === 'reactor' && room.sabotage?.active) {
      room.sabotage.active = false;
      broadcast(room);
      io.to(room.code).emit('toast', 'خرابکاری راکتور رفع شد.');
      return;
    }

    if (!p.tasks.includes(st.id)) {
      p.tasks.push(st.id);
      broadcast(room);
      checkTasks(room);
    }
  });

  socket.on('kill', targetId => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'playing') return;
    const killer = room.players[socket.id];
    const target = room.players[targetId];
    if (!killer || !target) return;
    if (!killer.alive || killer.role !== 'impostor') return;
    if (!target.alive || target.role === 'impostor') return;
    if (Date.now() - killer.lastKill < KILL_COOLDOWN) return;
    if (dist(killer, target) > 70) return;

    target.alive = false;
    killer.lastKill = Date.now();
    room.bodies.push({ x: target.x, y: target.y, id: target.id });
    broadcast(room);
    io.to(room.code).emit('toast', target.name + ' حذف شد.');
    if (!checkWin(room)) checkTasks(room);
  });

  socket.on('report', () => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    const body = room.bodies.find(b => dist(p, b) < 80);
    if (!body) return;
    startMeeting(room, 'جسد گزارش شد');
  });

  socket.on('sabotage', () => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || p.role !== 'impostor') return;
    if (room.sabotage?.active) return;

    room.sabotage = { active: true, ends: Date.now() + SABOTAGE_TIME };
    broadcast(room);

    setTimeout(() => {
      if (room.sabotage?.active && room.state === 'playing') {
        endGame(room, 'impostor', 'خرابکاری رفع نشد');
      }
    }, SABOTAGE_TIME);
  });

  socket.on('vote', target => {
    const room = rooms[socket.data.room];
    if (!room || room.state !== 'meeting') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    if (target !== 'skip' && !room.players[target]?.alive) return;
    room.votes[socket.id] = target;
    broadcast(room);
  });

  socket.on('chat', text => {
    const room = rooms[socket.data.room];
    if (!room) return;
    const p = room.players[socket.id];
    if (!p) return;
    io.to(room.code).emit('chat', { name: p.name, text: String(text).slice(0, 120), id: socket.id });
  });

  socket.on('reset', () => {
    const room = rooms[socket.data.room];
    if (!room || room.host !== socket.id) return;
    room.state = 'lobby';
    room.bodies = []; room.sabotage = null; room.votes = {};
    room.winner = null; room.reason = null; room.meetingEnds = null;
    for (const p of Object.values(room.players)) {
      p.role = null; p.alive = true; p.tasks = []; p.lastKill = 0;
    }
    broadcast(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.data.room];
    if (!room) return;
    delete room.players[socket.id];
    if (room.host === socket.id) {
      const next = Object.keys(room.players)[0];
      if (next) room.host = next;
    }
    if (Object.keys(room.players).length === 0) { delete rooms[room.code]; return; }
    if (room.state === 'playing') checkWin(room);
    broadcast(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Orbit Deceit running on http://localhost:' + PORT);
});