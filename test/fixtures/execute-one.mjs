/**
 * Exercise the real DSH 0.3.0-rc.1 batch registry through one model tool call.
 * No mocking: keep the test's per-result assertions while admitting the
 * same { calls, signal, agent } envelope used by the host agent loop.
 */
export async function executeOne(tools, { name, arguments: args, callId, signal, agent }) {
  const batch = await tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal,
    ...(agent === undefined ? {} : { agent }),
  })
  const result = batch.results?.find(item => item.callId === callId)?.result
  if (result === undefined) throw new Error('DSH tool batch omitted result for ' + callId)
  // Deferred messages belong to the batch, not to the individual result.
  return batch.additionalContexts?.length
    ? { ...result, additionalContexts: batch.additionalContexts }
    : result
}
