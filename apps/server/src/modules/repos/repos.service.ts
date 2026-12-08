import { BadRequestException, Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { ControlPlaneService, type RepoReader, readableRepos } from '../../database/control-plane.service.js';
import { ResultStorageService } from '../push/result-storage.service.js';
import type { ConnectRepoInput } from './repos.contract.js';
import type { UpdateRepoInput } from './repos.contract.js';
import type { RepoStateResponse } from './dto/repo-state.dto.js';
import { normalizeGitRemote } from '../../libs/git-remote.js';
import { bindRepoIntentIdentity, graphRepoHashOf, resolveIntentRepoKey } from './repo-intent-identity.js';

/**
 * A connect that carries no graph key: nothing was parsed, so the key is minted
 * here from the durable key, by the algorithm a later parse will use. The
 * remote is all such a row has to offer, so one that cannot be normalized is
 * refused instead of stored as "no durable remote".
 */
function connectedWithoutParse(input: ConnectRepoInput) {
  const intentRepoKey = input.intentRepoKey || input.repoName;
  const gitUrl = input.gitUrl?.trim();
  if (!gitUrl) throw new BadRequestException('gitUrl is required to connect a repo without a parsed repoKey');
  if (normalizeGitRemote(gitUrl).status !== 'normalized') {
    throw new BadRequestException('gitUrl must be a plain clone URL (https, ssh, git or scp form)');
  }
  return { ...input, repoKey: graphRepoHashOf(intentRepoKey), intentRepoKey, gitUrl };
}

@Injectable()
export class ReposService {
  constructor(
    private readonly controlPlane: ControlPlaneService,
    private readonly resultStorage: ResultStorageService,
  ) {}

  async listRepos(workspaceId: string, reader: RepoReader) {
    return (await readableRepos(this.controlPlane, workspaceId, reader)).repos;
  }

  /**
   * Connect one repo and register its durable intent identity ATOMICALLY.
   *
   * Both writes run inside the single locked transaction the control plane uses
   * for every other `workspace_repos` mutation. A separate identity write could
   * fail after the row was committed, leaving the repo connected but
   * permanently unbound — and the obvious retry answers "already connected",
   * so the caller had no remedy at all (spec §6.5 review finding).
   */
  async connectRepo(workspaceId: string, input: ConnectRepoInput) {
    const dto = input.repoKey === undefined ? connectedWithoutParse(input) : { ...input, repoKey: input.repoKey };
    // Proved BEFORE the row exists: a durable key that does not reproduce the
    // graph key is a caller bug, and refusing it here avoids opening a
    // transaction the caller is about to have rolled back.
    resolveIntentRepoKey(dto, dto);

    try {
      return await this.controlPlane.withRepositoryLock(workspaceId, async (transaction) => {
        // Only the derived path: a parsing client may already publish two keys
        // under one name, and that stays as it was.
        if (
          input.repoKey === undefined &&
          (await transaction.workspaceRepo.findFirst({ where: { workspaceId, repoName: dto.repoName } }))
        ) {
          throw new ConflictException(`A repo named "${dto.repoName}" is already connected to this workspace`);
        }
        await this.controlPlane.createRepoIn(transaction, workspaceId, dto);
        // A fresh row is always unbound, so this binding cannot conflict; a
        // storage-constraint backstop that does fire aborts the whole
        // transaction, so nothing half-created survives.
        await bindRepoIntentIdentity(transaction, workspaceId, dto, dto);
        // Re-read inside the transaction so the response carries the identity
        // columns the binding just set, not the pre-binding snapshot.
        return await transaction.workspaceRepo.findUnique({
          where: { workspaceId_repoKey: { workspaceId, repoKey: dto.repoKey } },
        });
      });
    } catch (error: unknown) {
      if (error instanceof Error && error.message.includes('Unique constraint')) {
        throw new ConflictException(`Repo "${input.repoKey ?? dto.repoName}" is already connected to this workspace`);
      }
      throw error;
    }
  }

  async getRepoState(workspaceId: string, reader: RepoReader, repoName: string): Promise<RepoStateResponse | null> {
    const { repos } = await readableRepos(this.controlPlane, workspaceId, reader);
    const repo = repos.find((r) => r.repoName === repoName || r.repoKey === repoName);
    if (!repo) return null;

    // Upload time is useful diagnostics, but delta sync must compare against
    // the versions that were actually published into the graph.
    let summaryUploadedAt: string | null = null;
    try {
      const manifest = await this.resultStorage.getManifest(workspaceId, repoName);
      summaryUploadedAt = manifest.summaryUploadedAt;
    } catch {
      // R2 may not be configured (local dev) or manifest may not exist yet
    }

    return {
      repoKey: repo.repoKey,
      repoName: repo.repoName,
      lastParseHash: repo.lastParseHash ?? null,
      lastPushedAt: repo.lastPushedAt?.toISOString() ?? null,
      lastPushedByUserId: repo.lastPushedByUserId ?? null,
      nodeCount: repo.nodeCount ?? null,
      edgeCount: repo.edgeCount ?? null,
      currentSummaryVersion: repo.lastSummaryVersion ?? null,
      currentEmbeddingsVersion: repo.lastEmbedVersion ?? null,
      summaryUploadedAt,
    };
  }

  /**
   * Partial update, identity included, in ONE locked transaction.
   *
   * This is also the documented remedy for a repo whose `intent_repo_key` is
   * still NULL (a legacy row, or a client that predates the field): a PATCH
   * carrying the durable key fills it in place, without a disconnect.
   */
  async updateRepo(workspaceId: string, repoKey: string, dto: UpdateRepoInput) {
    return this.controlPlane.withRepositoryLock(workspaceId, async (transaction) => {
      // Identity FIRST: it is the stricter gate, and a refused rebind must
      // leave the mutable connect-time fields untouched. Inside the same
      // transaction the ordering is belt-and-braces — either both writes land
      // or neither does.
      const existing = await transaction.workspaceRepo.findUnique({
        where: { workspaceId_repoKey: { workspaceId, repoKey } },
        select: { repoKey: true, repoName: true },
      });
      if (!existing) throw new NotFoundException(`Repo "${repoKey}" is not connected to this workspace`);
      await bindRepoIntentIdentity(transaction, workspaceId, existing, dto);
      return this.controlPlane.updateRepoIn(transaction, workspaceId, repoKey, dto);
    });
  }

  async disconnectRepo(workspaceId: string, repoId: string) {
    try {
      await this.controlPlane.removeRepo(workspaceId, repoId);
      return { disconnected: true };
    } catch {
      throw new NotFoundException('Repo not found');
    }
  }
}
