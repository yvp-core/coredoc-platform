import type { SubscriptionKeyStatus } from '@coredoc/core/agent-runner';
import { TurnState } from './run-states.js';
import type { Tx } from './run-store.js';

/** Running agents per subscription key label, by runner token: a turn holds its key while its lease lives. */
export async function keysInUse(
  prisma: Pick<Tx, 'cloudAgentRunTurn'>,
  tokenIds: string[],
  at: Date,
  exceptTurnId?: string,
): Promise<Map<string, Map<string, number>>> {
  const turns = await prisma.cloudAgentRunTurn.findMany({
    where: {
      claimedByTokenId: { in: tokenIds },
      state: TurnState.Claimed,
      leaseExpiresAt: { gt: at },
      subscriptionKey: { not: null },
      ...(exceptTurnId ? { id: { not: exceptTurnId } } : {}),
    },
    select: { claimedByTokenId: true, subscriptionKey: true },
  });
  const inUse = new Map(tokenIds.map((id) => [id, new Map<string, number>()]));
  for (const { claimedByTokenId, subscriptionKey } of turns) {
    const labels = inUse.get(claimedByTokenId!)!;
    labels.set(subscriptionKey!, (labels.get(subscriptionKey!) ?? 0) + 1);
  }
  return inUse;
}

/** A runner reports the key it would choose; which ones are in use only the turns say. */
export function withUse<Key extends SubscriptionKeyStatus>(keys: Key[], inUse?: ReadonlyMap<string, number>): Key[] {
  return keys.map((key) => ({ ...key, active: inUse?.has(key.label) ?? false }));
}
