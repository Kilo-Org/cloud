import { sql } from 'drizzle-orm';

/**
 * Per-day usage of the complete UTC days in the leaderboard window, the seven
 * days before today, summed from `usage_hourly` by provider, models, mode and
 * BYOK with `usage_date`. The dimension ids are summed first and only the
 * grouped rows are joined to the lookup tables, so the join runs once per
 * group, not once per hourly row. Readers filter these day rows, so a per-row
 * filter such as `output_tokens > 0` drops a whole day of a dimension, never
 * single hours. A day is complete once all 24 of its hours are recorded in
 * `usage_hourly_hours`, so a day with a missing hour is left out rather than
 * shown short.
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
        (hourly.hour at time zone 'UTC')::date as usage_date
        , hourly.provider_id
        , hourly.requested_model_id
        , hourly.model_id
        , hourly.inference_provider_id
        , hourly.mode_id
        , hourly.is_user_byok
        , sum(hourly.input_tokens) as input_tokens
        , sum(hourly.output_tokens) as output_tokens
        , sum(hourly.cache_hit_tokens) as cache_hit_tokens
        , sum(hourly.cost_microdollars) as cost_microdollars
        , sum(hourly.request_count) as request_count
        , sum(hourly.error_count) as error_count
    from usage_hourly as hourly
    where
        hourly.hour >= ((now() at time zone 'UTC')::date - 7)::timestamp at time zone 'UTC'
        and hourly.hour < ((now() at time zone 'UTC')::date)::timestamp at time zone 'UTC'
        and (hourly.hour at time zone 'UTC')::date in (
            select (hours.hour at time zone 'UTC')::date
            from usage_hourly_hours as hours
            where
                hours.hour >= ((now() at time zone 'UTC')::date - 7)::timestamp at time zone 'UTC'
                and hours.hour < ((now() at time zone 'UTC')::date)::timestamp at time zone 'UTC'
            group by 1
            having count(*) = 24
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
