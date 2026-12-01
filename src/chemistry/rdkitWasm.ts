import type { Molecule } from '../../shared/types';
import { parseMolBlock, toMolBlock } from './formats';
import { relax3DForceField } from './forceField';
import rdkitWasmUrl from '@rdkit/rdkit/dist/RDKit_minimal.wasm?url';
import rdkitJsUrl from '@rdkit/rdkit/dist/RDKit_minimal.js?url';

export { relax3DForceField };

interface RDKitMol {
  is_valid(): boolean;
  add_hs(): string;
  get_molblock(): string;
  get_svg(w?: number, h?: number): string;
  get_descriptors(): string;
  get_smiles(): string;
  get_inchi(): string;
  delete(): void;
}

interface RDKitModule {
  version(): string;
  get_mol(input: string, details?: string): RDKitMol | null;
  get_inchikey_for_inchi(inchi: string): string;
}

let rdkitPromise: Promise<RDKitModule> | null = null;

type RDKitInitFn = (opts?: { locateFile?: (file: string) => string }) => Promise<RDKitModule>;

/**
 * RDKit ships a UMD/CommonJS script, which bundlers interop with differently in dev and in
 * production (in Vite dev it has no default export). Loading it as a classic script avoids
 * that entirely: it defines a global `initRDKitModule` the same way everywhere.
 */
async function loadRDKitInitFn(): Promise<RDKitInitFn> {
  const g = globalThis as { initRDKitModule?: RDKitInitFn };
  if (typeof g.initRDKitModule !== 'function') {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = rdkitJsUrl;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        script.remove();
        reject(new Error('Could not download RDKit. Check your connection and try again.'));
      };
      document.head.appendChild(script);
    });
  }
  if (typeof g.initRDKitModule !== 'function') {
    throw new Error('RDKit script loaded but did not define initRDKitModule');
  }
  return g.initRDKitModule;
}

/**
 * Strictly lazy-loaded: RDKit's 6.7 MB WASM binary is NEVER fetched or instantiated
 * until the user explicitly builds from SMILES or requests 2D RDKit depiction.
 */
export async function loadRDKit(): Promise<RDKitModule> {
  if (!rdkitPromise) {
    rdkitPromise = (async () => {
      const initFn = await loadRDKitInitFn();
      return initFn({ locateFile: () => rdkitWasmUrl });
    })();
    // Don't cache a failed load (e.g. offline); let the next call retry
    rdkitPromise.catch(() => {
      rdkitPromise = null;
    });
  }
  return rdkitPromise;
}

/** Starts fetching/compiling RDKit in the background (e.g. when the SMILES box gets focus). */
export function prefetchRDKit(): void {
  loadRDKit().catch(() => {});
}

export async function smilesTo3DMolecule(
  smiles: string,
  title?: string,
  options: { addHydrogens?: boolean } = {},
): Promise<{ molecule: Molecule; svg: string }> {
  const addHydrogens = options.addHydrogens ?? true;
  const rdkit = await loadRDKit();
  const baseMol = rdkit.get_mol(smiles.trim());
  if (!baseMol || !baseMol.is_valid()) {
    baseMol?.delete();
    throw new Error(`Invalid SMILES string: "${smiles}"`);
  }
  const svg = baseMol.get_svg(220, 125);
  let molblock: string;
  if (addHydrogens) {
    const molblockWithH = baseMol.add_hs();
    baseMol.delete();
    const molH = rdkit.get_mol(molblockWithH);
    if (!molH) throw new Error('Failed to add hydrogens in RDKit WASM.');
    molblock = molH.get_molblock();
    molH.delete();
  } else {
    molblock = baseMol.get_molblock();
    baseMol.delete();
  }

  const parsed = parseMolBlock(molblock);

  const isFlat = parsed.atoms.every((a) => Math.abs(a.z) < 1e-4);
  if (isFlat && parsed.atoms.length > 2) {
    parsed.atoms = relax3DForceField(parsed, 160).molecule.atoms;
  }

  return {
    molecule: { ...parsed, title: title || `SMILES: ${smiles.trim()}` },
    svg,
  };
}

export async function get2DSvgAndDescriptors(molecule: Molecule): Promise<{
  svg?: string;
  descriptors?: Record<string, number>;
  smiles?: string;
  rdkitVersion?: string;
}> {
  try {
    const rdkit = await loadRDKit();
    const mol = rdkit.get_mol(toMolBlock(molecule));
    if (!mol || !mol.is_valid()) {
      mol?.delete();
      return { rdkitVersion: rdkit.version() };
    }
    const svg = mol.get_svg(210, 120);
    const smiles = mol.get_smiles();
    let descriptors: Record<string, number> | undefined;
    try {
      descriptors = JSON.parse(mol.get_descriptors()) as Record<string, number>;
    } catch {
      // ignore
    }
    mol.delete();
    return { svg, descriptors, smiles, rdkitVersion: rdkit.version() };
  } catch {
    return {};
  }
}

/** SMILES, InChI, InChIKey and RDKit descriptors for the current structure. */
export async function getMoleculeIdentifiers(molecule: Molecule): Promise<{
  smiles?: string;
  inchi?: string;
  inchikey?: string;
  descriptors?: Record<string, number>;
}> {
  const rdkit = await loadRDKit();
  const mol = rdkit.get_mol(toMolBlock(molecule));
  if (!mol || !mol.is_valid()) {
    mol?.delete();
    throw new Error('RDKit could not interpret this structure.');
  }
  try {
    const smiles = mol.get_smiles() || undefined;
    let inchi: string | undefined;
    let inchikey: string | undefined;
    try {
      inchi = mol.get_inchi() || undefined;
      if (inchi) inchikey = rdkit.get_inchikey_for_inchi(inchi) || undefined;
    } catch {
      // InChI is optional in some RDKit builds
    }
    let descriptors: Record<string, number> | undefined;
    try {
      descriptors = JSON.parse(mol.get_descriptors()) as Record<string, number>;
    } catch {
      // ignore
    }
    return { smiles, inchi, inchikey, descriptors };
  } finally {
    mol.delete();
  }
}
