#!/usr/bin/env bash
# BrowserMO local bridge & engine installer.
#
# Works both from inside a clone of the repo and as a standalone download
# (e.g. ~/Downloads/install-browsermo.sh), in which case it fetches the app
# into ~/.browsermo/app.
#
# Usage:
#   bash install-browsermo.sh [--allow-origin URL]... [--engines "psi4 xtb ..."] [--no-start]
#
#   --allow-origin URL  Let a hosted BrowserMO page (e.g. https://browser-mo.pages.dev)
#                       talk to this bridge. Repeatable.
#   --engines LIST      conda-forge packages to install (default: psi4 xtb mopac openbabel ase)
#   --no-start          Install only; don't start the bridge afterwards.
#
# Environment overrides: BROWSERMO_HOME, BROWSERMO_CONDA_ENV, BROWSERMO_REPO, BROWSERMO_REF.
set -euo pipefail

BROWSERMO_HOME="${BROWSERMO_HOME:-$HOME/.browsermo}"
REPO_URL="${BROWSERMO_REPO:-https://github.com/lifeissad21/browsermo}"
REPO_REF="${BROWSERMO_REF:-main}"
ENV_DIR="${BROWSERMO_CONDA_ENV:-$BROWSERMO_HOME/conda-env}"
ENGINES="psi4 xtb mopac openbabel ase"
ORIGINS="${BROWSERMO_ALLOWED_ORIGINS:-}"
START=1

while [ $# -gt 0 ]; do
  case "$1" in
    --allow-origin)
      [ $# -ge 2 ] || { echo "--allow-origin needs a URL" >&2; exit 1; }
      ORIGINS="${ORIGINS:+$ORIGINS,}${2%/}"
      shift 2
      ;;
    --engines)
      [ $# -ge 2 ] || { echo "--engines needs a list" >&2; exit 1; }
      ENGINES="$2"
      shift 2
      ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null || true; exit 0 ;;
    --*) echo "Unknown option: $1" >&2; exit 1 ;;
    *) ENGINES="$1"; shift ;;   # legacy: first positional arg is the engine list
  esac
done

echo "=============================================="
echo " BrowserMO Local Bridge & Engine Installer"
echo "=============================================="

# 1. Bun
if ! command -v bun >/dev/null 2>&1; then
  echo "Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi

# 2. conda / mamba / micromamba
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

# 3. The app itself: use the surrounding repo if we're in one, otherwise fetch it.
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../bridge/server.ts" ]; then
  APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
  echo "Using the BrowserMO checkout at $APP_DIR"
else
  APP_DIR="$BROWSERMO_HOME/app"
  mkdir -p "$BROWSERMO_HOME"
  if command -v git >/dev/null 2>&1; then
    if [ -d "$APP_DIR/.git" ]; then
      echo "Updating BrowserMO in $APP_DIR..."
      git -C "$APP_DIR" fetch --depth 1 origin "$REPO_REF"
      git -C "$APP_DIR" checkout -q FETCH_HEAD
    else
      echo "Downloading BrowserMO into $APP_DIR..."
      rm -rf "$APP_DIR"
      git clone --depth 1 --branch "$REPO_REF" "$REPO_URL.git" "$APP_DIR"
    fi
  else
    echo "Downloading BrowserMO into $APP_DIR..."
    rm -rf "$APP_DIR" && mkdir -p "$APP_DIR"
    curl -fsSL "$REPO_URL/archive/$REPO_REF.tar.gz" | tar -xz --strip-components=1 -C "$APP_DIR"
  fi
fi

echo "Installing JavaScript dependencies..."
(cd "$APP_DIR" && bun install)

# 4. Engines
if [ -d "$ENV_DIR/conda-meta" ]; then
  echo "Updating engines ($ENGINES) in $ENV_DIR using $PM..."
  "$PM" install -y -p "$ENV_DIR" -c conda-forge $ENGINES
else
  echo "Installing open-source engines ($ENGINES) into $ENV_DIR using $PM..."
  "$PM" create -y -p "$ENV_DIR" -c conda-forge python=3.12 $ENGINES
fi

# 5. Launcher, so the bridge can be restarted later with the same settings.
LAUNCHER="$BROWSERMO_HOME/start-bridge.sh"
mkdir -p "$BROWSERMO_HOME"
cat > "$LAUNCHER" <<EOF
#!/usr/bin/env bash
export PATH="\$HOME/.bun/bin:\$PATH"
export BROWSERMO_CONDA_ENV="$ENV_DIR"
export BROWSERMO_ALLOWED_ORIGINS="$ORIGINS"
cd "$APP_DIR"
exec bun bridge/server.ts
EOF
chmod +x "$LAUNCHER"

echo ""
echo "Engines installed!"
echo "  Start the bridge any time with:  bash \"$LAUNCHER\""
[ -n "$ORIGINS" ] && echo "  Allowed web origins:            $ORIGINS"
echo "  Then refresh BrowserMO; it connects to http://127.0.0.1:8787 automatically."
echo ""

if [ "$START" = 1 ]; then
  echo "Starting the bridge now (Ctrl+C to stop)..."
  exec bash "$LAUNCHER"
fi
