// server.js
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

// --- Load config from environment variables ---
const FB_PROJECT_ID = process.env.FB_PROJECT_ID;
const FB_CLIENT_EMAIL = process.env.FB_CLIENT_EMAIL;
const FB_PRIVATE_KEY = process.env.FB_PRIVATE_KEY;
const FB_DATABASE_URL = process.env.FB_DATABASE_URL;

if (
  !FB_PROJECT_ID ||
  !FB_CLIENT_EMAIL ||
  !FB_PRIVATE_KEY ||
  !FB_DATABASE_URL
) {
  console.error('Missing one or more required environment variables.');
  console.error(
    'Required: FB_PROJECT_ID, FB_CLIENT_EMAIL, FB_PRIVATE_KEY, FB_DATABASE_URL'
  );
  process.exit(1);
}

// Some hosts store \n in env vars; fix that
const privateKey = FB_PRIVATE_KEY.replace(/\\n/g, '\n');

// --- Firebase Admin init ---
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: FB_PROJECT_ID,
    clientEmail: FB_CLIENT_EMAIL,
    privateKey,
  }),
  databaseURL: FB_DATABASE_URL,
});

// --- Express app ---
const app = express();
app.disable('x-powered-by');
// Only set after verifying the length of the trusted proxy chain on the host.
if (/^[1-9]$/.test(process.env.TRUSTED_PROXY_HOPS || '')) {
  app.set('trust proxy', Number(process.env.TRUSTED_PROXY_HOPS));
}
app.use(cors({origin: 'https://ritewaylandscapesupplyllc.github.io'}));
app.use(express.json({limit: '16kb'}));
app.use((err, _req, res, _next) => {
  res.status(err.status === 413 ? 413 : 400).json({error: 'Invalid request body'});
});

// Simple health check
app.get('/', (req, res) => {
  res.send('OK');
});

// The staff-only API must verify identity and role on every request.
const { installTracker } = require('./tracker');
installTracker(app, admin.database());

async function requireDispatch(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') || '');
  if (!bearer) return res.status(401).json({ error: 'Sign in required' });
  try {
    const identity = await admin.auth().verifyIdToken(bearer[1], true);
    if (identity.role !== 'dispatch') return res.status(403).json({ error: 'Dispatch only' });
    req.dispatchUid = identity.uid;
  } catch {
    return res.status(401).json({ error: 'Sign in required' });
  }
  return next();
}

// Private OCR configuration must not be checked into either public repository.
app.get('/ticket-aliases', requireDispatch, (_req, res) => {
  try {
    const aliases = JSON.parse(process.env.TICKET_ALIASES_JSON || '[]');
    if (!Array.isArray(aliases)) throw new Error();
    res.json(aliases);
  } catch {
    res.sendStatus(503);
  }
});

// Historical photos without a corresponding ticket stay out of the reporting
// and OCR workflows. Only dispatch can list them, never anonymous customers.
app.get('/tickets/archive', requireDispatch, async (_req, res) => {
  try {
    const bucket = admin.storage().bucket(process.env.FB_STORAGE_BUCKET || FB_PROJECT_ID + '.firebasestorage.app');
    const [entries, snapshot] = await Promise.all([
      bucket.getFiles({prefix:'scaleTickets/'}),
      admin.database().ref('scaleTicketsMetadata').once('value')
    ]);
    const {archivePhotos} = require('./ticket-maintenance');
    const photos = archivePhotos(entries[0], snapshot.val(), bucket.name);
    res.json({photos});
  } catch {
    res.sendStatus(503);
  }
});

// Resolve photos from the private bucket, never from a user-supplied URL.
app.get('/tickets/:year/:uid/:photo', requireDispatch, async (req, res) => {
  const {year, uid, photo} = req.params;
  if (!/^\d{4}$/.test(year) || !/^[\w-]{1,128}$/.test(uid) || !/^\d+\.jpg$/.test(photo)) {
    return res.sendStatus(400);
  }
  try {
    const bucket = admin.storage().bucket(process.env.FB_STORAGE_BUCKET || FB_PROJECT_ID + '.firebasestorage.app');
    const file = bucket.file('scaleTickets/' + year + '/' + uid + '/' + photo);
    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Content-Type-Options', 'nosniff');
    file.createReadStream().on('error', () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    }).pipe(res);
  } catch {
    res.sendStatus(503);
  }
});

// -------------------------------------------------------------------
// DRIVERS LIST
// GET /drivers -> provisioned drivers
// -------------------------------------------------------------------
app.get('/drivers', requireDispatch, async (req, res) => {
  try {
    const users = [];
    let nextPageToken;

    do {
      const result = await admin.auth().listUsers(1000, nextPageToken);
      result.users.forEach((u) => {
        if (!['driver', 'dispatch'].includes(u.customClaims?.role)) return;
        users.push({
          uid: u.uid,
          email: u.email,
          displayName: u.displayName,
          phoneNumber: u.phoneNumber,
          disabled: u.disabled,
          creationTime: u.metadata.creationTime,
          lastSignInTime: u.metadata.lastSignInTime,
        });
      });
      nextPageToken = result.pageToken;
    } while (nextPageToken);

    res.json({ users });
  } catch (err) {
    console.error('Error listing users:', err);
    res.status(500).json({ error: 'Failed to list users' });
  }
});

// -------------------------------------------------------------------
// SINGLE DRIVER
// GET /drivers/:uid -> details for one driver
// -------------------------------------------------------------------
app.get('/drivers/:uid', requireDispatch, async (req, res) => {
  try {
    const u = await admin.auth().getUser(req.params.uid);
    res.json({
      user: {
        uid: u.uid,
        email: u.email,
        displayName: u.displayName,
        phoneNumber: u.phoneNumber,
        disabled: u.disabled,
        creationTime: u.metadata.creationTime,
        lastSignInTime: u.metadata.lastSignInTime,
      },
    });
  } catch (err) {
    console.error('Error getting user:', err);
    res.status(404).json({ error: 'User not found' });
  }
});

// -------------------------------------------------------------------
// DELETE DRIVER
// DELETE /drivers/:uid  -> delete a driver
// -------------------------------------------------------------------
app.delete('/drivers/:uid', requireDispatch, async (req, res) => {
  try {
    const target = await admin.auth().getUser(req.params.uid);
    if (target.uid === req.dispatchUid || target.customClaims?.role !== 'driver') {
      return res.status(403).json({ error: 'Use the Firebase console to manage dispatch accounts' });
    }
    await admin.auth().deleteUser(req.params.uid);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error deleting user:', err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// -------------------------------------------------------------------
// DRIVER LOADS (placeholder for now)
// GET /driver-loads/:uid -> list of loads for that driver
// -------------------------------------------------------------------
app.get('/driver-loads/:uid', requireDispatch, async (req, res) => {
  try {
    const db = admin.database();

    // For now, we just scan deliveries and check a couple of possible fields.
    const snap = await db.ref('deliveries').once('value');
    const all = snap.val() || {};

    const loads = Object.entries(all).map(([id, d]) => {
      const details = d.details || {};
      return {
        id,
        status: d.status || 'unknown',
        customerName: details.customerName || '',
        address: details.address || '',
        assignedDriver: details.assignedDriver || '',
        assignedDriverUid: details.assignedDriverUid || '',
        createdAt: d.createdAt || '',
      };
    });

    // In the future we’ll filter to just this driver’s loads (by uid or name).
    // For now, we’ll send them all so the page has something to show.
    res.json({ loads });
  } catch (err) {
    console.error('Error loading driver loads:', err);
    res.status(500).json({ error: 'Failed to load driver loads' });
  }
});

const PORT = process.env.PORT || 10000;
app.use((_err, _req, res, _next) => {
  if (res.headersSent) return res.end();
  res.status(400).json({ error: 'Invalid request' });
});
async function start() {
  if (process.env.STAFF_RELEASE_PLAN) {
    const {provision} = require('./provision');
    await provision(admin.auth(), process.env.STAFF_RELEASE_PLAN, FB_PROJECT_ID);
  }
  app.listen(PORT, () => {
    console.log(`Riteway Admin API listening on port ${PORT}`);
  });
  const task = process.env.TICKET_MAINTENANCE;
  if (task) {
    const {runTicketMaintenance} = require('./ticket-maintenance');
    runTicketMaintenance(admin, FB_PROJECT_ID, task).catch(err => {
      const code = Number(err?.code);
      console.error('Ticket maintenance stopped. Review before retrying.', [401,403,404,412].includes(code) ? code : '');
    });
  }
}
start().catch(() => {
  console.error('Unable to verify release configuration. No new service started.');
  process.exit(1);
});
