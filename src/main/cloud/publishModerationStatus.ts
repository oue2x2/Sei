/**
 * The moderation status a save / publish of a public character writes to its
 * cloud row (261207, World NSFW label; product call msgs 3848/3850).
 *
 * Moderation is off client-side (MODERATION_ENABLED in ipc.ts), so the row
 * used to get a blind 'clean'. Now the persona check decides:
 *   - flagged      'soft_flagged' + `persona:v1:<hash16>:<reason>`: the NSFW
 *                  label. The character stays public; nothing is refused.
 *   - clean        'clean' + `persona:v1:<hash16>:clean`. An edit that cleans
 *                  the text therefore clears the label.
 *   - check failed nothing (the row keeps its status; the proxy's World sweep
 *                  re-checks every changed public row).
 * Sei's own first-party defaults keep the plain 'clean' they always had.
 *
 * The write never touches an admin 'flagged' (hidden) row: it is filtered on
 * `moderation_status is null or <> 'flagged'` (a plain `neq` would skip null).
 */
import type { PersonaCharacter, PersonaPublishStamp } from './personaModeration';

export type PublishStatus = PersonaPublishStamp | { moderation_status: 'clean' };

export interface PublishStatusDeps {
  getCharacter: (id: string) => Promise<PersonaCharacter | null>;
  stamp: (c: PersonaCharacter) => Promise<PersonaPublishStamp | null>;
}

/** The status columns to write, or null to leave the row's status as it is. Never throws. */
export async function publishModerationStatus(
  characterId: string,
  firstPartyDefault: boolean,
  deps: PublishStatusDeps,
): Promise<PublishStatus | null> {
  if (firstPartyDefault) return { moderation_status: 'clean' };
  try {
    const c = await deps.getCharacter(characterId);
    if (!c) return null;
    return await deps.stamp(c);
  } catch {
    return null;
  }
}

interface UpdateBuilder {
  eq(column: string, value: string): UpdateBuilder;
  or(filter: string): PromiseLike<{ error: { message: string } | null }>;
}

/** The slice of a supabase-js client the write uses. */
export interface StatusWriteClient {
  from(table: 'characters'): { update(values: Record<string, unknown>): UpdateBuilder };
}

/** Write the status (when there is one), never over an admin 'flagged' row. Never throws. */
export async function writePublishModerationStatus(
  client: StatusWriteClient,
  characterId: string,
  status: PublishStatus | null,
): Promise<void> {
  if (!status) return;
  try {
    const { error } = await client
      .from('characters')
      .update({ ...status })
      .eq('id', characterId)
      .or('moderation_status.is.null,moderation_status.neq.flagged');
    if (error) console.warn(`[sei] publish moderation status write failed for ${characterId}: ${error.message}`);
  } catch (err) {
    console.warn(`[sei] publish moderation status write threw for ${characterId}: ${(err as Error).message}`);
  }
}
