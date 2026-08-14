#!/usr/bin/env bash
# Construit le .vsix sans dépendance (pas de npm / vsce) et l'installe si demandé.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSION="$(python3 -c "import json;print(json.load(open('$SRC/package.json'))['version'])")"
OUT="$SRC/dist/claude-commit-message-$VERSION.vsix"
mkdir -p "$SRC/dist"

python3 - "$SRC" "$OUT" "$VERSION" <<'PY'
import sys, zipfile, os
src, out, version = sys.argv[1], sys.argv[2], sys.argv[3]

manifest = f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="claude-commit-message" Version="{version}" Publisher="local" />
    <DisplayName>Claude Commit Message</DisplayName>
    <Description xml:space="preserve">Genere le message de commit avec Claude Code</Description>
    <Tags>git,scm,claude,commit</Tags>
    <Categories>SCM Providers</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
      <Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="contribSourceControlInputBoxMenu" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
'''

content_types = '''<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".xml" ContentType="text/xml" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
'''

with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('extension.vsixmanifest', manifest)
    z.writestr('[Content_Types].xml', content_types)
    for name in ('package.json', 'extension.js', 'README.md'):
        p = os.path.join(src, name)
        if os.path.exists(p):
            z.write(p, 'extension/' + name)
print('->', out)
PY

if [[ "${1:-}" == "--zip" ]]; then
  ZIP="$SRC/dist/claude-commit-message-$VERSION.zip"
  STAGE="$SRC/dist/stage/claude-commit-message"
  rm -rf "$SRC/dist/stage" "$ZIP"
  mkdir -p "$STAGE"
  cp "$OUT" "$SRC/install.sh" "$SRC/README.md" "$STAGE/"
  chmod +x "$STAGE/install.sh"
  (cd "$SRC/dist/stage" && zip -qr "$ZIP" claude-commit-message)
  rm -rf "$SRC/dist/stage"
  echo "-> $ZIP"
  exit 0
fi

if [[ "${1:-}" == "--install" ]]; then
  for cli in code cursor; do
    if command -v "$cli" >/dev/null 2>&1; then
      echo "== $cli =="
      "$cli" --install-extension "$OUT" --force
    fi
  done
  echo "Rechargez la fenêtre : Cmd+Shift+P → Developer: Reload Window"
fi
