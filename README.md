<div align="center">

# ⚛️ BrowserMO

**A browser-based molecular builder and front end for computational chemistry engines.**

Draw a molecule, pick an engine, submit a job and explore the results: orbitals, spectra, trajectories and more, all in your browser.

### [🌐 Open BrowserMO → browser-mo.pages.dev](https://browser-mo.pages.dev)

[![Release](https://img.shields.io/github/v/release/lifeissad21/browsermo?include_prereleases&sort=semver)](https://github.com/lifeissad21/browsermo/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![Bun](https://img.shields.io/badge/Bun-1.3-000000?logo=bun&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Three.js](https://img.shields.io/badge/Three.js-r174-000000?logo=threedotjs&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
![RDKit](https://img.shields.io/badge/RDKit.js-WASM-0C7C59)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)

[Use it online](#-use-it-online) · [Run it locally](#-run-it-locally) · [Engines](#%EF%B8%8F-engines) · [Host your own copy](#-host-your-own-copy) · [Architecture](#%EF%B8%8F-architecture) · [Contributing](#-contributing)

</div>

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🧪 Build
- 3D click-and-draw builder with undo/redo, orientation gizmo and atom labels
- 2D sketcher with ring templates, ring fusion and formal charges
- SMILES → 3D via RDKit.js, plus PubChem name lookup
- Measure **and adjust** distances, angles and dihedrals
- 23-piece fragment library, hydrogen filling, MMFF/UFF clean-up
- Z-matrix and Cartesian editors
- Point-group detection and symmetrisation
- Unit-cell editor with supercells and PBC display

</td>
<td width="50%" valign="top">

### 📊 Analyse
- Energies with unit switching (Hartree, kcal/mol, kJ/mol, eV, cm⁻¹)
- Dipole vector, Mulliken / NPA charge colouring, bond orders
- IR, Raman and VCD spectra with scaling, broadening and mode animation
- UV-Vis, ¹H/¹³C NMR, coordinate-scan, IRC and MD charts
- Optimisation trajectory playback
- MO, density and ESP-mapped isosurfaces from `.cube` files
- In-browser Extended Hückel orbitals and energy-level diagram
- Density of states for periodic calculations

</td>
</tr>
<tr>
<td valign="top">

### 🗂️ Manage
- Job queue with live updates over SSE
- Folders, notes, search, rename and drag-and-drop
- Clone and resubmit jobs
- Compare jobs with ΔE and a reaction-energy calculator
- Import external `.out` / `.log` files, with engine auto-detection
- Whole-job `.zip` export and import
- Reusable calculation templates

</td>
<td valign="top">

### 📁 Formats
- XYZ, MOL/SDF, PDB (with ONIOM layers), CIF
- VASP POSCAR / CONTCAR
- SMILES and InChI copy/paste
- PNG snapshots
- CSV and SVG export for spectra, scans and tables

</td>
</tr>
</table>

## 🌐 Use it online

Open **[browser-mo.pages.dev](https://browser-mo.pages.dev)**. Nothing to install to get started: building molecules, the 2D sketcher, RDKit force fields and Extended Hückel orbitals all run in your browser.

### Adding the calculation engines

Quantum chemistry engines (PSI4, xTB, NWChem and the others) can't run inside a browser, so they run on your own computer and the site talks to them. **You install them by running the BrowserMO installer script (`.sh`) once.**

You don't need to look anything up: the site walks you through it. The first time you open it, a popup appears (and you can bring it back any time with **Set up engines…** under the Engine picker, or the **Offline** button in the top bar). It shows:

1. **Download installer:** saves `install-browsermo.sh` to your Downloads folder.
2. **A command to copy and paste into Terminal**, for example:
   ```bash
   bash ~/Downloads/install-browsermo.sh --allow-origin https://browser-mo.pages.dev
   ```
   It installs Bun and micromamba if needed, then every free engine (PSI4, xTB, MOPAC, NWChem, Quantum ESPRESSO, ASE and Open Babel) from conda-forge, and starts the local bridge. The first run takes several minutes.
3. The page **connects by itself** once the bridge is running.

**Already installed?** Next time, start the engines again with:

```bash
bash ~/.browsermo/start-bridge.sh
```

The same steps are also in **Settings → Server**.

**Just want the browser version?** Choose **Skip, use RDKit only** in the popup. You won't be asked again, and you can still set up engines later from **Set up engines…** under the Engine picker.

> [!NOTE]
> - On macOS, double-clicking the `.sh` file opens it in a text editor (often Xcode) instead of running it. Run it from Terminal as shown above.
> - The installer supports macOS and Linux.
> - Everything is installed under `~/.browsermo/`. Your jobs and engines stay on your computer.

## 💻 Run it locally

Run the whole app, website and bridge, from source on your own machine. This is the route for development, or for using BrowserMO without the hosted site.

**Requirements:** [Bun](https://bun.sh) 1.2 or later.

```bash
git clone https://github.com/lifeissad21/browsermo.git
cd browsermo
bun install
bash scripts/install-local.sh --no-start   # optional: install the free engines
bun run dev
```

Open **http://127.0.0.1:5173**. This starts:

| Process | URL | Role |
| --- | --- | --- |
| Vite dev server | `http://127.0.0.1:5173` | React app with hot reload; proxies `/api` to the bridge |
| Engine bridge | `http://127.0.0.1:8787` | Bun server that discovers, installs and runs engines |

When run from inside the repo, the installer uses that checkout instead of downloading a copy. Once the bridge is running, individual engines can also be installed or removed from **Settings → Engines**.

### Scripts

| Command | What it does |
| --- | --- |
| `bun run dev` | App and bridge together, with hot reload |
| `bun run build` | Type check, production build and precompression (brotli/gzip) |
| `bun run start` | Serve the built app and the `/api` bridge on port 8787 |
| `bun test` | Run the unit tests |

## ⚗️ Engines

| Engine | Where it runs | How to get it |
| --- | --- | --- |
| **RDKit.js** (MMFF/UFF), **Extended Hückel** | 🌐 In the browser | Built in |
| **PSI4**, **xTB**, **MOPAC**, **NWChem**, **ASE**, **Quantum ESPRESSO**, **Open Babel** | 🖥️ Your computer, via the bridge | Installed by the [installer script](#adding-the-calculation-engines); individual engines can be added or removed in **Settings → Engines** |
| **ORCA**, **Gaussian**, **GAMESS**, **Q-Chem**, **Molpro**, **VASP**, **TeraChem**, **PQS**, **Tinker** | 🖥️ Your computer, via the bridge | Commercial: install your own licensed copy, then set its path in **Settings → Engines** |

PSI4, ORCA, Gaussian, xTB, NWChem, MOPAC, ASE and VASP have dedicated input generators and output parsers. The others use generic input templates, and every input can be previewed and edited before submission.

<details>
<summary><b>Supported calculation types</b></summary>

| Calculation | Engines |
| --- | --- |
| Energy, optimisation, frequencies, opt+freq, TS search | Most engines |
| Interaction energy (counterpoise / SAPT) | PSI4 |
| Molecular orbitals and thermochemistry | PSI4, ORCA, Gaussian |
| Excited states / UV-Vis | PSI4, ORCA, Gaussian, NWChem, Q-Chem |
| NMR shielding | ORCA, Gaussian, NWChem, Q-Chem |
| Relaxed / rigid coordinate scans | PSI4, ORCA, Gaussian, xTB |
| IRC | PSI4, ORCA, Gaussian |
| Molecular dynamics | xTB, ORCA |
| Raman / VCD | Gaussian, ORCA |
| NBO, NTO, Fukui functions | Gaussian, ORCA, PSI4 |
| ONIOM / QM-MM | Gaussian, ORCA |
| Composite methods (CBS-QB3, G3, G4, W1BD, …) | Gaussian, ORCA |
| Periodic relaxation and density of states | Quantum ESPRESSO, VASP |

</details>

## 🌍 Host your own copy

You don't need this to use BrowserMO. It's for running your own instance of the website.

### Docker

The image bundles Bun, PSI4, xTB, MOPAC, Open Babel and ASE:

```bash
docker compose up --build
# → http://localhost:8787
```

Job data persists in the `browsermo_jobs` volume.

### Static hosting (Cloudflare Pages, Vercel, Netlify)

This is how [browser-mo.pages.dev](https://browser-mo.pages.dev) is hosted.

| Setting | Value |
| --- | --- |
| Build command | `bun run build` |
| Output directory | `dist` |
| Environment variable (Cloudflare) | `BUN_VERSION` = `1.3.6` |

Or upload the prebuilt `browsermo-web-*.zip` from the [Releases](https://github.com/lifeissad21/browsermo/releases) page. The required cross-origin isolation headers are already set in `vercel.json` and `public/_headers`, and the build includes the installer script, so your visitors get the same setup popup. Its command automatically allows your site's address.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Port to listen on |
| `BROWSERMO_HOST` | `127.0.0.1` | Bind address (use `0.0.0.0` for remote access) |
| `BROWSERMO_API_TOKEN` | unset | Token clients must send. **Set this before exposing the server.** |
| `BROWSERMO_ALLOWED_ORIGINS` | loopback only | Comma-separated extra browser origins allowed to call the bridge (for example a static Vercel URL). Also configurable in Settings. |
| `BROWSERMO_CONDA_ENV` | auto-detected | Conda environment that holds the engines |

> [!WARNING]
> The bridge runs programs on the machine it lives on. Keep it bound to `127.0.0.1`, or set `BROWSERMO_API_TOKEN` and restrict `BROWSERMO_ALLOWED_ORIGINS` before you expose it.

## 🏗️ Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI["React UI<br/>(builder, results, charts)"]
        GL["Three.js viewer"]
        W["Web workers<br/>RDKit.js WASM · isosurfaces · Hückel"]
        UI --- GL
        UI --- W
    end

    subgraph Bridge["Bun bridge (:8787)"]
        API["REST /api + SSE /api/events"]
        Q["Job queue"]
        P["Input generators<br/>&amp; output parsers"]
        I["conda-forge installer"]
        API --> Q --> P
        API --> I
    end

    E["Engines<br/>PSI4 · xTB · ORCA · Gaussian · …"]
    J[("jobs/")]

    UI -- "HTTP / SSE" --> API
    P -- "spawn" --> E
    Q --- J
```

### Project layout

```
src/
  chemistry/    Geometry, file formats, spectra, Hückel, cube parsing, workers
  components/   React components (viewer, sketcher, modals, charts)
  services/     Bridge client, job store, settings, templates
bridge/
  engines/      Per-engine input generators and output parsers
  server.ts     HTTP + SSE server
  queue.ts      Job queue and persistence
  installer.ts  conda-forge engine installer
shared/         Types shared by the app and the bridge
tests/          Unit tests and sample engine outputs
scripts/        Local installer, precompression and benchmarks
public/         Static assets copied into the build
```

## 🤝 Contributing

Issues and pull requests are welcome. Before you open a PR:

```bash
bun x tsc --noEmit   # type check
bun test             # unit tests
bun run build        # production build
```

New output parsers should come with a small, realistic sample output in `tests/fixtures/` and a test against it.

## 📄 License

[MIT](LICENSE). Commercial engines (Gaussian, ORCA, VASP and others) are not included and are subject to their own licences.

BrowserMO is an independent project. It is not affiliated with or endorsed by WebMO LLC or any engine vendor.
