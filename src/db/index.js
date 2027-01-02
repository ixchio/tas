/**
 * SQLite database for file index
 * Stores metadata about uploaded files
 */

import Database from 'better-sqlite3';
import path from 'path';
import { normalizeLogicalPath } from '../utils/logical-path.js';

export class FileIndex {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  /**
   * Initialize the database and create tables
   */
  init() {
    this.db = new Database(this.dbPath);

    // Enable WAL mode for better concurrent access
    this.db.pragma('journal_mode = WAL');
    // Enforce foreign keys so ON DELETE CASCADE actually works
    // (SQLite disables FK enforcement by default per connection)
    this.db.pragma('foreign_keys = ON');
    // Don't fail instantly when sync workers write concurrently
    this.db.pragma('busy_timeout = 5000');

    // Create files table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT NOT NULL,
        hash TEXT NOT NULL,
        original_size INTEGER NOT NULL,
        stored_size INTEGER NOT NULL,
        chunks INTEGER NOT NULL DEFAULT 1,
        compressed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      
      CREATE INDEX IF NOT EXISTS idx_files_filename ON files(filename);
      CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);
    `);

    this._removeLegacyUniqueHashConstraint();

    // Create chunks table (for multi-part files)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        file_telegram_id TEXT,
        bot_id TEXT,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
        UNIQUE(file_id, chunk_index)
      );

    `);

    // Create tags table for file organization
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL,
        tag TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
        UNIQUE(file_id, tag)
      );
      
      CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags(tag);
    `);

    // Create sync_folders table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        local_path TEXT UNIQUE NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Create sync_state table for tracking file changes
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        file_hash TEXT,
        mtime INTEGER,
        synced_at TEXT,
        FOREIGN KEY (folder_id) REFERENCES sync_folders(id) ON DELETE CASCADE,
        UNIQUE(folder_id, relative_path)
      );
    `);

    // Create shares table for temporary file sharing
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL,
        token TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        max_downloads INTEGER NOT NULL DEFAULT 1,
        download_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_shares_token ON shares(token);
    `);

    // Create pending_uploads table for resume functionality
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pending_uploads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        hash TEXT NOT NULL,
        original_size INTEGER NOT NULL,
        stored_size INTEGER NOT NULL DEFAULT 0,
        compressed INTEGER NOT NULL DEFAULT 0,
        total_chunks INTEGER NOT NULL,
        uploaded_chunks INTEGER NOT NULL DEFAULT 0,
        temp_dir TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS pending_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pending_id INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        chunk_path TEXT NOT NULL,
        uploaded INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        file_telegram_id TEXT,
        bot_id TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (pending_id) REFERENCES pending_uploads(id) ON DELETE CASCADE,
        UNIQUE(pending_id, chunk_index)
      );
    `);

    // Online migration for databases created before multi-bot support.
    // NULL means the legacy `primary` bot and is intentionally not rewritten.
    const chunkColumns = this.db.pragma('table_info(chunks)').map(column => column.name);
    if (!chunkColumns.includes('bot_id')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN bot_id TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_chunks_bot_id ON chunks(bot_id)');
    const pendingChunkColumns = this.db.pragma('table_info(pending_chunks)').map(column => column.name);
    if (!pendingChunkColumns.includes('bot_id')) {
      this.db.exec('ALTER TABLE pending_chunks ADD COLUMN bot_id TEXT');
    }
    if (!pendingChunkColumns.includes('size')) {
      this.db.exec('ALTER TABLE pending_chunks ADD COLUMN size INTEGER NOT NULL DEFAULT 0');
    }
    const pendingUploadColumns = this.db.pragma('table_info(pending_uploads)').map(column => column.name);
    if (!pendingUploadColumns.includes('stored_size')) {
      this.db.exec('ALTER TABLE pending_uploads ADD COLUMN stored_size INTEGER NOT NULL DEFAULT 0');
    }
    if (!pendingUploadColumns.includes('compressed')) {
      this.db.exec('ALTER TABLE pending_uploads ADD COLUMN compressed INTEGER NOT NULL DEFAULT 0');
    }
    if (!pendingChunkColumns.includes('sha256')) {
      this.db.exec('ALTER TABLE pending_chunks ADD COLUMN sha256 TEXT');
    }
    this._removeLegacyPendingHashConstraint();
    this._createHistoryTables();
    this._createProofTables();
  }

  /**
   * What TAS knows about each chunk as Telegram keeps it. Keyed by bot and
   * message, not by file, because a chunk row moves between a current file and
   * its history without its Telegram message ever changing.
   *
   * sha256      fingerprint of the exact bytes sent to Telegram
   * origin      how it was learned: upload (certain), file (a whole file came
   *             back and its hash matched: certain), read (first look at a
   *             chunk that was stored before fingerprints existed)
   * sampled_*   the drill's random draws, the only reads that count as proof
   * gone_at     Telegram no longer knows the file
   */
  _createProofTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunk_checks (
        bot TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sha256 TEXT,
        size INTEGER,
        origin TEXT,
        first_seen_at TEXT NOT NULL,
        fingerprinted_at TEXT,
        last_read_at TEXT,
        last_seen_at TEXT,
        last_problem_at TEXT,
        last_problem TEXT,
        sampled_at TEXT,
        sampled_ok INTEGER,
        gone_at TEXT,
        PRIMARY KEY (bot, message_id)
      );

      CREATE TABLE IF NOT EXISTS audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        population INTEGER NOT NULL DEFAULT 0,
        probes INTEGER NOT NULL DEFAULT 0,
        checked INTEGER NOT NULL DEFAULT 0,
        problems INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        seconds REAL NOT NULL DEFAULT 0,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audits_started ON audits(started_at);

      CREATE TABLE IF NOT EXISTS proof_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  /**
   * File history. Superseded, renamed and deleted records move into these
   * tables instead of being dropped, so a past state can be listed, mounted or
   * restored. They are separate from `files` on purpose: every existing query
   * keeps seeing only the current files.
   *
   * A record was visible at time T when since <= T and removed_at > T. Times
   * are SQLite UTC strings with one-second resolution.
   */
  _createHistoryTables() {
    // Every command and sync worker opens the index, so take the write lock
    // only for the one-time upgrade.
    const ready = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'history_state'").get();
    if (ready) return;
    this.db.transaction(() => {
      // When the current name/content pair became visible. NULL means created_at.
      if (!this.db.pragma('table_info(files)').some(column => column.name === 'since')) {
        this.db.exec('ALTER TABLE files ADD COLUMN since TEXT');
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS file_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL,
          hash TEXT NOT NULL,
          original_size INTEGER NOT NULL,
          stored_size INTEGER NOT NULL,
          chunks INTEGER NOT NULL,
          compressed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          since TEXT NOT NULL,
          removed_at TEXT NOT NULL,
          reason TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_file_versions_filename ON file_versions(filename);

        CREATE TABLE IF NOT EXISTS version_chunks (
          version_id INTEGER NOT NULL,
          chunk_index INTEGER NOT NULL,
          message_id TEXT NOT NULL,
          file_telegram_id TEXT,
          bot_id TEXT,
          size INTEGER NOT NULL,
          PRIMARY KEY (version_id, chunk_index),
          FOREIGN KEY (version_id) REFERENCES file_versions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_version_chunks_message ON version_chunks(message_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_message ON chunks(message_id);

        CREATE TABLE IF NOT EXISTS history_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        INSERT OR IGNORE INTO history_state (key, value) VALUES ('complete_since', datetime('now'));
      `);
    }).immediate();
  }

  /**
   * v1-v2.5 made content hashes UNIQUE, which prevented the same bytes from
   * being stored at two logical paths and could orphan FUSE uploads. Rebuild
   * only legacy tables that still carry that constraint.
   */
  _removeLegacyUniqueHashConstraint() {
    const hasUniqueHash = this.db.pragma('index_list(files)').some(index => {
      if (!index.unique) return false;
      const columns = this.db.pragma(`index_info('${index.name.replaceAll("'", "''")}')`);
      return columns.length === 1 && columns[0].name === 'hash';
    });
    if (!hasUniqueHash) return;

    this.db.pragma('foreign_keys = OFF');
    this.db.pragma('legacy_alter_table = ON');
    try {
      this.db.exec(`
        BEGIN;
        ALTER TABLE files RENAME TO files_legacy_unique_hash;
        CREATE TABLE files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL,
          hash TEXT NOT NULL,
          original_size INTEGER NOT NULL,
          stored_size INTEGER NOT NULL,
          chunks INTEGER NOT NULL DEFAULT 1,
          compressed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO files
          (id, filename, hash, original_size, stored_size, chunks, compressed, created_at, updated_at)
        SELECT id, filename, hash, original_size, stored_size, chunks, compressed, created_at, updated_at
        FROM files_legacy_unique_hash;
        DROP TABLE files_legacy_unique_hash;
        CREATE INDEX IF NOT EXISTS idx_files_filename ON files(filename);
        CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);
        COMMIT;
      `);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw error;
    } finally {
      this.db.pragma('legacy_alter_table = OFF');
      this.db.pragma('foreign_keys = ON');
    }
  }

  _removeLegacyPendingHashConstraint() {
    const hasUniqueHash = this.db.pragma('index_list(pending_uploads)').some(index => {
      if (!index.unique) return false;
      const columns = this.db.pragma(`index_info('${index.name.replaceAll("'", "''")}')`);
      return columns.length === 1 && columns[0].name === 'hash';
    });
    if (!hasUniqueHash) return;

    this.db.pragma('foreign_keys = OFF');
    this.db.pragma('legacy_alter_table = ON');
    try {
      this.db.exec(`
        BEGIN;
        ALTER TABLE pending_uploads RENAME TO pending_uploads_legacy_unique_hash;
        CREATE TABLE pending_uploads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL,
          file_path TEXT NOT NULL,
          hash TEXT NOT NULL,
          original_size INTEGER NOT NULL,
          stored_size INTEGER NOT NULL DEFAULT 0,
          compressed INTEGER NOT NULL DEFAULT 0,
          total_chunks INTEGER NOT NULL,
          uploaded_chunks INTEGER NOT NULL DEFAULT 0,
          temp_dir TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO pending_uploads
          (id, filename, file_path, hash, original_size, stored_size, compressed, total_chunks, uploaded_chunks, temp_dir, created_at)
        SELECT id, filename, file_path, hash, original_size, stored_size, compressed, total_chunks, uploaded_chunks, temp_dir, created_at
        FROM pending_uploads_legacy_unique_hash;
        DROP TABLE pending_uploads_legacy_unique_hash;
        COMMIT;
      `);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw error;
    } finally {
      this.db.pragma('legacy_alter_table = OFF');
      this.db.pragma('foreign_keys = ON');
    }
  }

  /**
   * Add a new file record
   */
  addFile(fileData) {
    const stmt = this.db.prepare(`
      INSERT INTO files (filename, hash, original_size, stored_size, chunks, compressed)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      fileData.filename,
      fileData.hash,
      fileData.originalSize,
      fileData.storedSize,
      fileData.chunks,
      fileData.compressed ? 1 : 0
    );

    return result.lastInsertRowid;
  }

  /**
   * Add chunk metadata
   */
  addChunk(fileId, chunkIndex, messageId, size, fileTelegramId = null, botId = null) {
    const stmt = this.db.prepare(`
      INSERT INTO chunks (file_id, chunk_index, message_id, size, file_telegram_id, bot_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    stmt.run(fileId, chunkIndex, messageId, size, fileTelegramId, botId);
  }

  /** Keep user metadata attached when a logical path is replaced in place. */
  repointFileRelations(previousFileId, nextFileId) {
    this.db.prepare('UPDATE tags SET file_id = ? WHERE file_id = ?').run(nextFileId, previousFileId);
    this.db.prepare('UPDATE shares SET file_id = ? WHERE file_id = ?').run(nextFileId, previousFileId);
  }

  /** Number of chunks, including kept old versions, that depend on a configured bot. */
  countChunksByBot(botId) {
    return this.getChunkOwners().find(owner => owner.bot_id === botId)?.count || 0;
  }

  /**
   * Chunks per owning bot, including kept old versions. Legacy chunks without
   * an owner belong to `primary`. A chunk shared by a current file and an old
   * version (after a rename or restore) counts once.
   */
  getChunkOwners() {
    return this.db.prepare(`
      SELECT bot_id, COUNT(*) AS count FROM (
        SELECT COALESCE(bot_id, 'primary') AS bot_id, message_id FROM chunks
        UNION ALL
        SELECT DISTINCT COALESCE(v.bot_id, 'primary'), v.message_id FROM version_chunks v
        WHERE NOT EXISTS (
          SELECT 1 FROM chunks c WHERE c.message_id = v.message_id
            AND COALESCE(c.bot_id, 'primary') = COALESCE(v.bot_id, 'primary')
        )
      ) GROUP BY bot_id ORDER BY bot_id
    `).all();
  }

  /**
   * A few chunk ids (current files and kept versions) that live in one storage, so a fresh sign-in
   * can be checked against something that is really stored there.
   */
  sampleChunksByBot(botId, limit = 3) {
    return this.db.prepare(`
      SELECT message_id, file_telegram_id FROM (
        SELECT message_id, file_telegram_id FROM chunks WHERE COALESCE(bot_id, 'primary') = @bot
        UNION
        SELECT message_id, file_telegram_id FROM version_chunks WHERE COALESCE(bot_id, 'primary') = @bot
      ) ORDER BY RANDOM() LIMIT @limit
    `).all({ bot: botId, limit });
  }

  countPendingChunksByBot(botId) {
    if (botId === 'primary') {
      return this.db.prepare(`
        SELECT COUNT(*) AS count FROM pending_chunks
        WHERE uploaded = 1 AND (bot_id = ? OR bot_id IS NULL)
      `).get(botId).count;
    }
    return this.db.prepare(`
      SELECT COUNT(*) AS count FROM pending_chunks WHERE uploaded = 1 AND bot_id = ?
    `).get(botId).count;
  }

  /**
   * Escape SQL LIKE wildcard characters
   */
  _escapeLike(str) {
    return str.replace(/[%_\\]/g, '\\$&');
  }

  /**
   * Find file by hash (exact match preferred, then prefix match)
   */
  findByHash(hash) {
    const exact = this.db.prepare('SELECT * FROM files WHERE hash = ?').get(hash);
    if (exact) return exact;

    const stmt = this.db.prepare(`
      SELECT * FROM files WHERE hash LIKE ? ESCAPE '\\'
    `);

    return stmt.get(this._escapeLike(hash) + '%');
  }

  /**
   * Find file by filename (exact match preferred, then substring match)
   * Preferring exact matches avoids returning an arbitrary row when
   * duplicate filenames exist in the index.
   */
  findByName(filename) {
    const exact = this.db.prepare('SELECT * FROM files WHERE filename = ?').get(filename);
    if (exact) return exact;

    const stmt = this.db.prepare(`
      SELECT * FROM files WHERE filename LIKE ? ESCAPE '\\'
    `);

    return stmt.get('%' + this._escapeLike(filename) + '%');
  }

  /** Exact logical-path lookup. Required by FUSE; never falls back to LIKE. */
  findByExactName(filename) {
    return this.db.prepare('SELECT * FROM files WHERE filename = ? ORDER BY id DESC LIMIT 1').get(filename);
  }

  /**
   * Find files whose chunk rows don't match the expected chunk count.
   * These are leftovers from interrupted uploads (see processFile cleanup).
   * Used by `tas resume` to offer cleanup/retry.
   */
  getIncompleteUploads() {
    const stmt = this.db.prepare(`
      SELECT f.*, COUNT(c.id) as actual_chunks
      FROM files f
      LEFT JOIN chunks c ON c.file_id = f.id
      GROUP BY f.id
      HAVING actual_chunks != f.chunks OR f.stored_size = 0
    `);
    return stmt.all();
  }

  /**
   * Delete a file and all its chunk rows explicitly.
   * Explicit deletes keep things correct even on connections
   * where FK enforcement was not enabled (older DBs).
   */
  deleteFileCascade(fileId) {
    const delChunks = this.db.prepare('DELETE FROM chunks WHERE file_id = ?');
    delChunks.run(fileId);
    const delTags = this.db.prepare('DELETE FROM tags WHERE file_id = ?');
    try { delTags.run(fileId); } catch { /* tags table may not exist on very old DBs */ }
    const delShares = this.db.prepare('DELETE FROM shares WHERE file_id = ?');
    try { delShares.run(fileId); } catch { /* ignore */ }
    const stmt = this.db.prepare('DELETE FROM files WHERE id = ?');
    stmt.run(fileId);
  }

  // ============== HISTORY METHODS ==============

  /**
   * Move a current file into the history and drop it from `files`. Pass
   * keepHistory: false to only drop it. Tags and shares are removed, so move
   * them first with repointFileRelations when the path is being replaced.
   */
  retireFile(fileId, { reason, keepHistory = true, removedAt = null } = {}) {
    this.db.transaction(() => {
      if (keepHistory) this.recordVersion(fileId, { reason, removedAt });
      this.deleteFileCascade(fileId);
    })();
  }

  /** Replace one current file with another that was just added at the same path. */
  supersedeFile(previousFileId, nextFileId, { keepHistory = true } = {}) {
    const next = this.db.prepare('SELECT COALESCE(since, created_at) AS since FROM files WHERE id = ?').get(nextFileId);
    this.repointFileRelations(previousFileId, nextFileId);
    // Ending the old version exactly when the new one starts leaves no gap.
    this.retireFile(previousFileId, { reason: 'replaced', keepHistory, removedAt: next.since });
  }

  /** Copy a current file into the history. Returns null when nothing is worth keeping. */
  recordVersion(fileId, { reason, removedAt = null }) {
    const file = this.db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    const chunks = this.getChunks(fileId);
    const end = removedAt || this.now();
    const since = file?.since || file?.created_at;
    // Incomplete legacy records cannot be read back, and a record that never
    // lasted a full second can never be seen at any point in time.
    if (!file || chunks.length === 0 || chunks.length !== file.chunks || since >= end) return null;

    const versionId = this.db.prepare(`
      INSERT INTO file_versions
        (filename, hash, original_size, stored_size, chunks, compressed, created_at, since, removed_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      file.filename, file.hash, file.original_size, file.stored_size, file.chunks,
      file.compressed, file.created_at, since, end, reason
    ).lastInsertRowid;
    this.db.prepare(`
      INSERT INTO version_chunks (version_id, chunk_index, message_id, file_telegram_id, bot_id, size)
      SELECT ?, chunk_index, message_id, file_telegram_id, bot_id, size FROM chunks WHERE file_id = ?
    `).run(versionId, fileId);
    return versionId;
  }

  /** Rename a current file. The old name stays visible in the past. */
  renameFile(fileId, filename, { keepHistory = true } = {}) {
    this.db.transaction(() => {
      const renamedAt = this.now();
      if (keepHistory) this.recordVersion(fileId, { reason: 'renamed', removedAt: renamedAt });
      this.db.prepare('UPDATE files SET filename = ?, since = ? WHERE id = ?').run(filename, renamedAt, fileId);
    })();
  }

  now() {
    return this.db.prepare("SELECT datetime('now')").pluck().get();
  }

  /**
   * Chunks from the given list that no current file or kept version uses any
   * more. Only these may be deleted from Telegram.
   */
  unreferencedChunks(chunks) {
    const used = this.db.prepare(`
      SELECT 1 FROM chunks WHERE message_id = @message AND COALESCE(bot_id, 'primary') = @bot
      UNION ALL
      SELECT 1 FROM version_chunks WHERE message_id = @message AND COALESCE(bot_id, 'primary') = @bot
      LIMIT 1
    `);
    const seen = new Set();
    return chunks.filter(chunk => {
      const reference = { message: String(chunk.message_id), bot: chunk.bot_id || 'primary' };
      const key = `${reference.bot}:${reference.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return !used.get(reference);
    });
  }

  /** History is only complete from this moment on. */
  getHistoryCompleteSince() {
    return this.db.prepare("SELECT value FROM history_state WHERE key = 'complete_since'").pluck().get();
  }

  setHistoryCompleteSince(value = this.now()) {
    this.db.prepare(`
      INSERT INTO history_state (key, value) VALUES ('complete_since', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(value);
  }

  /**
   * Every readable file as it was at a past moment. Rows that come from the
   * history carry version_id; their chunks are read with getRecordChunks.
   */
  listFilesAt(at) {
    return this.db.prepare(`
      SELECT f.id, NULL AS version_id, f.filename, f.hash, f.original_size, f.stored_size,
             f.chunks, f.compressed, f.created_at
      FROM files f
      WHERE COALESCE(f.since, f.created_at) <= @at AND f.chunks > 0
        AND (SELECT COUNT(*) FROM chunks c WHERE c.file_id = f.id) = f.chunks
      UNION ALL
      SELECT v.id, v.id, v.filename, v.hash, v.original_size, v.stored_size,
             v.chunks, v.compressed, v.created_at
      FROM file_versions v
      WHERE v.since <= @at AND v.removed_at > @at
      ORDER BY filename
    `).all({ at });
  }

  /** Chunks of a current file or of a history row. */
  getRecordChunks(record) {
    if (!record.version_id) return this.getChunks(record.id);
    return this.db.prepare('SELECT * FROM version_chunks WHERE version_id = ? ORDER BY chunk_index')
      .all(record.version_id);
  }

  /** Old versions, newest first, for one exact path or for everything. */
  listVersions(filename = null) {
    return this.db.prepare(`
      SELECT *, id AS version_id FROM file_versions
      WHERE @filename IS NULL OR filename = @filename
      ORDER BY removed_at DESC, id DESC
    `).all({ filename });
  }

  /** The last version of each path that was deleted and does not exist now. */
  listDeleted() {
    const current = this.db.prepare('SELECT 1 FROM files WHERE filename = ?');
    const seen = new Set();
    return this.listVersions().filter(version => {
      if (seen.has(version.filename)) return false;
      seen.add(version.filename);
      return version.reason === 'deleted' && !current.get(version.filename);
    });
  }

  getHistoryStats() {
    const versions = this.db.prepare('SELECT COUNT(*) FROM file_versions').pluck().get();
    const bytes = this.db.prepare(`
      SELECT COALESCE(SUM(size), 0) FROM (
        SELECT DISTINCT message_id, COALESCE(bot_id, 'primary') AS bot, size FROM version_chunks v
        WHERE NOT EXISTS (
          SELECT 1 FROM chunks c WHERE c.message_id = v.message_id
            AND COALESCE(c.bot_id, 'primary') = COALESCE(v.bot_id, 'primary')
        )
      )
    `).pluck().get();
    return { versions, bytes, completeSince: this.getHistoryCompleteSince() };
  }

  /**
   * Bring records from listFilesAt/listVersions back as current files. Nothing
   * is uploaded: the restored file points at the chunks already on Telegram.
   */
  restoreRecords(records, { keepHistory = true } = {}) {
    const result = { restored: [], unchanged: [] };
    this.db.transaction(() => {
      const restoredAt = this.now();
      for (const record of records) {
        const current = this.findByExactName(record.filename);
        if (current && current.hash === record.hash) {
          result.unchanged.push(record.filename);
          continue;
        }
        const chunks = this.getRecordChunks(record);
        const fileId = this.db.prepare(`
          INSERT INTO files
            (filename, hash, original_size, stored_size, chunks, compressed, created_at, since)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.filename, record.hash, record.original_size, record.stored_size,
          record.chunks, record.compressed, record.created_at, restoredAt
        ).lastInsertRowid;
        for (const chunk of chunks) {
          this.addChunk(fileId, chunk.chunk_index, chunk.message_id, chunk.size, chunk.file_telegram_id, chunk.bot_id);
        }
        if (current) this.supersedeFile(current.id, fileId, { keepHistory });
        result.restored.push(record.filename);
      }
    })();
    return result;
  }

  /**
   * Forget old versions: all of them, those that ended before a moment, or
   * those of one path (a file, or everything inside a folder). Returns the
   * chunks that nothing uses any more.
   */
  clearVersions({ before = null, pathPrefix = null } = {}) {
    let chunks = [];
    let versions = 0;
    this.db.transaction(() => {
      const ids = this.listVersions()
        .filter(version => before === null || version.removed_at <= before)
        .filter(version => pathPrefix === null || version.filename === pathPrefix ||
          version.filename.startsWith(`${pathPrefix}/`))
        .map(version => version.id);
      chunks = this._dropVersions(ids);
      versions = ids.length;
      if (pathPrefix === null) {
        const cutoff = before || this.now();
        if (cutoff > this.getHistoryCompleteSince()) this.setHistoryCompleteSince(cutoff);
      }
    })();
    return { versions, chunks: this.unreferencedChunks(chunks) };
  }

  /** Erase a current file together with every old version that holds its path or its data. */
  purgeFile(fileId) {
    let chunks = [];
    this.db.transaction(() => {
      const file = this.db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
      chunks = this.getChunks(fileId);
      const ids = new Set(this.listVersions(file.filename).map(version => version.id));
      const sharing = this.db.prepare(`
        SELECT DISTINCT version_id FROM version_chunks
        WHERE message_id = ? AND COALESCE(bot_id, 'primary') = ?
      `).pluck();
      // After a rename the same data also sits under its older name.
      const data = [...chunks, ...[...ids].flatMap(id => this.getRecordChunks({ version_id: id }))];
      for (const chunk of data) {
        for (const id of sharing.all(String(chunk.message_id), chunk.bot_id || 'primary')) ids.add(id);
      }
      chunks.push(...this._dropVersions([...ids]));
      this.deleteFileCascade(fileId);
    })();
    return this.unreferencedChunks(chunks);
  }

  _dropVersions(ids) {
    const chunks = [];
    for (const id of ids) {
      chunks.push(...this.getRecordChunks({ version_id: id }));
      this.db.prepare('DELETE FROM version_chunks WHERE version_id = ?').run(id);
      this.db.prepare('DELETE FROM file_versions WHERE id = ?').run(id);
    }
    return chunks;
  }

  /**
   * Get chunks for a file
   */
  getChunks(fileId) {
    const stmt = this.db.prepare(`
      SELECT * FROM chunks WHERE file_id = ? ORDER BY chunk_index
    `);

    return stmt.all(fileId);
  }

  /**
   * Files with a full chunk set are the only records that can be mounted.
   * Older interrupted uploads can leave a files row with no chunks or an
   * incomplete chunk set; keeping them out of readdir avoids repeated EIOs
   * from file managers and SMB scanners.
   */
  listReadableFiles() {
    return this.db.prepare(`
      SELECT f.*
      FROM files f
      JOIN (
        SELECT file_id, COUNT(*) AS actual_chunks
        FROM chunks
        GROUP BY file_id
      ) c ON c.file_id = f.id
      WHERE f.chunks > 0 AND c.actual_chunks = f.chunks
      ORDER BY f.created_at DESC
    `).all();
  }

  /** Summarize damaged legacy index rows without modifying anything. */
  getFileIntegritySummary() {
    return this.db.prepare(`
      SELECT
        SUM(CASE WHEN actual_chunks = 0 THEN 1 ELSE 0 END) AS zero_chunk_files,
        SUM(CASE WHEN actual_chunks != expected_chunks THEN 1 ELSE 0 END) AS incomplete_files
      FROM (
        SELECT f.id, f.chunks AS expected_chunks, COUNT(c.id) AS actual_chunks
        FROM files f
        LEFT JOIN chunks c ON c.file_id = f.id
        GROUP BY f.id
      )
    `).get();
  }

  getIncompleteFileRecords() {
    return this.db.prepare(`
      SELECT f.*, COUNT(c.id) AS actual_chunks
      FROM files f
      LEFT JOIN chunks c ON c.file_id = f.id
      GROUP BY f.id
      HAVING actual_chunks != f.chunks
      ORDER BY f.created_at ASC
    `).all();
  }

  getZeroChunkFiles() {
    return this.db.prepare(`
      SELECT f.*
      FROM files f
      LEFT JOIN chunks c ON c.file_id = f.id
      GROUP BY f.id
      HAVING COUNT(c.id) = 0
      ORDER BY f.created_at ASC
    `).all();
  }

  /**
   * List all files
   */
  listAll() {
    const stmt = this.db.prepare(`
      SELECT * FROM files ORDER BY created_at DESC
    `);

    return stmt.all();
  }

  /**
   * Delete a file record
   */
  delete(fileId) {
    // Chunks are deleted automatically via CASCADE
    const stmt = this.db.prepare('DELETE FROM files WHERE id = ?');
    stmt.run(fileId);
  }

  /**
   * Check if file exists by hash
   */
  exists(hash) {
    const stmt = this.db.prepare('SELECT 1 FROM files WHERE hash = ?');
    return stmt.get(hash) !== undefined;
  }

  /**
   * Get total stats
   */
  getStats() {
    const stmt = this.db.prepare(`
      SELECT 
        COUNT(*) as file_count,
        COALESCE(SUM(original_size), 0) as total_original,
        COALESCE(SUM(stored_size), 0) as total_stored
      FROM files
    `);

    return stmt.get();
  }

  /** Export only durable storage metadata required to rebuild the local index. */
  exportManifest({ includeShares = false } = {}) {
    const files = this.db.prepare('SELECT * FROM files ORDER BY id').all();
    const chunks = this.db.prepare('SELECT * FROM chunks ORDER BY file_id, chunk_index').all();
    const tags = this.db.prepare('SELECT file_id, tag, created_at FROM tags ORDER BY file_id, tag').all();
    const manifest = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      files,
      chunks,
      tags,
      // Extra keys: TAS 3.2 and older ignore them and still restore the files.
      versions: this.db.prepare('SELECT * FROM file_versions ORDER BY id').all(),
      versionChunks: this.db.prepare('SELECT * FROM version_chunks ORDER BY version_id, chunk_index').all(),
      historyCompleteSince: this.getHistoryCompleteSince(),
      // A fresh machine can check every chunk against these after a recovery.
      fingerprints: this.exportFingerprints()
    };
    if (includeShares) manifest.shares = this.db.prepare('SELECT * FROM shares ORDER BY id').all();
    return manifest;
  }

  /** Replace storage metadata from a validated decrypted remote manifest. */
  importManifest(manifest) {
    if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.chunks)) {
      throw new Error('Unsupported or malformed TAS manifest');
    }

    const insertFile = this.db.prepare(`
      INSERT INTO files
        (id, filename, hash, original_size, stored_size, chunks, compressed, created_at, updated_at, since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChunk = this.db.prepare(`
      INSERT INTO chunks
        (id, file_id, chunk_index, message_id, file_telegram_id, bot_id, size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertTag = this.db.prepare(`
      INSERT OR IGNORE INTO tags (file_id, tag, created_at) VALUES (?, ?, ?)
    `);
    const insertShare = this.db.prepare(`
      INSERT INTO shares
        (id, file_id, token, expires_at, max_downloads, download_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.transaction(() => {
      if (Array.isArray(manifest.shares)) this.db.prepare('DELETE FROM shares').run();
      this.db.prepare('DELETE FROM tags').run();
      this.db.prepare('DELETE FROM chunks').run();
      this.db.prepare('DELETE FROM files').run();
      for (const file of manifest.files) {
        insertFile.run(
          file.id,
          file.filename,
          file.hash,
          file.original_size,
          file.stored_size,
          file.chunks,
          file.compressed,
          file.created_at,
          file.updated_at,
          file.since || null
        );
      }
      for (const chunk of manifest.chunks) {
        insertChunk.run(
          chunk.id,
          chunk.file_id,
          chunk.chunk_index,
          chunk.message_id,
          chunk.file_telegram_id,
          chunk.bot_id || null,
          chunk.size,
          chunk.created_at
        );
      }
      for (const tag of manifest.tags || []) {
        insertTag.run(tag.file_id, tag.tag, tag.created_at);
      }
      for (const share of manifest.shares || []) {
        insertShare.run(
          share.id,
          share.file_id,
          share.token,
          share.expires_at,
          share.max_downloads,
          share.download_count,
          share.created_at
        );
      }
      if (Array.isArray(manifest.versions)) this._importHistory(manifest);
      if (Array.isArray(manifest.fingerprints)) this.importFingerprints(manifest.fingerprints);
    })();
  }

  _importHistory(manifest) {
    this.db.prepare('DELETE FROM version_chunks').run();
    this.db.prepare('DELETE FROM file_versions').run();
    const insertVersion = this.db.prepare(`
      INSERT INTO file_versions
        (id, filename, hash, original_size, stored_size, chunks, compressed, created_at, since, removed_at, reason)
      VALUES (@id, @filename, @hash, @original_size, @stored_size, @chunks, @compressed, @created_at, @since, @removed_at, @reason)
    `);
    const insertVersionChunk = this.db.prepare(`
      INSERT INTO version_chunks (version_id, chunk_index, message_id, file_telegram_id, bot_id, size)
      VALUES (@version_id, @chunk_index, @message_id, @file_telegram_id, @bot_id, @size)
    `);
    for (const version of manifest.versions) insertVersion.run(version);
    for (const chunk of manifest.versionChunks || []) insertVersionChunk.run(chunk);
    if (manifest.historyCompleteSince) this.setHistoryCompleteSince(manifest.historyCompleteSince);
  }

  // ============== PROOF METHODS ==============

  /** Make sure every chunk that a current file or a kept version uses has a row. */
  registerChunks(at = new Date().toISOString()) {
    return this.db.prepare(`
      INSERT OR IGNORE INTO chunk_checks (bot, message_id, first_seen_at)
      SELECT bot, message_id, @at FROM (
        SELECT COALESCE(bot_id, 'primary') AS bot, message_id FROM chunks
        UNION
        SELECT COALESCE(bot_id, 'primary'), message_id FROM version_chunks
      )
    `).run({ at }).changes;
  }

  /** Every chunk a file or kept version uses, once, with what is known about it. */
  listProofChunks() {
    const rows = this.db.prepare(`
      SELECT r.bot, r.raw_bot AS bot_id, r.message_id, r.file_telegram_id, r.size, r.current,
             c.sha256, c.origin, c.first_seen_at, c.fingerprinted_at, c.last_read_at,
             c.last_seen_at, c.last_problem_at, c.last_problem, c.sampled_at, c.sampled_ok, c.gone_at
      FROM (
        SELECT bot, MAX(raw_bot) AS raw_bot, message_id, file_telegram_id,
               MAX(size) AS size, MAX(current) AS current
        FROM (
          SELECT COALESCE(bot_id, 'primary') AS bot, bot_id AS raw_bot, message_id, file_telegram_id, size, 1 AS current FROM chunks
          UNION ALL
          SELECT COALESCE(bot_id, 'primary'), bot_id, message_id, file_telegram_id, size, 0 FROM version_chunks
        ) GROUP BY bot, message_id, file_telegram_id
      ) r
      LEFT JOIN chunk_checks c ON c.bot = r.bot AND c.message_id = r.message_id
      ORDER BY r.bot, CAST(r.message_id AS INTEGER)
    `).all();
    // The same message number from two different chats (a vault set up again with a new
    // chat keeps its old rows) names two different chunks. Their checks would share one
    // row, so the drill leaves them alone instead of mixing them up.
    const seen = new Map();
    for (const row of rows) seen.set(`${row.bot}\u0000${row.message_id}`, (seen.get(`${row.bot}\u0000${row.message_id}`) || 0) + 1);
    return rows.map(row => (seen.get(`${row.bot}\u0000${row.message_id}`) > 1 ? { ...row, ambiguous: true } : row));
  }

  /**
   * How much of the vault the drill can vouch for in the window that began at
   * `windowStart`. The population is every chunk that had a fingerprint then
   * and that Telegram still knows; probed are the ones the drill drew at random
   * since; failed are the draws whose bytes did not match.
   */
  proofCounts(windowStart) {
    // A fingerprint learned from a first read only counts a day later: until then
    // it is only what the same read returned, which proves nothing about change.
    const mature = new Date(Date.parse(windowStart || '9999-01-01') - 86_400_000).toISOString();
    return this.db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(c.sha256 IS NOT NULL), 0) AS fingerprinted,
             COALESCE(SUM(c.gone_at IS NOT NULL), 0) AS gone,
             COALESCE(SUM(c.counted), 0) AS population,
             COALESCE(SUM(c.counted AND c.sampled_at >= @ws), 0) AS probed,
             COALESCE(SUM(c.counted AND c.sampled_at >= @ws AND c.sampled_ok = 0), 0) AS failed
      FROM (
        SELECT COALESCE(bot_id, 'primary') AS bot, message_id FROM chunks
        UNION
        SELECT COALESCE(bot_id, 'primary'), message_id FROM version_chunks
      ) r
      LEFT JOIN (
        SELECT *, (sha256 IS NOT NULL AND gone_at IS NULL
                   AND fingerprinted_at <= CASE WHEN origin = 'read' THEN @mature ELSE @ws END) AS counted
        FROM chunk_checks
      ) c ON c.bot = r.bot AND c.message_id = r.message_id
    `).get({ ws: windowStart || '9999-01-01', mature });
  }

  /**
   * Remember what a chunk's exact bytes hash to. A fingerprint taken at upload,
   * or from a file that came back whole, is certain; one taken from a first
   * read is only what Telegram returned that day. The more certain one wins.
   * Returns new, learned, same, replaced or differs.
   */
  recordFingerprint({ bot, messageId, sha256, size, origin }, at = new Date().toISOString()) {
    const rank = { upload: 3, file: 2, read: 1 };
    const key = { bot: bot || 'primary', message_id: String(messageId) };
    const row = this.db.prepare('SELECT sha256, origin FROM chunk_checks WHERE bot = @bot AND message_id = @message_id').get(key);
    // A whole file that came back was read and matched just now.
    const verified = origin === 'file' ? at : null;
    if (!row) {
      this.db.prepare(`
        INSERT INTO chunk_checks (bot, message_id, sha256, size, origin, first_seen_at, fingerprinted_at, last_read_at)
        VALUES (@bot, @message_id, @sha256, @size, @origin, @at, @at, @verified)
      `).run({ ...key, sha256, size, origin, at, verified });
      return 'new';
    }
    const update = this.db.prepare(`
      UPDATE chunk_checks SET sha256 = @sha256, size = @size, origin = @origin, fingerprinted_at = @at,
        last_read_at = COALESCE(@verified, last_read_at), last_problem_at = NULL, last_problem = NULL
      WHERE bot = @bot AND message_id = @message_id
    `);
    if (!row.sha256) {
      update.run({ ...key, sha256, size, origin, at, verified });
      return 'learned';
    }
    if (row.sha256 === sha256) {
      if ((rank[origin] || 0) > (rank[row.origin] || 0)) {
        this.db.prepare('UPDATE chunk_checks SET origin = @origin WHERE bot = @bot AND message_id = @message_id')
          .run({ ...key, origin });
      }
      if (verified) {
        this.db.prepare('UPDATE chunk_checks SET last_read_at = @verified WHERE bot = @bot AND message_id = @message_id')
          .run({ ...key, verified });
      }
      return 'same';
    }
    if ((rank[origin] || 0) > (rank[row.origin] || 0)) {
      update.run({ ...key, sha256, size, origin, at, verified });
      return 'replaced';
    }
    return 'differs';
  }

  /** Several fingerprints at once, in one transaction. */
  recordFingerprints(items, at = new Date().toISOString()) {
    const counts = {};
    this.db.transaction(() => {
      for (const item of items) {
        const result = this.recordFingerprint(item, at);
        counts[result] = (counts[result] || 0) + 1;
      }
    })();
    return counts;
  }

  getChunkCheck(bot, messageId) {
    return this.db.prepare('SELECT * FROM chunk_checks WHERE bot = ? AND message_id = ?').get(bot || 'primary', String(messageId));
  }

  /** A drill read this chunk and its bytes matched the fingerprint. */
  markChunkVerified(bot, messageId, at, { sampled = false } = {}) {
    this.db.prepare(`
      UPDATE chunk_checks SET last_read_at = @at, last_problem_at = NULL, last_problem = NULL, gone_at = NULL,
        sampled_at = CASE WHEN @sampled THEN @at ELSE sampled_at END,
        sampled_ok = CASE WHEN @sampled THEN 1 ELSE sampled_ok END
      WHERE bot = @bot AND message_id = @message_id
    `).run({ bot, message_id: String(messageId), at, sampled: sampled ? 1 : 0 });
  }

  /** A drill read this chunk and something was wrong with it. */
  markChunkProblem(bot, messageId, problem, at, { sampled = false } = {}) {
    this.db.prepare(`
      UPDATE chunk_checks SET last_problem_at = @at, last_problem = @problem,
        sampled_at = CASE WHEN @sampled THEN @at ELSE sampled_at END,
        sampled_ok = CASE WHEN @sampled THEN 0 ELSE sampled_ok END
      WHERE bot = @bot AND message_id = @message_id
    `).run({ bot, message_id: String(messageId), problem, at, sampled: sampled ? 1 : 0 });
  }

  /** The census asked Telegram for this file: it is still there, or it is gone. */
  markChunkSeen(bot, messageId, at, seen) {
    this.db.prepare(`
      UPDATE chunk_checks SET last_seen_at = CASE WHEN @seen THEN @at ELSE last_seen_at END,
        gone_at = CASE WHEN @seen THEN NULL ELSE COALESCE(gone_at, @at) END
      WHERE bot = @bot AND message_id = @message_id
    `).run({ bot, message_id: String(messageId), at, seen: seen ? 1 : 0 });
  }

  /** Chunks a file or kept version uses that are known to be gone or to have changed. */
  listProblemChunks() {
    return this.db.prepare(`
      SELECT c.bot, c.message_id, c.last_problem, c.last_problem_at, c.gone_at FROM chunk_checks c
      WHERE (c.gone_at IS NOT NULL OR c.last_problem_at IS NOT NULL) AND (
        EXISTS (SELECT 1 FROM chunks k WHERE k.message_id = c.message_id AND COALESCE(k.bot_id, 'primary') = c.bot)
        OR EXISTS (SELECT 1 FROM version_chunks v WHERE v.message_id = c.message_id AND COALESCE(v.bot_id, 'primary') = c.bot)
      )
      ORDER BY c.bot, CAST(c.message_id AS INTEGER)
    `).all();
  }

  /** The files, current or kept, that a chunk belongs to. */
  filesUsingChunk(bot, messageId) {
    return this.db.prepare(`
      SELECT f.filename AS filename, 'current' AS kind FROM chunks c JOIN files f ON f.id = c.file_id
      WHERE c.message_id = @message_id AND COALESCE(c.bot_id, 'primary') = @bot
      UNION ALL
      SELECT v.filename, 'kept' FROM version_chunks vc JOIN file_versions v ON v.id = vc.version_id
      WHERE vc.message_id = @message_id AND COALESCE(vc.bot_id, 'primary') = @bot
    `).all({ bot, message_id: String(messageId) });
  }

  getProofState(key) {
    return this.db.prepare('SELECT value FROM proof_state WHERE key = ?').pluck().get(key) ?? null;
  }

  setProofState(key, value) {
    this.db.prepare(`
      INSERT INTO proof_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  addAudit({ startedAt, kind, population = 0, probes = 0, checked = 0, problems = 0, bytes = 0, seconds = 0, detail = null }) {
    return this.db.prepare(`
      INSERT INTO audits (started_at, kind, population, probes, checked, problems, bytes, seconds, detail)
      VALUES (@startedAt, @kind, @population, @probes, @checked, @problems, @bytes, @seconds, @detail)
    `).run({
      startedAt, kind, population, probes, checked, problems, bytes, seconds,
      detail: detail === null ? null : JSON.stringify(detail)
    }).lastInsertRowid;
  }

  /** Past drills, newest first. */
  listAudits({ limit = 200, since = null } = {}) {
    return this.db.prepare(`
      SELECT * FROM audits WHERE @since IS NULL OR started_at >= @since
      ORDER BY started_at DESC, id DESC LIMIT @limit
    `).all({ limit, since }).map(row => ({ ...row, detail: row.detail ? JSON.parse(row.detail) : null }));
  }

  /** Fingerprints of chunks that a file or kept version still uses. */
  exportFingerprints() {
    return this.db.prepare(`
      SELECT c.bot, c.message_id, c.sha256, c.size, c.origin, c.fingerprinted_at FROM chunk_checks c
      WHERE c.sha256 IS NOT NULL AND (
        EXISTS (SELECT 1 FROM chunks k WHERE k.message_id = c.message_id AND COALESCE(k.bot_id, 'primary') = c.bot)
        OR EXISTS (SELECT 1 FROM version_chunks v WHERE v.message_id = c.message_id AND COALESCE(v.bot_id, 'primary') = c.bot)
      )
      ORDER BY c.bot, CAST(c.message_id AS INTEGER)
    `).all();
  }

  /** Forget chunks that no file or kept version uses any more. */
  pruneProofRows() {
    return this.db.prepare(`
      DELETE FROM chunk_checks WHERE NOT (
        EXISTS (SELECT 1 FROM chunks k WHERE k.message_id = chunk_checks.message_id AND COALESCE(k.bot_id, 'primary') = chunk_checks.bot)
        OR EXISTS (SELECT 1 FROM version_chunks v WHERE v.message_id = chunk_checks.message_id AND COALESCE(v.bot_id, 'primary') = chunk_checks.bot)
      )
    `).run().changes;
  }

  /** Fingerprints from a recovery manifest. What this index already knows wins. */
  importFingerprints(rows) {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO chunk_checks (bot, message_id, sha256, size, origin, first_seen_at, fingerprinted_at)
      VALUES (@bot, @message_id, @sha256, @size, @origin, @at, @at)
    `);
    let imported = 0;
    for (const row of rows) {
      if (!row || typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.sha256)) continue;
      imported += insert.run({
        bot: row.bot || 'primary',
        message_id: String(row.message_id),
        sha256: row.sha256,
        size: Number.isFinite(row.size) ? row.size : null,
        origin: ['upload', 'file', 'read'].includes(row.origin) ? row.origin : 'read',
        at: row.fingerprinted_at || new Date().toISOString()
      }).changes;
    }
    return imported;
  }

  // ============== TAG METHODS ==============

  /**
   * Add a tag to a file
   */
  addTag(fileId, tag) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO tags (file_id, tag) VALUES (?, ?)
    `);
    stmt.run(fileId, tag.toLowerCase().trim());
  }

  /**
   * Remove a tag from a file
   */
  removeTag(fileId, tag) {
    const stmt = this.db.prepare(`
      DELETE FROM tags WHERE file_id = ? AND tag = ?
    `);
    stmt.run(fileId, tag.toLowerCase().trim());
  }

  /**
   * Get all tags for a file
   */
  getFileTags(fileId) {
    const stmt = this.db.prepare(`
      SELECT tag FROM tags WHERE file_id = ? ORDER BY tag
    `);
    return stmt.all(fileId).map(row => row.tag);
  }

  /**
   * Find all files with a specific tag
   */
  findByTag(tag) {
    const stmt = this.db.prepare(`
      SELECT f.* FROM files f
      INNER JOIN tags t ON f.id = t.file_id
      WHERE t.tag = ?
      ORDER BY f.created_at DESC
    `);
    return stmt.all(tag.toLowerCase().trim());
  }

  /**
   * Get all unique tags
   */
  getAllTags() {
    const stmt = this.db.prepare(`
      SELECT tag, COUNT(*) as count FROM tags GROUP BY tag ORDER BY tag
    `);
    return stmt.all();
  }

  // ============== SYNC METHODS ==============

  /**
   * Add a folder to sync
   */
  addSyncFolder(localPath) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO sync_folders (local_path) VALUES (?)
    `);
    const result = stmt.run(localPath);
    return result.lastInsertRowid || this.getSyncFolderByPath(localPath)?.id;
  }

  /**
   * Remove a sync folder
   */
  removeSyncFolder(localPath) {
    const stmt = this.db.prepare(`
      DELETE FROM sync_folders WHERE local_path = ?
    `);
    stmt.run(localPath);
  }

  /**
   * Get sync folder by path
   */
  getSyncFolderByPath(localPath) {
    const stmt = this.db.prepare(`
      SELECT * FROM sync_folders WHERE local_path = ?
    `);
    return stmt.get(localPath);
  }

  /**
   * Get all sync folders
   */
  getSyncFolders() {
    const stmt = this.db.prepare(`
      SELECT * FROM sync_folders ORDER BY created_at
    `);
    return stmt.all();
  }

  /**
   * Update sync state for a file
   */
  updateSyncState(folderId, relativePath, fileHash, mtime) {
    const stmt = this.db.prepare(`
      INSERT INTO sync_state (folder_id, relative_path, file_hash, mtime, synced_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(folder_id, relative_path) DO UPDATE SET
        file_hash = excluded.file_hash,
        mtime = excluded.mtime,
        synced_at = datetime('now')
    `);
    stmt.run(folderId, relativePath, fileHash, mtime);
  }

  /**
   * Get sync state for a file
   */
  getSyncState(folderId, relativePath) {
    const stmt = this.db.prepare(`
      SELECT * FROM sync_state WHERE folder_id = ? AND relative_path = ?
    `);
    return stmt.get(folderId, relativePath);
  }

  /**
   * Get all sync states for a folder
   */
  getFolderSyncStates(folderId) {
    const stmt = this.db.prepare(`
      SELECT * FROM sync_state WHERE folder_id = ?
    `);
    return stmt.all(folderId);
  }

  /**
   * Tracked paths of a sync folder that no longer have a stored file, for
   * example after `tas delete` or after a file was removed through the mount.
   */
  getUnstoredSyncPaths(folderId) {
    const stored = new Set(this.db.prepare('SELECT filename FROM files').pluck().all());
    return this.getFolderSyncStates(folderId)
      .map(state => state.relative_path)
      .filter(relativePath => !stored.has(normalizeLogicalPath(relativePath)));
  }

  /**
   * Remove sync state for a file
   */
  removeSyncState(folderId, relativePath) {
    const stmt = this.db.prepare(`
      DELETE FROM sync_state WHERE folder_id = ? AND relative_path = ?
    `);
    stmt.run(folderId, relativePath);
  }

  // ============== SEARCH METHODS ==============

  /**
   * Search files by filename (fuzzy match)
   */
  search(query) {
    const stmt = this.db.prepare(`
      SELECT f.*, GROUP_CONCAT(t.tag) as tags
      FROM files f
      LEFT JOIN tags t ON f.id = t.file_id
      WHERE f.filename LIKE ? ESCAPE '\\'
      GROUP BY f.id
      ORDER BY f.created_at DESC
    `);
    return stmt.all(`%${this._escapeLike(query)}%`);
  }

  /**
   * Search files by tag
   */
  searchByTag(query) {
    const stmt = this.db.prepare(`
      SELECT f.*, GROUP_CONCAT(t.tag) as tags
      FROM files f
      INNER JOIN tags t ON f.id = t.file_id
      WHERE t.tag LIKE ? ESCAPE '\\'
      GROUP BY f.id
      ORDER BY f.created_at DESC
    `);
    return stmt.all(`%${this._escapeLike(query)}%`);
  }

  // ============== RESUME UPLOAD METHODS ==============

  /**
   * Add a pending upload
   */
  addPendingUpload(data) {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO pending_uploads 
      (filename, file_path, hash, original_size, stored_size, compressed, total_chunks, uploaded_chunks, temp_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      data.filename,
      data.filePath,
      data.hash,
      data.originalSize,
      data.storedSize || 0,
      data.compressed ? 1 : 0,
      data.totalChunks,
      data.uploadedChunks || 0,
      data.tempDir
    );
    return result.lastInsertRowid;
  }

  /**
   * Add a pending chunk
   */
  addPendingChunk(pendingId, chunkIndex, chunkPath, size = 0) {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO pending_chunks (pending_id, chunk_index, chunk_path, size, uploaded)
      VALUES (?, ?, ?, ?, 0)
    `);
    stmt.run(pendingId, chunkIndex, chunkPath, size);
  }

  /**
   * Mark chunk as uploaded
   */
  markChunkUploaded(pendingId, chunkIndex, messageId, fileTelegramId, botId = null, sha256 = null) {
    const stmt = this.db.prepare(`
      UPDATE pending_chunks 
      SET uploaded = 1, message_id = ?, file_telegram_id = ?, bot_id = ?, sha256 = ?
      WHERE pending_id = ? AND chunk_index = ? AND uploaded = 0
    `);
    const result = stmt.run(messageId, fileTelegramId, botId, sha256, pendingId, chunkIndex);

    // Update uploaded count
    if (result.changes > 0) this.db.prepare(`
      UPDATE pending_uploads SET uploaded_chunks = uploaded_chunks + 1 WHERE id = ?
    `).run(pendingId);
  }

  /**
   * Get all pending uploads
   */
  getPendingUploads() {
    const stmt = this.db.prepare(`
      SELECT * FROM pending_uploads ORDER BY created_at DESC
    `);
    return stmt.all();
  }

  /** Get the pending upload that owns an exact logical path. */
  getPendingByExactName(filename) {
    const stmt = this.db.prepare(`
      SELECT * FROM pending_uploads WHERE filename = ? ORDER BY created_at DESC LIMIT 1
    `);
    return stmt.get(filename);
  }

  /**
   * Get pending chunks for an upload
   */
  getPendingChunks(pendingId) {
    const stmt = this.db.prepare(`
      SELECT * FROM pending_chunks WHERE pending_id = ? ORDER BY chunk_index
    `);
    return stmt.all(pendingId);
  }

  /**
   * Delete a pending upload (and its chunks via CASCADE)
   */
  deletePendingUpload(pendingId) {
    const stmt = this.db.prepare('DELETE FROM pending_uploads WHERE id = ?');
    stmt.run(pendingId);
  }

  /**
   * Get pending upload by hash
   */
  getPendingByHash(hash) {
    const stmt = this.db.prepare('SELECT * FROM pending_uploads WHERE hash = ?');
    return stmt.get(hash);
  }

  // ============== SHARE METHODS ==============

  /**
   * Create a share link for a file
   */
  addShare(fileId, token, expiresAt, maxDownloads = 1) {
    const stmt = this.db.prepare(`
      INSERT INTO shares (file_id, token, expires_at, max_downloads)
      VALUES (?, ?, ?, ?)
    `);
    const result = stmt.run(fileId, token, expiresAt, maxDownloads);
    return result.lastInsertRowid;
  }

  /**
   * Get a share by token (returns null if not found)
   */
  getShare(token) {
    const stmt = this.db.prepare(`
      SELECT s.*, f.filename, f.original_size
      FROM shares s
      JOIN files f ON s.file_id = f.id
      WHERE s.token = ?
    `);
    return stmt.get(token) || null;
  }

  /**
   * List all active shares
   */
  listShares() {
    const stmt = this.db.prepare(`
      SELECT s.*, f.filename, f.original_size
      FROM shares s
      JOIN files f ON s.file_id = f.id
      ORDER BY s.created_at DESC
    `);
    return stmt.all();
  }

  /**
   * Revoke (delete) a share by token
   */
  revokeShare(token) {
    const stmt = this.db.prepare('DELETE FROM shares WHERE token = ?');
    const result = stmt.run(token);
    return result.changes > 0;
  }

  /**
   * Increment download count for a share
   */
  incrementShareDownload(token) {
    const stmt = this.db.prepare(`
      UPDATE shares SET download_count = download_count + 1 WHERE token = ?
    `);
    stmt.run(token);
  }

  /** Atomically reserve one download slot so concurrent requests cannot exceed the limit. */
  reserveShareDownload(token, now = new Date().toISOString()) {
    const stmt = this.db.prepare(`
      UPDATE shares
      SET download_count = download_count + 1
      WHERE token = ?
        AND download_count < max_downloads
        AND expires_at >= ?
    `);
    return stmt.run(token, now).changes === 1;
  }

  /** Return a reserved slot after a failed or aborted response. */
  releaseShareDownload(token) {
    const stmt = this.db.prepare(`
      UPDATE shares
      SET download_count = download_count - 1
      WHERE token = ? AND download_count > 0
    `);
    return stmt.run(token).changes === 1;
  }

  /**
   * Remove expired shares
   */
  cleanExpiredShares() {
    const stmt = this.db.prepare(`
      DELETE FROM shares WHERE expires_at < ?
    `);
    return stmt.run(new Date().toISOString()).changes;
  }

  /**
   * Close database connection
   */
  close() {
    if (this.db) {
      this.db.close();
    }
  }
}
