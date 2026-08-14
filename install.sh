#!/usr/bin/env bash
# Installe l'extension "Claude Commit Message" dans VS Code et/ou Cursor.
# Usage : décompresser l'archive, puis ./install.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_ID="local.claude-commit-message"

say() { printf '%s\n' "$*"; }
ok() { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
err() { printf '\033[31m✗\033[0m %s\n' "$*"; }

# --- 1. Trouver le .vsix ------------------------------------------------------
VSIX="$(ls -1 "$HERE"/*.vsix "$HERE"/dist/*.vsix 2>/dev/null | sort -V | tail -1)"
if [[ -z "${VSIX:-}" ]]; then
  err "Aucun fichier .vsix trouvé à côté de ce script."
  say "  Placez claude-commit-message-*.vsix dans $HERE puis relancez."
  exit 1
fi
ok "Paquet : $(basename "$VSIX")"

# --- 2. Prérequis : le CLI claude ---------------------------------------------
if command -v claude >/dev/null 2>&1; then
  ok "CLI claude : $(command -v claude)"
elif [[ -x "$HOME/.local/bin/claude" ]]; then
  ok "CLI claude : $HOME/.local/bin/claude"
else
  warn "CLI claude introuvable — l'extension en a besoin."
  say "  Installation : https://docs.claude.com/en/docs/claude-code/setup"
  say "  Puis lancer 'claude' une fois pour s'authentifier."
  say "  (l'installation de l'extension continue quand même)"
fi

# --- 3. Installer dans les éditeurs présents ----------------------------------
INSTALLED=0
for cli in code cursor code-insiders; do
  if command -v "$cli" >/dev/null 2>&1; then
    if "$cli" --install-extension "$VSIX" --force >/dev/null 2>&1; then
      ok "Installée dans $cli"
      INSTALLED=1
    else
      err "Échec de l'installation dans $cli"
    fi
  fi
done

if [[ "$INSTALLED" -eq 0 ]]; then
  err "Aucune commande 'code' ou 'cursor' dans le PATH."
  say "  Dans VS Code : Cmd+Shift+P → \"Shell Command: Install 'code' command in PATH\","
  say "  puis relancez ce script."
  say "  Ou manuellement : Extensions → menu \"…\" → \"Install from VSIX…\" → $VSIX"
  exit 1
fi

# --- 4. Autoriser l'API proposée (bouton dans le champ de commit) -------------
patch_argv() {
  local file="$1"
  [[ -f "$file" ]] || return 1
  if grep -q 'enable-proposed-api' "$file"; then
    return 2 # déjà configuré
  fi
  cp "$file" "$file.bak-claude-commit"
  local script='
import io, re, sys
p, ext = sys.argv[1], sys.argv[2]
raw = io.open(p, encoding="utf-8").read()
i = raw.rstrip().rfind("}")
head = raw[:i].rstrip()
if not head.endswith((",", "{")):
    head += ","
io.open(p, "w", encoding="utf-8").write(
    head + "\n\n\t// Autorise l extension locale Claude Commit Message a utiliser\n"
    "\t// le menu scm/inputBox (API proposee de VS Code).\n"
    "\t\"enable-proposed-api\": [\"" + ext + "\"]\n}\n"
)
'
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "$script" "$file" "$EXT_ID" && return 0
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
const fs = require("fs")
const [p, ext] = process.argv.slice(1)
const raw = fs.readFileSync(p, "utf8")
let head = raw.slice(0, raw.trimEnd().lastIndexOf("}")).trimEnd()
if (!/[,{]$/.test(head)) head += ","
fs.writeFileSync(p, head + "\n\n\t\"enable-proposed-api\": [\"" + ext + "\"]\n}\n")
' "$file" "$EXT_ID" && return 0
  fi
  return 1
}

for dir in "$HOME/.vscode" "$HOME/.cursor"; do
  argv="$dir/argv.json"
  [[ -f "$argv" ]] || continue
  patch_argv "$argv"
  case "$?" in
    0) ok "API proposée autorisée dans $argv" ;;
    2) ok "API proposée : déjà configurée dans $argv" ;;
    *)
      warn "Impossible de modifier $argv automatiquement."
      say "  Ajoutez-y à la main : \"enable-proposed-api\": [\"$EXT_ID\"]"
      ;;
  esac
done

# --- 5. Suite ----------------------------------------------------------------
say ""
ok "Terminé."
say ""
say "→ Quittez complètement l'éditeur (Cmd+Q) puis relancez-le."
say "  (un simple \"Reload Window\" ne relit pas argv.json)"
say ""
say "Le bouton ✨ apparaît alors à deux endroits du panneau Source Control :"
say "  • dans le champ du message de commit (comme l'ancien bouton Copilot)"
say "  • dans la barre de titre du panneau, à côté de ✓ et …"
say "Ou via Cmd+Shift+P → « Générer le message de commit (Claude) »"
