/** The compiled contract, loaded once and only when something needs it. */
import wasmUrl from '../../artifacts/ceiling.wasm?url';
import { Ceiling, CeilingBuild } from '../../src/ceiling.ts';

let loading: Promise<CeilingBuild> | undefined;

export function loadBuild(): Promise<CeilingBuild> {
  loading ??= fetch(wasmUrl)
    .then((reply) => reply.arrayBuffer())
    .then((bytes) => new CeilingBuild(new Uint8Array(bytes)))
    .catch((error) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

export const loadCeiling = async (id: string) => new Ceiling(await loadBuild(), id);
