import {DatabaseSync} from 'node:sqlite';

export interface SurveyResponseRow {
  discordId: string;
  discordUsername: string;
  responsesJson: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface SurveyResponseView extends SurveyResponseRow {
  agentId?: number;
  agentSlug?: string;
  agentName?: string;
}

export interface UpsertSurveyResponseInput {
  discordId: string;
  discordUsername: string;
  responsesJson: string;
  notes: string;
  now?: number;
}

interface RawSurveyResponseRow {
  discord_id: string;
  discord_username: string;
  responses_json: string;
  notes: string;
  created_at: number;
  updated_at: number;
}

interface RawSurveyResponseView extends RawSurveyResponseRow {
  agent_id: number | null;
  agent_slug: string | null;
  agent_name: string | null;
}

function mapSurveyResponseRow(raw: RawSurveyResponseRow): SurveyResponseRow {
  return {
    discordId: raw.discord_id,
    discordUsername: raw.discord_username,
    responsesJson: raw.responses_json,
    notes: raw.notes,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function mapSurveyResponseView(raw: RawSurveyResponseView): SurveyResponseView {
  return {
    ...mapSurveyResponseRow(raw),
    agentId: raw.agent_id ?? undefined,
    agentSlug: raw.agent_slug ?? undefined,
    agentName: raw.agent_name ?? undefined,
  };
}

export function getSurveyResponse(
  db: DatabaseSync,
  discordId: string
): SurveyResponseRow | undefined {
  const raw = db.prepare('SELECT * FROM survey_responses WHERE discord_id = ?')
    .get(discordId.trim()) as unknown as RawSurveyResponseRow | undefined;
  return raw ? mapSurveyResponseRow(raw) : undefined;
}

export function upsertSurveyResponse(
  db: DatabaseSync,
  input: UpsertSurveyResponseInput
): SurveyResponseRow {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const discordId = input.discordId.trim();
  db.prepare(`
    INSERT INTO survey_responses (
      discord_id, discord_username, responses_json, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(discord_id) DO UPDATE SET
      discord_username = excluded.discord_username,
      responses_json = excluded.responses_json,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `).run(
    discordId,
    input.discordUsername.trim(),
    input.responsesJson,
    input.notes,
    now,
    now
  );
  return getSurveyResponse(db, discordId)!;
}

export function getAllSurveyResponses(db: DatabaseSync): SurveyResponseView[] {
  const rows = db.prepare(`
    SELECT
      sr.discord_id,
      sr.discord_username,
      sr.responses_json,
      sr.notes,
      sr.created_at,
      sr.updated_at,
      a.id AS agent_id,
      a.slug AS agent_slug,
      a.name AS agent_name
    FROM survey_responses sr
    LEFT JOIN developers d ON d.discord_id = sr.discord_id
    LEFT JOIN agents a ON a.id = d.agent_id
    ORDER BY sr.updated_at DESC, sr.discord_id ASC
  `).all() as unknown as RawSurveyResponseView[];
  return rows.map(mapSurveyResponseView);
}
