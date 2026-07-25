#!/usr/bin/env bash
# ─── JS Grepper – build all three components ──────────────────────────────────
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR="$SCRIPT_DIR/src"
OUT_DIR="$SCRIPT_DIR/out"
LIBS_DIR="$SCRIPT_DIR/libs"
API_JAR="$SCRIPT_DIR/montoya-api-2026.2.jar"
BEAUTIFY_JAR="$LIBS_DIR/js-beautify-1.15.4.1.jar"
JSON_JAR="$LIBS_DIR/json-20250517.jar"
OUT_JAR="$SCRIPT_DIR/JsSaver.jar"
MANIFEST="$OUT_DIR/MANIFEST.MF"
UNPACK_DIR="$OUT_DIR/unpack"
SERVER_DIR="$SCRIPT_DIR/server"

# ── Burp extension (fat JAR) ──────────────────────────────────────────────────
echo "==> Cleaning output directory…"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR" "$UNPACK_DIR"

echo "==> Compiling Java sources…"
CP="$API_JAR:$BEAUTIFY_JAR:$JSON_JAR"
javac --release 11 -cp "$CP" -d "$OUT_DIR" "$SRC_DIR"/*.java

echo "==> Unpacking dependency JARs into fat JAR staging area…"
(cd "$UNPACK_DIR" && jar xf "$BEAUTIFY_JAR" && jar xf "$JSON_JAR")
# Remove duplicate manifests from deps
rm -rf "$UNPACK_DIR/META-INF"

echo "==> Creating manifest…"
cat > "$MANIFEST" <<'EOF'
Manifest-Version: 1.0
BurpExtender-Module: JsSaverExtension
EOF

echo "==> Packaging JsSaver.jar (fat JAR with bundled beautifier)…"
jar cfm "$OUT_JAR" "$MANIFEST" -C "$OUT_DIR" . 2>/dev/null || true
jar uf "$OUT_JAR" -C "$UNPACK_DIR" .

# ── Analysis server ───────────────────────────────────────────────────────────
echo ""
echo "==> Building analysis server…"
cd "$SERVER_DIR"
if [ -f package-lock.json ]; then
  npm ci --silent
else
  npm install --silent
fi
npm run build --silent
echo "    Server built."

# ── VS Code extension (VSIX) ──────────────────────────────────────────────────
echo ""
echo "==> Packaging VS Code extension (VSIX)…"
cd "$SCRIPT_DIR/vscode-extension"
npx @vscode/vsce package --allow-missing-repository --skip-license --no-git-tag-version 2>&1 \
  | grep -E "DONE|ERROR|error" || true

# ── Summary ───────────────────────────────────────────────────────────────────
echo ""
echo "BUILD COMPLETE"
echo "  Burp JAR : $OUT_JAR"
echo "  Server   : $SERVER_DIR/dist/cli.js  (run: node server/dist/cli.js)"
echo "  VS Code  : $(ls "$SCRIPT_DIR"/vscode-extension/js-grepper-*.vsix 2>/dev/null | tail -1)"
echo ""
echo "Start the server first, then load the JAR in Burp and the VSIX in VS Code."
echo ""
echo "For standalone executables that need no Node or npm on the target machine:"
echo "  cd server && npm run package        # macOS, Linux and Windows"
echo "  cd server && npm run package:host   # just this platform"
