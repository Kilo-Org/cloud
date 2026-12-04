import { sql } from 'drizzle-orm';

const WINDOW_START_DAY = sql`((now() at time zone 'UTC')::date - 7)`;
const TODAY = sql`(now() at time zone 'UTC')::date`;

/**
 * Per-day usage of the complete UTC days in the leaderboard window, the seven
 * days before today, summed from `usage_daily` by provider, models, mode and
 * BYOK with `usage_date`. The dimension ids are summed first and only the
 * grouped rows are joined to the lookup tables, so the join runs once per
 * group, not once per daily row. Readers filter these day rows, so a per-row
 * filter such as `output_tokens > 0` drops a whole day of a dimension, never
 * part of one. A day is complete once it is recorded in `usage_daily_days`,
 * which the daily rollup does only once all 24 of its hours are built, so a
 * day that is not built yet is left out rather than shown short.
 */
export const LEADERBOARD_WINDOW_USAGE_SQL = sql`(
  select
      daily.usage_date
      , provider.usage_provider as provider
      , requested_model.usage_model as requested_model
      , model.usage_model as model
      , inference_provider.usage_provider as inference_provider
      , mode.mode as mode
      , daily.is_user_byok
      , daily.input_tokens
      , daily.output_tokens
      , daily.cache_hit_tokens
      , daily.cost_microdollars
      , daily.request_count
      , daily.error_count
  from (
    select
        day_usage.day as usage_date
        , day_usage.provider_id
        , day_usage.requested_model_id
        , day_usage.model_id
        , day_usage.inference_provider_id
        , day_usage.mode_id
        , day_usage.is_user_byok
        , sum(day_usage.input_tokens) as input_tokens
        , sum(day_usage.output_tokens) as output_tokens
        , sum(day_usage.cache_hit_tokens) as cache_hit_tokens
        , sum(day_usage.cost_microdollars) as cost_microdollars
        , sum(day_usage.request_count) as request_count
        , sum(day_usage.error_count) as error_count
    from usage_daily as day_usage
    where
        day_usage.day >= ${WINDOW_START_DAY}
        and day_usage.day < ${TODAY}
        and day_usage.day in (
            select days.day
            from usage_daily_days as days
            where days.day >= ${WINDOW_START_DAY} and days.day < ${TODAY}
        )
    group by 1, 2, 3, 4, 5, 6, 7
  ) as daily
  left join usage_provider as provider on provider.usage_provider_id = daily.provider_id
  left join usage_model as requested_model on requested_model.usage_model_id = daily.requested_model_id
  left join usage_model as model on model.usage_model_id = daily.model_id
  left join usage_provider as inference_provider
      on inference_provider.usage_provider_id = daily.inference_provider_id
  left join mode on mode.mode_id = daily.mode_id
)`;
