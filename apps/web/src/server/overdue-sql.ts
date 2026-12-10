/**
 * Lazy expiry SQL (plain strings so the API tests can run the exact text). When the laptop is off no sweeper
 * runs, so the app fails a user's overdue jobs itself when that user looks at or creates generations.
 *
 * The rule, code, reason and message are the Modal sweep's (python/worker/src/clipcart_worker/cloud/queue_sql.py,
 * FAIL_OVERDUE_JOBS_SQL): a `generate` job still `waiting` 30 minutes after its run_after fails with
 * TIMEOUT/queue_timeout, and its queued generation fails with the same message. Only this user's rows;
 * generations without a job are never touched.
 */
import { VIDEO_JOB_TYPES_SQL } from "@/db/schema";

export const QUEUE_TIMEOUT_MIN = 30;
export const QUEUE_TIMEOUT_CODE = "TIMEOUT";
export const QUEUE_TIMEOUT_REASON = "queue_timeout";
export const QUEUE_TIMEOUT_MESSAGE = "No GPU worker picked this up within 30 minutes. Try again.";
export const QUEUE_TIMEOUT_ERR = `${QUEUE_TIMEOUT_CODE}/${QUEUE_TIMEOUT_REASON}: ${QUEUE_TIMEOUT_MESSAGE}`;
export const QUEUE_TIMEOUT_RESULT = JSON.stringify({ error: { code: QUEUE_TIMEOUT_CODE, reason: QUEUE_TIMEOUT_REASON } });

/** $1 = user id. Cheap: true only when the user has a queued generation older than 30 minutes. */
export const OVERDUE_PRECHECK_SQL = `
select exists (
  select 1 from generations
   where user_id = $1 and status = 'queued' and created_at < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})
) as due`;

/** $1 = user id, $2 = last_error, $3 = result json, $4 = error code, $5 = message. Returns the failed generation ids. */
export const EXPIRE_OVERDUE_SQL = `
with overdue as (
  select j.id from jobs j
   where j.status = 'waiting' and j.type = 'generate'
     and j.run_after < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})
     and j.payload->>'generationId' in (select g.id::text from generations g where g.user_id = $1 and g.status = 'queued')
   order by j.run_after
   for update of j skip locked
), failed as (
  update jobs j set status = 'failed', finished_at = now(), locked_at = null, locked_by = null,
         last_error = $2, result = $3::text::jsonb, updated_at = now()
    from overdue o
   where j.id = o.id
  returning j.payload->>'generationId' as gid
)
update generations set status = 'failed', error_code = $4, error_message = $5, completed_at = now(), updated_at = now()
 where user_id = $1 and status = 'queued' and id::text in (select gid from failed)
returning id`;

export const expireParams = (userId: string) => [
  userId,
  QUEUE_TIMEOUT_ERR,
  QUEUE_TIMEOUT_RESULT,
  QUEUE_TIMEOUT_CODE,
  QUEUE_TIMEOUT_MESSAGE,
];

// ---------------------------------------------------------------- videos (V2)
// The same rule for video jobs (generate_video and V4's generate_talking). Web lazy expiry runs on every video
// list, detail and create for that user, which is exactly when an overdue video matters (the active cap or the
// UI); the Modal sweep applies the same rule and message for users who never come back
// (queue_sql.FAIL_OVERDUE_VIDEO_JOBS_SQL; a Python test keeps the message equal).
export const VIDEO_QUEUE_TIMEOUT_MESSAGE = "No video worker picked this up within 30 minutes. Try again.";
export const VIDEO_QUEUE_TIMEOUT_ERR = `${QUEUE_TIMEOUT_CODE}/${QUEUE_TIMEOUT_REASON}: ${VIDEO_QUEUE_TIMEOUT_MESSAGE}`;

/** $1 = user id. Cheap: true only when the user has a queued video older than 30 minutes. */
export const VIDEO_OVERDUE_PRECHECK_SQL = `
select exists (
  select 1 from videos
   where user_id = $1 and status = 'queued' and created_at < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})
) as due`;

/** $1 = user id, $2 = last_error, $3 = result json, $4 = error code, $5 = message. Returns the failed video ids. */
export const EXPIRE_OVERDUE_VIDEOS_SQL = `
with overdue as (
  select j.id from jobs j
   where j.status = 'waiting' and j.type in ${VIDEO_JOB_TYPES_SQL}
     and j.run_after < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})
     and j.payload->>'videoId' in (select v.id::text from videos v where v.user_id = $1 and v.status = 'queued')
   order by j.run_after
   for update of j skip locked
), failed as (
  update jobs j set status = 'failed', finished_at = now(), locked_at = null, locked_by = null,
         last_error = $2, result = $3::text::jsonb, updated_at = now()
    from overdue o
   where j.id = o.id
  returning j.payload->>'videoId' as vid
)
update videos set status = 'failed', error_code = $4, error_message = $5, completed_at = now(), updated_at = now()
 where user_id = $1 and status = 'queued' and id::text in (select vid from failed)
returning id`;

export const expireVideoParams = (userId: string) => [
  userId,
  VIDEO_QUEUE_TIMEOUT_ERR,
  QUEUE_TIMEOUT_RESULT,
  QUEUE_TIMEOUT_CODE,
  VIDEO_QUEUE_TIMEOUT_MESSAGE,
];
