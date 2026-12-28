import { serviceBindingCallerSchema } from '@kilocode/worker-utils/service-binding-caller';
import { CLOUD_AGENT_NEXT_WORKLOAD } from './internal-service-config';

export const cloudAgentBindingCaller = serviceBindingCallerSchema([CLOUD_AGENT_NEXT_WORKLOAD]);
