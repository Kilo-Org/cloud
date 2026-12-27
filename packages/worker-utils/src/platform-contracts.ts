import { z } from 'zod';

export const PLATFORM_INSTANCE_STATUSES = [
  'provisioned',
  'starting',
  'restarting',
  'recovering',
  'running',
  'stopped',
  'destroying',
  'restoring',
] as const;

export const PLATFORM_RUNNING_STATUS = 'running' as const;

export const PlatformInstanceStatusSchema = z.enum(PLATFORM_INSTANCE_STATUSES);

export type PlatformInstanceStatus = z.infer<typeof PlatformInstanceStatusSchema>;

export const PlatformStatusResponseSchema = z.looseObject({
  flyAppName: z.string().nullable(),
  flyMachineId: z.string().nullable(),
  status: PlatformInstanceStatusSchema.nullable(),
  gmailNotificationsEnabled: z.boolean(),
});

export type PlatformStatusResponse = z.infer<typeof PlatformStatusResponseSchema>;

export const PlatformGatewayTokenResponseSchema = z.looseObject({
  gatewayToken: z.string().min(1),
});

export type PlatformGatewayTokenResponse = z.infer<typeof PlatformGatewayTokenResponseSchema>;
