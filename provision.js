'use strict';

// Optional, time-limited deployment input. Never accept this payload via HTTP.
// Remove the secret immediately after confirmation. Retries skip matching roles.
async function provision(auth, serialized, projectId) {
  if (serialized == null || serialized === '') return;

  try {
    if (typeof serialized !== 'string') throw new Error();
    const plan = JSON.parse(serialized);
    if (!projectId || typeof projectId !== 'string' || plan.projectId !== projectId) throw new Error();
    const { users, expiresAt } = plan;
    if (typeof expiresAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(expiresAt)) {
      throw new Error();
    }
    const expiry = Date.parse(expiresAt);
    const now = Date.now();
    if (!Number.isFinite(expiry) || expiry > now + 86_400_000) throw new Error();
    if (expiry <= now) return;
    if (!Array.isArray(users) || users.length !== 5 ||
        users.filter(u => u.role === 'dispatch').length !== 1 ||
        users.filter(u => u.role === 'driver').length !== 4) throw new Error();
    const ids = new Set();
    const emails = new Set();
    for (const { uid, email } of users) {
      if (typeof uid !== 'string' || !uid || uid.length > 128 || uid !== uid.trim() ||
          typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email) ||
          ids.has(uid) || emails.has(email.toLowerCase())) throw new Error();
      ids.add(uid);
      emails.add(email.toLowerCase());
    }

    async function verify({ uid, email, role }, final = false) {
      const account = await auth.getUser(uid);
      const claims = account.customClaims ?? {};
      if (account.uid !== uid || account.disabled !== false ||
          account.email?.toLowerCase() !== email.toLowerCase() ||
          ((final || Object.hasOwn(claims, 'role')) && claims.role !== role)) throw new Error();
      return claims;
    }

    // All five identities must match before even the first write. Re-read each
    // immediately before changing claims to preserve other recent grants.
    await Promise.all(users.map(user => verify(user)));
    for (const user of users) {
      const claims = await verify(user);
      if (claims.role === user.role) continue;
      if (Date.now() >= expiry) throw new Error();
      await auth.setCustomUserClaims(user.uid, { ...claims, role: user.role });
    }
    await Promise.all(users.map(user => verify(user, true)));
    console.log('Staff roles verified: 5 accounts.');
  } catch {
    // JSON parsing and Admin SDK failures may include private account details.
    throw new Error('Staff provisioning failed. Check deployment input and account roles before retrying.');
  }
}

module.exports = { provision };
