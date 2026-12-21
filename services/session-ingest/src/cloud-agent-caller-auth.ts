import { serviceBindingCallerSchema } from '@kilocode/worker-utils/service-binding-caller';

/** The one workload identity cloud-agent-next presents to this Worker. */
export const CLOUD_AGENT_WORKLOAD = 'cloud-agent-next';

export const cloudAgentBindingCaller = serviceBindingCallerSchema([CLOUD_AGENT_WORKLOAD]);
