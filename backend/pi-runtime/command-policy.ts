// Screen the command the bot supplies, never its output. This is a prompt
// policy, not a shell interpreter: it cannot see inside programs or scripts.
import {homedir} from 'node:os';
import {posix, win32} from 'node:path';
import credentialPolicy from './credential-policy.json' with {type: 'json'};

// `inline` marks code the sandbox already contains; any other finding wins over it.
type Finding = {block: boolean, reason: string, inline?: boolean};
const stop = (reason: string): Finding => ({block:true, reason});
const flag = (reason: string): Finding => ({block:false, reason});
export const unreadable = stop('Hexbot could not safely check the whole command. Rewrite it with simpler quoting.');
const disk = /^\/dev\/(?:(?:[shv]d|xvd)[a-z]+\d*|nvme\d+(?:n\d+)?(?:p\d+)?|mmcblk\d+(?:p\d+|boot\d+|rpmb)?|r?disk\d+(?:s\d+)*)$/i;
const diskutilErase = /^(?:quiet\s+)?(?:erase(?:disk|volume|optical)|partitiondisk|mergepartitions|zerodisk|randomdisk|secureerase|resetfusion|reformat|ap(?:fs)?\s+(?:create(?:container)?|delete(?:container|volume(?:group)?|snapshot)|erasevolume)|(?:cs|corestorage|ar|appleraid)\s+(?:create|delete))(?:\s|$)/i;
const system = /^\/(?:home|root|etc|usr|var|bin|sbin|boot|lib|private|users|system|library)?$/i;
const config = /(?:^\/(?:private\/)?etc\/|(?:^|\/)(?:\.ssh|\.env|\.git|\.gitconfig|\.bashrc|\.profile|\.zshrc|\.zprofile|\.zshenv|agents\.md|soul\.md|claude\.md|\.cursorrules)(?:$|[/.]))/i;
const startup = credentialPolicy.write.ask.map(path => '/' + path.replace(/^\//, '').toLowerCase() + '/');
function configTarget(path: string) {
  const target = '/' + path.toLowerCase() + '/';
  return config.test(path) || startup.some(entry => target.includes(entry));
}
const shell = /^(?:(?:ba|da|z|k|a|fi|c|tc)?sh|pwsh|powershell|cmd)$/;
const interpreter = /^(?:python[\d.]*|node(?:js)?|deno|bun|perl|ruby|php|lua|osascript)$/;
const wrapper = /^(?:sudo|env|exec|command|nohup|setsid|time|nice|busybox|doas|timeout)$/;
const verb = (s: string) => posix.basename(s.replaceAll('\\', '/')).toLowerCase().replace(/\.exe$/, '');

function criticalTarget(word: string, cwd: string) {
  const path = word.replaceAll('\\', '/').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
  if (/^[a-z]:\/*\**$/i.test(path)) return true;
  const root = path.replace(/(^|\/)\*+\/*$/, '$1');
  const target = posix.resolve(cwd, root);
  return system.test(target) || target === homedir()
    || process.platform === 'win32' && win32.resolve(cwd, root).toLowerCase() === homedir().toLowerCase();
}

// Options following a script or module belong to the program it runs.
function inlineOption(name: string, args: string[]) {
  const powershell = name === 'pwsh' || name === 'powershell';
  const unixShell = shell.test(name) && !powershell && name !== 'cmd';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--' || arg === '-m' && name.startsWith('python')) break;
    if (powershell) {
      // PowerShell accepts prefixes of Command and EncodedCommand, plus
      // separate aliases. File ends option parsing for the host.
      const key = /^(?:--?|\/)([a-z]+)$/i.exec(arg)?.[1]?.toLowerCase();
      if (!key || 'file'.startsWith(key)) break;
      if ('command'.startsWith(key) || 'encodedcommand'.startsWith(key)
          || ['ec', 'cwa', 'commandwithargs'].includes(key)) return i;
      // -i and -in can mean Interactive. Only consume an actual input format.
      if ((key === 'i' || key === 'in') && !/^(?:text|xml)$/i.test(args[i+1] ?? '')) continue;
      if (['ep', 'if', 'of', 'wd'].includes(key) ||
          ['executionpolicy', 'inputformat', 'outputformat', 'workingdirectory', 'windowstyle'].some(option => option.startsWith(key))) i++;
      continue;
    }
    if (name === 'cmd' && /^\/c$/i.test(arg)
        || name === 'fish' && (arg === '-C' || arg === '--init-command')
        || unixShell && /^(?:-[a-zA-Z]*c[a-zA-Z]*|--command)$/.test(arg)
        || interpreter.test(name) && /^-[a-z]*[ce]|^--eval/i.test(arg)) return i;
    if (unixShell && /^(?:[-+][a-z]*o|--rcfile|--init-file)$/i.test(arg)
        || name.startsWith('python') && /^(?:-W|-X)$/.test(arg)
        || name.startsWith('node') && /^(?:-r|--require|--import|--input-type)$/.test(arg)
        || (name === 'ruby' || name === 'perl') && /^(?:-I|-r)$/.test(arg)) { i++; continue; }
    if (unixShell && arg.startsWith('+') || name === 'cmd' && arg.startsWith('/')) continue;
    if (arg === '-' || !arg.startsWith('-')) break;
  }
  return -1;
}

function xargsProgram(args: string[]) {
  let i = 0;
  while (args[i]?.startsWith('-')) {
    const opt = args[i++]!;
    if (opt === '--') break;
    if (/^-(?:[0rtpx]*[IJLnPsdaERS]|-(?:max-args|max-procs|max-chars|delimiter|arg-file|process-slot-var))$/.test(opt)) i++;
  }
  return i;
}

// An upload named on the command line. Typed data and `@-` (standard input) are
// ordinary API calls; a program can still send a file it opens itself.
function sendsFile(name: string, args: string[]) {
  if (name === 'wget') return args.some(a => /^--(?:post|body)-file(?:=|$)/.test(a));
  if (name === 'scp' || name === 'rsync') {
    // The source comes first, so a remote place after it is where files go.
    const valued = name === 'scp' ? /^-[346ABCOpqRrsTv]*[iPoFcJlSDX]$/ : /^(?:-[^-efBTM]*[efBTM]|--(?:rsh|port|timeout|bwlimit|exclude|include|filter|exclude-from|include-from|files-from))$/;
    const end = args.includes('--') ? args.indexOf('--') : args.length;
    return args.filter((a, i) => i > end || !a.startsWith('-') && !valued.test(args[i-1] ?? '')).slice(1)
      .some(a => /^(?:[\w.-]+@)?(?:[\w.-]+|\[[^\]]+\]):|^(?:scp|rsync):\/\//.test(a));
  }
  return name === 'curl' && args.some((arg, i) => {
    const [, flag, inline] = /^(-[a-zA-Z0-6#]*?[TdFH]|--(?:upload-file|form|header|proxy-header|json|url-query|data(?:-ascii|-binary|-urlencode)?)(?==|$))=?(.*)$/s.exec(arg) ?? [];
    // In a cluster such as -sST, only options without a value come first.
    if (!flag || !flag.startsWith('--') && /[^-0-6aBfgGiIjJklLMnNOpqRsSvVZ#]/.test(flag.slice(0, -1))) return false;
    const value = inline || (args[i+1] ?? '');
    if (/(?:T|^--upload-file)$/.test(flag)) return !/^[-.]$/.test(value);
    return /(?:F|^--form)$/.test(flag) ? /=[@<](?!-(?:;|$))/.test(value) : /^[^=@]*@(?!-$)/.test(value) && (value.startsWith('@') || /^--(?:data-urlencode|url-query)$/.test(flag));
  });
}

// A here-document starts after the entire command line. Its delimiter
// controls tab stripping and whether the producing shell expands its body.
type HereDoc = {delimiter: string, strip: boolean, expand: boolean, shellInput: boolean, length: number};
function hereDoc(source: string, at: number): HereDoc | undefined {
  if (source[at-1] === '<' || source[at+1] !== '<') return;
  const match = /^<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|(\\?)([\w.-]+))(?=[\s;|&<>)]|$)/.exec(source.slice(at));
  if (match) return {delimiter: match[3] ?? match[5]!, strip: !!match[1], expand: !match[2] && !match[4], shellInput: false, length: match[0].length};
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
export function commandPolicy(command: string, cwd: string, depth = 0, paths?: Set<string>): Finding | undefined {
  if (typeof command !== 'string' || command.length > 128_000 || depth > 8 || command.includes('\0')) return unreadable;
  let risk: Finding | undefined;
  const keep = (found: Finding) => { if (!risk || risk.inline) risk = found; };
  const note = (reason: string) => keep(flag(reason));
  const nested = (payload: string) => {
    const result = commandPolicy(payload, cwd, depth + 1, paths);
    if (result?.block) return result;
    if (result) keep(result);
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
      const token = args[i]!;
      if (/^(?:[a-zA-Z_]\w*=|(?:if|then|else|elif|while|until|do|!|\{)$)/.test(token)) { i++; continue; }
      const name = verb(token);
      if (!wrapper.test(name)) break;
      if (name === 'sudo' || name === 'doas') note('This command asks for elevated permissions.');
      i++;
      while (args[i]?.startsWith('-')) {
        const option = args[i++]!;
        if (option === '--') break;
        if (/^(?:-u|-g|-h|-p|-C|--user|--group|--chdir)$/.test(option) || name === 'nice' && option === '-n'
            || name === 'timeout' && /^(?:-s|-k|--signal|--kill-after)$/.test(option)) i++;
      }
      if (name === 'timeout') i++;
    }
    const program = args[i];
    if (program === undefined) return;
    const name = verb(program);
    const tail = args.slice(i + 1);
    const text = tail.join(' ');
    const recursive = tail.some(a => /^-[a-z]*r|^--recur|^\/s$|^-recurse/i.test(a));
    if (/^(?:rm|rd|rmdir|remove-item)$/.test(name) && recursive) {
      if (tail.some(a => !a.startsWith('-') && criticalTarget(a, cwd))) return stop('Recursive deletion of a system or home folder is blocked.');
      note('This command deletes a folder and its contents.');
    }
    if (/^(?:shutdown|poweroff|halt|reboot|stop-computer|restart-computer)$/.test(name)
        || (/^(?:init|telinit)$/.test(name) && /^[06]$/.test(tail[0] ?? ''))
        || (name === 'systemctl' && tail.some(a => /^(?:reboot|poweroff|halt|kexec)$/.test(a))))
      return stop('Turning off or restarting the computer is blocked.');
    if (/^(?:mkfs(?:\..*)?|format-volume|clear-disk)$/.test(name) || (name === 'format' && /^[a-z]:/i.test(text))
        || (name === 'diskutil' && diskutilErase.test(text))
        || (name === 'dd' && tail.some(a => a.startsWith('of=') && disk.test(a.slice(3))))
        || (name === 'tee' && tail.some(a => disk.test(a)))
        || (/^(?:cp|mv|install)$/.test(name) && disk.test(tail.findLast(a => !a.startsWith('-')) ?? '')))
      return stop('Formatting or overwriting a disk is blocked.');
    if (name === 'kill' && (tail.at(-1) === '-1' || tail.slice(1).includes('-1'))) return stop('Stopping all processes is blocked.');
    const jsonPipe = piped && name.startsWith('python') && tail[0] === '-m' && tail[1] === 'json.tool';
    if ((downloaded || executable) && (program.startsWith('./') || shell.test(name) || interpreter.test(name) && !jsonPipe))
      note('This runs a program just downloaded or made executable.');
    if (name === 'chmod' && tail.includes('+x')) executable = true;
    if (shell.test(name) || name === 'eval') {
      const option = inlineOption(name, tail);
      const payload = name === 'eval' ? text : tail[option + 1];
      // A single literal output or status builtin passed to -c doesn't read
      // stdin. Keep checking inherited input when the payload can run a shell.
      const literal = /^-[elux]*c$/.test(tail[0] ?? '') && /^[ \t]*(?:true|false|:|pwd|echo|printf)(?:[ \t]+[\w .%/-]*)?[ \t]*$/.test(payload ?? '');
      if (!literal) {
        for (const group of groups)
          while (group.first < group.end) documents[group.first++]!.shellInput = true;
        while (firstInput < documents.length) documents[firstInput++]!.shellInput = true;
      }
      if (name === 'eval' || option >= 0) {
        const block = nested(payload ?? '');
        if (block) return block;
        note('This runs another shell command.');
      }
      if (piped || !tail.length || tail.includes('-s') || tail.includes('-')) note('This runs shell code from input.');
    }
    if (interpreter.test(name) && (!tail.length || inlineOption(name, tail) >= 0 || tail.some(a => /^-$|^\/(?:dev\/fd|dev\/stdin)/i.test(a))))
      keep({...flag('This runs inline code.'), inline: true});
    if (name === 'find' || name === 'xargs') {
      if (tail.includes('-delete')) note('This can remove many files.');
      const index = name === 'find' ? tail.findIndex(a => /^-exec(dir)?$/.test(a)) + 1 : xargsProgram(tail);
      if ((name === 'xargs' || index > 0) && index < tail.length) {
        const action = tail.slice(index);
        const target = verb(action[0]!);
        if (target === 'rm') note('This can remove many files.');
        // With PIDs supplied by xargs, -1 selects SIGHUP.
        if (name === 'xargs' && target === 'kill' && action.length === 2 && action[1] === '-1') return;
        const block = inspect(action, nesting + 1);
        if (block) return block;
      }
    }
    if (/^(?:curl|wget)$/.test(name)) {
      downloaded = true;
      if (/\b(?:169\.254\.169\.254|metadata\.google\.internal)\b/i.test(text)) note('This requests cloud instance metadata.');
      if (tail.some(a => config.test(a.replace(/^.*@/, '')))) note('This request uses a sensitive file.');
    }
    if (sendsFile(name, tail)) note('This sends a file to another computer.');
    if (/^(?:nc|ncat|netcat)$/.test(name) && tail.some(a => /^-(?:e|c|-exec|-sh-exec)/.test(a))
        || name === 'socat' && /\b(?:exec|system):/i.test(text)) note('This connects a program to a network socket.');
    if (name === 'rm' && tail.some(a => /^(?:\/|~|\$HOME|\$\{HOME\})/.test(a) || a.includes('*'))) note('This removes files by absolute path or wildcard.');
    if (name === 'chmod' && /(?:^|\s)(?:[0-7]{2,3}[2367]|[oa]\+[rwx]*w)/.test(text) || name === 'chown' && recursive && /\broot\b/.test(text))
      note('This changes access to files.');
    if (name === 'dd' || name === 'systemctl' && /\b(?:stop|restart|disable|mask)\b/.test(text)
        || /^(?:kill|pkill|killall)$/.test(name) && /-9|kill|hexbot/i.test(text)
        || /^(?:docker(?:-compose)?|podman)$/.test(name) && tail.some(a => /^(?:(?:stop|restart|kill|down|rm|remove|prune|reset)$|--(?:host|context)(?:=|$))/.test(a)))
      note('This can overwrite data or interrupt a running service.');
    if (name === 'git' && (tail.includes('reset') && tail.includes('--hard')
        || tail.includes('clean') && tail.some(a => /^-\w*f|^--force$/.test(a))
        || tail.includes('push') && tail.some(a => /^(?:--force|-f$|--delete|\+|(?:.*:)?(?:main|master)$)/.test(a))
        || tail.includes('branch') && (tail.includes('-D') || tail.includes('--delete') && tail.includes('--force'))))
      note('This Git command can discard work or change a shared branch.');
    if (/^(?:npm|pnpm|yarn|pip3?|brew)$/.test(name) && tail.some(a => /^(?:uninstall|remove|rm|unlink)$/.test(a)))
      note('This can remove installed software.');
    if (/^(?:cp|mv|install|ln)$/.test(name) && configTarget(tail.at(-1) ?? '')
        || (/^(?:tee|truncate|touch|mkdir)$/.test(name) || name === 'sed' && tail.some(a => /^-[a-zA-Z]*i|^--in-place/.test(a))) && tail.some(configTarget))
      note('This can change a configuration file.');
    if (/\b(?:drop\s+(?:table|database)|truncate\s+table|delete\s+from\b(?![^;]*\bwhere\b))/i.test(text))
      note('This query can delete a whole table or database.');
    if (/[$`]/.test(name)) note('The program to run is chosen at execution time.');
  }

  let word = '', quote = '', redirect = '', quoted = false;
  const flush = () => {
    if (!word && !quoted) return;
    const value = word;
    word = '';
    quoted = false;
    // The sandbox can open literal paths outside the workspace, including quoted
    // words and redirect targets. Never evaluate shell text to find a path.
    if (paths && (value.includes('/') || value === '..')) paths.add(value);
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
    if (configTarget(value)) note('This can change a configuration file.');
  };
  const source = command.replace(/\\\r?\n/g, '');
  const lastNewline = source.lastIndexOf('\n');
  for (let i = 0; i <= source.length; i++) {
    const c = source.charAt(i);
    if (i === source.length && quote) return unreadable;
    if (c === '\\' && quote !== "'") {
      if (++i === source.length) return unreadable;
      word += quote === "$'" && source[i] === 'n' ? '\n' : source[i];
    } else if (quote && c === quote.at(-1)) quote = '';
    else if (!quote && source.startsWith("$'", i)) { quote = "$'"; quoted = true; i++; }
    else if (!quote && (c === '"' || c === "'")) { quote = c; quoted = true; }
    else if ((!quote || quote === '"') && (c === '`' || c === '$' && source[i+1] === '(')) {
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
    else if (quote && quote.at(-1) === c) quote = '';
    else if (!quote && source.startsWith("$'", i)) { quote = "$'"; i++; }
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
