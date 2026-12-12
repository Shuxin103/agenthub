import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type {
  AssetKind,
  MergeDuplicateSkillPlan,
  MergeDuplicateSkillsResult,
  ScanDuplicateSkillsResponse,
} from '../../shared/types';
import type { AgentBindingRow, HubDatabase } from '../db/database';
import type { LinkEngine } from '../linker';
import { buildSkillDuplicateGroups, type SkillDedupeCandidate } from '../skill_dedupe';
import type { HubStore } from '../store';

export interface SkillDedupeServiceDeps {
  db: HubDatabase;
  store: HubStore;
  linker: LinkEngine;
  canSync: (binding: AgentBindingRow, kind: AssetKind) => boolean;
}

export async function scanDuplicateManagedSkills(
  deps: SkillDedupeServiceDeps
): Promise<ScanDuplicateSkillsResponse> {
  const { db, store, linker } = deps;
  const rows = db.listAssets('skill');
  const agentIds = db.listAgents().map((a) => a.id);
  const candidates: SkillDedupeCandidate[] = [];

  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % 30 === 0) await yieldTurn();
    const row = rows[i];
    const versions = db.listVersions(row.id);
    const curVer = versions.find((v) => v.id === row.current_version_id) ?? versions[0] ?? null;
    const activePath = store.getActivePath('skill', row.slug);

    let canonicalHash = '';
    let isDirty = false;
    if (curVer) {
      const storeDir = store.resolveStoreRelPath(curVer.store_rel_path);
      if (fs.existsSync(storeDir)) {
        canonicalHash = store.computeDirectoryHash(storeDir, 'en-US');
        isDirty = !store.matchesDirectoryHash(storeDir, curVer.content_hash);
      }
    }

    const bindings = db.listBindingsByAsset(row.id).map((b) => ({
      agentId: b.agent_id,
      targetPath: b.target_path,
      linkMode: b.link_mode,
      status: linker.inspectBindingStatus({
        targetPath: b.target_path,
        expectedActivePath: activePath,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
      }),
    }));

    candidates.push({
      assetId: row.id,
      slug: row.slug,
      displayName: row.display_name,
      sourceType: row.source_type,
      sourceUrl: row.source_url,
      sourceRef: row.source_ref,
      sourceSubpath: row.source_subpath,
      canonicalHash,
      isDirty,
      updatedAt: row.updated_at,
      bindings,
    });
  }

  return buildSkillDuplicateGroups(candidates, agentIds);
}

export async function mergeDuplicateManagedSkills(
  deps: SkillDedupeServiceDeps,
  plans: MergeDuplicateSkillPlan[]
): Promise<MergeDuplicateSkillsResult> {
  const { db, store, linker, canSync } = deps;
  let mergedGroups = 0;
  let removedSkills = 0;
  let repointedBindings = 0;
  let inheritedSources = 0;
  const errors: string[] = [];

  const chunkSize = 20;
  for (let start = 0; start < plans.length; start += chunkSize) {
    if (start > 0) await yieldTurn();
    const chunk = plans.slice(start, start + chunkSize);

    db.batchWrites(() => {
      for (const plan of chunk) {
        const primary = db.getAsset(plan.primaryAssetId);
        if (!primary || primary.kind !== 'skill') {
          errors.push(`主 Skill 不存在 (${plan.primaryAssetId})`);
          continue;
        }
        const primaryActivePath = store.getActivePath('skill', primary.slug);
        if (!fs.existsSync(primaryActivePath)) {
          errors.push(`主 Skill「${primary.slug}」激活目录不存在，已跳过`);
          continue;
        }

        const dupIds = [...new Set(plan.duplicateAssetIds)].filter((id) => id !== primary.id);
        if (dupIds.length === 0) continue;

        let groupMergedAny = false;
        let primaryHasRemote =
          (primary.source_type === 'github' || primary.source_type === 'git') &&
          Boolean(primary.source_url?.trim());

        for (const dupId of dupIds) {
          const dup = db.getAsset(dupId);
          if (!dup || dup.kind !== 'skill') continue;

          try {
            const dupActivePath = store.getActivePath('skill', dup.slug);
            const dupBindings = db.listBindingsByAsset(dup.id);

            const blockedBinding = dupBindings.find((b) => !canSync(b, 'skill'));
            if (blockedBinding) {
              errors.push(
                `「${dup.slug}」挂载在未开启 Skills 纳管权限的 ${blockedBinding.agent_id}，已跳过合并`
              );
              continue;
            }

            if (
              !primaryHasRemote &&
              (dup.source_type === 'github' || dup.source_type === 'git') &&
              dup.source_url?.trim()
            ) {
              db.updateAsset(primary.id, {
                source_type: dup.source_type,
                source_url: dup.source_url,
                source_ref: dup.source_ref,
                source_subpath: dup.source_subpath,
              });
              primaryHasRemote = true;
              inheritedSources++;
            }

            for (const b of dupBindings) {
              const existingOnPrimary = db.getBinding(
                primary.id,
                b.agent_id,
                b.scope,
                b.project_root
              );
              if (existingOnPrimary) {
                if (path.resolve(b.target_path) !== path.resolve(existingOnPrimary.target_path)) {
                  linker.unbindDirectoryFromAgent({
                    targetPath: b.target_path,
                    expectedActivePath: dupActivePath,
                    linkMode: b.link_mode,
                    materializeBeforeUnbind: false,
                    lastSyncedHash: b.last_synced_hash,
                  });
                }
                db.deleteBinding(dup.id, b.agent_id, b.scope, b.project_root);
                continue;
              }

              const repointed = linker.repointDirectoryBinding({
                targetPath: b.target_path,
                oldActivePath: dupActivePath,
                newActivePath: primaryActivePath,
                linkMode:
                  b.link_mode === 'copy_sync'
                    ? 'copy_sync'
                    : b.link_mode === 'junction'
                      ? 'junction'
                      : 'symlink',
                lastSyncedHash: b.last_synced_hash,
              });

              db.deleteBinding(dup.id, b.agent_id, b.scope, b.project_root);
              db.upsertBinding({
                assetId: primary.id,
                agentId: b.agent_id,
                scope: b.scope,
                projectRoot: b.project_root,
                targetPath: b.target_path,
                linkMode: repointed.actualMode,
                lastSyncedHash: repointed.syncedHash,
                originalState: b.original_state,
                previousFileHash: b.previous_file_hash,
                status: 'active',
              });
              repointedBindings++;
            }

            if (store.existsLstat(dupActivePath)) {
              fs.unlinkSync(dupActivePath);
            }
            store.removeDirSafe(path.join(store.paths.storeSkills, dup.slug));
            db.deleteAsset(dup.id);
            removedSkills++;
            groupMergedAny = true;
          } catch (err) {
            errors.push(`合并「${dup.slug}」→「${primary.slug}」失败：${(err as Error).message}`);
          }
        }

        if (groupMergedAny) mergedGroups++;
      }
    });
  }

  db.addLog({
    action: 'dedupe_skills',
    targetSummary: `去重合并 ${mergedGroups} 组（清理 ${removedSkills} 个重复副本，迁移 ${repointedBindings} 个 Agent 绑定）`,
    success: errors.length === 0,
    detail: errors.length > 0 ? { errors } : undefined,
  });

  return {
    mergedGroups,
    removedSkills,
    repointedBindings,
    inheritedSources,
    errors,
  };
}
