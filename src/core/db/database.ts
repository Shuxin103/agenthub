import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database as SqlJsDatabase, type SqlValue } from 'sql.js';
import { v4 as uuidv4 } from 'uuid';
import { BUILTIN_AGENTS } from '../registry/agents';
import type {
  AgentCategory,
  AssetKind,
  LinkMode,
  SourceType,
} from '../../shared/types';

export interface ManagedAgentRow {
  id: string;
  name: string;
  category: AgentCategory;
  is_builtin: number;
  is_detected: number;
  manage_skills: number;
  manage_mcp: number;
  manage_rules: number;
  skills_path_override: string | null;
  mcp_path_override: string | null;
  rules_path_override: string | null;
  link_mode: LinkMode;
  custom_spec_json: string | null;
  updated_at: string;
}

export interface AssetRow {
  id: string;
  kind: AssetKind;
  slug: string;
  display_name: string;
  description: string | null;
  source_type: SourceType;
  source_url: string | null;
  source_ref: string | null;
  source_subpath: string | null;
  current_version_id: string | null;
  latest_remote_ver: string | null;
  latest_remote_msg: string | null;
  update_available: number;
  remote_etag: string | null;
  last_checked_at: string | null;
  mcp_config_json: string | null;
  external_update_json?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssetVersionRow {
  id: string;
  asset_id: string;
  version_label: string;
  commit_sha: string | null;
  store_rel_path: string;
  content_hash: string;
  installed_at: string;
}

export interface AgentBindingRow {
  id: string;
  asset_id: string;
  agent_id: string;
  scope: 'global' | 'project';
  project_root: string;
  target_path: string;
  link_mode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
  last_synced_hash: string | null;
  original_state: string | null;
  previous_file_hash: string | null;
  status: 'active' | 'broken' | 'conflict' | 'dirty';
  created_at: string;
  updated_at: string;
}

export interface SecretRefRow {
  id: string;
  asset_id: string;
  env_key: string;
  keychain_account: string;
  is_set: number;
  updated_at: string;
}

export interface OperationLogRow {
  id: string;
  action: string;
  target_summary: string;
  backup_path: string | null;
  success: number;
  detail_json: string | null;
  created_at: string;
}

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS managed_agents (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    category            TEXT NOT NULL,
    is_builtin          INTEGER NOT NULL DEFAULT 1,
    is_detected         INTEGER NOT NULL DEFAULT 0,
    manage_skills       INTEGER NOT NULL DEFAULT 0,
    manage_mcp          INTEGER NOT NULL DEFAULT 0,
    manage_rules        INTEGER NOT NULL DEFAULT 0,
    skills_path_override TEXT,
    mcp_path_override   TEXT,
    rules_path_override TEXT,
    link_mode           TEXT NOT NULL DEFAULT 'symlink',
    custom_spec_json    TEXT,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
    id                  TEXT PRIMARY KEY,
    kind                TEXT NOT NULL,
    slug                TEXT NOT NULL,
    display_name        TEXT NOT NULL,
    description         TEXT,
    source_type         TEXT NOT NULL,
    source_url          TEXT,
    source_ref          TEXT,
    source_subpath      TEXT,
    current_version_id  TEXT,
    latest_remote_ver   TEXT,
    latest_remote_msg   TEXT,
    update_available    INTEGER NOT NULL DEFAULT 0,
    remote_etag         TEXT,
    last_checked_at     TEXT,
    mcp_config_json     TEXT,
    external_update_json TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(kind, slug)
);

CREATE TABLE IF NOT EXISTS asset_versions (
    id                  TEXT PRIMARY KEY,
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    version_label       TEXT NOT NULL,
    commit_sha          TEXT,
    store_rel_path      TEXT NOT NULL,
    content_hash        TEXT NOT NULL,
    installed_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS asset_versions_by_asset ON asset_versions(asset_id, installed_at DESC);

CREATE TABLE IF NOT EXISTS agent_bindings (
    id                  TEXT PRIMARY KEY,
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    agent_id            TEXT NOT NULL REFERENCES managed_agents(id) ON DELETE CASCADE,
    scope               TEXT NOT NULL DEFAULT 'global',
    project_root        TEXT NOT NULL DEFAULT '',
    target_path         TEXT NOT NULL,
    link_mode           TEXT NOT NULL,
    last_synced_hash    TEXT,
    original_state      TEXT,
    previous_file_hash  TEXT,
    status              TEXT NOT NULL DEFAULT 'active',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(asset_id, agent_id, scope, project_root)
);

CREATE INDEX IF NOT EXISTS agent_bindings_by_target ON agent_bindings(target_path);

CREATE TABLE IF NOT EXISTS secret_refs (
    id                  TEXT PRIMARY KEY,
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    env_key             TEXT NOT NULL,
    keychain_account    TEXT NOT NULL,
    is_set              INTEGER NOT NULL DEFAULT 0,
    updated_at          TEXT NOT NULL,
    UNIQUE(asset_id, env_key)
);

CREATE TABLE IF NOT EXISTS operation_logs (
    id                  TEXT PRIMARY KEY,
    action              TEXT NOT NULL,
    target_summary      TEXT NOT NULL,
    backup_path         TEXT,
    success             INTEGER NOT NULL,
    detail_json         TEXT,
    created_at          TEXT NOT NULL
);
`;

function resolveWasmPath(): string {
  try {
    const resolved = require.resolve('sql.js/dist/sql-wasm.wasm');
    const unpacked = resolved.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    // fallback below
  }
  const candidates = [
    path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
    path.join(__dirname, '..', '..', '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'sql-wasm.wasm';
}

export class HubDatabase {
  private db: SqlJsDatabase;
  private dbPath: string;

  private constructor(db: SqlJsDatabase, dbPath: string) {
    this.db = db;
    this.dbPath = dbPath;
  }

  static async open(dbPath: string): Promise<HubDatabase> {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const SQL = await initSqlJs({
      locateFile: () => resolveWasmPath(),
    });

    let db: SqlJsDatabase;
    if (fs.existsSync(dbPath)) {
      const fileBuffer = fs.readFileSync(dbPath);
      db = new SQL.Database(new Uint8Array(fileBuffer));
    } else {
      db = new SQL.Database();
    }

    const instance = new HubDatabase(db, dbPath);
    instance.initSchema();
    instance.seedBuiltinAgents();
    instance.save();
    return instance;
  }

  private initSchema(): void {
    this.db.run(SCHEMA_SQL);
    // 幂等兼容老版本数据库：补充 manage_rules 与 rules_path_override 列
    const cols = this.queryAll<{ name: string }>('PRAGMA table_info(managed_agents)').map(
      (c) => c.name
    );
    if (!cols.includes('manage_rules')) {
      this.db.run('ALTER TABLE managed_agents ADD COLUMN manage_rules INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.includes('rules_path_override')) {
      this.db.run('ALTER TABLE managed_agents ADD COLUMN rules_path_override TEXT');
    }
    const assetColumns = this.queryAll<{ name: string }>('PRAGMA table_info(assets)').map((c) => c.name);
    if (!assetColumns.includes('external_update_json')) this.db.run('ALTER TABLE assets ADD COLUMN external_update_json TEXT');
    const bindingColumns = this.queryAll<{ name: string }>('PRAGMA table_info(agent_bindings)').map((c) => c.name);
    if (!bindingColumns.includes('original_state')) this.db.run('ALTER TABLE agent_bindings ADD COLUMN original_state TEXT');
    if (!bindingColumns.includes('previous_file_hash')) this.db.run('ALTER TABLE agent_bindings ADD COLUMN previous_file_hash TEXT');

  }

  private seedBuiltinAgents(): void {
    const now = new Date().toISOString();
    for (const def of BUILTIN_AGENTS) {
      this.db.run(
        `INSERT OR IGNORE INTO managed_agents (
          id, name, category, is_builtin, is_detected, manage_skills, manage_mcp, manage_rules, link_mode, updated_at
        ) VALUES (?, ?, ?, 1, 0, 0, 0, 0, 'symlink', ?)`,
        [def.id, def.name, def.category, now]
      );
    }
  }

  private batchDepth = 0;

  batchWrites<T>(run: () => T): T {
    this.batchDepth++;
    try {
      return run();
    } finally {
      if (--this.batchDepth === 0) this.save();
    }
  }

  save(): void {
    const data = this.db.export();
    const tmpPath = `${this.dbPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, this.dbPath);
  }

  close(): void {
    this.save();
    this.db.close();
  }

  private queryAll<T>(sql: string, params: SqlValue[] = []): T[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows: T[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as unknown as T);
    }
    stmt.free();
    return rows;
  }

  private queryOne<T>(sql: string, params: SqlValue[] = []): T | null {
    const rows = this.queryAll<T>(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  private exec(sql: string, params: SqlValue[] = []): void {
    this.db.run(sql, params);
    if (this.batchDepth === 0) this.save();
  }

  // ==================== managed_agents ====================

  listAgents(): ManagedAgentRow[] {
    return this.queryAll<ManagedAgentRow>('SELECT * FROM managed_agents ORDER BY is_builtin DESC, name ASC');
  }

  getAgent(id: string): ManagedAgentRow | null {
    return this.queryOne<ManagedAgentRow>('SELECT * FROM managed_agents WHERE id = ?', [id]);
  }

  setAgentDetected(id: string, isDetected: boolean): void {
    this.exec(
      'UPDATE managed_agents SET is_detected = ?, updated_at = ? WHERE id = ?',
      [isDetected ? 1 : 0, new Date().toISOString(), id]
    );
  }

  updateAgentControl(params: {
    id: string;
    manageSkills: boolean;
    manageMcp: boolean;
    manageRules?: boolean;
    skillsPathOverride?: string | null;
    mcpPathOverride?: string | null;
    rulesPathOverride?: string | null;
    linkMode?: LinkMode;
  }): void {
    this.exec(
      `UPDATE managed_agents
       SET manage_skills = ?, manage_mcp = ?,
           manage_rules = COALESCE(?, manage_rules),
           skills_path_override = ?, mcp_path_override = ?,
           rules_path_override = ?,
           link_mode = COALESCE(?, link_mode),
           updated_at = ?
       WHERE id = ?`,
      [
        params.manageSkills ? 1 : 0,
        params.manageMcp ? 1 : 0,
        params.manageRules === undefined ? null : params.manageRules ? 1 : 0,
        params.skillsPathOverride ?? null,
        params.mcpPathOverride ?? null,
        params.rulesPathOverride ?? null,
        params.linkMode ?? null,
        new Date().toISOString(),
        params.id,
      ]
    );
  }

  insertCustomAgent(params: {
    id: string;
    name: string;
    skillsPathOverride: string | null;
    mcpPathOverride: string | null;
    rulesPathOverride: string | null;
    customSpecJson: string;
  }): void {
    const now = new Date().toISOString();
    this.exec(
      `INSERT INTO managed_agents (
        id, name, category, is_builtin, is_detected, manage_skills, manage_mcp, manage_rules,
        skills_path_override, mcp_path_override, rules_path_override, link_mode, custom_spec_json, updated_at
      ) VALUES (?, ?, 'custom', 0, 1, ?, ?, ?, ?, ?, ?, 'symlink', ?, ?)`,
      [
        params.id,
        params.name,
        params.skillsPathOverride ? 1 : 0,
        params.mcpPathOverride ? 1 : 0,
        params.rulesPathOverride ? 1 : 0,
        params.skillsPathOverride,
        params.mcpPathOverride,
        params.rulesPathOverride,
        params.customSpecJson,
        now,
      ]
    );
  }

  deleteCustomAgent(id: string): void {
    this.exec('DELETE FROM managed_agents WHERE id = ? AND is_builtin = 0', [id]);
  }

  // ==================== assets ====================

  listAssets(kind?: AssetKind): AssetRow[] {
    if (kind) {
      return this.queryAll<AssetRow>('SELECT * FROM assets WHERE kind = ? ORDER BY updated_at DESC', [kind]);
    }
    return this.queryAll<AssetRow>('SELECT * FROM assets ORDER BY updated_at DESC');
  }

  getAsset(id: string): AssetRow | null {
    return this.queryOne<AssetRow>('SELECT * FROM assets WHERE id = ?', [id]);
  }

  getAssetBySlug(kind: AssetKind, slug: string): AssetRow | null {
    return this.queryOne<AssetRow>('SELECT * FROM assets WHERE kind = ? AND slug = ?', [kind, slug]);
  }

  insertAsset(row: Omit<AssetRow, 'created_at' | 'updated_at'>): AssetRow {
    const now = new Date().toISOString();
    this.exec(
      `INSERT INTO assets (
        id, kind, slug, display_name, description, source_type, source_url, source_ref, source_subpath,
        current_version_id, latest_remote_ver, latest_remote_msg, update_available, remote_etag,
        last_checked_at, mcp_config_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.kind,
        row.slug,
        row.display_name,
        row.description,
        row.source_type,
        row.source_url,
        row.source_ref,
        row.source_subpath,
        row.current_version_id,
        row.latest_remote_ver,
        row.latest_remote_msg,
        row.update_available,
        row.remote_etag,
        row.last_checked_at,
        row.mcp_config_json,
        now,
        now,
      ]
    );
    return this.getAsset(row.id)!;
  }

  updateAsset(id: string, patch: Partial<Omit<AssetRow, 'id' | 'created_at'>>): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return;
    const setClauses = keys.map((k) => `${k} = ?`);
    setClauses.push('updated_at = ?');
    const values: SqlValue[] = keys.map((k) => (patch[k] === undefined ? null : (patch[k] as SqlValue)));
    values.push(new Date().toISOString(), id);
    this.exec(`UPDATE assets SET ${setClauses.join(', ')} WHERE id = ?`, values);
  }

  deleteAsset(id: string): void {
    this.exec('DELETE FROM assets WHERE id = ?', [id]);
  }

  // ==================== asset_versions ====================

  listVersions(assetId: string): AssetVersionRow[] {
    return this.queryAll<AssetVersionRow>(
      'SELECT * FROM asset_versions WHERE asset_id = ? ORDER BY installed_at DESC',
      [assetId]
    );
  }

  getVersion(id: string): AssetVersionRow | null {
    return this.queryOne<AssetVersionRow>('SELECT * FROM asset_versions WHERE id = ?', [id]);
  }

  insertVersion(row: AssetVersionRow): void {
    this.exec(
      `INSERT INTO asset_versions (id, asset_id, version_label, commit_sha, store_rel_path, content_hash, installed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.asset_id, row.version_label, row.commit_sha, row.store_rel_path, row.content_hash, row.installed_at]
    );
  }

  deleteVersion(id: string): void {
    this.exec('DELETE FROM asset_versions WHERE id = ?', [id]);
  }

  // ==================== agent_bindings ====================

  listBindingsByAsset(assetId: string): AgentBindingRow[] {
    return this.queryAll<AgentBindingRow>(
      'SELECT * FROM agent_bindings WHERE asset_id = ?',
      [assetId]
    );
  }

  listBindingsByAgent(agentId: string): AgentBindingRow[] {
    return this.queryAll<AgentBindingRow>(
      'SELECT * FROM agent_bindings WHERE agent_id = ? ORDER BY rowid DESC',
      [agentId]
    );
  }

  listBindingsAtPath(targetPath: string): AgentBindingRow[] {
    return this.queryAll<AgentBindingRow>('SELECT * FROM agent_bindings WHERE target_path = ?', [targetPath]);
  }

  listAllBindings(): AgentBindingRow[] {
    return this.queryAll<AgentBindingRow>('SELECT * FROM agent_bindings');
  }

  getBinding(assetId: string, agentId: string, scope: 'global' | 'project' = 'global', projectRoot = ''): AgentBindingRow | null {
    return this.queryOne<AgentBindingRow>(
      'SELECT * FROM agent_bindings WHERE asset_id = ? AND agent_id = ? AND scope = ? AND project_root = ?',
      [assetId, agentId, scope, projectRoot]
    );
  }

  upsertBinding(params: {
    assetId: string;
    agentId: string;
    scope?: 'global' | 'project';
    projectRoot?: string;
    targetPath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    lastSyncedHash: string | null;
    originalState?: string | null;
    previousFileHash?: string | null;
    status: 'active' | 'broken' | 'conflict' | 'dirty';
  }): AgentBindingRow {
    const scope = params.scope ?? 'global';
    const projectRoot = params.projectRoot ?? '';
    const existing = this.getBinding(params.assetId, params.agentId, scope, projectRoot);
    const now = new Date().toISOString();
    if (existing) {
      this.exec(
        `UPDATE agent_bindings
         SET target_path = ?, link_mode = ?, last_synced_hash = ?, status = ?, updated_at = ?,
             original_state = COALESCE(original_state, ?), previous_file_hash = COALESCE(?, previous_file_hash)
         WHERE id = ?`,
        [params.targetPath, params.linkMode, params.lastSyncedHash, params.status, now,
          params.originalState ?? null, params.previousFileHash ?? null, existing.id]
      );
      return this.getBinding(params.assetId, params.agentId, scope, projectRoot)!;
    }
    const id = uuidv4();
    this.exec(
      `INSERT INTO agent_bindings (
        id, asset_id, agent_id, scope, project_root, target_path, link_mode, last_synced_hash, status, created_at, updated_at, original_state, previous_file_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, params.assetId, params.agentId, scope, projectRoot, params.targetPath, params.linkMode, params.lastSyncedHash, params.status, now, now,
        params.originalState ?? null, params.previousFileHash ?? null]
    );
    return this.getBinding(params.assetId, params.agentId, scope, projectRoot)!;
  }

  updateTrackedConfig(pathname: string, before: string, after: string): void {
    if (before === after) return;
    this.exec(
      'UPDATE agent_bindings SET previous_file_hash = ? WHERE target_path = ? AND link_mode = ? AND previous_file_hash = ?',
      [after, pathname, 'config_patch', before]
    );
  }

  findInitialBindingLog(summary: string, createdAt: string): OperationLogRow | null {
    return this.queryOne<OperationLogRow>(`
      SELECT * FROM operation_logs WHERE action = 'bind' AND target_summary = ? AND success = 1
        AND created_at >= ? AND julianday(created_at) - julianday(?) < 0.000012
      ORDER BY created_at ASC LIMIT 1
    `, [summary, createdAt, createdAt]);
  }

  deleteBinding(assetId: string, agentId: string, scope: 'global' | 'project' = 'global', projectRoot = ''): void {
    this.exec(
      'DELETE FROM agent_bindings WHERE asset_id = ? AND agent_id = ? AND scope = ? AND project_root = ?',
      [assetId, agentId, scope, projectRoot]
    );
  }

  // ==================== secret_refs ====================

  deleteSecretRef(assetId: string, envKey: string): void {
    this.exec('DELETE FROM secret_refs WHERE asset_id = ? AND env_key = ?', [assetId, envKey]);
  }

  listSecretRefs(assetId: string): SecretRefRow[] {
    return this.queryAll<SecretRefRow>('SELECT * FROM secret_refs WHERE asset_id = ?', [assetId]);
  }

  upsertSecretRef(assetId: string, envKey: string, keychainAccount: string, isSet: boolean): void {
    const existing = this.queryOne<SecretRefRow>(
      'SELECT * FROM secret_refs WHERE asset_id = ? AND env_key = ?',
      [assetId, envKey]
    );
    const now = new Date().toISOString();
    if (existing) {
      this.exec(
        'UPDATE secret_refs SET keychain_account = ?, is_set = ?, updated_at = ? WHERE id = ?',
        [keychainAccount, isSet ? 1 : 0, now, existing.id]
      );
    } else {
      this.exec(
        'INSERT INTO secret_refs (id, asset_id, env_key, keychain_account, is_set, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [uuidv4(), assetId, envKey, keychainAccount, isSet ? 1 : 0, now]
      );
    }
  }

  // ==================== operation_logs ====================

  addLog(params: {
    action: string;
    targetSummary: string;
    backupPath?: string | null;
    success: boolean;
    detail?: unknown;
  }): void {
    this.exec(
      `INSERT INTO operation_logs (id, action, target_summary, backup_path, success, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        params.action,
        params.targetSummary,
        params.backupPath ?? null,
        params.success ? 1 : 0,
        params.detail ? JSON.stringify(params.detail) : null,
        new Date().toISOString(),
      ]
    );
  }

  listLogs(limit = 50): OperationLogRow[] {
    return this.queryAll<OperationLogRow>(
      'SELECT * FROM operation_logs ORDER BY created_at DESC LIMIT ?',
      [limit]
    );
  }

  deleteLogs(ids: string[]): number {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))];
    if (unique.length === 0) return 0;
    let deleted = 0;
    this.batchWrites(() => {
      for (const id of unique) {
        const exists = this.queryOne<{ id: string }>('SELECT id FROM operation_logs WHERE id = ?', [id]);
        if (!exists) continue;
        this.exec('DELETE FROM operation_logs WHERE id = ?', [id]);
        deleted++;
      }
    });
    return deleted;
  }

  clearLogs(): number {
    const row = this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM operation_logs');
    const count = row?.c ?? 0;
    if (count > 0) {
      this.exec('DELETE FROM operation_logs');
    }
    return count;
  }
}
