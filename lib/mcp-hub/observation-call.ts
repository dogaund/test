import { effectiveCalls, toolParts, type EffectiveCall } from './effective-calls'
import { classifyWriteCall } from './delegate/file-edits'
import { ToolClassifier } from './tool-classes'
import { isReadOnlyTool } from './agent/classify'

export function isObservationCall(call: EffectiveCall, classifier = new ToolClassifier()): boolean {
  return effectiveCalls(call).every(inner => {
    if (classifyWriteCall(inner.name, inner.arguments)) return false
    const { server, tool } = toolParts(inner.name)
    return isReadOnlyTool(inner.name) || classifier.isObservation(server, tool) || classifier.isScreenshot(server, tool)
      || classifier.isConsole(server, tool) || classifier.isNetwork(server, tool) || classifier.isList(server, tool)
      || tool === 'directory_tree'
  })
}
