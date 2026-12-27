import { afterEach } from 'vitest'

/**
 * Most tests here are long stretches of synchronous work (MuPDF). One after another they keep the
 * worker from answering Vitest for over a minute, and the run then fails with 'Timeout calling
 * "onTaskUpdate"' though every test passed. A turn of the event loop after each test lets it answer.
 */
const turn = setImmediate // the real one, also in files that use fake timers
afterEach(() => new Promise<void>((resolve) => void turn(resolve)))
