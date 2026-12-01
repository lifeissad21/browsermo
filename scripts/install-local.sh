#!/usr/bin/env bash
set -euo pipefail

echo "=============================================="
echo " BrowserMO Local Bridge & Engine Installer"
echo "=============================================="

# 1. Install Bun if missing
if ! command -v bun >/dev/null 2>&1; then
  echo "Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi

# 2. Install micromamba if no conda/mamba/micromamba is present
PM=""
for cmd in micromamba mamba conda; do
  if command -v "$cmd" >/dev/null 2>&1; then
    PM="$cmd"
    break
  fi
done

if [ -z "$PM" ]; then
  echo "Installing micromamba into ~/.local/bin..."
  mkdir -p "$HOME/.local/bin"
  "${SHELL:-bash}" <(curl -L micro.mamba.pm/install.sh)
  export PATH="$HOME/.local/bin:$PATH"
  PM="micromamba"
fi

ENV_DIR="${BROWSERMO_CONDA_ENV:-$HOME/.browsermo/conda-env}"
ENGINES="${1:-psi4 xtb mopac openbabel ase}"

echo "Installing open-source engines ($ENGINES) into $ENV_DIR using $PM..."
"$PM" create -y -p "$ENV_DIR" -c conda-forge python=3.12 $ENGINES

echo ""
echo "Engines installed! To start BrowserMO locally:"
echo "  cd \"$(pwd)\""
echo "  bun install && bun run build"
echo "  BROWSERMO_CONDA_ENV=\"$ENV_DIR\" bun bridge/server.ts"
echo ""
echo "Then open http://127.0.0.1:8787 in Chromium (or connect any web-hosted BrowserMO instance to http://127.0.0.1:8787)."
