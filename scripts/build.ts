/** The compiled contract that ships in this repository. */
import { readFileSync } from 'node:fs';
import { CeilingBuild } from '../src/ceiling.ts';

export const build = new CeilingBuild(readFileSync(new URL('../artifacts/ceiling.wasm', import.meta.url)));
