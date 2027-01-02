import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { z } from 'zod';
import { fetchO11yJson, O11yRequestError } from '@/lib/o11y-client';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { TRPCError } from '@trpc/server';
import { inputFieldTarget } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type { AdminActionAuditAction } from '@kilocode/db/schema-types';
import {
  ALERTING_BASELINE_PATH,
  ALERTING_CONFIG_PATH,
  AlertingBaselineResponseSchema,
  AlertingConfigInputSchema,
  AlertingConfigDeleteResponseSchema,
  AlertingConfigResponseSchema,
  AlertingConfigsResponseSchema,
  AlertingModelIdSchema,
  TTFB_ALERTING_BASELINE_PATH,
  TTFB_ALERTING_CONFIG_PATH,
  TtfbAlertingConfigInputSchema,
  TtfbAlertingConfigResponseSchema,
  TtfbAlertingConfigsResponseSchema,
  TtfbBaselineResponseSchema,
} from '@kilocode/app-shared/observability';

const ModelInputSchema = z.object({ model: AlertingModelIdSchema });

function wrapO11yError(error: unknown, fallbackMessage: string): never {
  if (error instanceof O11yRequestError) {
    throw new TRPCError({
      code: error.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_SERVER_ERROR',
      message: error.message,
    });
  }
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: fallbackMessage });
}

async function callO11y<T>(params: {
  path: string;
  schema: z.ZodSchema<T>;
  method?: 'GET' | 'PUT' | 'DELETE';
  body?: unknown;
  searchParams?: URLSearchParams;
  errorMessage: string;
  parseErrorMessage: string;
}): Promise<T> {
  try {
    return await fetchO11yJson(params);
  } catch (error) {
    wrapO11yError(error, params.errorMessage);
  }
}

function createAlertingProcedures<
  TConfigsResponse,
  TConfigInput extends { model: string },
  TConfigResponse,
  TBaselineResponse,
>(config: {
  configPath: string;
  baselinePath: string;
  errorPrefix: '' | 'TTFB ';
  updateAction: AdminActionAuditAction;
  deleteAction: AdminActionAuditAction;
  configInputSchema: z.ZodType<TConfigInput, TConfigInput>;
  configsResponseSchema: z.ZodSchema<TConfigsResponse>;
  configResponseSchema: z.ZodSchema<TConfigResponse>;
  baselineResponseSchema: z.ZodSchema<TBaselineResponse>;
}) {
  const errorPrefix = config.errorPrefix;
  const listErrorMessage = `Failed to fetch ${errorPrefix}alerting config`;
  const listParseErrorMessage = `Invalid ${errorPrefix}alerting config response`;
  const updateErrorMessage = `Failed to update ${errorPrefix}alerting config`;
  const deleteErrorMessage = `Failed to delete ${errorPrefix}alerting config`;
  const baselineErrorMessage = `Failed to fetch ${errorPrefix}baseline`;
  const baselineParseErrorMessage = `Invalid ${errorPrefix}baseline response`;

  return {
    listConfigs: adminProcedure.query(() =>
      callO11y({
        path: config.configPath,
        schema: config.configsResponseSchema,
        errorMessage: listErrorMessage,
        parseErrorMessage: listParseErrorMessage,
      })
    ),
    updateConfig: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: config.updateAction,
          target: inputFieldTarget('model', 'model'),
        },
      })
      .input(config.configInputSchema)
      .mutation(({ input }) =>
        callO11y({
          path: config.configPath,
          schema: config.configResponseSchema,
          method: 'PUT',
          body: { ...input, model: normalizeModelId(input.model) },
          errorMessage: updateErrorMessage,
          parseErrorMessage: listParseErrorMessage,
        })
      ),
    deleteConfig: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: config.deleteAction,
          target: inputFieldTarget('model', 'model'),
        },
      })
      .input(ModelInputSchema)
      .mutation(({ input }) =>
        callO11y({
          path: config.configPath,
          schema: AlertingConfigDeleteResponseSchema,
          method: 'DELETE',
          searchParams: new URLSearchParams({ model: normalizeModelId(input.model) }),
          errorMessage: deleteErrorMessage,
          parseErrorMessage: 'Invalid delete response',
        })
      ),
    getBaseline: adminProcedure
      .meta({
        adminAudit: {
          kind: 'exempt',
          reason: `mutation-typed read: GETs the ${errorPrefix}alert baseline from the o11y service`,
        },
      })
      .input(ModelInputSchema)
      .mutation(({ input }) =>
        callO11y({
          path: config.baselinePath,
          searchParams: new URLSearchParams({ model: normalizeModelId(input.model) }),
          schema: config.baselineResponseSchema,
          errorMessage: baselineErrorMessage,
          parseErrorMessage: baselineParseErrorMessage,
        })
      ),
  };
}

const errorRateProcedures = createAlertingProcedures({
  configPath: ALERTING_CONFIG_PATH,
  baselinePath: ALERTING_BASELINE_PATH,
  errorPrefix: '',
  updateAction: 'alerting.config.update',
  deleteAction: 'alerting.config.delete',
  configInputSchema: AlertingConfigInputSchema,
  configsResponseSchema: AlertingConfigsResponseSchema,
  configResponseSchema: AlertingConfigResponseSchema,
  baselineResponseSchema: AlertingBaselineResponseSchema,
});

const ttfbProcedures = createAlertingProcedures({
  configPath: TTFB_ALERTING_CONFIG_PATH,
  baselinePath: TTFB_ALERTING_BASELINE_PATH,
  errorPrefix: 'TTFB ',
  updateAction: 'alerting.ttfb_config.update',
  deleteAction: 'alerting.ttfb_config.delete',
  configInputSchema: TtfbAlertingConfigInputSchema,
  configsResponseSchema: TtfbAlertingConfigsResponseSchema,
  configResponseSchema: TtfbAlertingConfigResponseSchema,
  baselineResponseSchema: TtfbBaselineResponseSchema,
});

export const adminAlertingRouter = createTRPCRouter({
  listConfigs: errorRateProcedures.listConfigs,
  updateConfig: errorRateProcedures.updateConfig,
  deleteConfig: errorRateProcedures.deleteConfig,
  getBaseline: errorRateProcedures.getBaseline,
  listTtfbConfigs: ttfbProcedures.listConfigs,
  updateTtfbConfig: ttfbProcedures.updateConfig,
  deleteTtfbConfig: ttfbProcedures.deleteConfig,
  getTtfbBaseline: ttfbProcedures.getBaseline,
});
