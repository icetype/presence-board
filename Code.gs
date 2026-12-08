/********************
 * Spreadsheet and cache configuration
 ********************/
const SHEET_USERS = 'users';
const SHEET_LOCATIONS = 'locations';
const SHEET_CURRENT = 'current_presence';
const LOG_SHEET_PREFIX = 'logs_';

const USERS_CACHE_KEY = 'users_v1';
const LOCATIONS_CACHE_KEY = 'locations_v2';
const PRESENCE_SNAPSHOT_CACHE_KEY = 'presence_snapshot_v1';

const USERS_CACHE_TTL_SEC = 21600;             // 6 hours
const LOCATIONS_CACHE_TTL_SEC = 21600;         // 6 hours
const PRESENCE_SNAPSHOT_TTL_SEC = 21600;       // 6 hours

const DATETIME_DISPLAY_FORMAT = 'yyyy/MM/dd HH:mm:ss';

let spreadsheet_;
let scriptCache_;

function getSpreadsheet_() {
  if (!spreadsheet_) spreadsheet_ = SpreadsheetApp.getActiveSpreadsheet();
  return spreadsheet_;
}

function getScriptCache_() {
  if (!scriptCache_) scriptCache_ = CacheService.getScriptCache();
  return scriptCache_;
}

/********************
 * Submission control
 ********************/
// Reads can retry on the next poll. Give an explicit tablet save more time.
const READ_LOCK_TIMEOUT_MS = 1000;
const SAVE_LOCK_TIMEOUT_MS = 5000;

// Administrative synchronization is rare, so it can wait briefly for an active save to finish.
const MAINTENANCE_LOCK_TRY_TIMEOUT_MS = 5000;


/********************
 * Web app entry point
 ********************/
function doGet(e) {
  const terminalName = getTerminalName_(e);
  const hasTerminal = !!terminalName;

  const tpl = HtmlService.createTemplateFromFile('Index');
  tpl.hasTerminal = hasTerminal;
  if (hasTerminal) {
    tpl.initialDataRaw = toScriptJsonLiteral_(getCachedInitialData_(terminalName));
  } else {
    tpl.appUrlRaw = toScriptJsonLiteral_(ScriptApp.getService().getUrl());
  }

  tpl.initialTerminalNameRaw = toScriptJsonLiteral_(terminalName);

  return tpl
    .evaluate()
    .setTitle(hasTerminal ? 'Lab Status Board' : 'Terminal Setup')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

function toScriptJsonLiteral_(value) {
  const json = JSON.stringify(value);
  return (json == null ? 'null' : json).replace(/[<>&\u2028\u2029]/g, function(ch) {
    return {
      '<': '\\u003c',
      '>': '\\u003e',
      '&': '\\u0026',
      '\u2028': '\\u2028',
      '\u2029': '\\u2029'
    }[ch];
  });
}

// Keep sheet reads and lock waits out of the HTML request on a cache miss.
function getCachedInitialData_(terminalName) {
  try {
    terminalName = validateTerminalName_(terminalName);
    const cached = getScriptCache_().getAll([
      USERS_CACHE_KEY, LOCATIONS_CACHE_KEY, PRESENCE_SNAPSHOT_CACHE_KEY
    ]);
    if (!cached[USERS_CACHE_KEY] || !cached[LOCATIONS_CACHE_KEY] ||
        !cached[PRESENCE_SNAPSHOT_CACHE_KEY]) return null;
    return {
      users: JSON.parse(cached[USERS_CACHE_KEY]),
      locations: JSON.parse(cached[LOCATIONS_CACHE_KEY]),
      presence: JSON.parse(cached[PRESENCE_SNAPSHOT_CACHE_KEY]),
      terminalName,
      saveGeneration: getSaveGeneration_(terminalName)
    };
  } catch (err) {
    console.warn('Initial data unavailable during page load: ' + String(err));
    return null;
  }
}

function getInitialData(terminalName, pendingGenerations) {
  terminalName = validateTerminalName_(terminalName);

  const users = getUsers_();
  const locations = getLocations_();

  return {
    users: users,
    locations: locations,
    terminalName: terminalName,
    saveGeneration: Array.isArray(pendingGenerations) && pendingGenerations.length
      ? retireSaveGeneration_(terminalName, pendingGenerations)
      : getSaveGeneration_(terminalName),
    presence: getPresenceData_(users, locations)
  };
}

/********************
 * Presence data
 ********************/
function getPresenceData() {
  return getPresenceData_();
}

function getPresenceData_(users, locations) {
  const cached = getPresenceSnapshotCache_();
  if (cached) return cached;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(READ_LOCK_TIMEOUT_MS)) {
    throw new Error('Presence data is being updated. Please try again shortly.');
  }

  try {
    // A save may have filled the cache while this request waited for the lock.
    const latest = getPresenceSnapshotCache_();
    if (latest) return latest;

    ensureCurrentPresenceSheet_();
    users = users || getUsers_();
    locations = locations || getLocations_();
    const presence = buildPresenceFromCurrent_(users, getCurrentPresenceMap_(), locations);
    SpreadsheetApp.flush();
    putPresenceSnapshotCache_(presence);
    return presence;
  } finally {
    lock.releaseLock();
  }
}

// A terminal generation lets a reconnect retire a lost request before accepting
// a new choice. Only recovery writes a property, one per terminal.
function getSaveGeneration_(terminalName) {
  return PropertiesService.getScriptProperties().getProperty('save_generation_' + terminalName) || '';
}

function retireSaveGeneration_(terminalName, generations) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(SAVE_LOCK_TIMEOUT_MS)) throw new Error('Save still in progress.');
  let current;
  try {
    current = getSaveGeneration_(terminalName);
    if (generations.includes(current)) {
      current = Utilities.getUuid();
      PropertiesService.getScriptProperties().setProperty('save_generation_' + terminalName, current);
    }
  } finally {
    lock.releaseLock();
  }
  return current;
}

function reconcileTerminalSave(terminalName, generation) {
  terminalName = validateTerminalName_(terminalName);
  if (typeof generation !== 'string') throw new Error('Missing save generation.');
  const current = retireSaveGeneration_(terminalName, [generation]);
  return { generation: current, presence: getPresenceData() };
}

function saveLocation(username, locationId, terminalName, generation) {
  return saveLocation_(username, locationId, terminalName, false, generation).result;
}

function saveLocation_(username, locationId, terminalName, skipUnchanged, generation) {
  username = String(username || '').trim();
  locationId = String(locationId || '').trim();
  terminalName = validateTerminalName_(terminalName);

  if (!username || !locationId) throw new Error('Missing required fields.');

  const users = getUsers_();
  const user = users.find(u => u.username === username);
  if (!user) throw new Error(`Unknown username: ${username}`);

  const locations = getLocations_();
  const location = locations.find(l => l.id === locationId);
  if (!location) throw new Error(`Invalid location_id: ${locationId}`);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(SAVE_LOCK_TIMEOUT_MS)) {
    throw new Error(
      'ほかの保存処理と重なったため、今回は保存されませんでした。少し待ってから、もう一度操作してください。\n' +
      'This action was not saved because another save was in progress. Please wait a moment and try again.'
    );
  }

  let currentCommitted = false;
  try {
    if (generation !== undefined) {
      const current = getSaveGeneration_(terminalName);
      if (current !== generation) {
        return { changed: false, result: { ok: false, reason: 'superseded', generation: current } };
      }
    }
    const target = getCurrentPresenceTarget_(username);
    if (skipUnchanged && target.existingRow &&
        String(target.existingRow[target.colMap.locId] || '').trim() === location.id) {
      return { changed: false, result: null };
    }

    const previousPresence = getPresenceSnapshotCache_();
    // Invalidate before writing: cache failures must not leave an old snapshot
    // available after the spreadsheet has changed.
    getScriptCache_().remove(PRESENCE_SNAPSHOT_CACHE_KEY);
    const now = new Date();
    upsertCurrentPresenceFast_(now, user, location, terminalName, target);
    SpreadsheetApp.flush();
    currentCommitted = true;

    // Keep log creation/appending inside the lock so recovery cannot run
    // between a presence save and its corresponding log append.
    let logConfirmed = true;
    try {
      try {
        appendLog_(now, user, location, terminalName);
      } finally {
        SpreadsheetApp.flush();
      }
    } catch (logErr) {
      logConfirmed = false;
      console.error(JSON.stringify({
        event: 'appendLog_failed_after_presence_saved',
        username: user.username,
        locationId: location.id,
        terminalName: terminalName,
        message: String(logErr)
      }));
    }

    const presence = updatePresenceSnapshotCache_(
      users, locations, user, location.id, previousPresence
    );
    return {
      changed: true,
      result: {
        ok: true,
        logConfirmed,
        saved: {
          username: user.username,
          nameJa: user.nameJa,
          nameEn: user.nameEn,
          locationJa: location.ja,
          locationEn: location.en,
          terminalName: terminalName
        },
        presence: presence
      }
    };
  } finally {
    // Sheet creation can leave pending writes even if the presence update failed.
    try {
      if (!currentCommitted) SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }
}


/********************
 * Master data
 ********************/
function getUsers_() {
  const cache = getScriptCache_();
  const cached = cache.get(USERS_CACHE_KEY);
  if (cached) return JSON.parse(cached);

  const sh = getSpreadsheet_().getSheetByName(SHEET_USERS);
  if (!sh) throw new Error('Sheet "users" not found.');

  const values = sh.getDataRange().getValues();
  if (values.length <= 1) {
    cache.put(USERS_CACHE_KEY, JSON.stringify([]), USERS_CACHE_TTL_SEC);
    return [];
  }

  const headers = values[0];
  const colUsername = headers.indexOf('username');
  const colNameJa = headers.indexOf('name_ja');
  const colNameEn = headers.indexOf('name_en');

  if ([colUsername, colNameJa, colNameEn].includes(-1)) {
    throw new Error('users sheet must contain: username, name_ja, name_en');
  }

  const users = [];
  const seen = new Set();

  values.slice(1).forEach((r, idx) => {
    const username = String(r[colUsername] || '').trim();
    if (!username && !r[colNameJa] && !r[colNameEn]) return;

    if (!username || !r[colNameJa]) {
      throw new Error(`users row ${idx + 2}: username or name_ja is blank`);
    }
    if (seen.has(username)) {
      throw new Error(`users: duplicate username: ${username}`);
    }

    seen.add(username);
    users.push({
      username: username,
      nameJa: String(r[colNameJa] || '').trim(),
      nameEn: String(r[colNameEn] || '').trim()
    });
  });

  cache.put(USERS_CACHE_KEY, JSON.stringify(users), USERS_CACHE_TTL_SEC);
  return users;
}

function getUsersFresh_() {
  getScriptCache_().remove(USERS_CACHE_KEY);
  return getUsers_();
}

function getLocations_() {
  const cache = getScriptCache_();
  const cached = cache.get(LOCATIONS_CACHE_KEY);
  if (cached) return JSON.parse(cached);

  const sh = getSpreadsheet_().getSheetByName(SHEET_LOCATIONS);
  if (!sh) throw new Error('Sheet "locations" not found.');

  const values = sh.getDataRange().getValues();
  if (values.length <= 1) {
    cache.put(LOCATIONS_CACHE_KEY, JSON.stringify([]), LOCATIONS_CACHE_TTL_SEC);
    return [];
  }

  const headers = values[0];
  const colId = headers.indexOf('location_id');
  const colJa = headers.indexOf('location_ja');
  const colEn = headers.indexOf('location_en');
  const colColor = headers.indexOf('color');
  const colIcon = headers.indexOf('icon');

  if ([colId, colJa, colEn].includes(-1)) {
    throw new Error('locations sheet must contain: location_id, location_ja, location_en');
  }

  const locations = [];
  const seen = new Set();

  values.slice(1).forEach((r, idx) => {
    const id = String(r[colId] || '').trim();
    if (!id && !r[colJa] && !r[colEn]) return;

    if (!id || !r[colJa]) {
      throw new Error(`locations row ${idx + 2}: location_id or location_ja is blank`);
    }
    if (seen.has(id)) {
      throw new Error(`locations: duplicate location_id: ${id}`);
    }

    seen.add(id);
    locations.push({
      id: id,
      ja: String(r[colJa] || '').trim(),
      en: String(r[colEn] || '').trim(),
      color: normalizeCssColor_(colColor !== -1 ? r[colColor] : ''),
      icon: normalizeMaterialSymbolName_(colIcon !== -1 ? r[colIcon] : '')
    });
  });

  cache.put(LOCATIONS_CACHE_KEY, JSON.stringify(locations), LOCATIONS_CACHE_TTL_SEC);
  return locations;
}

function normalizeCssColor_(value) {
  const s = String(value || '').trim();
  if (!s) return '';

  if (
    /^#[0-9a-fA-F]{3}$/.test(s) ||
    /^#[0-9a-fA-F]{6}$/.test(s)
  ) {
    return s;
  }

  return '';
}

function normalizeMaterialSymbolName_(value) {
  const s = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!s) return '';
  return /^[a-z0-9_]+$/.test(s) ? s : '';
}

/********************
 * Monthly logs
 ********************/
function getMonthlyLogSheetName_(dateObj) {
  const tz = Session.getScriptTimeZone();
  return LOG_SHEET_PREFIX + Utilities.formatDate(dateObj, tz, 'yyyy_MM');
}

function getLogLikeHeader_(firstColumnName) {
  return [
    firstColumnName,
    'username',
    'name_ja',
    'name_en',
    'location_id',
    'location_ja',
    'location_en',
    'terminal'
  ];
}

function getOrCreateMonthlyLogSheet_(dateObj) {
  const ss = getSpreadsheet_();
  const sheetName = getMonthlyLogSheetName_(dateObj);
  let sh = ss.getSheetByName(sheetName);

  const header = getLogLikeHeader_('timestamp');

  if (!sh) {
    sh = ss.insertSheet(sheetName);
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat(DATETIME_DISPLAY_FORMAT);
  } else if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat(DATETIME_DISPLAY_FORMAT);
  }

  return sh;
}

function getLogColumnIndexes_(sh, headers) {
  const indexes = getLogLikeHeader_('timestamp').map(name => headers.indexOf(name));
  if (indexes.includes(-1)) throw new Error(sh.getName() + ': required log columns are missing.');
  return indexes;
}

function appendLog_(now, user, location, terminalName) {
  const sh = getOrCreateMonthlyLogSheet_(now);

  const row = [
    now,
    user.username,
    user.nameJa,
    user.nameEn,
    location.id,
    location.ja,
    location.en,
    terminalName
  ];

  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const indexes = getLogColumnIndexes_(sh, headers);
  const values = new Array(headers.length).fill('');
  indexes.forEach((column, i) => { values[column] = row[i]; });
  sh.appendRow(values);
}

/********************
 * Current presence sheet
 ********************/
function ensureCurrentPresenceSheet_() {
  const ss = getSpreadsheet_();
  let sh = ss.getSheetByName(SHEET_CURRENT);

  const header = getLogLikeHeader_('updated_at');

  if (!sh) {
    sh = ss.insertSheet(SHEET_CURRENT);
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    sh.getRange('A:A').setNumberFormat(DATETIME_DISPLAY_FORMAT);
  } else if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    sh.getRange('A:A').setNumberFormat(DATETIME_DISPLAY_FORMAT);
  }

  return sh;
}

function getCurrentPresenceColumnMap_(headers) {
  const colMap = {
    updated: headers.indexOf('updated_at'),
    user: headers.indexOf('username'),
    nameJa: headers.indexOf('name_ja'),
    nameEn: headers.indexOf('name_en'),
    locId: headers.indexOf('location_id'),
    locJa: headers.indexOf('location_ja'),
    locEn: headers.indexOf('location_en'),
    term: headers.indexOf('terminal')
  };

  if (Object.values(colMap).some(i => i < 0)) {
    throw new Error('current_presence sheet must contain: updated_at, username, name_ja, name_en, location_id, location_ja, location_en, terminal');
  }

  return colMap;
}

function getCurrentPresenceMap_() {
  const sh = getSpreadsheet_().getSheetByName(SHEET_CURRENT);
  if (!sh) return new Map();

  const values = sh.getDataRange().getValues();
  if (values.length <= 1) return new Map();

  const colMap = getCurrentPresenceColumnMap_(values[0]);
  const map = new Map();

  values.slice(1).forEach(r => {
    const username = String(r[colMap.user] || '').trim();
    if (!username) return;

    if (map.has(username)) {
      throw new Error(`current_presence: duplicate username: ${username}`);
    }

    map.set(username, {
      username: username,
      nameJa: String(r[colMap.nameJa] || '').trim(),
      nameEn: String(r[colMap.nameEn] || '').trim(),
      locationId: String(r[colMap.locId] || '').trim(),
      locationJa: String(r[colMap.locJa] || '').trim(),
      locationEn: String(r[colMap.locEn] || '').trim(),
      updatedAt: r[colMap.updated],
      terminal: String(r[colMap.term] || '').trim()
    });
  });

  return map;
}

function buildPresenceFromCurrent_(users, currentMap, locations) {
  const grouped = locations.map(l => ({
    locationId: l.id,
    locationJa: l.ja,
    locationEn: l.en,
    members: []
  }));

  const groupMap = new Map(grouped.map(g => [g.locationId, g]));

  users.forEach(u => {
    const current = currentMap.get(u.username);
    if (current && groupMap.has(current.locationId)) {
      groupMap.get(current.locationId).members.push({
        username: u.username,
        nameJa: u.nameJa,
        nameEn: u.nameEn
      });
    }
  });

  return grouped;
}

function findCurrentPresenceRow_(sh, username, usernameColumn) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return null;

  const usernames = sh.getRange(2, usernameColumn, lastRow - 1, 1).getValues();
  let foundRow = null;
  const seen = new Set();

  usernames.forEach((row, idx) => {
    const currentUsername = String(row[0] || '').trim();
    if (!currentUsername) return;

    if (seen.has(currentUsername)) {
      throw new Error(`current_presence: duplicate username: ${currentUsername}`);
    }
    seen.add(currentUsername);

    if (currentUsername === username) {
      foundRow = idx + 2;
    }
  });

  return foundRow;
}

function buildCurrentPresenceRowValues_(headers, existingRow, now, user, location, terminalName) {
  const colMap = getCurrentPresenceColumnMap_(headers);
  const rowValues = existingRow ? existingRow.slice() : new Array(headers.length).fill('');

  rowValues[colMap.updated] = now;
  rowValues[colMap.user] = user.username;
  rowValues[colMap.nameJa] = user.nameJa;
  rowValues[colMap.nameEn] = user.nameEn;
  rowValues[colMap.locId] = location.id;
  rowValues[colMap.locJa] = location.ja;
  rowValues[colMap.locEn] = location.en;
  rowValues[colMap.term] = terminalName;

  return rowValues;
}

function getCurrentPresenceTarget_(username) {
  const sh = ensureCurrentPresenceSheet_();
  const lastColumn = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastColumn).getValues()[0];
  const colMap = getCurrentPresenceColumnMap_(headers);
  const row = findCurrentPresenceRow_(sh, username, colMap.user + 1);
  const existingRow = row ? sh.getRange(row, 1, 1, lastColumn).getValues()[0] : null;
  return { sh, lastColumn, headers, colMap, row, existingRow };
}

function upsertCurrentPresenceFast_(now, user, location, terminalName, target) {
  target = target || getCurrentPresenceTarget_(user.username);
  const rowValues = buildCurrentPresenceRowValues_(
    target.headers, target.existingRow, now, user, location, terminalName
  );
  const row = target.row || target.sh.getLastRow() + 1;
  target.sh.getRange(row, 1, 1, target.lastColumn).setValues([rowValues]);
}

/********************
 * Presence snapshot cache
 ********************/
function getPresenceSnapshotCache_() {
  try {
    const cached = getScriptCache_().get(PRESENCE_SNAPSHOT_CACHE_KEY);
    return cached ? JSON.parse(cached) : null;
  } catch (err) {
    console.warn('Presence cache read failed: ' + String(err));
    return null;
  }
}

function putPresenceSnapshotCache_(presence) {
  try {
    getScriptCache_().put(
      PRESENCE_SNAPSHOT_CACHE_KEY,
      JSON.stringify(presence || []),
      PRESENCE_SNAPSHOT_TTL_SEC
    );
  } catch (err) {
    // The caller still returns the computed snapshot. The next read rebuilds it.
    console.warn('Presence cache write failed: ' + String(err));
  }
}

function dedupeMembersByUsername_(members) {
  const seen = new Set();
  return members.filter(member => {
    if (seen.has(member.username)) return false;
    seen.add(member.username);
    return true;
  });
}

function updatePresenceSnapshotCache_(users, locations, savedUser, savedLocationId, previousPresence) {
  const presence = previousPresence ||
    buildPresenceFromCurrent_(users, getCurrentPresenceMap_(), locations);

  const groupsByLocation = new Map(presence.map(group => [group.locationId, group]));
  const userOrder = new Map(users.map((user, idx) => [user.username, idx]));

  const nextPresence = locations.map(locationDef => {
    const existingGroup = groupsByLocation.get(locationDef.id);
    const members = (existingGroup?.members || [])
      .filter(member => member.username !== savedUser.username);

    if (savedLocationId === locationDef.id) {
      members.push({
        username: savedUser.username,
        nameJa: savedUser.nameJa,
        nameEn: savedUser.nameEn
      });
    }

    const deduped = dedupeMembersByUsername_(members);
    deduped.sort((a, b) =>
      (userOrder.get(a.username) ?? 999999) -
      (userOrder.get(b.username) ?? 999999)
    );

    return {
      locationId: locationDef.id,
      locationJa: locationDef.ja,
      locationEn: locationDef.en,
      members: deduped
    };
  });

  putPresenceSnapshotCache_(nextPresence);
  return nextPresence;
}

/********************
 * Maintenance utilities
 ********************/
function clearUserDependentCaches_() {
  getScriptCache_().removeAll([
    USERS_CACHE_KEY,
    PRESENCE_SNAPSHOT_CACHE_KEY
  ]);
}

function clearCaches_() {
  getScriptCache_().removeAll([
    USERS_CACHE_KEY,
    LOCATIONS_CACHE_KEY,
    PRESENCE_SNAPSHOT_CACHE_KEY
  ]);
}

function syncCurrentPresenceWithUsers_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(MAINTENANCE_LOCK_TRY_TIMEOUT_MS)) {
    throw new Error('Could not synchronize current_presence because another save operation is still in progress.');
  }

  try {
    clearUserDependentCaches_();

    const users = getUsers_();
    const usersByUsername = new Map(users.map(user => [user.username, user]));
    const sh = ensureCurrentPresenceSheet_();
    const values = sh.getDataRange().getValues();

    if (values.length <= 1) {
      return { removed: 0, renamed: 0 };
    }

    const colMap = getCurrentPresenceColumnMap_(values[0]);
    const nextRows = [];
    const seen = new Set();
    let removed = 0;
    let renamed = 0;

    values.slice(1).forEach(row => {
      const username = String(row[colMap.user] || '').trim();
      if (!username) {
        removed += 1;
        return;
      }
      if (seen.has(username)) {
        throw new Error(`current_presence: duplicate username: ${username}`);
      }
      seen.add(username);

      const user = usersByUsername.get(username);
      if (!user) {
        removed += 1;
        return;
      }

      const nextRow = row.slice();
      const currentNameJa = String(nextRow[colMap.nameJa] || '').trim();
      const currentNameEn = String(nextRow[colMap.nameEn] || '').trim();

      if (currentNameJa !== user.nameJa || currentNameEn !== user.nameEn) {
        nextRow[colMap.nameJa] = user.nameJa;
        nextRow[colMap.nameEn] = user.nameEn;
        renamed += 1;
      }

      nextRows.push(nextRow);
    });

    if (removed > 0 || renamed > 0) {
      const width = values[0].length;
      while (nextRows.length < values.length - 1) nextRows.push(new Array(width).fill(''));
      sh.getRange(2, 1, nextRows.length, width).setValues(nextRows);
    }

    getScriptCache_().remove(PRESENCE_SNAPSHOT_CACHE_KEY);

    return { removed: removed, renamed: renamed };
  } finally {
    try {
      SpreadsheetApp.flush();
      getScriptCache_().remove(PRESENCE_SNAPSHOT_CACHE_KEY);
    } finally {
      lock.releaseLock();
    }
  }
}

function syncCurrentPresenceWithUsersAndNotify_() {
  const ui = SpreadsheetApp.getUi();

  try {
    const result = syncCurrentPresenceWithUsers_();
    ui.alert(
      '完了 / Complete',
      `current_presence を users と同期しました。\n` +
      `削除 / Removed: ${result.removed}\n` +
      `表示名更新 / Renamed: ${result.renamed}\n\n` +
      'logs_ シートは変更していません。\n' +
      'logs_ sheets were not modified.',
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert(
      'Error',
      'current_presence の同期に失敗しました。\n' +
      'Failed to synchronize current_presence.\n\n' +
      String(err),
      ui.ButtonSet.OK
    );
  }
}

function clearCachesAndNotify_() {
  clearCaches_();
  SpreadsheetApp.getUi().alert(
    '完了 / Complete',
    'キャッシュをクリアしました。\nCache has been cleared.',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

function getRecentMonthlyLogSheetNames_(baseDate, monthCount) {
  const tz = Session.getScriptTimeZone();
  const names = [];
  const seen = new Set();

  for (let offset = 0; offset < monthCount; offset += 1) {
    const d = new Date(baseDate);
    d.setDate(1);
    d.setMonth(d.getMonth() - offset);

    const name = LOG_SHEET_PREFIX + Utilities.formatDate(d, tz, 'yyyy_MM');
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }

  return names;
}

function rebuildCurrentPresenceFromLogs_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(MAINTENANCE_LOCK_TRY_TIMEOUT_MS)) {
    throw new Error('Could not rebuild current_presence because another save operation is still in progress.');
  }

  try {
    ensureCurrentPresenceSheet_();
    clearCaches_();

    const users = getUsers_();
    const userMap = new Map(users.map(u => [u.username, u]));
    const ss = getSpreadsheet_();
    const currentSh = ss.getSheetByName(SHEET_CURRENT);

    const targetSheetNames = new Set(getRecentMonthlyLogSheetNames_(new Date(), 2));
    const logSheets = ss.getSheets()
      .filter(s => targetSheetNames.has(s.getName()))
      .sort((a, b) => a.getName().localeCompare(b.getName()));

    const header = getLogLikeHeader_('updated_at');
    const latestByUser = new Map();

    logSheets.forEach(logSh => {
      const logValues = logSh.getDataRange().getValues();
      if (logValues.length <= 1) return;

      const columns = getLogColumnIndexes_(logSh, logValues[0]);

      logValues.slice(1).forEach((r, i) => {
        const row = columns.map(col => r[col]);
        const username = String(row[1] || '').trim();
        if (!username || !userMap.has(username)) return;

        const ts = row[0] ? new Date(row[0]).getTime() : NaN;
        if (!Number.isFinite(ts) || !String(row[4] || '').trim()) {
          throw new Error(logSh.getName() + ' row ' + (i + 2) + ': invalid timestamp or location.');
        }
        if (!latestByUser.has(username) || ts >= latestByUser.get(username).ts) {
          latestByUser.set(username, { ts, row });
        }
      });
    });

    if (!latestByUser.size) throw new Error('直近2か月のログに復旧できる記録がありません。');
    const rebuiltRows = [header];
    for (const user of users) {
      const latest = latestByUser.get(user.username);
      if (latest) rebuiltRows.push(latest.row);
    }
    // Replace the rectangular contents in one write, including any old trailing cells.
    const width = Math.max(currentSh.getLastColumn(), header.length);
    const height = Math.max(currentSh.getLastRow(), rebuiltRows.length);
    const replacement = Array.from({ length: height }, (_, i) => {
      const row = rebuiltRows[i] || [];
      return row.concat(new Array(width - row.length).fill(''));
    });
    currentSh.getRange(1, 1, height, width).setValues(replacement);
    currentSh.getRange('A:A').setNumberFormat(DATETIME_DISPLAY_FORMAT);
  } finally {
    try {
      SpreadsheetApp.flush();
      getScriptCache_().remove(PRESENCE_SNAPSHOT_CACHE_KEY);
    } finally {
      lock.releaseLock();
    }
  }
}

function rebuildCurrentPresenceFromLogsAndNotify_() {
  const ui = SpreadsheetApp.getUi();
  const choice = ui.alert('ログから復旧 / Restore from logs',
    '直近2か月のログで在室一覧を置き換えます。この期間に記録のない人の現在地は消去されます。続けますか？\n' +
    'Replace current status using the last two months of logs? People without a record in that period will have no location.',
    ui.ButtonSet.YES_NO);
  if (choice !== ui.Button.YES) return;
  rebuildCurrentPresenceFromLogs_();
  SpreadsheetApp.getUi().alert(
    '完了 / Complete',
    'current_presence を logs_ シートの直近2ヶ月分から再構築しました。\ncurrent_presence has been rebuilt from logs_ sheets.',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}

/********************
 * Parameter helpers
 ********************/
function getTerminalName_(e) {
  return String(e?.parameter?.terminal || '').trim();
}

function normalizeTerminalName_(v) {
  return String(v || '').trim();
}

function validateTerminalName_(v) {
  const terminalName = normalizeTerminalName_(v);
  if (!terminalName) throw new Error('Missing terminal parameter.');
  if (terminalName.length > 64) {
    throw new Error('Invalid terminal parameter: too long.');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(terminalName)) {
    throw new Error('Invalid terminal parameter: use only letters, numbers, hyphens, and underscores.');
  }
  return terminalName;
}

/********************
 * Cache invalidation
 ********************/
function onEdit(e) {
  if (!e || !e.range) return;

  const sheetName = e.range.getSheet().getName();
  if ([SHEET_USERS, SHEET_LOCATIONS, SHEET_CURRENT].includes(sheetName)) {
    clearCaches_();
  }
}

/********************
 * Night presence notification
 ********************/
function checkAndNotifyPresence() {
  ensureCurrentPresenceSheet_();

  const props = PropertiesService.getScriptProperties();
  const notifyEmail = props.getProperty('NOTIFY_EMAIL');
  const awayIdsRaw = props.getProperty('AWAY_LOCATION_IDS');
  if (!notifyEmail || !awayIdsRaw) return;

  const awayIdSet = new Set(
    awayIdsRaw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );

  const usersByUsername = new Map(
    getUsersFresh_().map(user => [user.username, user])
  );
  const currentMap = getCurrentPresenceMap_();
  if (!currentMap || currentMap.size === 0) return;

  const remainingUsers = [];
  currentMap.forEach(data => {
    const user = usersByUsername.get(data.username);
    if (!user || awayIdSet.has(data.locationId)) return;

    remainingUsers.push({
      ...data,
      nameJa: user.nameJa,
      nameEn: user.nameEn
    });
  });

  if (remainingUsers.length === 0) return;

  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const timeStr = Utilities.formatDate(now, tz, 'yyyy/MM/dd HH:mm');

  let body = `日時 / Time: ${timeStr}\n\n`;
  body += '現在の時刻で、以下のメンバーが在室となっています。\n';
  body += 'The following members are currently present in the lab.\n\n';
  body += '----------------------------------------\n';

  remainingUsers.forEach(u => {
    body += `・${u.nameJa} / ${u.nameEn} （${u.locationJa} / ${u.locationEn}）\n`;
  });

  body += '----------------------------------------\n\n';
  body += '※このメールは在室管理システムからの自動送信です。\n';
  body += '*This is an automated message from the Lab Status Board.\n';

  MailApp.sendEmail(notifyEmail, '【在室通知 / Presence Notification】', body);
}

/********************
 * Spreadsheet UI menu
 ********************/
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('⚙️ 管理 / Admin')
    .addItem('通知を設定 / Set notify', 'setupNotificationTrigger_')
    .addItem('通知を解除 / Cancel notify', 'deleteNotificationTrigger_')
    .addSeparator()
    .addItem('users変更を反映 / Sync users', 'syncCurrentPresenceWithUsersAndNotify_')
    .addItem('キャッシュクリア / Clear cache', 'clearCachesAndNotify_')
    .addItem('ログから復旧 / Restore from logs', 'rebuildCurrentPresenceFromLogsAndNotify_')
    .addSeparator()
    .addItem('📱 URL手順 / URL help', 'showUrlInstructions_')
    .addToUi();
}

function showUrlInstructions_() {
  const ui = SpreadsheetApp.getUi();
  const message =
    '【アプリ用URLの取得手順】\n\n' +
    '1. 画面上のメニューから「拡張機能」＞「Apps Script」を開く\n' +
    '2. エディタ右上の青いボタン「デプロイ」＞「デプロイを管理」をクリック\n' +
    '3. 表示された画面の「ウェブアプリ」の項目にあるURL（末尾が /exec のもの）をコピー\n\n' +
    '※コピーしたURLを、iPadなどの端末に送ってブラウザで開いてください。';

  ui.alert('📱 アプリのURLについて', message, ui.ButtonSet.OK);
}

/********************
 * Notification trigger setup
 ********************/
function setupNotificationTrigger_() {
  const ui = SpreadsheetApp.getUi();

  const emailMsg =
    '【1/3】通知先のメールアドレスを入力してください。\n' +
    'Enter the notification email address.\n' +
    '(e.g., mail@example.com)';
  const emailRes = ui.prompt('通知設定 / Notification Settings', emailMsg, ui.ButtonSet.OK_CANCEL);
  if (emailRes.getSelectedButton() !== ui.Button.OK) return;

  const email = emailRes.getResponseText().trim();
  if (!email) {
    ui.alert('Error', 'メールアドレスが入力されませんでした。\nEmail address was not entered.', ui.ButtonSet.OK);
    return;
  }

  const awayMsg =
    '【2/3】「帰宅」を示す、または「在室として扱わない」場所IDをカンマ区切りで入力してください。\n' +
    'Enter Location IDs that indicate "home" or should be treated as "not present in the lab", separated by commas.\n' +
    '(e.g., home, trip, other_univ)';
  const awayRes = ui.prompt('通知設定 / Notification Settings', awayMsg, ui.ButtonSet.OK_CANCEL);
  if (awayRes.getSelectedButton() !== ui.Button.OK) return;

  const awayIds = awayRes.getResponseText()
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  if (awayIds.length === 0) {
    ui.alert(
      'Error',
      '少なくとも1つの Location ID を入力してください。\nPlease enter at least one Location ID.',
      ui.ButtonSet.OK
    );
    return;
  }

  const locations = getLocations_();
  const locationIdSet = new Set(locations.map(l => l.id));
  const invalidIds = awayIds.filter(id => !locationIdSet.has(id));

  if (invalidIds.length > 0) {
    ui.alert(
      'Error',
      'locations シートに存在しない Location ID です:\n' +
      invalidIds.join(', ') + '\n\n' +
      'Unknown Location ID(s) in locations sheet.',
      ui.ButtonSet.OK
    );
    return;
  }

  const timeMsg =
    '【3/3】通知を行いたい時間（0〜23の数字）を入力してください。\n' +
    'Enter the notification time (0-23).\n' +
    '(e.g., 0 = Midnight, 22 = 10 PM)';
  const timeRes = ui.prompt('通知設定 / Notification Settings', timeMsg, ui.ButtonSet.OK_CANCEL);
  if (timeRes.getSelectedButton() !== ui.Button.OK) return;

  const timeStr = timeRes.getResponseText().trim();
  const timeNum = Number(timeStr);

  if (!/^\d{1,2}$/.test(timeStr) || timeNum > 23) {
    ui.alert(
      'Error',
      '0〜23の数字を正しく入力してください。\nPlease enter a valid number between 0 and 23.',
      ui.ButtonSet.OK
    );
    return;
  }

  const oldTriggers = getNotificationTriggers_();
  const props = PropertiesService.getScriptProperties();
  let replacement;
  try {
    replacement = ScriptApp.newTrigger('checkAndNotifyPresence')
      .timeBased()
      .inTimezone('Asia/Tokyo')
      .atHour(timeNum)
      .everyDays(1)
      .create();
    props.setProperties({
      NOTIFY_EMAIL: email,
      AWAY_LOCATION_IDS: awayIds.join(',')
    });
  } catch (err) {
    if (replacement) ScriptApp.deleteTrigger(replacement);
    ui.alert(
      'Error',
      '通知タイマーの作成に失敗しました。\n' +
      'Failed to create the notification timer.\n\n' +
      'もう一度やり直してみてください。\n' +
      'Please try again.\n\n' +
      String(err),
      ui.ButtonSet.OK
    );
    return;
  }

  oldTriggers.forEach(trigger => ScriptApp.deleteTrigger(trigger));

  const successMsg =
    `設定完了 / Setup Complete\n\n` +
    `時間 / Time: Around ${timeNum}:00\n` +
    `宛先 / To: ${email}\n` +
    `除外ID / Excluded IDs: ${awayIds.join(', ')}\n\n` +
    `※除外ID以外の場所にメンバーがいる場合のみ通知されます。\n` +
    `*Notifications will be sent only when members are in locations not listed above.`;

  ui.alert('Success', successMsg, ui.ButtonSet.OK);
}

function getNotificationTriggers_() {
  return ScriptApp.getProjectTriggers().filter(trigger =>
    trigger.getHandlerFunction() === 'checkAndNotifyPresence'
  );
}

function deleteNotificationTrigger_(isSilent) {
  const triggers = getNotificationTriggers_();
  triggers.forEach(trigger => ScriptApp.deleteTrigger(trigger));
  const deleted = triggers.length > 0;

  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('NOTIFY_EMAIL');
  props.deleteProperty('AWAY_LOCATION_IDS');

  if (isSilent !== true) {
    const ui = SpreadsheetApp.getUi();
    if (deleted) {
      ui.alert(
        '完了 / Complete',
        'タイマーを解除しました。\nThe notification timer has been cancelled.',
        ui.ButtonSet.OK
      );
    } else {
      ui.alert(
        'お知らせ / Notice',
        '現在設定されているタイマーはありません。\nNo timer is currently set.',
        ui.ButtonSet.OK
      );
    }
  }
}
