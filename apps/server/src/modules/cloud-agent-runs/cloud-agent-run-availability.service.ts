import { Inject, Injectable, Optional } from '@nestjs/common';
import { STORAGE_CONFIG, type StorageConfig, configFromEnv } from '../../config/app-config.js';
import { isEncryptionAvailable } from '../../database/encryption.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { AgentRunSettings } from '../../generated/prisma/client.js';
import { LicenseService } from '../license/license.service.js';
import { CloudAgentRunJiraConnector } from './cloud-agent-run-jira-connector.js';
import { canActAsRunOwner, githubUnavailable, issueUnavailable, RUN_OWNER_FIELDS, runOwnerOf } from './run-checks.js';

export interface AvailabilityReason {
  code: string;
  message: string;
}

export interface Availability {
  available: boolean;
  reasons: AvailabilityReason[];
  /** What stops only the workflows that use repositories; the others start and run without GitHub. */
  repositoryReasons: AvailabilityReason[];
  /** What stops only the workflows whose runs need an issue; one that declares `issue: false` runs without Jira. */
  issueReasons: AvailabilityReason[];
  /** The Jira trigger needs an issue too, and additionally needs a valid run owner and at least one project key. */
  trigger: { ready: boolean; projectKeys: string[]; reasons: AvailabilityReason[] };
}

const reason = (code: string, message: string): AvailabilityReason => ({ code, message });

/** Evaluated live, never cached, so a fix takes effect at the next request or trigger tick. */
@Injectable()
export class CloudAgentRunAvailability {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jira: CloudAgentRunJiraConnector,
    @Optional() @Inject(STORAGE_CONFIG) private readonly storage: StorageConfig = configFromEnv().storage,
    @Optional() private readonly license?: LicenseService,
  ) {}

  async check(workspaceId: string, settings: AgentRunSettings): Promise<Availability> {
    const [issueReasons, jira, github, owner] = await Promise.all([
      issueUnavailable(this.prisma, workspaceId),
      this.jira.state(workspaceId),
      githubUnavailable(this.prisma, workspaceId),
      settings.runOwnerId
        ? this.prisma.workspaceMember.findUnique({
            where: { workspaceId_userId: { workspaceId, userId: settings.runOwnerId } },
            select: RUN_OWNER_FIELDS,
          })
        : null,
    ]);

    const reasons: AvailabilityReason[] = [];
    // Archives must survive across server replicas; the local fallback is per container.
    if (!this.storage.r2.endpoint) {
      reasons.push(
        reason('object_storage_local', 'Object storage has no endpoint; the local fallback cannot hold run archives.'),
      );
    }
    if (!isEncryptionAvailable()) {
      reasons.push(reason('encryption_key_missing', 'SERVER_ENCRYPTION_KEY is not set; the Jira connector needs it.'));
    }
    if (this.license?.isExpired()) reasons.push(reason('license_expired', 'The Coredoc license has expired.'));

    const projectKeys = jira.status === 'active' ? jira.projectKeys : [];
    const triggerReasons: AvailabilityReason[] = [];
    if (!settings.runOwnerId) {
      triggerReasons.push(
        reason('run_owner_missing', 'No run owner is recorded; an admin takes over ownership in agent run settings.'),
      );
    } else if (!canActAsRunOwner(runOwnerOf(owner))) {
      triggerReasons.push(
        reason(
          'run_owner_removed',
          'The run owner is no longer a workspace member who can read it; an admin must take over ownership.',
        ),
      );
    }
    if (jira.status === 'active' && projectKeys.length === 0) {
      triggerReasons.push(reason('no_project_keys', 'The Jira connector has no project keys; nothing is searched.'));
    }

    const available = reasons.length === 0;
    return {
      available,
      reasons,
      repositoryReasons: github ? [github] : [],
      issueReasons,
      trigger: {
        ready: settings.enabled && available && issueReasons.length === 0 && triggerReasons.length === 0,
        projectKeys,
        reasons: triggerReasons,
      },
    };
  }
}
