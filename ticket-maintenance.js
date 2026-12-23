'use strict';

// One-time, operator-only migration. Never call from an HTTP route or log
// credentials, links, filenames, ticket contents or raw SDK failures.
const {isDeepStrictEqual} = require('node:util');
const {createHash} = require('node:crypto');
const pathPattern = /^scaleTickets\/\d{4}\/[\w-]{1,128}\/\d+\.jpg$/;
const linkKeys = ['downloadUrl', 'imageUrl', 'url'];
const tokenKey = 'firebaseStorageDownloadTokens';
const archiveBefore = Date.parse('2026-12-23T17:00:00Z');

function inspectRow(row, bucket) {
  const paths = new Set();
  const fields = [];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.storagePath) {
    if (typeof row.storagePath !== 'string' || !pathPattern.test(row.storagePath)) return null;
    paths.add(row.storagePath);
  }
  for (const k of linkKeys) {
    if (!row[k]) continue;
    try {
      const url = new URL(row[k]);
      const prefix = '/v0/b/' + bucket + '/o/';
      if (url.origin !== 'https://firebasestorage.googleapis.com' ||
          !url.pathname.startsWith(prefix)) return null;
      const path = decodeURIComponent(url.pathname.slice(prefix.length));
      if (!pathPattern.test(path)) return null;
      paths.add(path);
      fields.push(k);
    } catch { return null; }
  }
  if (paths.size !== 1) return null;
  return {path: [...paths][0], fields};
}

function archivePhotos(files, records, bucket) {
  const linked = new Set(Object.values(records || {}).map(row => inspectRow(row, bucket)?.path));
  return files.filter(file => pathPattern.test(file.name) && !linked.has(file.name) &&
    Date.parse(file.metadata.timeCreated) < archiveBefore)
    .map(file => ({storagePath:file.name, createdAtISO:file.metadata.timeCreated}))
    .sort((a,b)=>Date.parse(b.createdAtISO)-Date.parse(a.createdAtISO));
}

async function readable(file) {
  const [b] = await file.download({start: 0, end: 15, validation: false});
  const tag = b.toString('latin1', 4, 12);
  return (b[0] === 255 && b[1] === 216 && b[2] === 255) ||
    (b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) ||
    tag.endsWith('WEBP') || /^ftyp(heic|heix|mif1|hevc)/.test(tag);
}

async function pool(list, fn) {
  let index = 0;
  await Promise.all(Array.from({length: 4}, async () => {
    while (index < list.length) await fn(list[index++]);
  }));
}
function ensure(condition) {
  if (!condition) throw new Error('Ticket maintenance safety check stopped.');
}
const tokens = meta => String(meta.metadata?.[tokenKey] || '').split(',').filter(Boolean);
function identity(meta) {
  const other = {...meta.metadata};
  delete other[tokenKey];
  return [meta.name, meta.generation, meta.size, meta.crc32c, meta.contentType, other];
}
function publicSummary(inventory) {
  return JSON.stringify(inventory.stats);
}
async function audit(bucket, ref) {
  const [files] = await bucket.getFiles({prefix: 'scaleTickets/'});
  const rows = (await ref.once('value')).val() || {};
  const photos = new Map();
  const stats = {records: Object.keys(rows).length, files: files.length, newer: 0,
    unexpected: 0, invalid: 0, missing: 0, linked: 0, standalone: 0,
    readable: 0, unreadable: 0, oldLinks: 0, tokens: 0, needPath: 0};
  for (const file of files) {
    const m = file.metadata;
    if (!pathPattern.test(file.name) || !m.generation || !m.metageneration ||
        !m.crc32c || m.name !== file.name || !Number.isFinite(Date.parse(m.timeCreated))) {
      stats.unexpected++;
      continue;
    }
    if (Date.parse(m.timeCreated) >= archiveBefore) { stats.newer++; continue; }
    stats.tokens += tokens(m).length;
    photos.set(file.name, {meta:m, rows:[]});
  }
  const all = new Set(files.map(f => f.name));
  for (const [id, row] of Object.entries(rows)) {
    let info = inspectRow(row, bucket.name);
    // A legacy OCR-only update sometimes left a row with exactly one field.
    // Recover only a unique internal numeric ID with no competing reference.
    if (!info && /^\d+$/.test(id) && row?.ocr && Object.keys(row).length === 1 &&
        !/https?:\/\//.test(JSON.stringify(row))) {
      const match = [...photos.keys()].filter(p=>p.endsWith('/' + id + '.jpg'));
      if (match.length === 1) info = {path:match[0],fields:[],recovered:true};
    }
    if (!info) { stats.invalid++; continue; }
    if (!all.has(info.path)) { stats.missing++; continue; }
    const photo = photos.get(info.path);
    if (!photo) continue;
    photo.rows.push({id, row, info});
    stats.linked++;
    stats.oldLinks += info.fields.length;
    if (!row.storagePath) stats.needPath++;
  }
  const items = [...photos.values()].sort((a,b)=>a.meta.name.localeCompare(b.meta.name));
  const hash = createHash('sha256');
  for (const {meta,rows:refs} of items) {
    if (!refs.length) stats.standalone++;
    if (refs.length > 1 && refs.some(r=>r.info.recovered)) stats.invalid++;
    hash.update(JSON.stringify([meta.name,meta.generation,meta.metageneration,
      refs.map(({id,info})=>[id,info.fields])]));
  }
  stats.inventory = hash.digest('hex').slice(0,24);
  stats.sizeMB = Math.ceil(items.reduce((n,p)=>n+Number(p.meta.size),0)/1000000);
  await pool(items, async ({meta}) => {
    try {
      if (await readable(bucket.file(meta.name))) { stats.readable++; return; }
    } catch { /* counted below */ }
    stats.unreadable++;
  });
  return {items, stats};
}

async function retire(photo, bucket, ref) {
  const {meta,rows} = photo;
  const file = bucket.file(meta.name);
  // URL-only records must have a working path before retiring the link.
  const [before] = await file.getMetadata();
  ensure(before.metageneration === meta.metageneration &&
    isDeepStrictEqual(identity(meta),identity(before)) && await readable(file));
  for (const {id,row,info} of rows) {
    if (row.storagePath) continue;
    // RTDB can initially supply null when the local cache is cold. A null
    // no-op can only commit against an absent row; otherwise RTDB retries.
    const result = await ref.child(id).transaction(current => {
      if (current === null) return null;
      if (!isDeepStrictEqual(current, row)) return;
      const fixed = {...current, storagePath:meta.name};
      if (info.recovered) fixed.createdAtISO = meta.timeCreated;
      return fixed;
    });
    ensure(result.committed && result.snapshot.val()?.storagePath === meta.name);
  }
  if (tokens(meta).length) {
    await file.setMetadata({metadata:{[tokenKey]:null}, cacheControl:'private, no-store'}, {
      ifGenerationMatch:meta.generation, ifMetagenerationMatch:meta.metageneration
    });
  }
  const [after] = await file.getMetadata();
  ensure(tokens(after).length === 0 && isDeepStrictEqual(identity(meta),identity(after)) &&
    await readable(file));
  for (const {id, row, info} of rows) {
    if (!info.fields.length) continue;
    const result = await ref.child(id).transaction(current => {
      if (current === null) return null;
      if (!current || current.storagePath !== meta.name ||
          info.fields.some(k => current[k] !== row[k])) return;
      const updated = {...current};
      for (const k of info.fields) delete updated[k];
      return updated;
    });
    ensure(result.committed && result.snapshot.val()?.storagePath === meta.name);
  }
}

async function verifyArchive(bucket, items, log) {
  const {getDownloadURL} = require('firebase-admin/storage');
  const report = {full:0, sizeMismatch:0, readErrors:0, noLink:0, hasLink:0,
    linkCheckErrors:0, currentTokens:0, metadataErrors:0, changed:0};
  await pool(items, async ({meta}) => {
    const file = bucket.file(meta.name);
    try {
      let size = 0;
      for await (const part of file.createReadStream({validation:'crc32c'})) size += part.length;
      if (size > 0 && size === Number(meta.size)) report.full++;
      else report.sizeMismatch++;
    } catch { report.readErrors++; }
    try {
      await getDownloadURL(file);
      report.hasLink++;
    } catch (e) {
      if (e?.code === 'storage/no-download-token') report.noLink++;
      else report.linkCheckErrors++;
    }
    try {
      const [now] = await file.getMetadata();
      report.currentTokens += tokens(now).length;
      if (!isDeepStrictEqual(identity(now),identity(meta))) report.changed++;
    } catch { report.metadataErrors++; }
  });
  log('Ticket verification ' + JSON.stringify(report));
  ensure(report.full===items.length && report.noLink===items.length && !report.currentTokens &&
    !report.metadataErrors && !report.changed);
  return report.full;
}

async function runTicketMaintenance(admin, project, mode, log = console.log, verify = verifyArchive) {
  ensure(project === 'ritewaytracking-3e9d0' && !process.env.FB_STORAGE_BUCKET);
  ensure(mode === 'audit' || /^retire:[a-f0-9]{24}$/.test(mode));
  const bucket = admin.storage().bucket(project + '.firebasestorage.app');
  const ref = admin.database().ref('scaleTicketsMetadata');
  const inventory = await audit(bucket,ref);
  log('Ticket audit ' + publicSummary(inventory));
  if (mode === 'audit') {
    if (inventory.stats.tokens === 0) await verify(bucket,inventory.items,log);
    return;
  }
  const {stats,items} = inventory;
  ensure(mode === 'retire:' + stats.inventory && !stats.unexpected && !stats.invalid &&
    !stats.missing && !stats.unreadable && stats.readable === items.length);
  let count = 0;
  for (const item of items) {
    if (!tokens(item.meta).length && !item.rows.some(r=>r.info.fields.length)) continue;
    await retire(item,bucket,ref);
    count++;
    if (count === 1 || count % 25 === 0) log('Ticket access rechecked: ' + count);
  }
  const final = await audit(bucket,ref);
  log('Ticket recheck ' + publicSummary(final));
  ensure(final.stats.tokens === 0 && !final.stats.oldLinks && !final.stats.needPath &&
    !final.stats.unreadable && !final.stats.invalid && !final.stats.missing &&
    final.stats.readable === stats.readable && stats.linked === final.stats.linked);
  const checked = await verify(bucket, final.items, log);
  ensure(checked === stats.readable);
  log('Ticket full reads and link checks: ' + checked);
  log('Ticket cleanup verified: ' + count);
}

module.exports = {runTicketMaintenance, audit, retire, inspectRow, archivePhotos};
