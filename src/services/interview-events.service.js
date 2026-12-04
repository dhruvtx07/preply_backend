/**
 * Lightweight per-user SSE event hub for background interview report updates.
 * Each authenticated browser tab opens GET /api/v1/interview/events and keeps
 * a low-overhead unidirectional stream. When a background job changes stage or
 * reaches a terminal state (ready/failed), only the owning user's open tabs
 * receive the small ping payload.
 */
const HEARTBEAT_MS = 25000;

const clientsByUser = new Map();

const writeEvent = (res, eventName, payload) => {
  const body = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  res.write(body);
  if (typeof res.flush === 'function') res.flush();
};

const removeClient = (userKey, entry) => {
  clearInterval(entry.heartbeat);
  clearTimeout(entry.expiry);
  const set = clientsByUser.get(userKey);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) clientsByUser.delete(userKey);
};

const subscribe = (userId, req, res, { expiresAt = null } = {}) => {
  const userKey = Number(userId);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
      if (typeof res.flush === 'function') res.flush();
    } catch {
      removeClient(userKey, entry);
    }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const entry = { res, heartbeat, expiry: null };
  if (!clientsByUser.has(userKey)) clientsByUser.set(userKey, new Set());
  clientsByUser.get(userKey).add(entry);

  try {
    writeEvent(res, 'connected', { ok: true, ts: new Date().toISOString() });
  } catch {
    removeClient(userKey, entry);
    return () => {};
  }

  if (expiresAt) {
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      removeClient(userKey, entry);
      res.end();
      return () => {};
    }
    entry.expiry = setTimeout(() => {
      // End instead of merely trusting the browser to reconnect: the next
      // connection must authenticate with a freshly issued access cookie.
      removeClient(userKey, entry);
      try {
        res.end();
      } catch {
        // socket was already closed
      }
    }, remainingMs);
    if (typeof entry.expiry.unref === 'function') entry.expiry.unref();
  }

  const cleanup = () => removeClient(userKey, entry);
  req.on('close', cleanup);
  res.on('close', cleanup);
  return cleanup;
};

const emitToUser = (userId, eventName, payload) => {
  const userKey = Number(userId);
  const set = clientsByUser.get(userKey);
  if (!set || set.size === 0) return 0;

  let delivered = 0;
  for (const entry of Array.from(set)) {
    try {
      writeEvent(entry.res, eventName, payload);
      delivered += 1;
    } catch {
      removeClient(userKey, entry);
    }
  }
  return delivered;
};

const getConnectionCount = (userId = null) => {
  if (userId !== null && userId !== undefined) {
    return clientsByUser.get(Number(userId))?.size || 0;
  }
  let total = 0;
  for (const set of clientsByUser.values()) total += set.size;
  return total;
};

const closeAll = () => {
  for (const [userKey, set] of Array.from(clientsByUser.entries())) {
    for (const entry of Array.from(set)) {
      removeClient(userKey, entry);
      try {
        entry.res.end();
      } catch {
        // ignore closed sockets
      }
    }
  }
};

module.exports = {
  subscribe,
  emitToUser,
  getConnectionCount,
  closeAll,
};
