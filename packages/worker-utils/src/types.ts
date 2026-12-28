export type Owner = {
  type: 'user' | 'org';
  id: string;
  userId: string;
};

export type { MCPServerConfig } from '@kilocode/app-shared/cloud-agent';
