/**
 * The errors the engine raises, in one place so the journal and the engine can
 * name them without importing each other.
 */

export class EngineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EngineError'
  }
}

/** This tab met an event from a newer build, or found the log it cannot read. */
export class ReadOnlyError extends EngineError {
  constructor(reason: string) {
    super(`read-only: ${reason}`)
    this.name = 'ReadOnlyError'
  }
}

/**
 * A stored checkpoint that is not shaped like a checkpoint at all: a missing
 * `lastSeq`, bytes that are not a `Uint8Array`, a value that is not an object.
 * The journal throws this rather than returning null, so boot can tell "there
 * is no checkpoint" apart from "the checkpoint is broken" and delete the
 * broken one.
 */
export class CorruptCheckpointError extends EngineError {
  constructor(message: string) {
    super(`corrupt checkpoint: ${message}`)
    this.name = 'CorruptCheckpointError'
  }
}
