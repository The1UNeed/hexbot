// Screen the command the bot supplies, never its output. This is a prompt
// policy, not a shell interpreter: it cannot see inside programs or scripts.
import {homedir} from 'node:os';
import {posix} from 'node:path';

type Finding = {block: boolean, reason: string};
const stop = (reason: string): Finding => ({block:true, reason});
const flag = (reason: string): Finding => ({block:false, reason});
const unreadable = stop('Hexbot could not safely check the whole command.');
const disk = /^\/dev\/(?:[shv]d[a-z]|xvd[a-z]|nvme\d|mmcblk\d|r?disk\d)/i;
const diskutilErase = /^(?:quiet\s+)?(?:erase(?:disk|volume|optical)|partitiondisk|mergepartitions|zerodisk|randomdisk|secureerase|resetfusion|reformat|ap(?:fs)?\s+(?:create(?:container)?|delete(?:container|volume(?:group)?|snapshot)|erasevolume)|(?:cs|corestorage|ar|appleraid)\s+(?:create|delete))(?:\s|$)/i;
const system = /^\/(?:home|root|etc|usr|var|bin|sbin|boot|lib|private|users|system|library)?$/i;
const config = /(?:^\/(?:private\/)?etc\/|(?:^|\/)(?:\.ssh|\.env|\.gitconfig|\.git\/config|\.bashrc|\.profile|\.zshrc|\.zprofile|\.zshenv|agents\.md|soul\.md|claude\.md|\.cursorrules)(?:$|[/.]))/i;
const shell = /^(?:(?:ba|da|z|k|a|fi|c|tc)?sh|pwsh|powershell|cmd)$/;
const interpreter = /^(?:python[\d.]*|node(?:js)?|deno|bun|perl|ruby|php|lua|osascript)$/;
const wrapper = /^(?:sudo|env|exec|command|nohup|setsid|time|nice|busybox|doas|timeout)$/;
const verb = (s: string) => posix.basename(s.replaceAll('\\', '/')).toLowerCase().replace(/\.exe$/, '');

function criticalTarget(word: string, cwd: string) {
  const path = word.replaceAll('\\', '/').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
  if (/^[a-z]:\/*\**$/i.test(path)) return true;
  const target = posix.resolve(cwd, path.replace(/\/\*+\/*$/, '/'));
  return system.test(target) || target === homedir();
}

// A here-document starts after the entire command line. Its delimiter
// controls tab stripping and whether the producing shell expands its body.
type HereDoc = {delimiter: string, strip: boolean, expand: boolean, shellInput: boolean, length: number};
function hereDoc(source: string, at: number): HereDoc | undefined {
  if (source[at-1] === '<' || source[at+1] !== '<') return;
  const match = /^<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|(\\?)([\w.-]+))(?=[\s;|&<>)]|$)/.exec(source.slice(at));
  if (match) return {delimiter: match[3] ?? match[5], strip: !!match[1], expand: !match[2] && !match[4], shellInput: false, length: match[0].length};
}

function documentEnd(source: string, newline: number, doc: HereDoc) {
  for (let start = newline + 1; start <= source.length;) {
    const next = source.indexOf('\n', start);
    const end = next < 0 ? source.length : next;
    const line = source.slice(start, end);
    if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delimiter)
      return {body: source.slice(newline + 1, start), end};
    start = end + 1;
  }
}

// Keep quoted data (e.g. git commit messages) separate from commands. Inspect
// literal nested shells, substitutions and every pipeline stage before deciding.
export function commandPolicy(command: string, cwd: string, depth = 0): Finding | undefined {
  if (typeof command !== 'string' || command.length > 128_000 || depth > 8 || command.includes('\0')) return unreadable;
  let risk: Finding | undefined;
  const note = (reason: string) => { risk ??= flag(reason); };
  const nested = (payload: string) => {
    const result = commandPolicy(payload, cwd, depth + 1);
    if (result?.block) return result;
    if (result) risk ??= result;
  };
  const substitution = (source: string, at: number) => {
    const parens = source[at] === '$';
    const start = at + (parens ? 2 : 1);
    const end = parens ? closingParen(source, start) : source.indexOf('`', start);
    return {end, block: end < 0 ? unreadable : nested(source.slice(start, end))};
  };
  const words: string[] = [];
  // Mark only documents upstream of a shell. A group can pipe its combined
  // output to a later stage even when its inner commands end with semicolons.
  const documents: HereDoc[] = [];
  const groups: {first: number, end: number}[] = [];
  let firstInput = 0;
  const openGroup = () => {
    groups.push({first: firstInput, end: documents.length});
    firstInput = documents.length;
  };
  const closeGroup = () => { firstInput = groups.pop()?.first ?? firstInput; };
  let piped = false, downloaded = false, executable = false;
  function inspect(args: string[], nesting = 0): Finding | undefined {
    if (nesting > 8) return unreadable;
    let i = 0;
    while (i < args.length) {
      if (/^(?:[a-zA-Z_]\w*=|(?:if|then|else|elif|while|until|do|!|\{)$)/.test(args[i])) { i++; continue; }
      const name = verb(args[i]);
      if (!wrapper.test(name)) break;
      if (name === 'sudo' || name === 'doas') note('This command asks for elevated permissions.');
      i++;
      while (args[i]?.startsWith('-')) {
        const option = args[i++];
        if (option === '--') break;
        if (/^(?:-u|-g|-h|-p|-C|--user|--group|--chdir)$/.test(option) || name === 'nice' && option === '-n') i++;
      }
      if (name === 'timeout') i++;
    }
    if (i >= args.length) return;
    const name = verb(args[i]);
    const tail = args.slice(i + 1);
    const text = tail.join(' ');
    const recursive = tail.some(a => /^-[a-z]*r|^--recur|^\/s$|^-recurse/i.test(a));
    if (/^(?:rm|rd|rmdir|remove-item)$/.test(name) && recursive) {
      if (tail.some(a => !a.startsWith('-') && criticalTarget(a, cwd))) return stop('Recursive deletion of a system or home folder is blocked.');
      note('This command deletes a folder and its contents.');
    }
    if (/^(?:shutdown|poweroff|halt|reboot|stop-computer|restart-computer)$/.test(name)
        || (/^(?:init|telinit)$/.test(name) && /^[06]$/.test(tail[0]))
        || (name === 'systemctl' && tail.some(a => /^(?:reboot|poweroff|halt|kexec)$/.test(a))))
      return stop('Turning off or restarting the computer is blocked.');
    if (/^(?:mkfs(?:\..*)?|format-volume|clear-disk)$/.test(name) || (name === 'format' && /^[a-z]:/i.test(text))
        || (name === 'diskutil' && diskutilErase.test(text))
        || (name === 'dd' && tail.some(a => a.startsWith('of=') && disk.test(a.slice(3))))
        || (/^(?:tee|cp|mv|install)$/.test(name) && tail.some(a => disk.test(a))))
      return stop('Formatting or overwriting a disk is blocked.');
    if (name === 'kill' && (tail.at(-1) === '-1' || tail.slice(1).includes('-1'))) return stop('Stopping all processes is blocked.');
    if ((downloaded || executable) && (args[i].startsWith('./') || shell.test(name) || interpreter.test(name)))
      note('This runs a program just downloaded or made executable.');
    if (name === 'chmod' && tail.includes('+x')) executable = true;
    if (shell.test(name) || name === 'eval') {
      const option = tail.findIndex(a => /^-[a-z]*c|^--?command$|^\/c$/i.test(a));
      const payload = name === 'eval' ? text : tail[option + 1];
      // A single literal output or status builtin passed to -c doesn't read
      // stdin. Keep checking inherited input when the payload can run a shell.
      const literal = /^-[elux]*c$/.test(tail[0]) && /^[ \t]*(?:true|false|:|pwd|echo|printf)(?:[ \t]+[\w .%/-]*)?[ \t]*$/.test(payload ?? '');
      if (!literal) {
        for (const group of groups)
          while (group.first < group.end) documents[group.first++].shellInput = true;
        while (firstInput < documents.length) documents[firstInput++].shellInput = true;
      }
      if (name === 'eval' || option >= 0) {
        const block = nested(payload ?? '');
        if (block) return block;
        note('This runs another shell command.');
      }
      if (piped || !tail.length || tail.includes('-s') || tail.includes('-')) note('This runs shell code from input.');
    }
    if (interpreter.test(name) && (!tail.length || tail.some(a => /^-[a-z]*[ce]|^--eval|^-$|^\/(?:dev\/fd|dev\/stdin)/i.test(a))))
      note('This runs inline code.');
    if (name === 'find' || name === 'xargs') {
      if (tail.includes('-delete')) note('This can remove many files.');
      const index = name === 'find' ? tail.findIndex(a => /^-exec(dir)?$/.test(a)) : tail.findIndex(a => !a.startsWith('-'));
      if (index >= 0) {
        const action = tail.slice(name === 'find' ? index + 1 : index);
        if (verb(action[0] ?? '') === 'rm') note('This can remove many files.');
        const block = inspect(action, nesting + 1);
        if (block) return block;
      }
    }
    if (/^(?:curl|wget)$/.test(name)) {
      downloaded = true;
      if (/\b(?:169\.254\.169\.254|metadata\.google\.internal)\b/i.test(text)) note('This requests cloud instance metadata.');
      if (tail.some(a => config.test(a.replace(/^.*@/, '')))) note('This request uses a sensitive file.');
    }
    if (/^(?:nc|ncat|netcat)$/.test(name) && tail.some(a => /^-(?:e|c|-exec|-sh-exec)/.test(a))
        || name === 'socat' && /\b(?:exec|system):/i.test(text)) note('This connects a program to a network socket.');
    if (name === 'rm' && tail.some(a => a.startsWith('/') || a.includes('*'))) note('This removes files by absolute path or wildcard.');
    if (name === 'chmod' && /(?:^|\s)(?:[0-7]{2,3}[2367]|[oa]\+[rwx]*w)/.test(text) || name === 'chown' && recursive && /\broot\b/.test(text))
      note('This changes access to files.');
    if (name === 'dd' || name === 'systemctl' && /\b(?:stop|restart|disable|mask)\b/.test(text)
        || /^(?:kill|pkill|killall)$/.test(name) && /-9|kill|hexbot/i.test(text)
        || /^(?:docker(?:-compose)?|podman)$/.test(name) && /\b(?:stop|restart|kill|down|rm|remove|prune|reset)\b|--host|--context/.test(text))
      note('This can overwrite data or interrupt a running service.');
    if (name === 'git' && (tail.includes('reset') && tail.includes('--hard')
        || tail.includes('clean') && tail.some(a => /^-\w*f|^--force$/.test(a))
        || tail.includes('push') && tail.some(a => /^(?:--force|-f$|--delete|\+|(?:.*:)?(?:main|master)$)/.test(a))
        || tail.includes('branch') && (tail.includes('-D') || tail.includes('--delete') && tail.includes('--force'))))
      note('This Git command can discard work or change a shared branch.');
    if (/^(?:npm|pnpm|yarn|pip3?|brew)$/.test(name) && tail.some(a => /^(?:uninstall|remove|rm|unlink)$/.test(a)))
      note('This can remove installed software.');
    if (/^(?:cp|mv|install|ln)$/.test(name) && config.test(tail.at(-1) ?? '')
        || /^(?:tee|sed|truncate|touch|mkdir)$/.test(name) && tail.some(a => config.test(a)))
      note('This can change a configuration file.');
    if (/\b(?:drop\s+(?:table|database)|truncate\s+table|delete\s+from\b(?![^;]*\bwhere\b))/i.test(text))
      note('This query can delete a whole table or database.');
    if (/[$`]/.test(name)) note('The program to run is chosen at execution time.');
  }

  let word = '', quote = '', redirect = '';
  const flush = () => {
    if (!word) return;
    const value = word;
    word = '';
    if (!redirect) {
      if (!words.length && value === '{') openGroup();
      if (!words.length && value === '}') closeGroup();
      words.push(value);
      return;
    }
    const output = redirect === '>';
    redirect = '';
    if (!output) return;
    if (disk.test(value)) return stop('Writing to a disk device is blocked.');
    if (config.test(value)) note('This can change a configuration file.');
  };
  const source = command.replace(/\\\r?\n/g, '');
  const lastNewline = source.lastIndexOf('\n');
  for (let i = 0; i <= source.length; i++) {
    const c = source[i];
    if (i === source.length && quote) return unreadable;
    if (c === '\\' && quote !== "'") {
      if (++i === source.length) return unreadable;
      word += source[i];
    } else if (quote && c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (quote !== "'" && (c === '`' || c === '$' && source[i+1] === '(')) {
      const {end, block} = substitution(source, i);
      if (block) return block;
      word += '$()';
      i = end;
    } else if (quote) word += c;
    else if (c === ':' && source.startsWith(':()', i) && /^:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(source.slice(i)))
      return stop('A command that spawns processes without a limit is blocked.');
    else if (c === '#' && !word) {
      const end = source.indexOf('\n', i);
      i = (end < 0 ? source.length : end) - 1;
    } else if (i === source.length || /[\s;|&()<>]/.test(c)) {
      // A file descriptor before a redirect isn't the program name.
      if ((c === '>' || c === '<') && /^\d+$/.test(word)) word = '';
      const block = flush();
      if (block) return block;
      if (c === '<' && i < lastNewline) {
        const doc = hereDoc(source, i);
        if (doc) {
          documents.push(doc);
          i += doc.length - 1;
          continue;
        }
      }
      if (c === '&' && source[i+1] === '>') continue;
      if (c === '>' || c === '<') {
        if (source[i+1] === '&') i++;
        redirect = c;
      }
      if (i === source.length || /[;|&()\n]/.test(c)) {
        const decision = inspect(words.splice(0));
        if (decision) return decision;
        if (c === '\n' && documents.length) {
          for (const doc of documents.splice(0)) {
            const part = documentEnd(source, i, doc);
            // A bare << with no matching line can be an arithmetic shift.
            // Keep scanning the following lines as commands.
            if (!part && doc.expand) continue;
            if (!part) return unreadable;
            const {body} = part;
            // Quotes in data are literal. Only command substitutions run in
            // an expanding document, unless the body itself feeds a shell.
            if (doc.expand) for (let j = 0; j < body.length; j++) {
              if (body[j] === '\\') { j++; continue; }
              if (body[j] === '`' || body.startsWith('$(', j)) {
                const {end, block} = substitution(body, j);
                if (block) return block;
                j = end;
              }
            }
            if (doc.shellInput) {
              const block = nested(body);
              if (block) return block;
            }
            i = part.end;
          }
          for (const group of groups) group.first = group.end = 0;
        }
        piped = c === '|' && source[i+1] !== '|';
        if (c === '|' && (source[i+1] === '|' || source[i+1] === '&')) i++;
        if (c === '(') openGroup();
        else if (c === ')') closeGroup();
        else if (!piped) firstInput = documents.length;
        if (groups.length > 64) return unreadable;
        redirect = '';
      }
    } else word += c;
  }
  return documents.length ? unreadable : risk;
}

function closingParen(source: string, start: number) {
  let quote = '', depth = 1;
  const documents: HereDoc[] = [];
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote === c) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (!quote && c === '<' && source[start] !== '(') {
      const doc = hereDoc(source, i);
      if (doc) { documents.push(doc); i += doc.length - 1; }
    } else if (!quote && c === '\n' && documents.length) {
      for (const doc of documents.splice(0)) {
        const part = documentEnd(source, i, doc);
        if (!part && doc.expand) continue;
        if (!part) return -1;
        i = part.end;
      }
    } else if (!quote && c === '(') depth++;
    else if (!quote && c === ')' && --depth === 0) return i;
  }
  return -1;
}
