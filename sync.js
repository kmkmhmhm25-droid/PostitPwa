/**
 * PostItSync
 * GitHub Gist（非公開）を使った複数端末間の双方向マージ同期モジュール
 */
const PostItSync = (() => {
  const SETTINGS_KEY = 'postit_pwa_sync_settings_v1';
  const DELETED_MAP_KEY = 'postit_pwa_deleted_map_v1';
  const GIST_FILENAME = 'postit-pwa-sync-data.json';
  const GIST_DESCRIPTION = 'PostIt PWA Sync Data (Do not rename file)';
  const API_BASE = 'https://api.github.com';

  let syncing = false;

  function getSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) {
        return { enabled: false, token: '', gistId: '', lastSyncedAt: null };
      }
      const parsed = JSON.parse(raw);
      return {
        enabled: Boolean(parsed.enabled),
        token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
        gistId: typeof parsed.gistId === 'string' ? parsed.gistId.trim() : '',
        lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null
      };
    } catch {
      return { enabled: false, token: '', gistId: '', lastSyncedAt: null };
    }
  }

  function saveSettings(partial) {
    const next = { ...getSettings(), ...partial };
    next.token = (next.token || '').trim();
    next.gistId = (next.gistId || '').trim();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  function getDeletedMap() {
    try {
      const raw = localStorage.getItem(DELETED_MAP_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveDeletedMap(map) {
    // 90日以上前の古い削除ログを整理して肥大化を防ぐ
    const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const pruned = {};
    for (const [id, ts] of Object.entries(map || {})) {
      const time = Date.parse(ts);
      if (!Number.isNaN(time) && time >= cutoff) {
        pruned[id] = ts;
      }
    }
    localStorage.setItem(DELETED_MAP_KEY, JSON.stringify(pruned));
    return pruned;
  }

  function recordDeletes(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const map = getDeletedMap();
    const now = new Date().toISOString();
    for (const id of ids) {
      map[id] = now;
    }
    saveDeletedMap(map);
  }

  function clearDeletedIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const map = getDeletedMap();
    let changed = false;
    for (const id of ids) {
      if (id in map) {
        delete map[id];
        changed = true;
      }
    }
    if (changed) saveDeletedMap(map);
  }

  function buildHeaders(token, hasBody = false) {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  async function apiRequest(path, token, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      cache: 'no-store',
      headers: {
        ...buildHeaders(token, Boolean(options.body)),
        ...(options.headers || {})
      }
    });

    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = errJson.message || '';
      } catch {
        // ignore
      }
      if (res.status === 401) {
        throw new Error('トークンが無効です。GitHub のトークン設定を確認してください。');
      }
      if (res.status === 403) {
        throw new Error('アクセス権限がありません。トークンに「gist」権限があるか確認してください。');
      }
      if (res.status === 404) {
        throw new Error('指定された Gist が見つかりませんでした。');
      }
      throw new Error(`GitHub通信エラー (${res.status}): ${detail || res.statusText}`);
    }

    return res.json();
  }

  /**
   * 自分の Gist 一覧から専用ファイルを持つ Gist を自動検索
   */
  async function findExistingGist(token) {
    const gists = await apiRequest('/gists?per_page=100', token, { method: 'GET' });
    if (!Array.isArray(gists)) return null;
    const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
    return found ? found.id : null;
  }

  /**
   * Gist から保存 JSON を取得（1MB超で truncated された場合は raw_url から取得）
   */
  async function fetchRemotePayload(token, gistId) {
    const gist = await apiRequest(`/gists/${encodeURIComponent(gistId)}`, token, { method: 'GET' });
    const file = gist.files?.[GIST_FILENAME];
    if (!file) {
      return { notes: [], deletedMap: {} };
    }

    let contentText = file.content || '';
    if (file.truncated && file.raw_url) {
      const rawRes = await fetch(file.raw_url, { cache: 'no-store' });
      if (!rawRes.ok) {
        throw new Error('Gistデータの本文取得に失敗しました。');
      }
      contentText = await rawRes.text();
    }

    if (!contentText.trim()) {
      return { notes: [], deletedMap: {} };
    }

    try {
      const parsed = JSON.parse(contentText);
      return {
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        deletedMap: parsed.deletedMap && typeof parsed.deletedMap === 'object' ? parsed.deletedMap : {}
      };
    } catch {
      return { notes: [], deletedMap: {} };
    }
  }

  /**
   * 新規の非公開 Gist を作成
   */
  async function createRemoteGist(token, payload) {
    const created = await apiRequest('/gists', token, {
      method: 'POST',
      body: JSON.stringify({
        description: GIST_DESCRIPTION,
        public: false,
        files: {
          [GIST_FILENAME]: {
            content: JSON.stringify(payload)
          }
        }
      })
    });
    return created.id;
  }

  /**
   * 既存 Gist を上書き更新
   */
  async function updateRemoteGist(token, gistId, payload) {
    await apiRequest(`/gists/${encodeURIComponent(gistId)}`, token, {
      method: 'PATCH',
      body: JSON.stringify({
        description: GIST_DESCRIPTION,
        files: {
          [GIST_FILENAME]: {
            content: JSON.stringify(payload)
          }
        }
      })
    });
  }

  function toMillis(iso) {
    const ms = Date.parse(iso || '');
    return Number.isNaN(ms) ? 0 : ms;
  }

  /**
   * ローカルとリモートの付箋・削除ログをタイムスタンプ基準でマージ
   */
  function mergeData(localNotes, localDeleted, remoteNotes, remoteDeleted) {
    const localMap = new Map(localNotes.map((n) => [n.id, n]));
    const remoteMap = new Map(remoteNotes.map((n) => [n.id, n]));

    const mergedDeleted = { ...localDeleted };
    for (const [id, rDel] of Object.entries(remoteDeleted || {})) {
      if (!mergedDeleted[id] || toMillis(rDel) > toMillis(mergedDeleted[id])) {
        mergedDeleted[id] = rDel;
      }
    }

    const allIds = new Set([
      ...localMap.keys(),
      ...remoteMap.keys(),
      ...Object.keys(mergedDeleted)
    ]);

    const mergedNotes = [];
    const idsToDeleteLocally = [];

    for (const id of allIds) {
      const lNote = localMap.get(id);
      const rNote = remoteMap.get(id);
      const delAt = mergedDeleted[id] ? toMillis(mergedDeleted[id]) : 0;

      // 新しい方の付箋オブジェクトを選択
      let winner = null;
      if (lNote && rNote) {
        winner = toMillis(rNote.updatedAt) > toMillis(lNote.updatedAt) ? rNote : lNote;
      } else {
        winner = lNote || rNote || null;
      }

      if (!winner) continue;

      const noteTime = Math.max(toMillis(winner.updatedAt), toMillis(winner.createdAt));
      if (delAt >= noteTime && delAt > 0) {
        // 削除の方が新しい → 削除を採用
        if (lNote) idsToDeleteLocally.push(id);
      } else {
        // 付箋の更新が新しい（または未削除） → 付箋を採用
        if (id in mergedDeleted) {
          delete mergedDeleted[id];
        }
        mergedNotes.push(winner);
      }
    }

    return {
      mergedNotes,
      mergedDeleted,
      idsToDeleteLocally
    };
  }

  /**
   * 同期を実行（プル → マージ → ローカル反映 → プッシュ）
   */
  async function syncNow() {
    const settings = getSettings();
    if (!settings.enabled) {
      return { status: 'disabled' };
    }
    if (!settings.token) {
      throw new Error('GitHub トークンが入力されていません。');
    }
    if (!navigator.onLine) {
      throw new Error('オフラインのため同期できません。オンライン時に再同期されます。');
    }
    if (syncing) {
      return { status: 'busy' };
    }

    syncing = true;
    try {
      const localNotes = await PostItDB.getAllNotes();
      const localDeleted = getDeletedMap();

      let gistId = settings.gistId;
      let remotePayload = null;

      // Gist ID 未設定なら自動検索
      if (!gistId) {
        gistId = await findExistingGist(settings.token);
      }

      if (gistId) {
        try {
          remotePayload = await fetchRemotePayload(settings.token, gistId);
        } catch (err) {
          // ユーザー入力または古い Gist ID が消えていた場合は再検索を試みる
          if (err.message.includes('見つかりませんでした')) {
            const foundId = await findExistingGist(settings.token);
            if (foundId) {
              gistId = foundId;
              remotePayload = await fetchRemotePayload(settings.token, gistId);
            } else {
              gistId = '';
            }
          } else {
            throw err;
          }
        }
      }

      let finalNotes = localNotes;
      let finalDeleted = localDeleted;

      if (remotePayload) {
        const merged = mergeData(
          localNotes,
          localDeleted,
          remotePayload.notes,
          remotePayload.deletedMap
        );
        finalNotes = merged.mergedNotes;
        finalDeleted = saveDeletedMap(merged.mergedDeleted);

        // ローカル IndexedDB へ反映
        await PostItDB.applySyncedChanges(finalNotes, merged.idsToDeleteLocally);
      }

      const uploadPayload = {
        app: 'PostItPWA',
        version: 1,
        syncedAt: new Date().toISOString(),
        notes: finalNotes,
        deletedMap: finalDeleted
      };

      if (!gistId) {
        gistId = await createRemoteGist(settings.token, uploadPayload);
      } else {
        await updateRemoteGist(settings.token, gistId, uploadPayload);
      }

      const syncedAt = uploadPayload.syncedAt;
      saveSettings({ gistId, lastSyncedAt: syncedAt });

      return {
        status: 'ok',
        notes: await PostItDB.getAllNotes(),
        gistId,
        syncedAt
      };
    } finally {
      syncing = false;
    }
  }

  return {
    getSettings,
    saveSettings,
    getDeletedMap,
    recordDeletes,
    clearDeletedIds,
    syncNow
  };
})();
