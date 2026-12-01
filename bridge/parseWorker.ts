import fs from 'node:fs';
import type { CubeMetadata, EngineId, Molecule, ParsedResults } from '../shared/types.js';
import { buildCubeF32CacheSync } from './cubeCache.js';
import { parseEngineOutput } from './engines/registry.js';

export type ParseWorkerRequest =
  | {
      kind: 'parseOutput';
      id: number;
      engine: EngineId;
      outputPath?: string;
      outputText?: string;
      extraText?: string;
      inputMolecule: Molecule;
      workDir?: string;
      cubes?: CubeMetadata[];
    }
  | {
      kind: 'parseCubeF32';
      id: number;
      cubePath: string;
      cachePath: string;
    };

export type ParseWorkerResponse =
  | { id: number; ok: true; results: ParsedResults }
  | { id: number; ok: true; cachePath: string }
  | { id: number; ok: false; error: string };

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<ParseWorkerRequest>) => void) | null;
  postMessage: (msg: ParseWorkerResponse) => void;
};

scope.onmessage = (ev: MessageEvent<ParseWorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.kind === 'parseOutput') {
      let fullOutput = msg.outputText ?? '';
      if (msg.outputPath) {
        const fileText = fs.readFileSync(msg.outputPath, 'utf8');
        fullOutput = msg.extraText?.trim()
          ? `${fileText}\n\n--- Process Output ---\n${msg.extraText}`
          : fileText;
      }
      const results = parseEngineOutput(msg.engine, fullOutput, msg.inputMolecule, msg.workDir, msg.cubes ?? []);
      scope.postMessage({ id: msg.id, ok: true, results });
    } else if (msg.kind === 'parseCubeF32') {
      const cachePath = buildCubeF32CacheSync(msg.cubePath, msg.cachePath);
      scope.postMessage({ id: msg.id, ok: true, cachePath });
    }
  } catch (err) {
    scope.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
