import React, { useEffect, useRef, useState } from 'react';
import type { EngineId } from '../../shared/types';

export interface BasisPresetGroup {
  label: string;
  options: { value: string; label: string }[];
}

export const BASIS_PRESET_GROUPS: BasisPresetGroup[] = [
  {
    label: 'Pople',
    options: [
      { value: 'sto-3g', label: 'Minimal: STO-3G' },
      { value: '3-21G', label: 'Basic: 3-21G' },
      { value: '6-31G(d)', label: 'Routine: 6-31G(d)' },
      { value: '6-31G(d,p)', label: '6-31G(d,p)' },
      { value: '6-31+G(d,p)', label: '6-31+G(d,p)' },
      { value: '6-311G(d,p)', label: '6-311G(d,p)' },
      { value: '6-311+G(2d,p)', label: 'Accurate: 6-311+G(2d,p)' },
      { value: '6-311++G(d,p)', label: '6-311++G(d,p)' },
    ],
  },
  {
    label: 'Ahlrichs',
    options: [
      { value: 'def2-SV(P)', label: 'def2-SV(P)' },
      { value: 'def2-SVP', label: 'def2-SVP' },
      { value: 'def2-TZVP', label: 'def2-TZVP' },
      { value: 'def2-TZVPP', label: 'def2-TZVPP' },
      { value: 'def2-QZVP', label: 'def2-QZVP' },
    ],
  },
  {
    label: 'Dunning',
    options: [
      { value: 'cc-pVDZ', label: 'cc-pVDZ' },
      { value: 'cc-pVTZ', label: 'cc-pVTZ' },
      { value: 'cc-pVQZ', label: 'cc-pVQZ' },
      { value: 'aug-cc-pVDZ', label: 'aug-cc-pVDZ' },
      { value: 'aug-cc-pVTZ', label: 'aug-cc-pVTZ' },
      { value: 'aug-cc-pVQZ', label: 'aug-cc-pVQZ' },
    ],
  },
  {
    label: 'ECP / Heavy Elements',
    options: [
      { value: 'LANL2DZ', label: 'LANL2DZ' },
      { value: 'SDD', label: 'SDD' },
    ],
  },
];

const PRESET_LOOKUP = new Map<string, string>();
for (const group of BASIS_PRESET_GROUPS) {
  for (const opt of group.options) {
    PRESET_LOOKUP.set(opt.value.toLowerCase(), opt.value);
  }
}

const CUSTOM_BASIS_STORAGE_KEY = 'browsermo_custom_basis_sets_v1';
const OTHER_SENTINEL = '__other__';

function loadSavedBasisSets(): string[] {
  try {
    const raw = localStorage.getItem(CUSTOM_BASIS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  } catch {
    return [];
  }
}

function saveSavedBasisSets(list: string[]): void {
  try {
    localStorage.setItem(CUSTOM_BASIS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

function canonicalPreset(value: string): string | undefined {
  return PRESET_LOOKUP.get(value.trim().toLowerCase());
}

function customBlockPlaceholder(engine: EngineId): string {
  if (engine === 'psi4') {
    return 'Mixed per-element or Basis Set Exchange (.gbs):\nassign def2-SVP\nassign Fe def2-TZVP';
  }
  if (engine === 'gaussian') {
    return 'Gaussian Gen / GenECP block:\nC H O 0\n6-31G(d)\n****\nFe 0\nLANL2DZ\n****';
  }
  if (engine === 'orca') {
    return 'ORCA %basis directives:\nNewGTO Fe "def2-TZVP" end\nNewECP Fe "def2-ECP" end';
  }
  if (engine === 'nwchem') {
    return 'NWChem basis lines:\n* library 6-31G*\nFe library "LANL2DZ ECP"';
  }
  if (engine === 'qchem') {
    return 'Q-Chem $basis block:\nC 0\n6-31G*\n****';
  }
  return 'Optional custom basis-set definition block';
}

export interface BasisSetSectionProps {
  engine: EngineId;
  value: string;
  customBasis?: string;
  onChange: (basisSet: string) => void;
  onChangeCustomBasis?: (customBasis: string) => void;
  /** Optional sibling field rendered next to the Basis set dropdown in a 2-column row. */
  companionField?: React.ReactNode;
  /** Put companion field on the left (e.g. Method | Basis set) instead of right (Basis set | Reference). */
  companionFirst?: boolean;
}

/**
 * WebMO-style basis set selector with grouped presets, persisted user-defined basis names
 * ("My Basis Sets"), inline "Other (custom)..." input, and an optional custom basis-set
 * definition block (mixed per-element basis sets or Basis Set Exchange .gbs blocks).
 */
export const BasisSetSection: React.FC<BasisSetSectionProps> = ({
  engine,
  value,
  customBasis = '',
  onChange,
  onChangeCustomBasis,
  companionField,
  companionFirst = false,
}) => {
  const [savedList, setSavedList] = useState<string[]>(() => loadSavedBasisSets());
  const [otherMode, setOtherMode] = useState(false);
  const [showBlock, setShowBlock] = useState(() => Boolean(customBasis.trim()));
  const customInputRef = useRef<HTMLInputElement | null>(null);

  const matchedPreset = canonicalPreset(value);
  const matchedSaved = savedList.find((s) => s.toLowerCase() === value.trim().toLowerCase());
  const isCustomValue = !matchedPreset && !matchedSaved;
  const showCustomInput = otherMode || isCustomValue;

  // Keep custom block expanded if a template/job loads with a non-empty customBasis
  useEffect(() => {
    if (customBasis.trim()) setShowBlock(true);
  }, [customBasis]);

  const selectValue = showCustomInput
    ? OTHER_SENTINEL
    : (matchedPreset ?? matchedSaved ?? OTHER_SENTINEL);

  const handleSelectChange = (next: string) => {
    if (next === OTHER_SENTINEL) {
      setOtherMode(true);
      requestAnimationFrame(() => {
        customInputRef.current?.focus();
        customInputRef.current?.select();
      });
    } else {
      setOtherMode(false);
      onChange(next);
    }
  };

  const trimmed = value.trim();
  const canSaveCustom = Boolean(trimmed) && !matchedPreset && !matchedSaved;
  const canRemoveSaved = Boolean(matchedSaved);

  const handleSaveCustom = () => {
    if (!canSaveCustom) return;
    const next = [...savedList, trimmed];
    setSavedList(next);
    saveSavedBasisSets(next);
    setOtherMode(false);
  };

  const handleRemoveSaved = () => {
    if (!matchedSaved) return;
    const next = savedList.filter((s) => s !== matchedSaved);
    setSavedList(next);
    saveSavedBasisSets(next);
    setOtherMode(true);
  };

  const supportsCustomBlock =
    Boolean(onChangeCustomBasis) &&
    (engine === 'psi4' || engine === 'gaussian' || engine === 'orca' || engine === 'nwchem' || engine === 'qchem');

  const basisLabel = (
    <label className="field">
      <span>Basis set</span>
      <select value={selectValue} onChange={(e) => handleSelectChange(e.target.value)}>
        {BASIS_PRESET_GROUPS.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </optgroup>
        ))}
        {savedList.length > 0 && (
          <optgroup label="My Basis Sets">
            {savedList.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </optgroup>
        )}
        <option value={OTHER_SENTINEL}>
          {showCustomInput && trimmed ? `Other (${trimmed})` : 'Other (custom)…'}
        </option>
      </select>
    </label>
  );

  return (
    <div className="stack-xs">
      {companionField ? (
        <div className="grid-2">
          {companionFirst ? (
            <>
              {companionField}
              {basisLabel}
            </>
          ) : (
            <>
              {basisLabel}
              {companionField}
            </>
          )}
        </div>
      ) : (
        basisLabel
      )}

      {showCustomInput && (
        <div className="row-gap">
          <input
            ref={customInputRef}
            className="input-xs"
            style={{ flex: 1 }}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="e.g. def2-QZVPP, ma-def2-TZVP, jun-cc-pVDZ"
            aria-label="Custom basis set name"
          />
          {canSaveCustom && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              title="Save this basis set to My Basis Sets for reuse"
              onClick={handleSaveCustom}
            >
              Save
            </button>
          )}
        </div>
      )}

      {(canRemoveSaved || supportsCustomBlock) && (
        <div className="row-between" style={{ fontSize: 11 }}>
          {supportsCustomBlock ? (
            <button
              type="button"
              className="btn-link"
              onClick={() => setShowBlock((s) => !s)}
            >
              {showBlock
                ? 'Hide custom basis block'
                : customBasis.trim()
                  ? 'Custom basis block (active)'
                  : '+ Custom / mixed basis block…'}
            </button>
          ) : (
            <span />
          )}
          {canRemoveSaved && (
            <button
              type="button"
              className="btn-link"
              title={`Remove "${matchedSaved}" from My Basis Sets`}
              onClick={handleRemoveSaved}
            >
              Remove saved
            </button>
          )}
        </div>
      )}

      {supportsCustomBlock && showBlock && onChangeCustomBasis && (
        <label className="field">
          <span className="row-between">
            <span>Custom / mixed basis definition</span>
            {customBasis.trim() && (
              <button
                type="button"
                className="btn-link"
                onClick={() => onChangeCustomBasis('')}
              >
                Clear
              </button>
            )}
          </span>
          <textarea
            rows={4}
            className="mono"
            value={customBasis}
            onChange={(e) => onChangeCustomBasis(e.target.value)}
            placeholder={customBlockPlaceholder(engine)}
          />
        </label>
      )}
    </div>
  );
};
