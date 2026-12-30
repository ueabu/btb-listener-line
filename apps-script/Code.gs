/**
 * Listener Line backend: a Google Apps Script web app that stores clips in Drive.
 * Deploy as: Execute as "Me", Who has access "Anyone". See SETUP.md.
 *
 * Script Properties:
 *   FOLDER_ID     Drive folder that holds clips/, episodes.json and board.json
 *   HOST_KEY      the /host password (plain text; the site stores only its SHA-256)
 *   NOTIFY_EMAIL  where new-clip emails go (comma-separate for several)
 *   FORM_SHEET_ID only for importFormResponses: the old Google Form's response sheet (ID or full URL)
 */

// Bump when Code.gs changes, so `curl <url>` shows which version is deployed.
var VERSION = 4; // 2: episode descriptions, 3: video uploads, 4: written questions

var KINDS = ['question', 'thought', 'intro'];
var DESTS = ['lwit', 'upcoming'];
var MAX_AUDIO_B64 = 4 * 1024 * 1024; // ~3 MB of MP3; 2:00 at 64 kbps is ~1 MB
var MAX_SECONDS = 125;
var MAX_TEXT = 2000; // keep these two in step with lib/types.ts
var MAX_WHY = 1000;
var MIN_ELAPSED_MS = 3000;
var RATE_LIMIT = 20; // listener submissions per window, across everyone
var RATE_WINDOW_S = 600;
var MAX_VIDEO_BYTES = 1024 * 1024 * 1024; // 1 GB; a 2-minute phone video is usually 100-500 MB
var VIDEO_TICKET_S = 6 * 60 * 60; // how long an opened video upload stays valid
// Sites allowed to upload videos straight to Drive (the browser's Origin must match for CORS).
// Add more with a comma-separated ALLOWED_ORIGINS Script Property.
var ALLOWED_ORIGINS = ['https://btb-listener-line.fly.dev', 'http://localhost:3000'];

// ---------------------------------------------------------------------------
// Entry points

function doGet() {
  return json_({ ok: true, data: { service: 'listener-line', version: VERSION, time: new Date().toISOString() } });
}

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var handler = PUBLIC_[req.action] || (HOST_[req.action] && requireHost_(req) && HOST_[req.action]);
    if (!handler) throw fail_('Unknown action.', 'bad_request');
    return json_({ ok: true, data: handler(req) });
  } catch (err) {
    if (err && err.code) return json_({ ok: false, error: err.message, code: err.code });
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'Something went wrong on our side. Try again in a minute.', code: 'server' });
  }
}

var PUBLIC_ = {
  getEpisodes: function () {
    return readJson_('episodes.json', []).filter(function (ep) { return ep.active; });
  },
  submit: submit_,
  submitText: submitText_,
  startVideo: startVideo_,
  finishVideo: finishVideo_,
};

var HOST_ = {
  list: function () {
    var clips = [];
    var it = clipsFolder_().getFiles();
    while (it.hasNext()) {
      var f = it.next();
      var meta = parseMeta_(f);
      if (meta) clips.push(meta);
    }
    clips.sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; });
    return {
      clips: clips,
      board: readJson_('board.json', { updatedAt: new Date(0).toISOString(), segments: {} }),
      episodes: readJson_('episodes.json', []),
    };
  },

  clip: function (req) {
    var file;
    try {
      file = DriveApp.getFileById(String(req.id));
    } catch (e) {
      throw fail_('Clip not found.', 'not_found');
    }
    if (!inFolder_(file, clipsFolder_())) throw fail_('Clip not found.', 'not_found');
    return { audio: Utilities.base64Encode(file.getBlob().getBytes()) };
  },

  saveBoard: function (req) {
    return withLock_(function () {
      var current = readJson_('board.json', { updatedAt: new Date(0).toISOString(), segments: {} });
      if (String(req.base || '') < current.updatedAt) return { board: current, conflict: true };
      var board = req.board || {};
      if (typeof board.segments !== 'object' || board.segments === null) throw fail_('Bad board.', 'bad_request');
      var next = { updatedAt: new Date().toISOString(), segments: board.segments };
      writeJson_('board.json', next);
      return { board: next, conflict: false };
    });
  },

  saveEpisodes: function (req) {
    if (!Array.isArray(req.episodes)) throw fail_('Bad episode list.', 'bad_request');
    var seen = {};
    var eps = req.episodes.map(function (ep) {
      var id = String(ep.id || '').slice(0, 64);
      var title = String(ep.title || '').trim().slice(0, 120);
      if (!id || !title || seen[id]) throw fail_('Every episode needs a unique id and a title.', 'bad_request');
      seen[id] = true;
      var out = { id: id, title: title, active: !!ep.active };
      if (ep.note) out.note = String(ep.note).trim().slice(0, 80);
      if (ep.description) out.description = String(ep.description).trim().slice(0, 500);
      return out;
    });
    return withLock_(function () {
      writeJson_('episodes.json', eps);
      return eps;
    });
  },
};

// ---------------------------------------------------------------------------
// Submit

/**
 * Checks shared by every submission. Listener submissions also get the bot checks.
 * Returns the cleaned name and (for upcoming episodes) the episode.
 */
function validate_(s, isHost) {
  if (!isHost) {
    // Bots fill hidden fields and send instantly.
    if (s.website) throw fail_('Something looked off. Try again.', 'spam');
    if (!(Number(s.elapsedMs) >= MIN_ELAPSED_MS)) throw fail_('That was quick. Give it another go.', 'spam');
    rateLimit_();
  }

  var name = String(s.name || '').trim().slice(0, 80);
  if (!name) throw fail_('Add a name to credit.', 'bad_request');
  if (s.consent !== true) throw fail_('Tick the box to say we can use it.', 'bad_request');
  if (KINDS.indexOf(s.kind) < 0 || DESTS.indexOf(s.dest) < 0) throw fail_('Bad request.', 'bad_request');

  var episode = null;
  if (s.dest === 'upcoming') {
    var eps = readJson_('episodes.json', []);
    episode = eps.filter(function (ep) { return ep.id === s.episodeId && (ep.active || isHost); })[0];
    if (!episode) throw fail_("That episode isn't taking clips any more. Pick another one.", 'bad_request');
  }
  return { name: name, episode: episode };
}

/** The shared checks plus the length limit, for audio and video. */
function validateClip_(s, isHost) {
  var v = validate_(s, isHost);
  v.duration = Number(s.durationSec);
  if (!(v.duration > 0 && v.duration <= MAX_SECONDS)) throw fail_('Clips can be up to 2 minutes.', 'bad_request');
  return v;
}

function buildMeta_(s, v, isHost, now, extra) {
  var contact = String(s.contact || s.email || '').trim().slice(0, 120); // `email`: site versions before 4
  var meta = {
    name: v.name,
    contact: contact || undefined,
    summary: s.summary ? String(s.summary).trim().slice(0, 200) : undefined,
    kind: s.kind,
    dest: s.dest,
    episodeId: v.episode ? v.episode.id : undefined,
    durationSec: Math.round(v.duration * 10) / 10,
    source: isHost ? 'host' : 'listener',
    createdAt: now.toISOString(),
  };
  for (var k in extra) meta[k] = extra[k];
  return meta;
}

function fileBase_(now, episode, kind, name) {
  return [
    Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd_HHmm'),
    episode ? episode.id : 'lwit',
    kind,
    name.replace(/[^\w-]+/g, '-').slice(0, 40),
  ].join('_');
}

function submit_(req) {
  var s = req.submission || {};
  var isHost = !!req.key && checkKey_(req.key);
  var v = validateClip_(s, isHost);

  var audio = String(s.audio || '');
  if (!audio || audio.length > MAX_AUDIO_B64) throw fail_('That clip is too large.', 'bad_request');
  var bytes;
  try {
    bytes = Utilities.base64Decode(audio);
  } catch (e) {
    throw fail_('That clip is corrupted. Try again.', 'bad_request');
  }
  // MP3s start with an ID3 tag or a frame sync; refuse anything else.
  if (!(bytes.length > 3 && ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || ((bytes[0] & 0xff) === 0xff && (bytes[1] & 0xe0) === 0xe0)))) {
    throw fail_("That doesn't look like audio.", 'bad_request');
  }

  var now = new Date();
  var meta = buildMeta_(s, v, isHost, now, { media: 'audio', fromVideo: !!s.fromVideo });
  var file = clipsFolder_().createFile(Utilities.newBlob(bytes, 'audio/mpeg', fileBase_(now, v.episode, meta.kind, v.name) + '.mp3'));
  file.setDescription(JSON.stringify(meta));

  if (!isHost) notify_(meta, v.episode, file);
  return { id: file.getId() };
}

/** A written question or thought: a readable .txt in clips/, with the details in its description like any clip. */
function submitText_(req) {
  var s = req.submission || {};
  var isHost = !!req.key && checkKey_(req.key);
  var v = validate_(s, isHost);
  if (s.kind === 'intro') throw fail_('Intros need to be recorded.', 'bad_request');
  var text = String(s.text || '').trim();
  if (!text) throw fail_('Write your question or thought first.', 'bad_request');
  if (text.length > MAX_TEXT) throw fail_('Keep it under ' + MAX_TEXT + ' characters.', 'bad_request');
  var why = String(s.why || '').trim().slice(0, MAX_WHY);

  v.duration = readSeconds_(text);
  var now = new Date();
  var meta = buildMeta_(s, v, isHost, now, { media: 'text', text: text, why: why || undefined });
  var file = createTextFile_(meta, v.episode, now, text, why);
  if (!isHost) notify_(meta, v.episode, file);
  return { id: file.getId() };
}

function createTextFile_(meta, episode, date, text, why) {
  var body = [meta.name + (meta.contact ? ' (' + meta.contact + ')' : ''), '', text];
  if (why) body.push('', 'Why it matters:', why);
  var file = clipsFolder_().createFile(
    Utilities.newBlob(body.join('\n'), 'text/plain', fileBase_(date, episode, meta.kind, meta.name) + '.txt')
  );
  try {
    file.setDescription(JSON.stringify(meta));
  } catch (e) {
    file.setTrashed(true); // without its details the board can't show it
    throw e;
  }
  return file;
}

/** Rough time to read text aloud, at 150 words a minute. Keep in step with lib/text.ts. */
function readSeconds_(text) {
  var words = text.split(/\s+/).filter(String).length;
  return Math.max(5, Math.round((words / 150) * 60));
}

/**
 * Step 1 of a video upload. Videos are too big to pass through this script, so after the usual
 * checks it opens a Drive resumable upload into clips/ and hands the browser the upload URL.
 * The browser PUTs the file straight to Drive, then calls finishVideo with the ticket.
 */
function startVideo_(req) {
  var s = req.submission || {};
  var isHost = !!req.key && checkKey_(req.key);
  var v = validateClip_(s, isHost);

  var mime = String(s.mimeType || '');
  if (!/^video\/[\w.+-]+$/.test(mime)) throw fail_("That doesn't look like a video.", 'bad_request');
  var size = Number(s.size);
  if (!(size > 0 && size <= MAX_VIDEO_BYTES)) throw fail_('Videos can be up to 1 GB.', 'bad_request');
  var origin = String(s.origin || '');
  if (allowedOrigins_().indexOf(origin) < 0) throw fail_('Uploads from this site are not allowed.', 'bad_origin');

  var now = new Date();
  var meta = buildMeta_(s, v, isHost, now, { media: 'video', mimeType: mime });
  var name = fileBase_(now, v.episode, meta.kind, v.name) + videoExt_(mime, s.fileName);

  var res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      // Drive answers the browser's upload with CORS headers for this origin.
      Origin: origin,
      'X-Upload-Content-Type': mime,
      // Drive rejects an upload of any other size.
      'X-Upload-Content-Length': String(size),
    },
    payload: JSON.stringify({ name: name, parents: [clipsFolder_().getId()], mimeType: mime }),
    muteHttpExceptions: true,
  });
  var headers = res.getAllHeaders();
  var uploadUrl = headers.Location || headers.location;
  if (res.getResponseCode() !== 200 || !uploadUrl) {
    console.error('resumable session failed: ' + res.getResponseCode() + ' ' + res.getContentText());
    throw fail_("Couldn't start the upload. Try again in a minute.", 'server');
  }

  var ticket = Utilities.getUuid();
  CacheService.getScriptCache().put(
    'vt_' + ticket,
    JSON.stringify({ meta: meta, size: size, isHost: isHost, episode: v.episode ? { id: v.episode.id, title: v.episode.title } : null }),
    VIDEO_TICKET_S
  );
  return { ticket: ticket, uploadUrl: uploadUrl };
}

/** Step 2: the browser finished uploading. Check the file matches the ticket, then label it. */
function finishVideo_(req) {
  var cache = CacheService.getScriptCache();
  var raw = cache.get('vt_' + String(req.ticket || ''));
  if (!raw) throw fail_('That upload expired. Please send it again.', 'expired');
  var t = JSON.parse(raw);

  var file;
  try {
    file = DriveApp.getFileById(String(req.fileId || ''));
  } catch (e) {
    throw fail_("We couldn't find the uploaded video. Please send it again.", 'not_found');
  }
  if (!inFolder_(file, clipsFolder_()) || file.getSize() !== t.size || !/^video\//.test(file.getMimeType())) {
    throw fail_("The uploaded video didn't match. Please send it again.", 'bad_request');
  }
  if (file.getDescription()) return { id: file.getId() }; // already finished (e.g. a retried request)

  file.setDescription(JSON.stringify(t.meta));
  cache.remove('vt_' + req.ticket);
  if (!t.isHost) notify_(t.meta, t.episode, file);
  return { id: file.getId() };
}

function videoExt_(mime, fileName) {
  var m = String(fileName || '').match(/\.(mp4|mov|m4v|webm|3gp|mkv)$/i);
  if (m) return '.' + m[1].toLowerCase();
  return { 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-m4v': '.m4v', 'video/3gpp': '.3gp' }[mime] || '.mp4';
}

function allowedOrigins_() {
  var extra = String(prop_('ALLOWED_ORIGINS', false) || '')
    .split(',')
    .map(function (o) { return o.trim().replace(/\/$/, ''); })
    .filter(String);
  return ALLOWED_ORIGINS.concat(extra);
}

function notify_(meta, episode, file) {
  var to = prop_('NOTIFY_EMAIL', false);
  if (!to) return;
  try {
    var where = episode ? episode.title : 'Last Week in Tech';
    var isText = meta.media === 'text';
    var label = { video: 'video ', text: 'written ' }[meta.media] || '';
    // Videos opened just before version 4 was deployed still carry `email`.
    var contact = meta.contact || meta.email || '';
    var lines = [
      meta.name + ' sent a ' + label + meta.kind + ' for ' + where + (isText ? '.' : ' (' + Math.round(meta.durationSec) + 's).'),
      '',
      isText ? meta.text : meta.summary ? '"' + meta.summary + '"' : '(no summary)',
      meta.why ? '\nWhy it matters: ' + meta.why : '',
      contact ? 'Contact: ' + contact : '',
      '',
      ({ video: 'Watch: ', text: 'Open: ' }[meta.media] || 'Listen: ') + file.getUrl(),
    ];
    MailApp.sendEmail({
      to: to,
      subject: 'Listener Line: new ' + label + meta.kind + ' from ' + meta.name,
      body: lines.join('\n'),
      // A social handle here would make the whole email fail.
      replyTo: isEmail_(contact) ? contact : undefined,
    });
  } catch (e) {
    console.warn('notify failed: ' + e);
  }
}

// ---------------------------------------------------------------------------
// Helpers

function isEmail_(s) {
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s);
}

function requireHost_(req) {
  if (!checkKey_(req.key)) throw fail_('Wrong password.', 'unauthorized');
  return true;
}

function checkKey_(key) {
  var expected = prop_('HOST_KEY', true);
  var given = String(key || '');
  if (given.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function rateLimit_() {
  var cache = CacheService.getScriptCache();
  var bucket = 'rl_' + Math.floor(Date.now() / 1000 / RATE_WINDOW_S);
  var n = Number(cache.get(bucket) || 0);
  if (n >= RATE_LIMIT) throw fail_("We're getting a lot of clips right now. Try again in a few minutes.", 'rate_limited');
  cache.put(bucket, String(n + 1), RATE_WINDOW_S * 2);
}

function prop_(name, required) {
  var v = PropertiesService.getScriptProperties().getProperty(name);
  if (!v && required) throw new Error('Missing Script Property ' + name + '. See SETUP.md.');
  return v;
}

function rootFolder_() {
  return DriveApp.getFolderById(prop_('FOLDER_ID', true));
}

function clipsFolder_() {
  var root = rootFolder_();
  var it = root.getFoldersByName('clips');
  return it.hasNext() ? it.next() : root.createFolder('clips');
}

function inFolder_(file, folder) {
  var parents = file.getParents();
  while (parents.hasNext()) if (parents.next().getId() === folder.getId()) return true;
  return false;
}

function parseMeta_(file) {
  try {
    var meta = JSON.parse(file.getDescription() || '');
    meta.id = file.getId();
    meta.size = file.getSize();
    meta.url = file.getUrl();
    return meta;
  } catch (e) {
    return null; // not one of ours
  }
}

function readJson_(name, fallback) {
  var it = rootFolder_().getFilesByName(name);
  if (!it.hasNext()) return fallback;
  try {
    return JSON.parse(it.next().getBlob().getDataAsString());
  } catch (e) {
    return fallback;
  }
}

function writeJson_(name, value) {
  var root = rootFolder_();
  var it = root.getFilesByName(name);
  var body = JSON.stringify(value, null, 2);
  if (it.hasNext()) it.next().setContent(body);
  else root.createFile(name, body, 'application/json');
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw fail_('Busy saving. Try again.', 'busy');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function fail_(message, code) {
  var e = new Error(message);
  e.code = code;
  return e;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// Run once from the editor: creates the Drive folder and fills FOLDER_ID if it's empty.

function setup() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FOLDER_ID')) {
    var folder = DriveApp.createFolder('Listener Line');
    props.setProperty('FOLDER_ID', folder.getId());
    console.log('Created Drive folder "Listener Line": ' + folder.getUrl());
  }
  clipsFolder_();
  if (!readJson_('episodes.json', null)) writeJson_('episodes.json', []);
  ['HOST_KEY', 'NOTIFY_EMAIL'].forEach(function (k) {
    if (!props.getProperty(k)) console.warn('Set Script Property ' + k + ' before deploying.');
  });
  console.log('Setup done. Folder: ' + rootFolder_().getUrl());
}

// ---------------------------------------------------------------------------
// Run from the editor to bring in answers from the old "Ask Us Anything" Google Form.
// Safe to run again: rows that are already in are skipped. Sends no emails.

var FORM_EPISODE = { id: 'google-form', title: 'Google Form questions', active: false };
var IMPORT_BUDGET_MS = 5 * 60 * 1000; // Apps Script stops a run at 6 minutes

function importFormResponses() {
  var started = Date.now();
  var rows = formRows_(fetchFormCsv_());

  // Archived, so hosts can pick it on the board but listeners never see it.
  withLock_(function () {
    var eps = readJson_('episodes.json', []);
    if (eps.some(function (ep) { return ep.id === FORM_EPISODE.id; })) return;
    writeJson_('episodes.json', eps.concat([FORM_EPISODE]));
  });

  var done = {};
  var it = clipsFolder_().getFiles();
  while (it.hasNext()) {
    var existing = parseMeta_(it.next());
    if (existing && existing.importKey) done[existing.importKey] = true;
  }

  var added = 0;
  var skipped = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (done[r.key]) {
      skipped++;
      continue;
    }
    if (Date.now() - started > IMPORT_BUDGET_MS) {
      console.warn('Out of time after adding ' + added + '. Run importFormResponses again to continue.');
      return;
    }
    var text = r.question.slice(0, MAX_TEXT);
    var name = /anonymous/i.test(r.shoutout) ? 'Anonymous listener' : formName_(r.nameOrHandle) || 'Google Form listener';
    var meta = {
      name: name,
      // Keep what they typed (handles, links) when the name shown leaves some of it out.
      contact: (r.contact || (r.nameOrHandle !== name ? r.nameOrHandle : '')).slice(0, 120) || undefined,
      kind: 'question',
      dest: 'upcoming',
      episodeId: FORM_EPISODE.id,
      durationSec: readSeconds_(text),
      source: 'listener',
      createdAt: r.date.toISOString(),
      media: 'text',
      text: text,
      why: r.why.slice(0, MAX_WHY) || undefined,
      shoutout: r.shoutout.slice(0, 80) || undefined,
      importKey: r.key,
    };
    if (r.question.length > MAX_TEXT || r.why.length > MAX_WHY) console.warn('Sheet row ' + r.row + ' is long: the board shows part of it, the .txt file has it all.');
    createTextFile_(meta, FORM_EPISODE, r.date, r.question, r.why);
    done[r.key] = true;
    added++;
  }
  console.log('Import done. Added ' + added + ', already there ' + skipped + ', answers in the sheet ' + rows.length + '.');
}

function fetchFormCsv_() {
  var ref = prop_('FORM_SHEET_ID', true).trim();
  var id = (ref.match(/\/d\/([\w-]+)/) || [])[1] || ref;
  var gid = (ref.match(/[?#&]gid=(\d+)/) || [])[1];
  var res = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + id + '/export?format=csv' + (gid ? '&gid=' + gid : ''), {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  });
  var type = String(res.getHeaders()['Content-Type'] || '');
  if (res.getResponseCode() !== 200 || type.indexOf('text/csv') < 0) {
    throw new Error("Couldn't read the response sheet (HTTP " + res.getResponseCode() + '). Check FORM_SHEET_ID, and that this Google account can open the sheet.');
  }
  return res.getContentText('UTF-8');
}

/** CSV text to answers. Throws before anything is imported if the sheet isn't what we expect. */
function formRows_(csv) {
  var table = Utilities.parseCsv(csv);
  var head = (table[0] || []).map(function (h) { return h.trim().toLowerCase(); });
  // Editing a form can leave two columns for one question, so take the first with an answer.
  var reader = function (pattern) {
    var cols = head.map(function (h, i) { return pattern.test(h) ? i : -1; }).filter(function (i) { return i >= 0; });
    var read = function (row) {
      for (var i = 0; i < cols.length; i++) if (String(row[cols[i]] || '').trim()) return String(row[cols[i]]).trim();
      return '';
    };
    read.found = cols.length > 0;
    return read;
  };
  var time = reader(/^timestamp/);
  var question = reader(/^what.?s your question/);
  var contact = reader(/^contact/);
  var nameOrHandle = reader(/^name/); // the form used to ask this; the column is still in the sheet
  var why = reader(/^why does this matter/);
  var shoutout = reader(/shoutout/);
  if (!time.found || !question.found) {
    throw new Error('No "Timestamp" and "What\'s your question" columns found. If the answers are on another tab, open it and use its full URL as FORM_SHEET_ID.');
  }

  var body = table.slice(1);
  var dayFirst = body.some(function (row) { return Number((time(row).match(/^(\d+)\//) || [])[1]) > 12; });
  var out = [];
  body.forEach(function (row, i) {
    var q = question(row);
    if (!q) return;
    var stamp = time(row);
    out.push({
      row: i + 2,
      key: Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, stamp + '\n' + q, Utilities.Charset.UTF_8)),
      date: parseStamp_(stamp, dayFirst, i + 2),
      question: q,
      contact: contact(row),
      nameOrHandle: nameOrHandle(row),
      why: why(row),
      shoutout: shoutout(row),
    });
  });
  return out;
}

/** "Name: Ada Obi LinkedIn: ada-obi" to "Ada Obi": just the name, without the links after it. */
function formName_(s) {
  var name = s
    .replace(/^name\s*:\s*/i, '')
    .split(/\n|https?:|\b(?:linkedin|instagram|twitter|ig|x)\b\s*[:.\/]/i)[0]
    .replace(/[\s.,;:|(-]+$/, '')
    .trim();
  return (name || s).slice(0, 80);
}

/** "9/27/2026 17:04:05" (or day first, or year first) in the script's time zone. */
function parseStamp_(s, dayFirst, row) {
  var m = s.match(/^(\d+)[\/.-](\d+)[\/.-](\d+),? +(\d+):(\d+)(?::(\d+))? *([ap]m)?$/i);
  if (!m) throw new Error('Unexpected date "' + s + '" in sheet row ' + row + '.');
  var ymd = m[1].length === 4 ? [m[1], m[2], m[3]] : dayFirst ? [m[3], m[2], m[1]] : [m[3], m[1], m[2]];
  var hour = Number(m[4]);
  if (m[7]) hour = (hour % 12) + (/p/i.test(m[7]) ? 12 : 0);
  return Utilities.parseDate(ymd.join('-') + ' ' + hour + ':' + m[5] + ':' + (m[6] || '0'), Session.getScriptTimeZone(), 'yyyy-M-d H:m:s');
}
