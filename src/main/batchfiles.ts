import type { BatchResult, Result } from '@shared/ipc'

/**
 * A batch, file by file (decisions §163). A file so damaged that the document engine stops on it is
 * reported like any other that failed, and the engine started in its place goes on with the next.
 */
export async function batchFiles(files: string[], stopped: () => boolean, run: (file: string, part: { at: number; of: number }) => Promise<Result<BatchResult[]>>): Promise<BatchResult[]> {
  const results: BatchResult[] = []
  for (const [at, file] of files.entries()) {
    if (stopped()) break
    const r = await run(file, { at, of: files.length })
    // Stopped inside this file: it has no result, and there is no next one.
    if (r.ok && r.value.length === 0) break
    if (r.ok) results.push(...r.value)
    else results.push({ input: file, error: r.error.key === 'error.engineRestarted' ? { ...r.error, key: 'error.fileStoppedEngine' } : r.error })
  }
  return results
}
