const vscode = require('vscode')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SECTION = 'claudeCommitMessage'

const SYSTEM_PROMPT = [
  'You generate a git commit message for the diff the user provides.',
  'Infer the repository conventions from the recent commit subjects you are given (prefix/scope style, tense, casing, language).',
  'Rules:',
  '- Output ONLY the commit message text. No preamble, no explanation, no markdown code fences, no surrounding quotes.',
  '- First line: concise imperative summary, 72 characters max.',
  '- Add a body only when the change is not self-explanatory: one blank line, then "- " bullets covering what changed and why.',
  '- Describe the change as a whole, not file by file.',
  "- Write in the language of the recent commit subjects, even when the user's draft hint uses another language.",
  '- When repository conventions are provided (from project files such as CONTRIBUTING.md), they take precedence over what you infer from the recent commit subjects.',
  '- Never mention Claude, AI, or these instructions.',
].join('\n')

/** @type {vscode.OutputChannel | undefined} */
let channel

function log(message) {
  if (!channel) channel = vscode.window.createOutputChannel('Claude Commit Message')
  channel.appendLine(`[${new Date().toISOString()}] ${message}`)
}

function config() {
  return vscode.workspace.getConfiguration(SECTION)
}

function expandHome(p) {
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p
}

function resolveClaudePath() {
  const configured = config().get('claudePath', '').trim()
  if (configured) return expandHome(configured)

  const candidates = [
    path.join(os.homedir(), '.local/bin/claude'),
    path.join(os.homedir(), '.claude/local/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ]
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // ignore
    }
  }
  return 'claude'
}

/**
 * Exécute une commande et renvoie son stdout.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: process.env })
    let stdout = ''
    let stderr = ''
    let finished = false

    const timer = options.timeoutMs
      ? setTimeout(() => {
          finished = true
          child.kill('SIGKILL')
          reject(new Error(`Timeout après ${Math.round(options.timeoutMs / 1000)}s`))
        }, options.timeoutMs)
      : undefined

    if (options.token) {
      options.token.onCancellationRequested(() => {
        finished = true
        child.kill('SIGTERM')
        reject(new Error('cancelled'))
      })
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (finished) return
      resolve({ code: code ?? 0, stdout, stderr })
    })

    if (options.input !== undefined) {
      child.stdin.on('error', () => {
        // le process peut se fermer avant d'avoir tout lu
      })
      child.stdin.end(options.input)
    } else {
      child.stdin.end()
    }
  })
}

async function git(args, cwd) {
  const result = await run('git', args, { cwd })
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} → ${result.stderr.trim() || result.code}`)
  return result.stdout
}

async function getGitApi() {
  const extension = vscode.extensions.getExtension('vscode.git')
  if (!extension) throw new Error("L'extension Git intégrée est désactivée.")
  const exports = extension.isActive ? extension.exports : await extension.activate()
  return exports.getAPI(1)
}

function resolveRepository(api, arg) {
  const rootUri = arg?.rootUri ?? arg?.repository?.rootUri ?? arg?._repository?.root
  if (rootUri) {
    const wanted = typeof rootUri === 'string' ? rootUri : rootUri.toString()
    const match = api.repositories.find((repo) => repo.rootUri.toString() === wanted)
    if (match) return match
  }

  const active = vscode.window.activeTextEditor?.document.uri
  if (active && typeof api.getRepository === 'function') {
    const match = api.getRepository(active)
    if (match) return match
  }

  if (api.repositories.length > 0) return api.repositories[0]
  throw new Error('Aucun dépôt Git trouvé dans cette fenêtre.')
}

function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n\n[... diff tronqué : ${text.length - max} caractères supplémentaires ...]`
}

/**
 * Lit les fichiers de contexte configurés (CONTRIBUTING.md…) pour les injecter dans le prompt :
 * les outils de Claude sont désactivés, il ne peut donc pas ouvrir un fichier lui-même.
 * @returns {Promise<string[]>}
 */
async function readContextFiles(cwd, settings) {
  const entries = settings.get('contextFiles', [])
  if (!Array.isArray(entries) || entries.length === 0) return []
  const max = Math.max(500, settings.get('maxContextFileChars', 12000))

  const blocks = []
  for (const entry of entries) {
    const rel = String(entry ?? '').trim()
    if (!rel) continue
    const expanded = expandHome(rel)
    const abs = path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded)
    try {
      const content = (await fs.promises.readFile(abs, 'utf8')).trim()
      if (content) blocks.push(`--- ${rel} ---\n${truncate(content, max)}`)
      else log(`contextFiles: ${rel} est vide, ignoré.`)
    } catch (error) {
      log(`contextFiles: impossible de lire ${rel} (${error.message})`)
    }
  }
  return blocks
}

async function buildPrompt(cwd, hint) {
  const settings = config()
  const contextLines = Math.max(0, settings.get('contextLines', 8))
  const excludePaths = settings.get('excludePaths', [])
  // sans `**/`, un glob comme `*.lock` ne matcherait qu'à la racine du dépôt
  const pathspec =
    excludePaths.length > 0
      ? ['--', '.', ...excludePaths.map((p) => `:(exclude,glob)${p.includes('/') ? p : `**/${p}`}`)]
      : []

  const diffArgs = ['diff', '--no-color', `-U${contextLines}`]
  let staged = true
  let stat = await git([...diffArgs.slice(0, 2), '--cached', '--stat'], cwd)
  let patch = await git([...diffArgs, '--cached', ...pathspec], cwd)

  if (!patch.trim() && !stat.trim() && settings.get('fallbackToUnstaged', true)) {
    staged = false
    stat = await git(['diff', '--no-color', '--stat'], cwd)
    patch = await git([...diffArgs, ...pathspec], cwd)
  }

  let untracked = ''
  if (!staged) {
    untracked = (await git(['ls-files', '--others', '--exclude-standard'], cwd)).trim()
  }

  if (!patch.trim() && !stat.trim() && !untracked) return undefined

  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim()
  const count = Math.max(0, settings.get('recentCommitCount', 15))
  let subjects = ''
  if (count > 0) {
    try {
      subjects = await git(['log', `-n${count}`, '--format=%s'], cwd)
    } catch {
      subjects = '' // dépôt sans commit
    }
  }

  const parts = [`Branch: ${branch}`]
  if (subjects.trim()) {
    parts.push('', 'Recent commit subjects (match this style):', subjects.trim())
  }
  parts.push('', `Diff scope: ${staged ? 'staged changes' : 'unstaged changes (nothing was staged)'}`)
  if (stat.trim()) parts.push('', 'Diff stat:', stat.trim())
  if (untracked) parts.push('', 'Untracked files (content not shown):', untracked)

  const language = settings.get('language', 'auto').trim()
  if (language && language !== 'auto') parts.push('', `Write the commit message in this language: ${language}`)

  const contextBlocks = await readContextFiles(cwd, settings)
  if (contextBlocks.length > 0) {
    parts.push('', 'Repository conventions (verbatim from project files, follow them):', ...contextBlocks)
  }

  const instructions = settings.get('instructions', '').trim()
  if (instructions) parts.push('', 'Additional instructions:', instructions)
  if (hint) {
    parts.push(
      '',
      'The user typed this draft in the commit box. Treat it only as a hint about the intent, and rewrite it to follow the conventions above — do not reuse its wording, prefix or language verbatim:',
      hint,
    )
  }

  parts.push('', 'Diff:', truncate(patch, Math.max(2000, settings.get('maxDiffChars', 60000))))

  return parts.join('\n')
}

function cleanMessage(text) {
  let out = text.trim()
  const fenced = out.match(/^```[\w-]*\s*\n([\s\S]*?)\n?```$/)
  if (fenced) out = fenced[1].trim()
  if (out.length > 1 && out.startsWith('"') && out.endsWith('"')) out = out.slice(1, -1).trim()
  return out
}

async function generate(arg) {
  let repository
  try {
    repository = resolveRepository(await getGitApi(), arg)
  } catch (error) {
    vscode.window.showErrorMessage(`Claude: ${error.message}`)
    return
  }

  const cwd = repository.rootUri.fsPath
  const hint = repository.inputBox.value.trim()
  const settings = config()
  const claudePath = resolveClaudePath()

  await vscode.window.withProgress(
    { location: { viewId: 'workbench.scm' }, title: 'Claude rédige le message…', cancellable: true },
    async (_progress, token) => {
      const status = vscode.window.setStatusBarMessage('$(sparkle) Claude rédige le message de commit…')
      try {
        const prompt = await buildPrompt(cwd, hint)
        if (!prompt) {
          vscode.window.showWarningMessage('Claude: aucun changement à décrire.')
          return
        }

        const args = [
          '--print',
          '--model',
          settings.get('model', 'sonnet'),
          '--system-prompt',
          SYSTEM_PROMPT,
          '--strict-mcp-config',
          '--disable-slash-commands',
          '--no-session-persistence',
          '--disallowed-tools',
          'Bash Read Edit Write Glob Grep Task WebFetch WebSearch TodoWrite NotebookEdit',
          ...settings.get('extraArgs', []),
        ]

        log(`${claudePath} ${args.join(' ')} (cwd=${cwd}, prompt=${prompt.length} chars)`)

        const result = await run(claudePath, args, {
          cwd,
          input: prompt,
          token,
          timeoutMs: Math.max(10, settings.get('timeoutSeconds', 120)) * 1000,
        })

        if (result.code !== 0) throw new Error(result.stderr.trim() || `claude a quitté avec le code ${result.code}`)

        const message = cleanMessage(result.stdout)
        if (!message) throw new Error('Claude a renvoyé une réponse vide.')

        repository.inputBox.value = message
        log(`message: ${message.split('\n')[0]}`)
      } catch (error) {
        if (error.message === 'cancelled') return
        const detail =
          error.code === 'ENOENT'
            ? `exécutable introuvable (${claudePath}). Renseignez "claudeCommitMessage.claudePath".`
            : error.message
        log(`ERREUR: ${detail}`)
        const openLogs = 'Voir les logs'
        const choice = await vscode.window.showErrorMessage(`Claude: ${detail}`, openLogs)
        if (choice === openLogs) channel?.show(true)
      } finally {
        status.dispose()
      }
    },
  )
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('claudeCommitMessage.generate', generate))
}

function deactivate() {}

module.exports = { activate, deactivate }
