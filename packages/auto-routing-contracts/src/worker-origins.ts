/**
 * Production origins of both auto-routing Workers. These are the single source of truth for the
 * shared sender's destination validation, web Worker URL configuration, both receivers' STS
 * resource metadata, and replay-origin validation.
 */
export const AUTO_ROUTING_PRODUCTION_ORIGIN = 'https://auto-routing.kiloapps.io';

export const AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN =
  'https://auto-routing-benchmark.kiloapps.io';
