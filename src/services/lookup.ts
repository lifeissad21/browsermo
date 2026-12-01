// Structure lookups against PubChem's public PUG REST API, plus links into online databases.

const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound';

export type LookupKind = 'name' | 'smiles' | 'inchi' | 'inchikey';

interface PubChemProps {
  CID: number;
  SMILES?: string;
  IsomericSMILES?: string;
  CanonicalSMILES?: string;
  Title?: string;
}

/** Resolves a compound name, InChI or InChIKey to a SMILES string via PubChem. */
export async function pubchemToSmiles(
  kind: Exclude<LookupKind, 'smiles'>,
  query: string,
): Promise<{ smiles: string; title: string }> {
  const q = query.trim();
  const path = `property/IsomericSMILES,Title/JSON`;
  let res: Response;
  try {
    res =
      kind === 'inchi'
        ? await fetch(`${PUG}/inchi/${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ inchi: q }),
          })
        : await fetch(`${PUG}/${kind}/${encodeURIComponent(q)}/${path}`);
  } catch {
    throw new Error('Could not reach PubChem. Check your connection.');
  }
  if (res.status === 404) throw new Error(`No PubChem match for "${q}".`);
  if (!res.ok) throw new Error(`PubChem lookup failed (${res.status}).`);
  const json = (await res.json()) as { PropertyTable?: { Properties?: PubChemProps[] } };
  const hit = json.PropertyTable?.Properties?.[0];
  const smiles = hit?.SMILES ?? hit?.IsomericSMILES ?? hit?.CanonicalSMILES;
  if (!hit || !smiles) throw new Error(`No PubChem match for "${q}".`);
  return { smiles, title: hit.Title ?? q };
}

export type DatabaseId = 'pubchem' | 'nist-structure' | 'nist-formula' | 'chemspider';

export const DATABASES: { id: DatabaseId; label: string }[] = [
  { id: 'pubchem', label: 'PubChem' },
  { id: 'chemspider', label: 'ChemSpider' },
  { id: 'nist-structure', label: 'NIST WebBook (by structure)' },
  { id: 'nist-formula', label: 'NIST WebBook (by formula)' },
];

export function databaseUrl(
  db: DatabaseId,
  ids: { smiles?: string; inchikey?: string; formula: string },
): string | null {
  switch (db) {
    case 'pubchem':
      if (ids.inchikey) return `https://pubchem.ncbi.nlm.nih.gov/#query=${encodeURIComponent(ids.inchikey)}`;
      return ids.smiles ? `https://pubchem.ncbi.nlm.nih.gov/#query=${encodeURIComponent(ids.smiles)}` : null;
    case 'chemspider': {
      const q = ids.inchikey ?? ids.smiles;
      return q ? `https://www.chemspider.com/Search.aspx?q=${encodeURIComponent(q)}` : null;
    }
    case 'nist-structure':
      return ids.inchikey ? `https://webbook.nist.gov/cgi/cbook.cgi?InChI=${encodeURIComponent(ids.inchikey)}&Units=SI` : null;
    case 'nist-formula':
      return `https://webbook.nist.gov/cgi/cbook.cgi?Formula=${encodeURIComponent(ids.formula)}&NoIon=on&Units=SI`;
  }
}
