export interface ElementInfo {
  number: number;
  symbol: string;
  name: string;
  radius: number; // covalent radius in Angstroms
  vdwRadius: number; // van der Waals radius in Angstroms
  color: string; // hex CPK color
  mass: number;
}

const RAW_ELEMENTS: [number, string, string, number, number, string, number][] = [
  [1, 'H', 'Hydrogen', 0.31, 1.20, '#FFFFFF', 1.008],
  [2, 'He', 'Helium', 0.28, 1.40, '#D9FFFF', 4.0026],
  [3, 'Li', 'Lithium', 1.28, 1.82, '#CC80FF', 6.94],
  [4, 'Be', 'Beryllium', 0.96, 1.53, '#C2FF00', 9.0122],
  [5, 'B', 'Boron', 0.84, 1.92, '#FFB5B5', 10.81],
  [6, 'C', 'Carbon', 0.76, 1.70, '#505050', 12.011],
  [7, 'N', 'Nitrogen', 0.71, 1.55, '#3050F8', 14.007],
  [8, 'O', 'Oxygen', 0.66, 1.52, '#FF0D0D', 15.999],
  [9, 'F', 'Fluorine', 0.57, 1.47, '#90E050', 18.998],
  [10, 'Ne', 'Neon', 0.58, 1.54, '#B3E3F5', 20.18],
  [11, 'Na', 'Sodium', 1.66, 2.27, '#AB5CF2', 22.99],
  [12, 'Mg', 'Magnesium', 1.41, 1.73, '#8AFF00', 24.305],
  [13, 'Al', 'Aluminum', 1.21, 1.84, '#BFA6A6', 26.982],
  [14, 'Si', 'Silicon', 1.11, 2.10, '#F0C8A0', 28.085],
  [15, 'P', 'Phosphorus', 1.07, 1.80, '#FF8000', 30.974],
  [16, 'S', 'Sulfur', 1.05, 1.80, '#FFFF30', 32.06],
  [17, 'Cl', 'Chlorine', 1.02, 1.75, '#1FF01F', 35.45],
  [18, 'Ar', 'Argon', 1.06, 1.88, '#80D1E3', 39.948],
  [19, 'K', 'Potassium', 2.03, 2.75, '#8F40D4', 39.098],
  [20, 'Ca', 'Calcium', 1.76, 2.31, '#3DFF00', 40.078],
  [21, 'Sc', 'Scandium', 1.70, 2.11, '#E6E6E6', 44.956],
  [22, 'Ti', 'Titanium', 1.60, 2.00, '#BFC2C7', 47.867],
  [23, 'V', 'Vanadium', 1.53, 2.00, '#A6A6AB', 50.942],
  [24, 'Cr', 'Chromium', 1.39, 2.00, '#8A99C7', 51.996],
  [25, 'Mn', 'Manganese', 1.39, 2.00, '#9C7AC7', 54.938],
  [26, 'Fe', 'Iron', 1.32, 2.00, '#E06633', 55.845],
  [27, 'Co', 'Cobalt', 1.26, 2.00, '#F090A0', 58.933],
  [28, 'Ni', 'Nickel', 1.24, 1.63, '#50D050', 58.693],
  [29, 'Cu', 'Copper', 1.32, 1.40, '#C88033', 63.546],
  [30, 'Zn', 'Zinc', 1.22, 1.39, '#7D80B0', 65.38],
  [31, 'Ga', 'Gallium', 1.22, 1.87, '#C28F8F', 69.723],
  [32, 'Ge', 'Germanium', 1.20, 2.11, '#668F8F', 72.63],
  [33, 'As', 'Arsenic', 1.19, 1.85, '#BD80E3', 74.922],
  [34, 'Se', 'Selenium', 1.20, 1.90, '#FFA100', 78.971],
  [35, 'Br', 'Bromine', 1.20, 1.85, '#A62929', 79.904],
  [36, 'Kr', 'Krypton', 1.16, 2.02, '#5CB8D1', 83.798],
  [46, 'Pd', 'Palladium', 1.39, 1.63, '#006985', 106.42],
  [47, 'Ag', 'Silver', 1.45, 1.72, '#C0C0C0', 107.87],
  [50, 'Sn', 'Tin', 1.39, 2.17, '#668080', 118.71],
  [53, 'I', 'Iodine', 1.39, 1.98, '#940094', 126.9],
  [54, 'Xe', 'Xenon', 1.40, 2.16, '#429EB0', 131.29],
  [78, 'Pt', 'Platinum', 1.36, 1.75, '#D0D0E0', 195.08],
  [79, 'Au', 'Gold', 1.36, 1.66, '#FFD123', 196.97],
  [80, 'Hg', 'Mercury', 1.32, 1.55, '#B8B8D0', 200.59],
  [82, 'Pb', 'Lead', 1.46, 2.02, '#575961', 207.2],
];

export const ELEMENTS_BY_SYMBOL = new Map<string, ElementInfo>();
export const ELEMENTS_BY_NUMBER = new Map<number, ElementInfo>();

for (const [number, symbol, name, radius, vdwRadius, color, mass] of RAW_ELEMENTS) {
  const info: ElementInfo = { number, symbol, name, radius, vdwRadius, color, mass };
  ELEMENTS_BY_SYMBOL.set(symbol, info);
  ELEMENTS_BY_SYMBOL.set(symbol.toLowerCase(), info);
  ELEMENTS_BY_NUMBER.set(number, info);
}

export function getElement(symbolOrNumber: string | number): ElementInfo {
  if (typeof symbolOrNumber === 'string') {
    const direct = ELEMENTS_BY_SYMBOL.get(symbolOrNumber);
    if (direct) return direct;
    const clean = symbolOrNumber.trim().toLowerCase();
    const found = ELEMENTS_BY_SYMBOL.get(clean);
    if (found) return found;
    const num = Number.parseInt(clean, 10);
    if (Number.isInteger(num) && ELEMENTS_BY_NUMBER.has(num)) {
      return ELEMENTS_BY_NUMBER.get(num)!;
    }
    return {
      number: 0,
      symbol: symbolOrNumber.trim() || 'X',
      name: symbolOrNumber.trim() || 'Unknown',
      radius: 1.2,
      vdwRadius: 1.8,
      color: '#FF1493',
      mass: 12,
    };
  }
  return ELEMENTS_BY_NUMBER.get(symbolOrNumber) ?? {
    number: symbolOrNumber,
    symbol: 'X',
    name: 'Unknown',
    radius: 1.2,
    vdwRadius: 1.8,
    color: '#FF1493',
    mass: 12,
  };
}

export const COMMON_BUILD_ELEMENTS = ['C', 'H', 'N', 'O', 'F', 'P', 'S', 'Cl', 'Br', 'I', 'B', 'Si', 'Fe', 'Cu', 'Zn', 'Pt'];

/** Every element symbol in order, so atomicNumber() covers the whole periodic table (Z = index + 1). */
const ALL_SYMBOLS = (
  'H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr ' +
  'Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb ' +
  'Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr'
).split(' ');
const Z_BY_SYMBOL = new Map<string, number>();
ALL_SYMBOLS.forEach((s, i) => {
  Z_BY_SYMBOL.set(s, i + 1);
  Z_BY_SYMBOL.set(s.toLowerCase(), i + 1);
});

/** Atomic number for a symbol (0 if unknown, e.g. a dummy atom). */
export function atomicNumber(symbol: string): number {
  return Z_BY_SYMBOL.get(symbol) ?? Z_BY_SYMBOL.get(symbol.trim().toLowerCase()) ?? 0;
}
