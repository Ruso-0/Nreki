// What the programs of this folder share. They run from a copy of the folder, so they import nothing from outside it: the
// two functions are those of bench/built.mjs and src/utils/chunks.ts, which here only lend their types.
import { StringDecoder } from 'node:string_decoder'

/** @type {typeof import('../../built.mjs').load} */
export const load = (dist, name) => import(new URL(name, dist).href)

/** @type {typeof import('../../../src/utils/chunks.js').onText} */
export const onText = (stream, listener) => {
  const decoder = new StringDecoder('utf8')
  stream?.on('data', chunk => listener(typeof chunk === 'string' ? chunk : decoder.write(chunk)))
  stream?.on('end', () => {
    const cut = decoder.end()
    if (cut) listener(cut)
  })
}
