/**
 * IndexedDB transaction plumbing, kept apart from the journal so it can be
 * tested without a browser.
 *
 * An IndexedDB transaction reports its outcome asynchronously. If a request
 * fails first, the request error is what the caller needs, but the
 * transaction's own rejection is still on its way and nobody is left to await
 * it. `finished` attaches a handler for exactly that case, and `runTransaction`
 * makes sure a transaction whose work threw is aborted as well as consumed.
 */

export function requested<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

export function finished(transaction: IDBTransaction): Promise<void> {
  const completion = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'))
  })
  // A request that throws leaves this rejection unobserved. Callers that do
  // await the promise still see it; the handler only stops it from surfacing as
  // an unhandled rejection when they cannot.
  completion.catch(() => undefined)
  return completion
}

/**
 * Run `work` inside one already-open transaction and wait for the commit.
 * A synchronous throw or a failed request aborts the transaction and is
 * re-thrown; the transaction's own rejection never escapes unhandled.
 */
export async function runTransaction<T>(
  transaction: IDBTransaction,
  work: () => Promise<T>,
): Promise<T> {
  const completion = finished(transaction)
  try {
    const result = await work()
    await completion
    return result
  } catch (error) {
    try {
      transaction.abort()
    } catch {
      // Already finished; the original error is the useful one.
    }
    await completion.catch(() => undefined)
    throw error
  }
}
