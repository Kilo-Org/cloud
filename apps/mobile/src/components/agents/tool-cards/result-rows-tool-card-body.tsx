import { View } from 'react-native';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { buildResultRowsModel, type ResultRowsModel } from '../tool-list-model';
import { ToolResultRows } from '../tool-result-rows';
import { ToolErrorText } from './tool-error-text';

type ResultRowsToolCardBodyProps = Readonly<{
  part: ToolPart;
  kind: 'glob' | 'grep' | 'list';
  resultModel?: ResultRowsModel;
}>;

/**
 * Shared sheet body for result-row tools (glob, grep, list): builds the result
 * model from completed output unless a caller supplied one, renders its rows,
 * and always renders the error line for an error part.
 */
export function renderResultRowsToolCardBody({
  part,
  kind,
  resultModel: providedResultModel,
}: ResultRowsToolCardBodyProps) {
  const output = part.state.status === 'completed' ? part.state.output : undefined;
  const error = part.state.status === 'error' ? part.state.error : undefined;
  const resultModel =
    providedResultModel ?? (output ? buildResultRowsModel(output, kind) : undefined);

  return (
    <View className="gap-2">
      {resultModel ? (
        <ToolResultRows
          caption={resultModel.caption}
          rows={resultModel.rows}
          truncated={resultModel.truncated}
        />
      ) : null}
      <ToolErrorText error={error} />
    </View>
  );
}
