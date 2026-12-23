'use strict';

// The delivery code grants access to this projection only. Never send a database
// snapshot or log the requested URL, body, delivery or Firebase error.
const DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{12,100}$/;
const MESSAGE_ID = /^[-_A-Za-z0-9]{20}$/; // RTDB push keys
const COMPLETED = new Set(['complete', 'completed', 'delivered', 'done', 'finished']);
const ACTIVE = new Set(['pending', 'scheduled', 'loading', 'en_route']);
const LOCATION_TTL = 60_000;
const PRESENCE_TTL = 75_000;
const CHAT_LIMIT = 100;

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

function timestamp(value) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function validCoords(lat, lng) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    Number.isFinite(lng) && Math.abs(lng) <= 180;
}

function accuracy(value) {
  if (value === undefined) return 0; // older versions don't store GPS uncertainty
  return Number.isFinite(value) && value >= 0 ? value : Infinity;
}

function distanceMeters(pit, point) {
  const rad = Math.PI / 180;
  const a = Math.sin((point.lat - pit.pitLat) * rad / 2) ** 2 +
    Math.cos(pit.pitLat * rad) * Math.cos(point.lat * rad) *
    Math.sin((point.lng - pit.pitLng) * rad / 2) ** 2;
  return 12742000 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isOutsideBuffer(load, point, now) {
  const pit = load.ticketInfo;
  if (load.status !== 'en_route' || (load.trackingPaused != null && load.trackingPaused !== false) ||
      load.customerViewState !== 'en_route' || !point ||
      typeof pit?.ticketId !== 'string' || !pit.ticketId.trim() ||
      !validCoords(pit.pitLat, pit.pitLng) || !validCoords(point.lat, point.lng)) return false;

  const uploaded = timestamp(pit.ticketUploadedAt);
  const started = load.loadTiming?.startedAt;
  const fixed = timestamp(point.ts);
  if (!Number.isFinite(uploaded) || !Number.isFinite(fixed) || fixed < uploaded ||
      (started != null && !(timestamp(started) <= uploaded)) ||
      fixed + LOCATION_TTL <= now || fixed > now + 5000) return false;

  const buffer = 1609.344 + accuracy(pit.pitAccuracyMeters) + accuracy(point.accuracyMeters);
  return distanceMeters(pit, point) >= buffer;
}

// Require the same safe fix on both feeds; never fall back to a dispatch pin.
function publicPin(load, now) {
  const pin = load.customerLocation;
  const truck = load.location;
  if (!isOutsideBuffer(load, pin, now) || !isOutsideBuffer(load, truck, now) ||
      pin.lat !== truck.lat || pin.lng !== truck.lng || pin.ts !== truck.ts) return null;
  return { lat: pin.lat, lng: pin.lng, ts: new Date(timestamp(pin.ts)).toISOString() };
}

function publicChat(chat) {
  const visible = {};
  if (!chat || typeof chat !== 'object') return visible;
  for (const key of Object.keys(chat).sort().slice(-CHAT_LIMIT)) {
    const msg = chat[key];
    if (!matches(MESSAGE_ID, key) || !msg || msg.private || msg.internal || msg.isPrivate ||
        (msg.visibility && msg.visibility !== 'public' && msg.visibility !== 'customer') ||
        (msg.senderType !== 'dispatch' && msg.senderType !== 'customer') ||
        typeof msg.text !== 'string') continue;
    const created = Number.isFinite(msg.createdAtMs) ? msg.createdAtMs : timestamp(msg.createdAt);
    if (!Number.isFinite(created)) continue;
    visible[key] = { senderType: msg.senderType, text: msg.text.slice(0, 600), createdAtMs: created };
    if (Number.isFinite(msg.readByCustomerAtMs) && msg.readByCustomerAtMs > 0) {
      visible[key].readByCustomerAtMs = msg.readByCustomerAtMs;
    }
  }
  return visible;
}

function publicDelivery(load, now) {
  if (!load || typeof load.details?.address !== 'string' || !load.details.address.trim()) return null;
  const stage = typeof load.status === 'string' ? load.status.trim().toLowerCase() : '';
  const complete = COMPLETED.has(stage);
  if (!complete && !ACTIVE.has(stage)) return null;
  const customerLocation = publicPin(load, now);
  const { customerName, address, items } = load.details;
  return {
    details: {
      customerName: typeof customerName === 'string' ? customerName : '',
      address,
      items: typeof items === 'string' ? items : '',
    },
    status: complete ? 'complete' : customerLocation ? 'en_route' :
      stage === 'loading' || stage === 'en_route' ? 'loading' : 'pending',
    customerLocation,
    chatMessages: complete ? {} : publicChat(load.chatMessages),
  };
}

// Bounded per-process buckets. Use a shared edge limiter for multiple replicas.
function rateLimiter() {
  const buckets = new Map();
  return function allow(key, count, minInterval = 0) {
    const now = Date.now();
    if (!buckets.has(key) && buckets.size >= 10_000) {
      for (const [name, times] of buckets) {
        if (times.at(-1) <= now - 60_000) buckets.delete(name);
      }
      if (buckets.size >= 10_000) return false;
    }
    const recent = (buckets.get(key) || []).filter(t => now - t < 60_000);
    if (recent.length >= count || now - recent.at(-1) < minInterval) return false;
    recent.push(now);
    buckets.set(key, recent);
    return true;
  };
}

function installTracker(app, db) {
  const allow = rateLimiter();
  const connections = new Map();
  const expiry = new Map();
  const sessions = new Map();

  // Expire missed heartbeats. A newer ping (including one on another replica)
  // must win over a disconnect or timer from the previous stream.
  function expirePresence(id, sessionId, cutoff, delay) {
    const key = id + ':' + sessionId;
    clearTimeout(expiry.get(key));
    const timer = setTimeout(async () => {
      expiry.delete(key);
      const ref = db.ref('deliveries/' + id + '/activeTrackers/' + sessionId);
      try {
        await ref.transaction(value => {
          if (value && timestamp(value.lastSeenAt) > cutoff) return;
          return null;
        }, undefined, false);
      } catch {
        // A later heartbeat refreshes the expiry. Never log private record data.
      }
    }, delay);
    timer.unref?.();
    expiry.set(key, timer);
  }

  function route(handler) {
    return async (req, res) => {
      res.set('Cache-Control', 'private, no-store, no-transform');
      res.set('X-Content-Type-Options', 'nosniff');
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      if (!allow('ip:' + ip, 120)) return res.status(429).end();
      const raw = req.params.id;
      if (!matches(DELIVERY_ID, raw)) return res.status(400).end();
      const id = raw.toUpperCase();
      try {
        await handler(req, res, id, ip);
      } catch {
        if (!res.headersSent) res.status(503);
        res.end();
      }
    };
  }

  app.get('/track/:id/stream', route((req, res, id, ip) => {
    const sessionId = req.query?.sessionId;
    if (sessionId != null && !matches(SESSION_ID, sessionId)) return res.status(400).end();
    if (req.method === 'HEAD') return res.status(405).end();
    if (!allow('stream:' + ip, 20) || (connections.get(ip) || 0) >= 8) return res.status(429).end();
    const ref = db.ref('deliveries/' + id);
    const key = id + ':' + sessionId;
    let closed = false;
    let heartbeat, pinTimer, transitionTimer;
    let displayedPinTime = null;
    let last;
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(pinTimer);
      clearTimeout(transitionTimer);
      ref.off('value', onLoad);
      const count = connections.get(ip) - 1;
      if (count) connections.set(ip, count);
      else connections.delete(ip);
      if (sessionId && sessions.get(key) === close) {
        sessions.delete(key);
        expirePresence(id, sessionId, Date.now(), 5000);
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    function write(chunk) {
      if (closed) return;
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) return close();
      res.write(chunk);
    }
    function send(view) {
      if (closed) return;
      const json = JSON.stringify(view);
      if (json === last) return;
      last = json;
      displayedPinTime = view?.customerLocation ? timestamp(view.customerLocation.ts) : null;
      clearTimeout(pinTimer);
      write('data: ' + json + '\n\n');
      if (!closed && view?.customerLocation) {
        const remaining = timestamp(view.customerLocation.ts) + LOCATION_TTL - Date.now();
        pinTimer = setTimeout(() => send({ ...view, status: 'loading', customerLocation: null }), remaining);
        pinTimer.unref?.();
      }
    }
    function onLoad(snapshot) {
      if (closed) return;
      try {
        const now = Date.now();
        const load = snapshot.val();
        const view = publicDelivery(load, now);
        // Driver clients write dispatch first and customer second. Avoid briefly
        // flashing a loading screen between two safe fixes. Never send either
        // mismatched position, and clear immediately on any privacy condition.
        if (displayedPinTime != null && view?.status === 'loading' &&
            timestamp(load.customerLocation?.ts) === displayedPinTime &&
            timestamp(load.location?.ts) > displayedPinTime &&
            isOutsideBuffer(load, load.customerLocation, now) && isOutsideBuffer(load, load.location, now)) {
          if (!transitionTimer) {
            transitionTimer = setTimeout(() => send(view), 150);
            transitionTimer.unref?.();
          }
          return;
        }
        clearTimeout(transitionTimer);
        transitionTimer = null;
        send(view);
        if (!view || view.status === 'complete') close();
      } catch {
        close();
      }
    }
    connections.set(ip, (connections.get(ip) || 0) + 1);
    if (sessionId) sessions.set(key, close);
    res.once('close', close);
    res.once('error', close);
    try {
      res.set('Content-Type', 'text/event-stream; charset=utf-8');
      res.set('X-Accel-Buffering', 'no');
      res.flushHeaders();
      heartbeat = setInterval(() => write(': heartbeat\n\n'), 15_000);
      heartbeat.unref?.();
      ref.on('value', onLoad, close);
    } catch {
      close();
    }
  }));

  // Read and write the same delivery atomically. This avoids orphan messages or
  // presence entries after completion/deletion. Only build changes server-side.
  function change(operation) {
    return route(async (req, res, id, ip) => {
      const body = req.body || {};
      const sessionId = operation === 'leave' ? req.params.sessionId : body.sessionId;
      if (operation !== 'seen' && !matches(SESSION_ID, sessionId)) return res.status(400).end();
      if (operation === 'message') {
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 600) {
          return res.status(400).end();
        }
        if (!allow('chat:' + ip + ':' + id, 6, 4000) || !allow('messages:' + id, 20)) {
          return res.status(429).end();
        }
      }
      if (operation === 'seen' && (!Array.isArray(body.keys) || body.keys.length > CHAT_LIMIT ||
          body.keys.some(k => !matches(MESSAGE_ID, k)))) return res.status(400).end();

      const ref = db.ref('deliveries/' + id);
      const now = Date.now();
      const iso = new Date(now).toISOString();
      const messageId = operation === 'message' ? ref.child('chatMessages').push().key : null;
      let status;
      // Admin RTDB may invoke a transaction with null before the first read.
      // Returning null lets the server retry against its real value, while an
      // absent delivery remains absent.
      await ref.transaction(load => {
        status = 404;
        if (load === null) return null;
        if (!load?.details?.address || !ACTIVE.has(load.status)) return;
        status = 204;
        const trackers = load.activeTrackers || {};
        if (operation === 'presence') {
          const prior = trackers[sessionId];
          trackers[sessionId] = {
            sessionId,
            source: 'customer-tracker',
            startedAt: Number.isFinite(timestamp(prior?.startedAt)) ? prior.startedAt : iso,
            lastSeenAt: iso,
          };
          load.activeTrackers = trackers;
        } else if (operation === 'leave') {
          if (!trackers[sessionId]) return;
          delete trackers[sessionId];
        } else if (operation === 'message') {
          if (!(timestamp(trackers[sessionId]?.lastSeenAt) > now - PRESENCE_TTL)) {
            status = 409;
            return;
          }
          load.chatMessages = load.chatMessages || {};
          load.chatMessages[messageId] = {
            senderType: 'customer', senderLabel: 'Customer', text: body.text.trim(),
            createdAt: iso, createdAtMs: now,
          };
        } else {
          const visible = publicChat(load.chatMessages);
          let changed = false;
          for (const key of new Set(body.keys)) {
            const msg = visible[key];
            if (msg?.senderType !== 'dispatch' || msg.readByCustomerAtMs) continue;
            load.chatMessages[key].readByCustomerAtMs = now;
            load.chatMessages[key].readByCustomerAt = iso;
            changed = true;
          }
          if (!changed) return;
        }
        return load;
      }, undefined, false);
      if (status === 204) {
        if (operation === 'presence') expirePresence(id, sessionId, now, PRESENCE_TTL);
        if (operation === 'leave') {
          clearTimeout(expiry.get(id + ':' + sessionId));
          expiry.delete(id + ':' + sessionId);
        }
      }
      res.status(status).end();
    });
  }

  app.post('/track/:id/presence', change('presence'));
  app.delete('/track/:id/presence/:sessionId', change('leave'));
  app.post('/track/:id/messages', change('message'));
  app.post('/track/:id/seen', change('seen'));
}

module.exports = { installTracker };
