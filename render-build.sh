#!/usr/bin/env bash
# Render build command:  ./render-build.sh
# Installs the API and builds the React dashboard into web/dist,
# which FastAPI serves from the same origin as the API.
set -euo pipefail

python -m pip install --upgrade pip
python -m pip install ".[server]"

cd web
npm ci --no-audit --no-fund
npm run build
