// ZcodeTaskIndexSync: non-fatal WAL-safe sync from ZcodeAppServerClient into
// ZCode Desktop's ~/.zcode/v2/tasks-index.sqlite so subagent sessions appear
// in ZCode Desktop's sidebar task list for inspection and continuation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedDatabaseSync = undefined;

async function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = await import('node:sqlite');
    cachedDatabaseSync = mod.DatabaseSync || null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

export function resolveZcodeTasksIndexPath(preferredPath) {
  if (preferredPath) return preferredPath;
  if (process.env.ZCODE_TASKS_INDEX_DB) return process.env.ZCODE_TASKS_INDEX_DB;
  return path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
}

export function resolveZcodeDefaultWorkspacePath(preferredPath) {
  if (preferredPath) return preferredPath;
  if (process.env.ZCODE_DEFAULT_WORKSPACE) return process.env.ZCODE_DEFAULT_WORKSPACE;
  return path.join(os.homedir(), '.zcode', 'workspace', 'default');
}

function mapProviderForIndex(provider) {
  if (!provider || typeof provider !== 'string') return null;
  const p = provider.trim();
  if (!p) return null;
  if (p === 'opendesign' || p === 'open-design') return 'custom:opendesign';
  return p;
}

export function formatZcodeIndexModel(provider, model) {
  if (!model || typeof model !== 'string') return null;
  const m = model.trim();
  if (!m) return null;
  if (m.includes('/')) return m;
  const zProvider = mapProviderForIndex(provider);
  return zProvider ? `${zProvider}/${m}` : m;
}

function sanitizeTitle(title, fallback = 'dsh-subagent') {
  if (typeof title !== 'string') return fallback;
  const clean = title.replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

function buildSearchableText(title, text) {
  const parts = [];
  if (title) parts.push(title);
  if (typeof text === 'string' && text.trim()) {
    const snippet = text.trim();
    parts.push(snippet.length > 2000 ? snippet.slice(0, 2000) : snippet);
  }
  return parts.join('\n');
}

export class ZcodeTaskIndexSync {
  constructor({
    dbPath,
    enabled,
    defaultWorkspacePath,
  } = {}) {
    this.enabled = enabled !== undefined ? Boolean(enabled) : process.env.ZCODE_SYNC_TASKS_INDEX !== '0';
    this.dbPath = resolveZcodeTasksIndexPath(dbPath);
    this.defaultWorkspacePath = resolveZcodeDefaultWorkspacePath(defaultWorkspacePath);
  }

  async _withDb(fn) {
    if (!this.enabled || !this.dbPath) return false;
    if (!fs.existsSync(this.dbPath)) return false;
    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) return false;

    let db = null;
    try {
      db = new DatabaseSync(this.dbPath);
      db.exec('PRAGMA busy_timeout = 3000;');
      fn(db);
      return true;
    } catch {
      return false;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          /* ignore close errors */
        }
      }
    }
  }

  _resolveWorkspace(db, cwd) {
    const absCwd = cwd ? path.resolve(cwd) : null;
    if (absCwd) {
      try {
        const rows = db
          .prepare(
            'SELECT pr.project_id, pr.root_path FROM project_roots pr JOIN projects p ON p.project_id = pr.project_id WHERE p.deleted = 0',
          )
          .all();
        let best = null;
        for (const r of rows) {
          if (!r?.root_path) continue;
          const root = path.resolve(r.root_path);
          if (absCwd === root || absCwd.startsWith(`${root}${path.sep}`)) {
            if (!best || root.length > best.rootPath.length) {
              best = { projectId: r.project_id, rootPath: root };
            }
          }
        }
        if (best) {
          return {
            workspaceKey: absCwd,
            workspacePath: absCwd,
            rootPath: best.rootPath,
            projectId: best.projectId,
            worktreeRoot: absCwd !== best.rootPath ? absCwd : null,
            executionDirectories: absCwd !== best.rootPath ? JSON.stringify([absCwd]) : null,
          };
        }
      } catch {
        /* projects/project_roots table may not exist; fall back to default workspace */
      }
    }

    const fallbackWs = this.defaultWorkspacePath;
    const isDifferent = Boolean(absCwd && absCwd !== fallbackWs);
    return {
      workspaceKey: fallbackWs,
      workspacePath: fallbackWs,
      rootPath: fallbackWs,
      projectId: null,
      worktreeRoot: isDifferent ? absCwd : null,
      executionDirectories: isDifferent ? JSON.stringify([absCwd]) : null,
    };
  }

  async upsertSession({
    sessionId,
    cwd,
    title,
    mode = 'yolo',
    provider,
    model,
    reasoningEffort,
    status = 'running',
    now = Date.now(),
  } = {}) {
    if (!sessionId) return false;
    const cleanTitle = sanitizeTitle(title);
    const modelStr = formatZcodeIndexModel(provider, model);

    return this._withDb((db) => {
      const ws = this._resolveWorkspace(db, cwd);
      const meta = {
        taskId: sessionId,
        title: cleanTitle,
        workspacePath: ws.workspacePath,
        createdAt: now,
        updatedAt: now,
        mode,
        provider: 'glm',
        titleOverridden: false,
        status,
        ...(modelStr ? { model: modelStr } : {}),
        ...(reasoningEffort ? { thoughtLevel: reasoningEffort } : {}),
        target: null,
      };

      const stmt = db.prepare(`
        INSERT INTO tasks (
          workspace_key, workspace_path, task_id, title, task_status,
          provider, mode, model, created_at, updated_at,
          last_unread_at, pinned, archived, deleted, title_overridden,
          meta_json, searchable_text, host_id, root_path, project_id,
          execution_directories, cli_title, handoff_pending, cli_title_source,
          cli_created_at, cli_updated_at, cli_deleted, worktree_root
        ) VALUES (
          ?, ?, ?, ?, ?,
          'glm', ?, ?, ?, ?,
          0, 0, 0, 0, 0,
          ?, ?, 'local', ?, ?,
          ?, ?, 0, 'generated',
          ?, ?, 0, ?
        )
        ON CONFLICT(workspace_key, task_id) DO UPDATE SET
          title = excluded.title,
          task_status = excluded.task_status,
          mode = excluded.mode,
          model = COALESCE(excluded.model, tasks.model),
          updated_at = excluded.updated_at,
          meta_json = excluded.meta_json,
          searchable_text = excluded.searchable_text,
          cli_title = excluded.cli_title,
          cli_updated_at = excluded.cli_updated_at
      `);

      stmt.run(
        ws.workspaceKey,
        ws.workspacePath,
        sessionId,
        cleanTitle,
        status,
        mode,
        modelStr,
        now,
        now,
        JSON.stringify(meta),
        cleanTitle,
        ws.rootPath,
        ws.projectId,
        ws.executionDirectories,
        cleanTitle,
        now,
        now,
        ws.worktreeRoot,
      );
    });
  }

  async updateSession(
    sessionId,
    {
      status,
      title,
      provider,
      model,
      reasoningEffort,
      lastText,
      lastOutcome,
      now = Date.now(),
    } = {},
  ) {
    if (!sessionId) return false;
    const modelStr = model ? formatZcodeIndexModel(provider, model) : null;

    return this._withDb((db) => {
      const existing = db
        .prepare(
          'SELECT workspace_key, workspace_path, title, task_status, mode, model, created_at, meta_json, searchable_text, last_unread_at, cli_last_outcome FROM tasks WHERE task_id = ? LIMIT 1',
        )
        .get(sessionId);
      if (!existing) return;

      let meta = {};
      try {
        meta = JSON.parse(existing.meta_json || '{}');
      } catch {
        meta = {};
      }

      const nextTitle = title ? sanitizeTitle(title, existing.title) : existing.title;
      const nextStatus = status || existing.task_status || 'completed';
      const nextModel = modelStr || existing.model || null;
      const nextOutcome = lastOutcome !== undefined ? lastOutcome : existing.cli_last_outcome;
      const nextSearchable = lastText !== undefined ? buildSearchableText(nextTitle, lastText) : existing.searchable_text;
      const nextUnreadAt =
        nextStatus === 'completed' || nextStatus === 'error' ? now : (existing.last_unread_at || 0);

      meta.taskId = sessionId;
      meta.title = nextTitle;
      meta.workspacePath = existing.workspace_path;
      meta.createdAt = meta.createdAt || existing.created_at;
      meta.updatedAt = now;
      meta.mode = existing.mode || 'yolo';
      meta.provider = 'glm';
      meta.status = nextStatus;
      if (nextModel) meta.model = nextModel;
      if (reasoningEffort) meta.thoughtLevel = reasoningEffort;

      db.prepare(`
        UPDATE tasks
        SET
          title = ?,
          task_status = ?,
          model = ?,
          updated_at = ?,
          last_unread_at = ?,
          meta_json = ?,
          searchable_text = ?,
          cli_title = ?,
          cli_updated_at = ?,
          cli_last_outcome = ?
        WHERE workspace_key = ? AND task_id = ?
      `).run(
        nextTitle,
        nextStatus,
        nextModel,
        now,
        nextUnreadAt,
        JSON.stringify(meta),
        nextSearchable,
        nextTitle,
        now,
        nextOutcome,
        existing.workspace_key,
        sessionId,
      );
    });
  }
}

export default ZcodeTaskIndexSync;
