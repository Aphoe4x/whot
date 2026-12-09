// Whot realtime server: serves the game surface and relays room actions.
// The same engine the browser plays with runs here, so rules never drift.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { createRoomManager, viewFor } from './rooms.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const staticCache = new Map();
const STATIC_TTL_MS = 5000;
const ACTION_WINDOW_MS = 1000;
const ACTION_LIMIT = 12;

const LIMITS = {
  create: { windowMs: 10 * 60 * 1000, max: 20, blockMs: 10 * 60 * 1000 },
  joinFail: { windowMs: 10 * 60 * 1000, max: 30, blockMs: 10 * 60 * 1000 },
  resumeFail: { windowMs: 10 * 60 * 1000, max: 30, blockMs: 10 * 60 * 1000 },
  maxSocketsPerIp: 20,
  maxRoomsPerIp: 10,
};

function clientIp(socket) {
  const xf = socket.handshake && socket.handshake.headers
    ? socket.handshake.headers['x-forwarded-for']
    : '';
  const first = String(xf || '').split(',')[0].trim();
  return first || socket.handshake.address || 'unknown';
}

function createLimiter(conf) {
  const entries = new Map();
  function get(key) {
    const now = Date.now();
    let e = entries.get(key);
    if (!e || (e.blockedUntil && e.blockedUntil <= now && e.times.length === 0)) {
      e = { times: [], blockedUntil: 0 };
      entries.set(key, e);
    }
    e.times = e.times.filter(function (t) { return now - t < conf.windowMs; });
    if (e.blockedUntil && e.blockedUntil <= now) e.blockedUntil = 0;
    return e;
  }
  return {
    blocked(key) {
      const e = get(key);
      if (e.blockedUntil > Date.now()) {
        return Math.ceil((e.blockedUntil - Date.now()) / 1000);
      }
      return 0;
    },
    hit(key) {
      const e = get(key);
      const now = Date.now();
      if (e.blockedUntil > now) return Math.ceil((e.blockedUntil - now) / 1000);
      e.times.push(now);
      if (e.times.length > conf.max) {
        e.blockedUntil = now + conf.blockMs;
        e.times = [];
        return Math.ceil(conf.blockMs / 1000);
      }
      return 0;
    },
    clear(key) {
      entries.delete(key);
    },
    purge() {
      const now = Date.now();
      for (const [key, e] of entries) {
        e.times = e.times.filter(function (t) { return now - t < conf.windowMs; });
        if ((!e.blockedUntil || e.blockedUntil <= now) && e.times.length === 0) {
          entries.delete(key);
        }
      }
    },
  };
}

const BASE_SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

// The page loads fonts from Google and the Socket.IO client from Render, so
// the policy has to name both. localhost gets ws:// for local play; the
// production hosts are all HTTPS/WSS.
function securityHeaders(req) {
  const host = String((req.headers && req.headers.host) || '');
  const dev = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const connect = ["'self'", 'https://whot-okjn.onrender.com', 'wss://whot-okjn.onrender.com'];
  if (dev) connect.push('ws://localhost:*', 'ws://127.0.0.1:*');
  const csp = [
    "default-src 'self'",
    "script-src 'self' https://whot-okjn.onrender.com",
    'connect-src ' + connect.join(' '),
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  return Object.assign({}, BASE_SECURITY, { 'Content-Security-Policy': csp });
}

function sendText(res, req, status, message) {
  res.writeHead(status, Object.assign(securityHeaders(req), {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  }));
  res.end(message);
}

function sendJson(res, req, status, payload) {
  res.writeHead(status, Object.assign(securityHeaders(req), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }));
  res.end(JSON.stringify(payload));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

// Only the game surface is public: index, styles, the js modules. Server
// sources, tests and dotfiles stay off the wire.
function serveStatic(req, res) {
  (async function () {
    let path;
    try {
      const url = new URL(req.url, 'http://localhost');
      path = decodeURIComponent(url.pathname);
    } catch {
      sendText(res, req, 400, 'Bad request');
      return;
    }
    if (path === '/' || path === '/index.html') path = '/index.html';
    const allowed = path === '/index.html' ||
      path === '/style.css' ||
      /^\/js\/[a-z0-9-]+\.js$/.test(path);
    if (!allowed) {
      sendText(res, req, 404, 'Not found');
      return;
    }
    const file = join(ROOT, normalize(path));
    if (!file.startsWith(ROOT)) {
      sendText(res, req, 403, 'Forbidden');
      return;
    }
    const cached = staticCache.get(file);
    let body;
    if (cached && Date.now() - cached.at < STATIC_TTL_MS) {
      body = cached.body;
    } else {
      try {
        body = await readFile(file);
        staticCache.set(file, { body: body, at: Date.now() });
      } catch {
        sendText(res, req, 404, 'Not found');
        return;
      }
    }
    const isHtml = extname(path) === '.html';
    res.writeHead(200, Object.assign(securityHeaders(req), {
      'Content-Type': MIME[extname(path)] || 'application/octet-stream',
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=60',
    }));
    res.end(body);
  })();
}

function reply(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

export function startServer(opts) {
  opts = opts || {};
  const http = createServer(function (req, res) {
    if (req.method === 'GET' && String(req.url || '').split('?')[0] === '/healthz') {
      sendJson(res, req, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        rooms: manager.rooms.size,
      });
      return;
    }
    serveStatic(req, res);
  });
  // The GitHub Pages build and the start.ng build load Socket.IO from here,
  // so both origins are allowed alongside local dev and this service itself.
  const io = new Server(http, {
    serveClient: true,
    transports: ['websocket', 'polling'],
    perMessageDeflate: false,
    maxHttpBufferSize: 100000,
    pingInterval: 25000,
    pingTimeout: 20000,
    connectTimeout: 20000,
    cors: {
      origin: [
        'https://aphoe4x.github.io',
        'https://naija-whot.start.ng',
        'https://whot-okjn.onrender.com',
        /^http:\/\/localhost:\d+$/,
      ],
    },
  });
  const manager = createRoomManager({ rng: opts.rng, maxRooms: opts.maxRooms });
  const seatSock = new Map(); // "CODE:seat" -> socket
  const createLimit = createLimiter(opts.createLimit || LIMITS.create);
  const joinFailLimit = createLimiter(opts.joinFailLimit || LIMITS.joinFail);
  const resumeFailLimit = createLimiter(opts.resumeFailLimit || LIMITS.resumeFail);
  const socketsByIp = new Map();
  const maxSocketsPerIp = opts.maxSocketsPerIp == null ? LIMITS.maxSocketsPerIp : opts.maxSocketsPerIp;
  const maxRoomsPerIp = opts.maxRoomsPerIp == null ? LIMITS.maxRoomsPerIp : opts.maxRoomsPerIp;

  function waitMsg(seconds) {
    const mins = Math.ceil(seconds / 60);
    return 'Too many attempts. Try again in ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.';
  }

  function logEvent(name, detail) {
    console.warn('[whot] ' + name + (detail ? ' ' + detail : ''));
  }

  // Any handler that throws replies with a friendly error instead of letting
  // the exception reach the process. One bad payload must not kill the server.
  function on(socket, event, fn) {
    socket.on(event, function (payload, ack) {
      try {
        fn(payload, ack);
      } catch (err) {
        console.error('[whot] ' + event + ' failed: ' +
          (err && err.stack ? err.stack : String(err)));
        reply(ack, { error: 'Something went wrong' });
      }
    });
  }

  const key = function (code, seat) { return code + ':' + seat; };

  function eachSeat(room, fn) {
    for (const p of room.players) {
      const s = seatSock.get(key(room.code, p.seat));
      if (s) fn(s, p);
    }
  }

  function sendState(room, events) {
    eachSeat(room, function (s, p) {
      s.emit('state', { view: viewFor(room.state, p.seat), events: events || [] });
    });
  }

  function sendOpponent(room, exceptSeat, payload) {
    eachSeat(room, function (s, p) {
      if (p.seat !== exceptSeat) s.emit('opponent', payload);
    });
  }

  function bind(socket, room, player) {
    socket.data.code = room.code;
    socket.data.playerId = player.id;
    seatSock.set(key(room.code, player.seat), socket);
  }

  function current(socket) {
    const room = manager.get(socket.data.code);
    if (!room) return {};
    const player = room.players.find(function (p) { return p.id === socket.data.playerId; });
    if (!player) return {};
    return { room: room, player: player };
  }

  function ownsSeat(socket, room, player) {
    return seatSock.get(key(room.code, player.seat)) === socket;
  }

  // Drop any room this socket was holding before it creates, joins or resumes
  // another one. Without this, repeated create calls orphan rooms in memory.
  function detach(socket, exceptCode) {
    const now = current(socket);
    if (!now.room || !now.player) return;
    if (exceptCode && now.room.code === exceptCode) return;
    seatSock.delete(key(now.room.code, now.player.seat));
    manager.leave(now.room, now.player);
    sendOpponent(now.room, now.player.seat, { connected: false });
    socket.data.code = null;
    socket.data.playerId = null;
  }

  io.on('connection', function (socket) {
    const ip = clientIp(socket);
    const ipCount = (socketsByIp.get(ip) || 0) + 1;
    socketsByIp.set(ip, ipCount);
    if (maxSocketsPerIp > 0 && ipCount > maxSocketsPerIp) {
      socketsByIp.set(ip, ipCount - 1);
      logEvent('socket-limit', 'ip=' + ip);
      socket.emit('error', { error: 'Too many connections. Try again later.' });
      socket.disconnect(true);
      return;
    }

    on(socket, 'create', function (payload, ack) {
      const blocked = createLimit.blocked(ip);
      if (blocked) return reply(ack, { error: waitMsg(blocked) });
      if (maxRoomsPerIp > 0 && manager.countRoomsForIp(ip) >= maxRoomsPerIp) {
        return reply(ack, { error: 'You already have a few rooms open. Close one first.' });
      }
      const waited = createLimit.hit(ip);
      if (waited) {
        logEvent('create-limit', 'ip=' + ip);
        return reply(ack, { error: waitMsg(waited) });
      }
      const body = payload || {};
      const made = manager.create(body.name, body.rules, { ip: ip });
      if (made.error) return reply(ack, made);
      detach(socket);
      bind(socket, made.room, made.player);
      reply(ack, { ok: true, code: made.room.code, playerId: made.player.id, seat: made.player.seat });
    });

    on(socket, 'join', function (payload, ack) {
      const blocked = joinFailLimit.blocked(ip);
      if (blocked) return reply(ack, { error: waitMsg(blocked) });
      const res = manager.join(payload && payload.code, payload && payload.name, { ip: ip });
      if (res.error) {
        const waited = joinFailLimit.hit(ip);
        if (waited) logEvent('join-limit', 'ip=' + ip);
        return reply(ack, { error: waited ? waitMsg(waited) : res.error });
      }
      joinFailLimit.clear(ip);
      detach(socket, res.room.code);
      bind(socket, res.room, res.player);
      reply(ack, { ok: true, code: res.room.code, playerId: res.player.id, seat: res.player.seat });
      sendState(res.room); // both seats get the fresh game
    });

    on(socket, 'resume', function (payload, ack) {
      const blocked = resumeFailLimit.blocked(ip);
      if (blocked) return reply(ack, { error: waitMsg(blocked) });
      const res = manager.resume(payload && payload.code, payload && payload.playerId);
      if (res.error) {
        const waited = resumeFailLimit.hit(ip);
        if (waited) logEvent('resume-limit', 'ip=' + ip);
        return reply(ack, { error: waited ? waitMsg(waited) : res.error });
      }
      resumeFailLimit.clear(ip);
      detach(socket, res.room.code);
      bind(socket, res.room, res.player);
      reply(ack, { ok: true, seat: res.player.seat, hasState: !!res.room.state });
      sendOpponent(res.room, res.player.seat, { connected: true });
      if (res.room.state) sendState(res.room);
    });

    on(socket, 'action', function (action, ack) {
      const nowMs = Date.now();
      const recent = (socket.data.actionTimes || []).filter(function (t) {
        return nowMs - t < ACTION_WINDOW_MS;
      });
      if (recent.length >= ACTION_LIMIT) {
        socket.data.actionTimes = recent;
        return reply(ack, { error: 'Too many moves. Slow down.' });
      }
      recent.push(nowMs);
      socket.data.actionTimes = recent;
      const now = current(socket);
      if (!now.room || !now.player) return reply(ack, { error: 'Not in a room' });
      if (!ownsSeat(socket, now.room, now.player)) return reply(ack, { error: 'Session moved' });
      const res = manager.action(now.room, now.player, action);
      if (res.error) return reply(ack, res);
      reply(ack, { ok: true });
      sendState(now.room, res.events);
    });

    on(socket, 'nextRound', function (_payload, ack) {
      const now = current(socket);
      if (!now.room || !now.player) return reply(ack, { error: 'Not in a room' });
      if (!ownsSeat(socket, now.room, now.player)) return reply(ack, { error: 'Session moved' });
      const res = manager.nextRound(now.room);
      if (res.error) return reply(ack, res);
      reply(ack, { ok: true });
      sendState(now.room, ['New round. Place your cards.']);
    });

    on(socket, 'leave', function () {
      detach(socket);
    });

    on(socket, 'disconnect', function () {
      const count = (socketsByIp.get(ip) || 1) - 1;
      if (count > 0) socketsByIp.set(ip, count);
      else socketsByIp.delete(ip);
      const now = current(socket);
      if (!now.room || !now.player) return;
      if (!ownsSeat(socket, now.room, now.player)) return;
      seatSock.delete(key(now.room.code, now.player.seat));
      manager.disconnect(now.room, now.player);
      sendOpponent(now.room, now.player.seat, { connected: false });
    });
  });

  const purgeTimer = setInterval(function () {
    manager.purge();
    createLimit.purge();
    joinFailLimit.purge();
    resumeFailLimit.purge();
  }, 10 * 60 * 1000);
  if (purgeTimer.unref) purgeTimer.unref();

  return new Promise(function (resolve) {
    http.listen(opts.port == null ? 0 : opts.port, function () {
      resolve({
        http: http,
        io: io,
        port: http.address().port,
        close: function () {
          clearInterval(purgeTimer);
          return new Promise(function (done) {
            io.close(function () { http.close(done); });
          });
        },
      });
    });
  });
}

const invokedAsMain = process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === normalize(process.argv[1]).toLowerCase();
if (invokedAsMain) {
  const port = Number(process.env.PORT) || 3000;
  startServer({ port: port }).then(function (s) {
    console.log('[whot] listening on http://localhost:' + s.port);
    let closing = false;
    function shutdown(signal) {
      if (closing) return;
      closing = true;
      console.log('[whot] ' + signal + ' received, closing');
      const timer = setTimeout(function () { process.exit(1); }, 10000);
      if (timer.unref) timer.unref();
      s.close().then(function () { process.exit(0); }).catch(function () { process.exit(1); });
    }
    process.on('SIGTERM', function () { shutdown('SIGTERM'); });
    process.on('SIGINT', function () { shutdown('SIGINT'); });
  });
}
