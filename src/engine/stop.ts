import { PdfError } from './errors'

/**
 * A place where long work can be stopped: it lets go for a moment, so a Stop on its way arrives,
 * and ends the work ('cancelled') if one did.
 */
export async function stopPoint(signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  if (signal?.aborted) throw new PdfError('cancelled', 'Cancelled.')
}
