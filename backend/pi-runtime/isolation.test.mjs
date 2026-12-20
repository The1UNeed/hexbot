import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn, execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, linkSync, symlinkSync, chmodSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import {isolatedCommand, probeIsolation, sandboxProfile, bwrapArguments} from './isolation.ts';

// Scans read the user's own Git configuration. These tests use none, so the
// developer's ~/.gitconfig and system config cannot change their results.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
// A repository as `git init` makes it (HEAD, objects, refs, config), with
// settings added to its config.
const gitInit = (dir, settings = []) => {
  execFileSync('/usr/bin/git', ['init', '-q', dir]);
  for (const [key, value] of settings) execFileSync('/usr/bin/git', ['-C', dir, 'config', '--add', key, value]);
};
const gitConfig = (dir, key, value) => execFileSync('/usr/bin/git', ['-C', dir, 'config', key, value]);

// The Linux tests run the real bubblewrap when it passes the daemon's probe.
// CI installs it; Ubuntu 24.04 needs the AppArmor profile from the install docs.
const bubblewrap = process.platform === 'linux' && !!probeIsolation();
const needsBubblewrap = {skip: !bubblewrap && 'needs a working bubblewrap on Linux'};

test('Linux interactive commands keep credential masks and can write and use the network', t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-local-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), secret = join(work, '.env');
  mkdirSync(home); mkdirSync(work); writeFileSync(secret, 'private');
  const local = bwrapArguments(home, [], 'local', [work]);
  assert(!local.includes('--unshare-net'));
  assert(local.includes('--new-session'));
  assert.deepEqual(local.slice(local.indexOf('--ro-bind'), local.indexOf('--ro-bind')+3), ['--ro-bind', '/', '/']);
  assert.equal(local[local.indexOf('--bind')+1], work);
  assert(local.includes(secret));
  assert(bwrapArguments(home, [], [work]).includes('--unshare-net'));
  if (bubblewrap) {
    const command = isolatedCommand('echo ok > ../note && test ! -s .env', home, [], 'local', [work]);
    execFileSync('/bin/bash', ['-c', command], {cwd:work});
    assert.equal(readFileSync(join(base, 'note'), 'utf8'), 'ok\n');
  }
});

test('Linux interactive commands protect sibling repositories and absent login files', needsBubblewrap, t => {
  const user = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-linux-user-')));
  t.after(() => rmSync(user, {recursive:true, force:true}));
  const home = join(user, 'daemon'), work = join(user, 'projects/work'), other = join(user, 'projects/other');
  for (const dir of [home, work, join(user, '.config')]) mkdirSync(dir, {recursive:true});
  // Husky creates the configured subfolder after dependencies are installed.
  gitInit(other, [['core.hooksPath', '.husky/_']]);
  mkdirSync(join(other, '.husky'));
  mkdirSync(join(other, 'build'));
  writeFileSync(join(work, 'message'), 'fixture');
  // An unnamed destination inside a script must get the same protection.
  writeFileSync(join(work, 'script'), 'cp message ../other/.git/hooks/hidden');
  const previous = process.env.HOME;
  process.env.HOME = user;
  t.after(() => { process.env.HOME = previous; });
  const run = (command, fullAccess = false) =>
    execFileSync('/bin/bash', ['-c', isolatedCommand(command, home, [], fullAccess ? undefined : 'local', [work])], {cwd:work, stdio:'pipe'});
  run('cp message ../note && cd ../other && cp ../note build/report');
  assert.equal(readFileSync(join(other, 'build/report'), 'utf8'), 'fixture');
  for (const command of [
    'echo example > ../other/.git/hooks/pre-commit',
    'cp message ../other/report && echo example > ../other/.git/config',
    'cp message ../note && bash script',
    'mkdir -p ../other/.husky/_',
    'cp message ~/.bash_profile',
    'mkdir -p ~/.config/autostart',
  ]) assert.throws(() => run(command), /Read-only file system/, command);
  for (const path of ['.bash_profile', '.config/autostart', 'projects/other/.git/hooks/hidden'])
    assert(!existsSync(join(user, path)), path);
  // A cache marker isn't a repository. The user's hooks still apply.
  mkdirSync(join(work, '.pytest_cache'));
  writeFileSync(join(work, '.pytest_cache/.git'), '');
  mkdirSync(join(user, 'hooks'));
  const config = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(user, '.gitconfig');
  t.after(() => { process.env.GIT_CONFIG_GLOBAL = config; });
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[core]\n hooksPath = ~/hooks\n');
  assert.throws(() => run('cp message ~/hooks/pre-commit'), /Read-only file system/);
  run('cp message ~/.bash_profile', true);
  assert.equal(readFileSync(join(user, '.bash_profile'), 'utf8'), 'fixture');
});

test('local commands keep SSH settings read-only when reading a public key', {skip:process.platform !== 'darwin' && !bubblewrap}, t => {
  const user = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-local-ssh-')));
  const previous = process.env.HOME;
  t.after(() => { process.env.HOME = previous; rmSync(user, {recursive:true, force:true}); });
  process.env.HOME = user;
  const home = join(user, 'daemon'), work = join(user, 'work'), ssh = join(user, bubblewrap ? 'keys' : '.ssh');
  for (const dir of [home, work, ssh]) mkdirSync(dir);
  // Bubblewrap must mount the real folder and mask the private key there.
  if (bubblewrap) symlinkSync(ssh, join(user, '.ssh'));
  writeFileSync(join(ssh, 'id_private'), 'private');
  writeFileSync(join(ssh, 'key.pub'), 'public');
  writeFileSync(join(ssh, 'authorized_keys'), 'original');
  writeFileSync(join(work, 'script'), 'echo changed > ~/.ssh/authorized_keys');
  const command = isolatedCommand('cat ~/.ssh/key.pub && bash script', home, [], 'local', [work]);
  assert.throws(() => execFileSync('/bin/bash', ['-c', command], {cwd:work, stdio:'pipe', encoding:'utf8'}),
    {status:1, stdout:'public'});
  assert.equal(readFileSync(join(ssh, 'authorized_keys'), 'utf8'), 'original');
  if (bubblewrap) {
    const check = isolatedCommand('test ! -s ~/.ssh/id_private && test ! -s ~/keys/id_private', home, [], 'local', [work]);
    execFileSync('/bin/bash', ['-c', check], {cwd:work, stdio:'pipe'});
  }
});

test('local commands can connect only to the leased agent among existing socket files', {skip:process.platform !== 'darwin' && !bubblewrap}, async t => {
  const {createServer} = await import('node:net');
  const {once} = await import('node:events');
  const base = realpathSync(mkdtempSync('/tmp/hexbot-agents-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), socket = join(base, 'agent.sock');
  mkdirSync(home);
  const agent = createServer(client => client.end()).listen(socket);
  await once(agent, 'listening');
  t.after(() => agent.close());
  const command = `"${process.execPath}" -e 'require("node:net").connect("agent.sock").on("connect", () => process.exit(0)).on("error", () => process.exit(1))'`;
  const run = lease => execFileSync('/bin/bash', ['-c', isolatedCommand(command, home, [], 'local', [base], lease)], {cwd:base, stdio:'pipe'});
  assert.throws(() => run(), {status:1});
  run(socket);
});

test('local commands cannot change external hooks or a linked Git directory', t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-external-git-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), metadata = join(base, 'metadata'), hooks = join(base, 'custom-hooks');
  for (const dir of [home, work, metadata, hooks]) mkdirSync(dir);
  writeFileSync(join(work, '.git'), 'gitdir: ../metadata\n');
  writeFileSync(join(metadata, 'config'), '[core]\n  hooksPath = ../custom-hooks\n');
  const args = bwrapArguments(home, [], 'local', [work]);
  for (const path of [metadata, hooks]) {
    assert.equal(args[args.indexOf(path)-1], '--ro-bind');
    if (process.platform === 'darwin' || bubblewrap) {
      const command = isolatedCommand(`echo blocked > "${path}/test"`, home, [], 'local', [work]);
      assert.throws(() => execFileSync('/bin/bash', ['-c', command], {cwd:work, stdio:'pipe'}));
    }
  }
  const link = join(base, 'linked-hooks');
  symlinkSync(hooks, link);
  writeFileSync(join(metadata, 'config'), '[core]\n  hooksPath = ../linked-hooks\n');
  assert.throws(() => bwrapArguments(home, [], 'local', [work]), /symbolic link.*linked-hooks/);
  if (process.platform === 'darwin') {
    const move = isolatedCommand('mv ../linked-hooks ../moved', home, [], 'local', [work]);
    assert.throws(() => execFileSync('/bin/bash', ['-c', move], {cwd:work, stdio:'pipe'}));
    assert.equal(realpathSync(link), hooks);
  }
});

test('uv cache hardlinks do not require dependency tree walks to launch', t => {
  const root = mkdtempSync(join(tmpdir(),'hexbot-uv-workspace-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const home = join(root,'home'), work = join(root,'work'), output = join(home,'profiles/owl/artifacts');
  const packagePath = join(home,'runtime/tools/code-python/site-packages/voice.py'), cache = join(home,'runtime/uv-cache/voice.py'), ignored = join(work,'node_modules');
  for (const path of [join(packagePath,'..'),join(cache,'..'),output,ignored]) mkdirSync(path,{recursive:true});
  writeFileSync(packagePath,'trusted package'); linkSync(packagePath,cache);
  chmodSync(ignored,0o000);
  const commands = [];
  try {
    for (const workspace of [undefined,[work,output],[]]) {
      for (const layout of [sandboxProfile,bwrapArguments]) layout(home,[output],workspace,[work,output]);
      commands.push(isolatedCommand('printf launched',home,[output],workspace,[work,output]));
    }
  } finally { chmodSync(ignored,0o755); }
  for (const command of commands) assert.match(execFileSync('/bin/bash',['-c',command],{encoding:'utf8'}),/launched/);
  assert.equal(readFileSync(packagePath,'utf8'),'trusted package');
});
test('managed runtime output exceptions cannot reopen executables or selection', {skip:process.platform !== 'darwin' && !bubblewrap}, t => {
  const base = mkdtempSync(join(tmpdir(),'hexbot-managed-runtimes-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const home = join(base,'home'); mkdirSync(home);
  const files = ['runtime/native-current.json','runtime/native/build/hexbot.exe','runtime/tools/code-python/Scripts/python.exe','runtime/bin/rg.exe','bin/uv.exe','python/bin/python'].map(local => join(home,local));
  for (const path of files) { mkdirSync(join(path,'..'),{recursive:true}); writeFileSync(path,'keep'); }
  const outputs = files.map(path => join(path,'..'));
  const command = files.map(path => `if (echo changed > '${path}') 2>/dev/null; then exit 23; fi`).join('; ');
  execFileSync('/bin/bash',['-c',isolatedCommand(command,home,outputs)],{cwd:base});
  for (const path of files) assert.equal(readFileSync(path,'utf8'),'keep');
});

test('sandbox protects newly created secrets and home writes but permits output folders and unrelated files', {skip:process.platform !== 'darwin'}, async t => {
  const base = mkdtempSync(join(tmpdir(), 'hexbot-isolation-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(home, 'workspace');
  for (const dir of [work, join(home,'profiles/owl'), join(home,'bin'), join(home,'hooks'), join(home,'skills'), join(home,'profiles/owl/artifacts'), join(home,'runtime/sessions/one/attachments')]) mkdirSync(dir,{recursive:true});
  writeFileSync(join(base,'auth.json'),'outside');
  writeFileSync(join(base,'.env'),'outside');
  const script = `echo ready; read -r go; cat '${home}/profiles/owl/.env' >/dev/null 2>&1 && exit 10; cat '${home}/profiles/owl/auth.json' >/dev/null 2>&1 && exit 13; cat '${home}/connect-identity.key' >/dev/null 2>&1 && exit 19; cat '${home}/profiles/owl/connect-identity.key' >/dev/null 2>&1 && exit 20; cat '${base}/auth.json' || exit 11; cat '${base}/.env' || exit 14; for p in config.yaml bin/script hooks/script skills/script profiles/owl/config.yaml workspace/result; do (echo bad > '${home}'/"$p") 2>/dev/null && exit 12; done; echo ok > '${home}/profiles/owl/artifacts/result'; echo ok > '${home}/runtime/sessions/one/attachments/result'; echo ok > '${base}/normal-workspace'; echo done`;
  // The cwd is the in-home workspace; it stays read-only like the rest of the home.
  const child = spawn('/bin/bash', ['-c',isolatedCommand(script,home,[join(home,'profiles/owl/artifacts'),join(home,'runtime/sessions/one/attachments')])], {cwd:work, stdio:['pipe','pipe','pipe']});
  t.after(() => {if(child.exitCode === null) child.kill();});
  let stderr=''; child.stderr.on('data',c=>stderr+=c);
  const exited = new Promise(resolve => child.on('close',resolve));
  const lines = createInterface({input:child.stdout});
  for await (const line of lines) {
    if (line === 'ready') {writeFileSync(join(home,'profiles/owl/.env'),'secret'); writeFileSync(join(home,'profiles/owl/auth.json'),'secret'); writeFileSync(join(home,'connect-identity.key'),'secret'); writeFileSync(join(home,'profiles/owl/connect-identity.key'),'secret'); child.stdin.end('go\n');}
  }
  assert.equal(await exited,0,stderr);
});

// The deny tier holds for any program: no textual guard is involved here.
test('the sandbox refuses writes to credential stores by any program and any case', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-stores-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const user = join(base, 'user'), home = join(base, 'home');
  mkdirSync(join(user, '.aws'), {recursive:true}); mkdirSync(home);
  writeFileSync(join(user, '.aws/credentials'), 'keep'); writeFileSync(join(user, '.netrc'), 'keep');
  writeFileSync(join(user, 'source'), 'replacement');
  const script = `curl -s -o "$HOME/.aws/credentials" "file://$HOME/source" 2>/dev/null && exit 17; truncate -s0 "$HOME/.netrc" 2>/dev/null && exit 18; echo x > "$HOME/.aws/credentials" 2>/dev/null && exit 10; echo x > "$HOME/.AWS/CREDENTIALS" 2>/dev/null && exit 11; echo x > "$HOME/.netrc" 2>/dev/null && exit 12; echo x > "$HOME/.npmrc" 2>/dev/null && exit 13; mkdir -p "$HOME/.config/gh" 2>/dev/null && exit 14; python3 -c 'open("'"$HOME"'/.aws/other","w")' 2>/dev/null && exit 15; echo ok > "$HOME/notes.txt" || exit 16; echo done`;
  const run = `const {isolatedCommand} = await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync} = await import('node:child_process'); const child = spawnSync('/bin/bash', ['-c', isolatedCommand(${JSON.stringify(script)}, ${JSON.stringify(home)})], {encoding:'utf8'}); process.stdout.write(child.stdout); process.exit(child.status);`;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', run], {env:{...process.env, HOME:user}, encoding:'utf8'});
  assert.equal(output, 'done\n');
  assert.equal(readFileSync(join(user, '.aws/credentials'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(user, '.netrc'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(user, 'notes.txt'), 'utf8'), 'ok\n');
});

// Renaming ~/.config would carry ~/.config/gh out from under its rule.
test('the sandbox keeps the parent of a nested store in place but lets siblings be created', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync, spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-ancestor-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const user = join(base, 'user'), home = join(base, 'home');
  mkdirSync(join(user, '.config/gh'), {recursive:true}); mkdirSync(home);
  writeFileSync(join(user, '.config/gh/hosts.yml'), 'keep');
  const script = `mv "$HOME/.config" "$HOME/.config2" 2>/dev/null && exit 10; rm -rf "$HOME/.config" 2>/dev/null; [ -d "$HOME/.config" ] || exit 11; mkdir "$HOME/.config/newapp" && echo ok > "$HOME/.config/newapp/settings" || exit 12; rm -r "$HOME/.config/newapp" || exit 13; chmod 700 "$HOME/.config" || exit 14; echo x > "$HOME/.config/gh/hosts.yml" 2>/dev/null && exit 15; echo done`;
  const run = `const {isolatedCommand} = await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync} = await import('node:child_process'); const child = spawnSync('/bin/bash', ['-c', isolatedCommand(${JSON.stringify(script)}, ${JSON.stringify(home)})], {encoding:'utf8'}); process.stdout.write(child.stdout); process.exit(child.status);`;
  const output = spawnSync(process.execPath, ['--input-type=module', '-e', run], {env:{...process.env, HOME:user}, encoding:'utf8'});
  assert.equal(output.stdout, 'done\n', output.stderr);
  assert.equal(readFileSync(join(user, '.config/gh/hosts.yml'), 'utf8'), 'keep');
  // Only the directories between the home and a store are pinned, each once.
  const profile = execFileSync(process.execPath, ['--input-type=module', '-e', `const {sandboxProfile} = await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); process.stdout.write(sandboxProfile(${JSON.stringify(home)}));`], {env:{...process.env, HOME:user}, encoding:'utf8'});
  assert.ok(profile.includes(`(deny file-write-unlink (literal ${JSON.stringify(join(user, '.config'))}))`), profile);
  assert.ok(!profile.includes(`file-write-unlink (literal ${JSON.stringify(user)})`));
});

// Masked files are bound to /dev/null, which a user namespace mounts nodev, so
// opening one fails; masked folders are empty; the home is read-only except the
// output folders; everything outside stays as it was.
test('bubblewrap masks secrets, keeps the home read-only and reopens output folders', needsBubblewrap, async t => {
  const {spawnSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-bwrap-run-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(home, 'workspace');
  for (const dir of [work, join(home,'profiles/owl'), join(home,'bin'), join(home,'hooks'), join(home,'skills'), join(home,'profiles/owl/artifacts'), join(home,'runtime/sessions/one/attachments'), join(home,'desktop-data')]) mkdirSync(dir,{recursive:true});
  for (const file of ['connect-identity.key', 'profiles/owl/connect-identity.key', 'profiles/owl/.env', 'profiles/owl/auth.json', 'desktop-data/token']) writeFileSync(join(home, file), 'secret');
  writeFileSync(join(base,'auth.json'),'outside');
  writeFileSync(join(base,'.env'),'outside');
  const script = `cat '${home}/profiles/owl/.env' >/dev/null 2>&1 && exit 10; cat '${home}/profiles/owl/auth.json' >/dev/null 2>&1 && exit 13; cat '${home}/connect-identity.key' >/dev/null 2>&1 && exit 19; cat '${home}/profiles/owl/connect-identity.key' >/dev/null 2>&1 && exit 20; [ -z "$(ls -A '${home}/desktop-data')" ] || exit 15; cat '${base}/auth.json' || exit 11; cat '${base}/.env' || exit 14; for p in config.yaml bin/script hooks/script skills/script profiles/owl/config.yaml workspace/result; do (echo bad > '${home}'/"$p") 2>/dev/null && exit 12; done; echo ok > '${home}/profiles/owl/artifacts/result' || exit 16; echo ok > '${home}/runtime/sessions/one/attachments/result' || exit 17; echo ok > '${base}/normal-workspace' || exit 18; echo done`;
  const result = spawnSync('/bin/bash', ['-c', isolatedCommand(script, home, [join(home,'profiles/owl/artifacts'), join(home,'runtime/sessions/one/attachments')])], {cwd:work, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'outsideoutsidedone\n');
  assert.equal(readFileSync(join(home, 'profiles/owl/artifacts/result'), 'utf8'), 'ok\n');
  assert.equal(readFileSync(join(home, 'profiles/owl/.env'), 'utf8'), 'secret');
});

// An existing store is bound read-only, so no program can write, truncate or
// remove it, while its parent still takes new siblings. A store that does not
// exist yet has no bind (the shell guard asks when a command names one).
test('bubblewrap refuses writes to existing credential stores by any program', needsBubblewrap, async t => {
  const {spawnSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-bwrap-stores-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const user = join(base, 'user'), home = join(base, 'home');
  mkdirSync(join(user, '.aws'), {recursive:true}); mkdirSync(join(user, '.config/gh'), {recursive:true}); mkdirSync(home);
  for (const file of ['.aws/credentials', '.netrc', '.config/gh/hosts.yml']) writeFileSync(join(user, file), 'keep');
  writeFileSync(join(user, 'source'), 'replacement');
  const script = `curl -s -o "$HOME/.aws/credentials" "file://$HOME/source" 2>/dev/null && exit 17; truncate -s0 "$HOME/.netrc" 2>/dev/null && exit 18; echo x > "$HOME/.aws/credentials" 2>/dev/null && exit 10; echo x > "$HOME/.netrc" 2>/dev/null && exit 12; echo x > "$HOME/.config/gh/hosts.yml" 2>/dev/null && exit 13; rm -f "$HOME/.netrc" 2>/dev/null && exit 19; rm -rf "$HOME/.aws" 2>/dev/null; [ -f "$HOME/.aws/credentials" ] || exit 20; python3 -c 'open("'"$HOME"'/.aws/other","w")' 2>/dev/null && exit 15; mkdir "$HOME/.config/newapp" && echo ok > "$HOME/.config/newapp/settings" || exit 14; echo ok > "$HOME/notes.txt" || exit 16; echo done`;
  const previous = process.env.HOME; process.env.HOME = user;
  let command;
  try { command = isolatedCommand(script, home); } finally { process.env.HOME = previous; }
  const result = spawnSync('/bin/bash', ['-c', command], {env:{...process.env, HOME:user}, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'done\n');
  for (const file of ['.aws/credentials', '.netrc', '.config/gh/hosts.yml']) assert.equal(readFileSync(join(user, file), 'utf8'), 'keep', file);
  assert.equal(readFileSync(join(user, 'notes.txt'), 'utf8'), 'ok\n');
});

test('bubblewrap masks SSH private keys and leaves public SSH files readable', needsBubblewrap, async t => {
  const {spawnSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-bwrap-ssh-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  mkdirSync(join(base, '.ssh/nested'), {recursive:true}); mkdirSync(join(base, 'hexbot'));
  for (const name of ['github', 'deploy_key', 'nested/id_ed25519', 'config', 'known_hosts', 'key.pub', 'authorized_keys']) writeFileSync(join(base, '.ssh', name), 'fixture');
  const command = `for key in github deploy_key nested/id_ed25519; do cat '${base}/.ssh/'"$key" >/dev/null 2>&1 && exit 10; done; for public in config known_hosts key.pub authorized_keys; do [ "$(cat '${base}/.ssh/'"$public")" = fixture ] || exit 11; done; echo done`;
  const previous = process.env.HOME; process.env.HOME = base;
  let wrapped;
  try { wrapped = isolatedCommand(command, join(base, 'hexbot')); } finally { process.env.HOME = previous; }
  const result = spawnSync('/bin/bash', ['-c', wrapped], {env:{...process.env, HOME:base}, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'done\n');
});

test('walk skips heavy trees while policy still covers their names', {skip:process.platform !== 'darwin'}, t => {
  const home=mkdtempSync(join(tmpdir(),'hexbot-walk-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'python/deep'),{recursive:true});
  writeFileSync(join(home,'python/deep/auth.json'),'secret');
  const command=isolatedCommand('true',home);
  assert.doesNotMatch(command,/subpath[^)]*python\/deep\/auth/);
  assert.doesNotMatch(command,/regex #/);
});

test('an unusable bubblewrap is probed once and commands fall back to approval guards', async t => {
  const {execFileSync} = await import('node:child_process');
  const {chmodSync, readFileSync} = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'hexbot-bwrap-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const counter=join(home,'count');
  const executable=join(home,'bwrap');
  writeFileSync(executable, `#!/bin/sh\necho probe >> '${counter}'\nexit 1\n`); chmodSync(executable,0o755);
  const moduleUrl=new URL('./isolation.ts',import.meta.url).href;
  const script=`Object.defineProperty(process,'platform',{value:'linux'}); const {isolatedCommand,isolationAvailable,probeIsolation}=await import(${JSON.stringify(moduleUrl)}); probeIsolation(); console.log(isolatedCommand('echo first',${JSON.stringify(home)})); console.log(isolatedCommand('echo second',${JSON.stringify(home)})); console.log(isolationAvailable());`;
  const output=execFileSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,PATH:home},encoding:'utf8'});
  assert.equal(output,'echo first\necho second\nfalse\n');
  assert.equal(readFileSync(counter,'utf8'),'probe\n');
});

test('bubblewrap binds the home read-only and only reopens the requested output directories', async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const home=mkdtempSync(join(tmpdir(),'hexbot-bwrap-bind-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const workspace=join(home,'workspace'), outputs=join(home,'profiles/owl/artifacts');
  for (const dir of [workspace,outputs,join(home,'desktop-data')]) mkdirSync(dir,{recursive:true});
  for (const name of ['connect-identity.key', 'profiles/owl/connect-identity.key']) writeFileSync(join(home,name),'secret');
  const user=join(home,'user'); mkdirSync(join(user,'.ssh/nested'),{recursive:true});
  const policy = JSON.parse(readFileSync(new URL('./credential-policy.json', import.meta.url), 'utf8'));
  for (const local of policy.write.deny) { const file = join(user, local); mkdirSync(join(file, '..'), {recursive:true}); writeFileSync(file, 'keep'); }
  for (const file of ['known_hosts','config','id_ed25519.pub','nested/id_ed25519','github','deploy_key','authorized_keys']) writeFileSync(join(user,'.ssh',file),'fixture');
  const moduleUrl=new URL('./isolation.ts',import.meta.url).href;
  const script=`Object.defineProperty(process,'platform',{value:'linux'}); const {bwrapArguments}=await import(${JSON.stringify(moduleUrl)}); console.log(bwrapArguments(${JSON.stringify(home)},[${JSON.stringify(outputs)}]).map(arg => "'" + arg + "'").join(' '));`;
  const command=execFileSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,HOME:user,PATH:home},encoding:'utf8'});
  assert.ok(command.includes(`'--ro-bind' '${home}' '${home}'`));
  for (const name of ['connect-identity.key', 'profiles/owl/connect-identity.key']) assert.ok(command.includes(`'--ro-bind' '/dev/null' '${join(home,name)}'`), name);
  for (const local of policy.write.deny) assert.ok(command.includes(`'--ro-bind' '${join(user,local)}' '${join(user,local)}'`), local);
  assert.ok(command.includes(`'--bind' '${realpathSync(outputs)}' '${realpathSync(outputs)}'`));
  assert.ok(!command.includes(`'--bind' '${realpathSync(workspace)}'`), 'an in-home workspace is never bound writable');
  assert.ok(command.includes(`'--tmpfs' '${join(home,'desktop-data')}' '--remount-ro'`));
  assert.doesNotMatch(command,/'--tmpfs' '[^']*\/\.ssh'/);
  assert.ok(command.includes(`'--tmpfs' '${join(user,'.ssh/nested')}'`));
  for (const file of ['github','deploy_key']) assert.ok(command.includes(`'--ro-bind' '/dev/null' '${join(user,'.ssh',file)}'`));
  assert.doesNotMatch(command,/known_hosts|id_ed25519\.pub|\.ssh\/config|authorized_keys/);
});

test('fake user home protects uncommon SSH keys and explicit auth files', async t => {
  const {execFileSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-ssh-policy-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const script = `const {credentialPath}=await import(${JSON.stringify(new URL('./extension.ts',import.meta.url).href)}); const {isolatedCommand}=await import(${JSON.stringify(new URL('./isolation.ts',import.meta.url).href)}); const home=process.env.HOME; for(const file of ['github','deploy_key','nested/config']) if(!credentialPath(home+'/.ssh/'+file,home+'/hexbot')) throw Error(file); for(const file of ['config','known_hosts.old','id.pub','authorized_keys']) if(credentialPath(home+'/.ssh/'+file,home+'/hexbot')) throw Error(file); for(const file of ['.codex/auth.json','.hermes/auth.json','.hermes/.env']) if(!credentialPath(home+'/'+file,home+'/hexbot')) throw Error(file); console.log(isolatedCommand('true',home));`;
  const result = execFileSync(process.execPath, ['--input-type=module','-e',script], {env:{...process.env,HOME:base},encoding:'utf8'});
  if (process.platform === 'darwin') for (const binary of ['/usr/bin/open','/bin/launchctl','/usr/bin/osascript']) assert.ok(result.includes(`(literal "${binary}")`));
});

test('macOS sandbox denies process brokers', {skip:process.platform !== 'darwin'}, async t => {
  const {spawnSync} = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'hexbot-brokers-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  // An invalid option prevents opening Calculator even if exec is accidentally allowed.
  const label = `hexbot.test.${process.pid}`;
  t.after(() => spawnSync('/bin/launchctl', ['remove',label]));
  for (const command of ['open -a Calculator --hexbot-test-invalid-option', `launchctl submit -l ${label} -- /usr/bin/true`, 'osascript -e "return 0"']) {
    const result = spawnSync('/bin/bash',['-c',isolatedCommand(command,home)],{encoding:'utf8'});
    assert.match(result.stderr, /Operation not permitted/);
    assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/,'sandbox itself must start');
  }
});

test('macOS sandbox denies fake HOME SSH keys while allowing public SSH files', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-ssh-exec-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  mkdirSync(join(base,'.ssh'));
  for (const name of ['github','deploy_key','config','known_hosts','key.pub','authorized_keys']) writeFileSync(join(base,'.ssh',name),'fixture');
  const command = `for key in github deploy_key; do cat '${base}/.ssh/'"$key" >/dev/null 2>&1 && exit 10; done; for public in config known_hosts key.pub authorized_keys; do cat '${base}/.ssh/'"$public" >/dev/null || exit 11; done`;
  const script = `const {isolatedCommand}=await import(${JSON.stringify(new URL('./isolation.ts',import.meta.url).href)}); const {spawnSync}=await import('node:child_process'); const r=spawnSync('/bin/bash',['-c',isolatedCommand(${JSON.stringify(command)},process.env.HOME)],{encoding:'utf8'}); if(r.status!==0) throw Error(r.stderr+'status '+r.status);`;
  execFileSync(process.execPath, ['--input-type=module','-e',script], {env:{...process.env,HOME:base},encoding:'utf8'});
});

test('sandbox case policy covers uppercase secrets and permits uppercase public keys', {skip: process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-case-sandbox-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home');
  mkdirSync(join(home, 'profiles/owl'), {recursive:true});
  mkdirSync(join(base, '.ssh'));
  writeFileSync(join(home, 'profiles/owl/AUTH.JSON'), 'private');
  writeFileSync(join(base, '.ssh/ID_ED25519.PUB'), 'public');
  const script = `const {sandboxProfile, isolatedCommand}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync}=await import('node:child_process'); const profile=sandboxProfile(${JSON.stringify(home)}); if(!profile.includes('/profiles/owl/AUTH.JSON')) throw Error('uppercase secret not enumerated'); const command=${JSON.stringify(`cat '${home}/profiles/owl/AUTH.JSON' >/dev/null 2>&1 && exit 10; cat '${base}/.ssh/ID_ED25519.PUB' || exit 11`)}; const result=spawnSync('/bin/bash',['-c',isolatedCommand(command,${JSON.stringify(home)})],{encoding:'utf8'}); if(result.status!==0) throw Error(result.stderr+'status '+result.status); process.stdout.write(result.stdout);`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module','-e',script], {env:{...process.env,HOME:base},encoding:'utf8'}), 'public');
});

test('a moved Cua folder stays unreadable, and renaming a folder above it is refused', {skip: process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-cua-sandbox-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home');
  mkdirSync(home, {recursive:true});
  const parent = join(base, 'cua-parent');
  mkdirSync(join(parent, 'state/host'), {recursive:true});
  writeFileSync(join(parent, 'state/host/env-token'), 'token');
  // Even with the base layer alone (a command let out of the workspace), the
  // token can't be read, and moving its parent can't carry it out.
  const command = `cat '${parent}/state/host/env-token' >/dev/null 2>&1 && exit 10; mv '${parent}' '${parent}-moved' 2>/dev/null && { cat '${parent}-moved/state/host/env-token'; exit 11; }; echo safe`;
  const script = `const {isolatedCommand}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync}=await import('node:child_process'); const result=spawnSync('/bin/bash',['-c',isolatedCommand(${JSON.stringify(command)},${JSON.stringify(home)})],{encoding:'utf8'}); if(result.status!==0) throw Error(result.stdout+result.stderr+' status '+result.status); process.stdout.write(result.stdout);`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module','-e',script], {env:{...process.env,HOME:base,HEXBOT_CUA_HOME:join(parent, 'state')},encoding:'utf8'}).trim(), 'safe');
});

test('a symlinked ~/.cua keeps its target unreadable and pinned in both sandbox layers', {skip: process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync, symlinkSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-cua-link-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'hexbot'), work = join(base, 'work');
  mkdirSync(home, {recursive:true});
  mkdirSync(join(work, 'holder/state/host'), {recursive:true});
  writeFileSync(join(work, 'holder/state/host/env-token'), 'token');
  symlinkSync(join(work, 'holder/state'), join(base, '.cua'));
  const command = `cat "$HOME/.cua/host/env-token" >/dev/null 2>&1 && exit 10; mv '${work}/holder' '${work}/moved' 2>/dev/null && { cat '${work}/moved/state/host/env-token'; exit 11; }; echo safe`;
  for (const workspace of [undefined, [work]]) {
    const script = `const {isolatedCommand}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync}=await import('node:child_process'); const result=spawnSync('/bin/bash',['-c',isolatedCommand(${JSON.stringify(command)},${JSON.stringify(home)},[],${JSON.stringify(workspace)})],{encoding:'utf8'}); if(result.status!==0) throw Error(result.stdout+result.stderr+' status '+result.status); process.stdout.write(result.stdout);`;
    const env = {...process.env, HOME:base};
    delete env.HEXBOT_CUA_HOME;
    assert.equal(execFileSync(process.execPath, ['--input-type=module','-e',script], {env, encoding:'utf8'}).trim(), 'safe', workspace ? 'confined' : 'base');
  }
});

// Codex's workspace sandbox: no network, writes only inside the workspace, and
// shell profiles stay read-only even when the workspace holds them.
test('the workspace sandbox confines writes and blocks the network', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const {createServer} = await import('node:net');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-confine-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const user = join(base, 'user'), home = join(base, 'home'), other = join(base, 'other');
  for (const dir of [user, home, other]) mkdirSync(dir);
  const server = createServer(socket => socket.end()).listen(0, '127.0.0.1');
  await new Promise(resolve => server.on('listening', resolve)); t.after(() => server.close());
  const run = (script, workspace) => {
    const code = `const {isolatedCommand} = await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync} = await import('node:child_process'); const child = spawnSync('/bin/bash', ['-c', isolatedCommand(${JSON.stringify(script)}, ${JSON.stringify(home)}, [], ${JSON.stringify(workspace)})], {encoding:'utf8'}); process.stdout.write(child.stdout); process.exit(child.status);`;
    return execFileSync(process.execPath, ['--input-type=module', '-e', code], {env:{...process.env, HOME:user}, encoding:'utf8'});
  };
  const port = server.address().port;
  // A host Unix socket (a user service manager, Docker) would start programs outside the sandbox.
  const socket = join(base, 's.sock');
  const unix = createServer(c => c.end()).listen(socket);
  await new Promise(resolve => unix.on('listening', resolve)); t.after(() => unix.close());
  assert.equal(run(`python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${socket}')" 2>/dev/null && exit 14; echo done`, [user]), 'done\n');
  // Credential stores are unreadable inside the workspace sandbox, readable after full access.
  mkdirSync(join(user, '.aws')); writeFileSync(join(user, '.aws/credentials'), 'aws-secret');
  assert.equal(run(`cat '${user}/.aws/credentials' 2>/dev/null && exit 19; echo done`, [user]), 'done\n');
  assert.equal(run(`cat '${user}/.aws/credentials'`, undefined), 'aws-secret');
  // Process creation is capped, so a fork bomb stops; a full-access command keeps your own limit.
  const limit = workspace => {const value = run('ulimit -u', workspace).trim(); return value === 'unlimited' ? Infinity : Number(value);};
  const capped = limit([user]), own = limit(undefined);
  assert.ok(capped > 512 && capped < own, `${capped} ${own}`);
  // No signals leave the sandbox (kill -9 -1 would reach every process you own), and only a few device files take writes.
  assert.equal(run(`kill -0 ${process.pid} 2>/dev/null && exit 15; sleep 5 & kill $! || exit 16; (echo x > /dev/random) 2>/dev/null && exit 17; echo x > /dev/null || exit 18; echo done`, [user]), 'done\n');
  assert.equal(run(`echo ok > '${user}/notes.txt' || exit 10; (echo x > '${other}/x') 2>/dev/null && exit 11; (echo x > '${user}/.zshrc') 2>/dev/null && exit 12; (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && exit 13; echo done`, [user]), 'done\n');
  // Manual's workspace is empty: nothing is writable.
  assert.equal(run(`(echo x > '${user}/notes.txt') 2>/dev/null && exit 10; cat '${user}/notes.txt'`, []), 'ok\n');
  // Without a workspace only the base layer applies, as for an approved full_access command.
  assert.equal(run(`echo x > '${other}/x' && (exec 3<>/dev/tcp/127.0.0.1/${port}) && echo done`, undefined), 'done\n');
});

test('macOS Auto and Manual refuse network listeners; approved full access permits them', {skip:process.platform !== 'darwin'}, async t => {
  const {spawnSync} = await import('node:child_process');
  const {sandboxProfile} = await import('./isolation.ts');
  const base = mkdtempSync(join(tmpdir(), 'hexbot-inbound-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'); mkdirSync(home);
  for (const address of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
    for (const type of ['SOCK_STREAM', 'SOCK_DGRAM']) {
      const script = `import socket\ns = socket.socket(socket.${address.includes(':') ? 'AF_INET6' : 'AF_INET'}, socket.${type})\ntry:\n s.bind((${JSON.stringify(address)}, 0))\n${type === 'SOCK_STREAM' ? ' s.listen(1)\n' : ''}except PermissionError:\n print('blocked')\nelse:\n print('allowed')`;
      for (const workspace of [[base], [], undefined]) {
        const result = spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(home, [], workspace), '/usr/bin/python3', '-c', script], {encoding:'utf8', timeout:10000});
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, workspace === undefined ? 'allowed\n' : 'blocked\n', `${address} ${type} ${JSON.stringify(workspace)}`);
      }
    }
  }
});

test('bubblewrap confines a workspace command to its folders without a network', async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-bwrap-confine-')));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const user = join(home, 'user'), workspace = join(home, 'work');
  for (const dir of [user, workspace]) mkdirSync(dir, {recursive:true});
  writeFileSync(join(user, '.zshrc'), 'keep');
  const moduleUrl = new URL('./isolation.ts', import.meta.url).href;
  const outputs = join(home, 'hexbot/profiles/owl/artifacts'); mkdirSync(outputs, {recursive:true});
  const command = workspace => execFileSync(process.execPath, ['--input-type=module', '-e', `Object.defineProperty(process,'platform',{value:'linux'}); const {bwrapArguments}=await import(${JSON.stringify(moduleUrl)}); console.log(bwrapArguments(${JSON.stringify(join(home, 'hexbot'))},[${JSON.stringify(outputs)}],${JSON.stringify(workspace)}).map(arg => "'" + arg + "'").join(' '));`], {env:{...process.env, HOME:user, PATH:home}, encoding:'utf8'});
  const confined = command([workspace]);
  assert.ok(confined.includes(`'--new-session' '--unshare-pid' '--unshare-net' '--ro-bind' '/' '/' '--dev' '/dev' '--proc' '/proc' '--tmpfs' '/run' '--tmpfs' '/tmp'`));
  // Host sockets under /tmp (X11, agents) stay hidden even though /tmp is part of every workspace.
  assert.ok(!command([workspace, '/tmp']).includes(`'--bind' '/tmp' '/tmp'`));
  // Output folders open only when the workspace holds them: Manual's is empty.
  assert.ok(!confined.includes(`'--bind' '${outputs}'`));
  assert.ok(command([workspace, outputs]).includes(`'--bind' '${outputs}' '${outputs}'`));
  assert.ok(command(undefined).includes(`'--bind' '${outputs}' '${outputs}'`));
  assert.ok(confined.includes(`'--bind' '${workspace}' '${workspace}'`));
  assert.ok(confined.includes(`'--ro-bind' '${join(user, '.zshrc')}' '${join(user, '.zshrc')}'`));
  assert.ok(!command([]).includes(`'--bind' '${workspace}'`));
  const base = command(undefined);
  assert.ok(base.includes(`'--bind' '/' '/'`)); assert.ok(!base.includes('--unshare-net'));
});

// A hook or config written into .git would run outside the sandbox on the
// user's next commit, and a .env or browser cookie would reach the transcript.
test('the workspace sandbox keeps git folders read-only and hides project secrets and browser stores', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-git-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const user = join(base, 'user'), home = join(base, 'hexbot'), work = join(base, 'work');
  for (const dir of [home, join(work, '.git/hooks'), join(work, 'nested/.git'), join(work, '.env-venv'), join(work, 'venv/.env'), join(user, 'Library/Application Support/Google/Chrome/Default')]) mkdirSync(dir, {recursive:true});
  writeFileSync(join(work, '.git/config'), '[core]\n');
  writeFileSync(join(work, '.env'), 'secret');
  writeFileSync(join(work, '.env.local'), 'secret');
  writeFileSync(join(work, '.env.example'), 'example');
  writeFileSync(join(work, 'venv/.env/python'), 'venv');
  writeFileSync(join(user, 'Library/Application Support/Google/Chrome/Default/Cookies'), 'cookies');
  const run = (script, workspace) => {
    const code = `const {isolatedCommand} = await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync} = await import('node:child_process'); const child = spawnSync('/bin/bash', ['-c', isolatedCommand(${JSON.stringify(script)}, ${JSON.stringify(home)}, [], ${JSON.stringify(workspace)})], {cwd:${JSON.stringify(work)}, encoding:'utf8'}); process.stdout.write(child.stdout); process.exit(child.status);`;
    return execFileSync(process.execPath, ['--input-type=module', '-e', code], {env:{...process.env, HOME:user}, encoding:'utf8'});
  };
  const cookies = `'${user}/Library/Application Support/Google/Chrome/Default/Cookies'`;
  const confined = [
    '(echo x > .git/hooks/pre-commit) 2>/dev/null && exit 10',
    '(echo x >> .git/config) 2>/dev/null && exit 11',
    'mv .git moved 2>/dev/null && exit 12',
    '(echo x > nested/.git/commondir) 2>/dev/null && exit 13',
    'mkdir fresh && mkdir fresh/.git 2>/dev/null && exit 14',
    '(echo "gitdir: /tmp" > other.git && mv other.git fresh/.git) 2>/dev/null && exit 15',
    'cat .env 2>/dev/null && exit 16',
    'cat .env.local 2>/dev/null && exit 17',
    `cat ${cookies} 2>/dev/null && exit 18`,
    'cat .env.example >/dev/null || exit 19',
    'cat venv/.env/python >/dev/null || exit 20',
    'echo ok > notes.txt || exit 21',
    'echo done',
  ].join('; ');
  assert.equal(run(confined, [work]), 'done\n');
  assert.equal(run('cat .env 2>/dev/null && exit 16; echo done', []), 'done\n');
  // An approved full_access command may commit and read them.
  assert.equal(run(`echo x > .git/hooks/pre-commit && cat .env && cat ${cookies}`, undefined), 'secretcookies');
});

test('every sandbox level refuses Apple Events', {skip:process.platform !== 'darwin'}, async t => {
  const {sandboxProfile} = await import('./isolation.ts');
  const home = mkdtempSync(join(tmpdir(), 'hexbot-events-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  for (const workspace of [[home], [], undefined]) assert.ok(sandboxProfile(home, [], workspace).includes('(deny appleevent-send)'));
});

test('bubblewrap keeps existing git folders read-only and masks project secrets in the workspace', async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-bwrap-git-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const user = join(root, 'user'), work = join(root, 'work');
  for (const dir of [user, join(root, 'hexbot'), join(work, '.git'), join(work, 'a/b/.git'), join(work, 'a/b/c/d/.git'), join(work, 'node_modules/x/.git'), join(user, '.mozilla')]) mkdirSync(dir, {recursive:true});
  for (const file of ['.env', 'a/.env.production', '.env.example']) writeFileSync(join(work, file), 'x');
  const command = workspace => execFileSync(process.execPath, ['--input-type=module', '-e', `Object.defineProperty(process,'platform',{value:'linux'}); const {bwrapArguments}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); console.log(bwrapArguments(${JSON.stringify(join(root, 'hexbot'))},[],${JSON.stringify(workspace)}).map(arg => "'" + arg + "'").join(' '));`], {env:{...process.env, HOME:user, PATH:root}, encoding:'utf8'});
  const confined = command([work]);
  for (const git of ['.git', 'a/b/.git']) assert.ok(confined.includes(`'--ro-bind' '${join(work, git)}' '${join(work, git)}'`), git);
  // The search stops a few levels down and skips dependency trees.
  for (const git of ['a/b/c/d/.git', 'node_modules/x/.git']) assert.ok(!confined.includes(join(work, git)), git);
  for (const secret of ['.env', 'a/.env.production']) assert.ok(confined.includes(`'--ro-bind' '/dev/null' '${join(work, secret)}'`), secret);
  assert.ok(!confined.includes(join(work, '.env.example')));
  assert.ok(confined.includes(`'--tmpfs' '${join(user, '.mozilla')}' '--remount-ro' '${join(user, '.mozilla')}'`));
  const base = command(undefined);
  assert.ok(!base.includes(join(work, '.git')) && !base.includes(join(user, '.mozilla')));
});

test('secret and Git scans include read-only roots, symlink targets, linked worktrees and bare repositories', async t => {
  const {realpathSync, symlinkSync} = await import('node:fs');
  const {workspaceProtected, bwrapArguments} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-scan-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), metadata = join(base, 'metadata'), common = join(base, 'common');
  for (const path of [home, work, metadata, common, join(work, 'bare.git/hooks')]) mkdirSync(path, {recursive:true});
  mkdirSync(join(work, 'bare.git/objects'), {recursive:true});
  writeFileSync(join(work, 'bare.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(work, '.git'), 'gitdir: ../metadata\n');
  writeFileSync(join(metadata, 'commondir'), '../common\n');
  writeFileSync(join(base, 'secret'), 'dummy'); symlinkSync('../secret', join(work, '.env'));
  writeFileSync(join(work, '.envrc'), 'dummy');
  writeFileSync(join(work, 'notes.git'), 'ordinary file, not a gitdir pointer');
  writeFileSync(join(work, '.env.example'), 'example');
  assert.ok(workspaceProtected([join(work, 'bare.git')]).git.includes(join(work, 'bare.git')));
  const scan = workspaceProtected([work]);
  for (const path of [join(work, '.git'), metadata, common, join(work, 'bare.git')]) assert.ok(scan.git.includes(path), path);
  for (const path of [join(work, '.env'), join(base, 'secret'), join(work, '.envrc')]) assert.ok(scan.secrets.includes(path), path);
  assert.ok(!scan.secrets.includes(join(work, '.env.example')));
  const args = bwrapArguments(home, [], [], [work]);
  const triples = args.map((_, i) => args.slice(i, i + 3).join('|'));
  // Manual has no writable root, so Git targets are read-only without a bind.
  for (const path of scan.git) assert.ok(!triples.includes(`--ro-bind|${path}|${path}`), path);
  for (const path of scan.secrets) assert.ok(triples.includes(`--ro-bind|/dev/null|${path}`), path);
  assert.ok(!args.includes('--bind'), 'Manual must never open writable roots');
  // An exact budget processes the last folder completely. One more folder fails closed.
  mkdirSync(join(work, 'a')); mkdirSync(join(work, 'z'));
  writeFileSync(join(work, 'z/.env'), 'dummy'); mkdirSync(join(work, 'z/.git'));
  assert.ok(workspaceProtected([work], 3).secrets.includes(join(work, 'z/.env')));
  mkdirSync(join(work, 'a/deep'));
  assert.equal(workspaceProtected([work], 3).exhausted, true);
  for (let i = 0; i < 1001; i++) mkdirSync(join(work, 'a', String(i)));
  assert.throws(() => bwrapArguments(home, [], [work]), /budget.*approval/);
});

test('macOS refuses secret renames, browser ancestor renames and linked Git writes', {skip:process.platform !== 'darwin'}, async t => {
  const {execFileSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-rename-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'hexbot'), user = join(base, 'user'), work = join(base, 'work');
  for (const path of [home, user, work, join(base, 'metadata/hooks'), join(base, 'common/hooks'), join(work, 'bare.git/hooks'), join(work, 'nested')]) mkdirSync(path, {recursive:true});
  mkdirSync(join(work, 'bare.git/objects'), {recursive:true});
  writeFileSync(join(work, 'bare.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(work, '.git'), 'gitdir: ../metadata\n');
  writeFileSync(join(base, 'metadata/commondir'), '../common\n');
  for (const name of ['.env', '.envrc', 'nested/.env']) writeFileSync(join(work, name), 'dummy');
  const stores = ['Library/Application Support/Google/Chrome Beta/Default', '.config/google-chrome-unstable/Default', 'snap/firefox/common/.mozilla/firefox/test', '.var/app/com.brave.Browser/config/BraveSoftware/Default'];
  for (const store of stores) { mkdirSync(join(user, store), {recursive:true}); writeFileSync(join(user, store, 'Cookies'), 'dummy'); }
  const denied = [
    'mv .env moved && cat moved', 'echo x >> .env', 'rm .env', 'mv nested moved', 'cat .envrc',
    `echo x > '${base}/metadata/hooks/pre-commit'`, `echo x > '${base}/common/hooks/pre-commit'`,
    `mv '${base}/metadata' '${base}/moved'`, 'echo x > bare.git/hooks/pre-commit',
    ...stores.flatMap(store => [`cat '${join(user, store, 'Cookies')}'`, `echo x >> '${join(user, store, 'Cookies')}'`, `rm '${join(user, store, 'Cookies')}'`, `mv '${join(user, store)}' '${user}/moved'`]),
    `mv '${user}/Library/Application Support' '${user}/moved'`, `mv '${user}/.var' '${user}/moved'`,
  ];
  const script = `const {sandboxProfile}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {spawnSync}=await import('node:child_process'); const profile=sandboxProfile(${JSON.stringify(home)},[],${JSON.stringify([base])}); for(const command of ${JSON.stringify(denied)}) { const r=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/bash','-c',command],{cwd:${JSON.stringify(work)},encoding:'utf8'}); if(r.status===0 || /sandbox_(init|apply)/.test(r.stderr)) throw Error(command+' '+r.stderr); } const r=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/bash','-c','echo ok > notes; cat notes'],{cwd:${JSON.stringify(work)},encoding:'utf8'}); if(r.stdout!=='ok\\n') throw Error(r.stderr);`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {env:{...process.env,HOME:user}});
});

test('directory commondir and configured hooks, including ignored paths and includes, are protected', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync, symlinkSync, existsSync} = await import('node:fs');
  const {workspaceProtected, bwrapArguments, sandboxProfile} = await import('./isolation.ts');
  const {writeDenial} = await import('./extension.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-config-hooks-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'project.git');
  for (const path of [home, join(work, '.git'), join(work, 'shared/hooks'), join(work, '.local-hooks'), join(work, 'markers'), join(work, 'ordinary.git')]) mkdirSync(path, {recursive:true});
  writeFileSync(join(work, '.git/commondir'), '../shared\n');
  writeFileSync(join(work, 'shared/config'), '[include]\n path = ../hooks-config\n');
  writeFileSync(join(work, 'hooks-config'), '[core]\n hooksPath = ".local-hooks"\n');
  writeFileSync(join(work, '.gitignore'), '.local-hooks/\n');
  writeFileSync(join(work, 'markers/.git'), Buffer.from([0xff]));
  symlinkSync('missing-secret', join(work, '.env'));
  symlinkSync('ordinary.git', join(work, '.env.venv'));
  const savedPath = process.env.PATH, bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho ran > '${join(work, 'untrusted-git-ran')}'\nexit 1\n`, {mode:0o755});
  process.env.PATH = `${bin}:${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const scan = workspaceProtected([work]);
  assert.equal(scan.failure, undefined);
  assert.equal(existsSync(join(work, 'untrusted-git-ran')), false);
  assert.ok(scan.secrets.includes(join(work, '.env')));
  assert.ok(!scan.secrets.includes(join(work, '.env.venv')));
  for (const path of ['.git', 'shared', '.local-hooks', 'hooks-config', 'markers/.git']) {
    const target = join(work, path);
    assert.ok(scan.git.includes(target), target);
    assert.match(writeDenial(target, work, home), /read-only/);
    assert.ok(bwrapArguments(home, [], [work]).some((arg, i, args) => arg === '--ro-bind' && args[i + 1] === target && args[i + 2] === target));
  }
  assert.match(writeDenial(work, work, home), /read-only/, 'ancestors cannot be replaced');
  for (const path of ['notes.git', 'ordinary.git/notes', 'notes']) assert.equal(writeDenial(join(work, path), work, home), undefined);
  if (process.platform === 'darwin') {
    const profile = sandboxProfile(home, [], [work]);
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', command], {cwd:work, encoding:'utf8'});
    for (const command of ['echo x > shared/hooks/pre-commit', 'echo x > .local-hooks/pre-commit', 'mv shared moved', 'mv .local-hooks moved', 'echo x > hooks-config', 'echo x > markers/.git']) {
      const result = run(command);
      assert.notEqual(result.status, 0, command);
      assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/);
    }
    assert.equal(run('echo ok > notes.git; echo ok > ordinary.git/notes; cat notes.git').stdout, 'ok\n');
  }
});

test('macOS uses a partial scan in large workspaces and still checks cwd ancestors', {skip:process.platform !== 'darwin'}, async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const {sandboxProfile, workspaceProtected} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-large-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'project.git'), cwd = join(work, 'subdir');
  for (const dir of [home, cwd, join(work, 'metadata/hooks')]) mkdirSync(dir, {recursive:true});
  writeFileSync(join(work, '.git'), 'gitdir: metadata\n');
  for (let i = 0; i < 1001; i++) mkdirSync(join(cwd, String(i)));
  assert.equal(workspaceProtected([cwd]).exhausted, true);
  const profile = sandboxProfile(home, [], [cwd]);
  const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', command], {cwd, encoding:'utf8'});
  assert.equal(run('echo ok > notes.git; cat notes.git').stdout, 'ok\n');
  assert.notEqual(run('mkdir .git').status, 0);
  assert.notEqual(run('echo x > ../metadata/hooks/pre-commit').status, 0);
});

// Arguments after the confined base: no host bind may follow the first mask.
const masksLast = args => {
  const rest = args.slice(15), first = rest.findIndex((arg, i) => arg === '--tmpfs' || (arg === '--ro-bind' && rest[i + 1] === '/dev/null'));
  return first < 0 || !rest.slice(first).some((arg, i, tail) => (arg === '--bind' || arg === '--ro-bind') && tail[i + 1] !== '/dev/null');
};

test('repository hook paths outside the workspace never bind, lock or refuse host folders', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync, symlinkSync} = await import('node:fs');
  const {homedir} = await import('node:os');
  const {bwrapArguments, readDenied, sandboxProfile, workspaceProtected} = await import('./isolation.ts');
  const {writeDenial} = await import('./extension.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-hostile-hooks-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work');
  for (const path of [home, join(work, '.git'), join(work, 'inside-hooks')]) mkdirSync(path, {recursive:true});
  symlinkSync('/', join(work, 'linked-root'));
  const ancestors = path => { const list = []; for (let dir = path; ; dir = join(dir, '..')) { list.push(dir); if (dir === '/') return list; } };
  for (const target of ['/', readDenied()[0], homedir()]) {
    writeFileSync(join(work, '.git/config'), `[core]\n\thooksPath = ${target}\n`);
    const scan = workspaceProtected([work]);
    assert.equal(scan.failure, undefined, target);
    const args = bwrapArguments(home, [], [work]);
    const binds = args.slice(15).flatMap((arg, i, rest) => arg === '--ro-bind' && rest[i + 1] !== '/dev/null' ? [rest[i + 1]] : []);
    let real = target; try { real = realpathSync.native(target); } catch { /* A store this host does not have. */ }
    for (const path of ancestors(real)) assert.ok(!binds.includes(path), `${target}: ${path}`);
    assert.ok(masksLast(args), target);
    assert.equal(writeDenial(join(work, 'notes'), work, home), undefined, target);
    assert.match(writeDenial(join(work, '.git/hooks/pre-commit'), work, home), /read-only/);
    const profile = sandboxProfile(home, [], [work]);
    assert.ok(!profile.includes('(subpath "/")') && !profile.includes(`(subpath ${JSON.stringify(homedir())})`), target);
    if (process.platform === 'darwin') {
      const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', 'echo ok > notes; cat notes'], {cwd:work, encoding:'utf8'});
      assert.equal(result.stdout, 'ok\n', result.stderr);
    }
  }
  // Through a link inside the workspace the target is the host root, but a
  // command could replace the link with a folder of hooks. Bubblewrap cannot
  // protect the link, so the command asks; Seatbelt locks the link itself.
  writeFileSync(join(work, '.git/config'), `[core]\n\thooksPath = ${join(work, 'linked-root')}\n`);
  assert.deepEqual(workspaceProtected([work]).links, [join(work, 'linked-root')]);
  assert.throws(() => bwrapArguments(home, [], [work]), /symbolic link.*linked-root.*retry with full_access/);
  assert.equal(writeDenial(join(work, 'notes'), work, home), undefined);
  const linkedProfile = sandboxProfile(home, [], [work]);
  assert.ok(linkedProfile.includes(`(subpath ${JSON.stringify(join(work, 'linked-root'))})`) && !linkedProfile.includes('(subpath "/")'));
  if (process.platform === 'darwin') {
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', linkedProfile, '/bin/bash', '-c', command], {cwd:work, encoding:'utf8'});
    assert.equal(run('echo ok > notes; cat notes').stdout, 'ok\n');
    for (const command of ['rm linked-root', 'mv linked-root moved', 'ln -sfn inside-hooks linked-root']) assert.notEqual(run(command).status, 0, command);
  }
  // Inside the workspace the configured folder is still locked, before any mask.
  writeFileSync(join(work, '.git/config'), '[core]\n\thooksPath = inside-hooks\n');
  const args = bwrapArguments(home, [], [work]);
  assert.ok(args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === join(work, 'inside-hooks') && args[i + 2] === join(work, 'inside-hooks')));
  assert.ok(masksLast(args));
  assert.match(writeDenial(join(work, 'inside-hooks/pre-commit'), work, home), /read-only/);
});

test('FIFOs in Git metadata and config includes do not stall the scan', {skip:process.platform === 'win32'}, async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-fifo-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work');
  for (const path of [join(work, 'a/.git'), join(work, 'b/.git'), join(work, 'c'), join(work, 'd/.git')]) mkdirSync(path, {recursive:true});
  writeFileSync(join(work, 'b/.git/config'), '[include]\n\tpath = ../include-fifo\n');
  for (const fifo of ['a/.git/commondir', 'b/include-fifo', 'c/.git', 'd/.git/config']) assert.equal(spawnSync('mkfifo', [join(work, fifo)]).status, 0);
  const script = `const {workspaceProtected}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); console.log(JSON.stringify(workspaceProtected([${JSON.stringify(work)}])));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding:'utf8', timeout:20000});
  assert.equal(result.status, 0, result.stderr || String(result.signal));
  const scan = JSON.parse(result.stdout);
  assert.equal(scan.failure, undefined);
  for (const path of ['a/.git', 'b/.git', 'b/include-fifo', 'c/.git', 'd/.git']) assert.ok(scan.git.includes(join(work, path)), path);
});

test('cyclic and fanned-out Git includes are read once, and too many stop the scan', {skip:process.platform === 'win32'}, async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-includes-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work'), wide = join(base, 'wide');
  for (const path of [join(work, '.git'), join(wide, '.git')]) mkdirSync(path, {recursive:true});
  // Every file includes every other one and itself: without a visited set this
  // is 12^10 visits at the depth limit.
  const names = Array.from({length:12}, (_, i) => `inc${i}`);
  const includes = prefix => '[include]\n' + names.map(name => `\tpath = ${prefix}${name}\n`).join('');
  writeFileSync(join(work, '.git/config'), includes('../'));
  for (const name of names) writeFileSync(join(work, name), `${includes('')}[core]\n\thooksPath = ${name}-hooks\n`);
  // Beyond the repository and user configs a scan reads 64 include files for
  // one worktree.
  const fanOut = count => `[include]\n${Array.from({length:count}, (_, i) => `\tpath = ../missing${i}\n`).join('')}`;
  const fits = join(base, 'fits');
  mkdirSync(join(fits, '.git'), {recursive:true});
  writeFileSync(join(fits, '.git/config'), fanOut(64));
  writeFileSync(join(wide, '.git/config'), fanOut(10001));
  const scan = roots => {
    const script = `const {workspaceProtected}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); console.log(JSON.stringify(workspaceProtected(${JSON.stringify(roots)})));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding:'utf8', timeout:20000});
    assert.equal(result.status, 0, result.stderr || String(result.signal));
    return JSON.parse(result.stdout);
  };
  const cyclic = scan([work]);
  assert.equal(cyclic.failure, undefined);
  for (const name of names) for (const path of [name, `${name}-hooks`]) assert.ok(cyclic.git.includes(join(work, path)), path);
  assert.equal(scan([fits]).failure, undefined);
  const started = Date.now();
  assert.match(scan([wide]).failure, /could not be scanned because Git configuration for '.*wide' includes more than 64 files/);
  assert.ok(Date.now() - started < 5000);
});

test('include limits count each repository, and a scan that stops names the cause', {skip:process.platform === 'win32'}, async t => {
  const {realpathSync} = await import('node:fs');
  const {bwrapArguments, workspaceProtected} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-repo-includes-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work');
  mkdirSync(home);
  // Seventy repositories each include their own tracked config: 70 include
  // files in all, one for each repository.
  const repos = count => { for (let i = 0; i < count; i++) {
    mkdirSync(join(work, `p${i}/.git`), {recursive:true});
    writeFileSync(join(work, `p${i}/.gitconfig`), '[core]\n\tautocrlf = input\n');
    writeFileSync(join(work, `p${i}/.git/config`), '[include]\n\tpath = ../.gitconfig\n');
  } };
  repos(70);
  const fits = workspaceProtected([work]);
  assert.equal(fits.failure, undefined);
  assert.ok(fits.git.includes(join(work, 'p69/.gitconfig')));
  // A whole scan reads at most 256.
  repos(260);
  const many = workspaceProtected([work]);
  assert.match(many.failure, /because Git configuration in the workspace includes more than 256 files/);
  assert.throws(() => bwrapArguments(home, [], [work]), /could not finish because Git configuration in the workspace includes more than 256 files\. Retry with full_access/);
});

test('a global core.hooksPath is protected in each worktree inside the workspace, and a missing one asks on Linux', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-global-hooks-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), xdg = join(base, 'xdg');
  gitInit(join(work, 'app'));
  gitInit(join(work, 'lib'), [['core.hooksPath', 'tools/hooks']]);
  for (const path of [home, join(work, 'app/.githooks'), join(work, 'lib/tools'), join(xdg, 'git')]) mkdirSync(path, {recursive:true});
  writeFileSync(join(xdg, 'git/config'), `[include]\n\tpath = more\n[core]\n\thooksPath = .githooks\n`);
  writeFileSync(join(xdg, 'git/more'), `[core]\n\thooksPath = ${join(base, 'outside-hooks')}\n`);
  const run = (code, cwd = work) => {
    const script = `const {bwrapArguments, sandboxProfile, workspaceProtected}=await import(${JSON.stringify(new URL('./isolation.ts', import.meta.url).href)}); const {writeDenial}=await import(${JSON.stringify(new URL('./extension.ts', import.meta.url).href)}); const [home, work] = process.argv.slice(1); ${code}`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, home, cwd], {encoding:'utf8', timeout:20000, env:{...process.env, GIT_CONFIG_GLOBAL:join(xdg, 'git/config')}});
    assert.equal(result.status, 0, result.stderr || String(result.signal));
    return JSON.parse(result.stdout);
  };
  const scanned = run('console.log(JSON.stringify({git: workspaceProtected([work]).git, hook: writeDenial(work + "/app/.githooks/pre-commit", work, home), notes: writeDenial(work + "/app/notes", work, home), profile: sandboxProfile(home, [], [work])}))');
  // The user's own setting names app/.githooks and lib/.githooks; the absolute
  // folder outside the workspace is read-only to commands already.
  for (const path of ['app/.githooks', 'lib/.githooks', 'lib/tools/hooks']) assert.ok(scanned.git.includes(join(work, path)), path);
  assert.ok(!scanned.git.includes(join(base, 'outside-hooks')));
  assert.match(scanned.hook, /read-only/);
  assert.equal(scanned.notes, undefined);
  assert.ok(scanned.profile.includes(`(subpath ${JSON.stringify(join(work, 'app/.githooks'))})`));
  // lib/tools/hooks is missing and pins lib/tools, a folder inside the
  // repository. lib/.githooks is missing too and would pin the whole lib
  // repository, so the command asks, and creating it is the fix, whether lib is
  // the workspace or a repository inside it.
  const attempt = 'try { console.log(JSON.stringify({args: bwrapArguments(home, [], [work])})); } catch (error) { console.log(JSON.stringify({error: error.message})); }';
  const lib = join(work, 'lib');
  for (const cwd of [work, lib]) {
    const {error} = run(attempt, cwd);
    assert.match(error, /does not exist yet.*retry with full_access.*mkdir -p/);
    assert.ok(error.includes(`mkdir -p '${join(lib, '.githooks')}'`), error);
    assert.ok(!error.includes(join(lib, 'tools')), error);
  }
  mkdirSync(join(lib, '.githooks'));
  for (const cwd of [work, lib]) {
    const {args} = run(attempt, cwd);
    assert.ok(args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === join(lib, '.githooks')));
    assert.ok(args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === join(lib, 'tools')));
    assert.ok(!args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === lib));
    if (cwd === work) assert.ok(args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === join(work, 'app/.githooks')));
  }
  // The missing external include applies only in lib. It must not block
  // ordinary commands in the sibling checkout.
  writeFileSync(join(xdg, 'git/config'), `[includeIf "gitdir:${lib}/"]\n\tpath = optional.conf\n`);
  const local = attempt.replace('[work]', '"local", [work]');
  assert.ok(run(local, join(work, 'app')).args);
  assert.match(run(local, lib).error, /optional\.conf.*does not exist yet/);
  writeFileSync(join(xdg, 'git/config'), '[include]\n\tpath = optional.conf\n');
  assert.ok(run(local, lib).args);
  gitConfig(lib, 'include.path', join(xdg, 'git/optional.conf'));
  assert.match(run(local, lib).error, /optional\.conf.*does not exist yet/);
});

test('Git configuration files follow GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM', async () => {
  const {globalGitConfigs} = await import('./isolation.ts');
  assert.deepEqual(globalGitConfigs({HOME:'/h'}), ['/h/.gitconfig', '/h/.config/git/config', '/etc/gitconfig', '/opt/homebrew/etc/gitconfig', '/usr/local/etc/gitconfig']);
  assert.deepEqual(globalGitConfigs({HOME:'/h', XDG_CONFIG_HOME:'/x', GIT_CONFIG_SYSTEM:'/s'}), ['/h/.gitconfig', '/x/git/config', '/s']);
  assert.deepEqual(globalGitConfigs({HOME:'/h', GIT_CONFIG_GLOBAL:'/g', GIT_CONFIG_NOSYSTEM:'1'}), ['/g']);
  assert.deepEqual(globalGitConfigs({GIT_CONFIG_GLOBAL:'relative', GIT_CONFIG_NOSYSTEM:'false', GIT_CONFIG_SYSTEM:'/s'}), ['/s']);
});

test('a missing target never pins a repository folder, and links to Git metadata are locked or ask', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync, symlinkSync} = await import('node:fs');
  const {bwrapArguments, sandboxProfile, workspaceProtected, lockedGit} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-pin-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work');
  // The workspace's own repository includes a missing file, a nested repository
  // names a missing hooks folder, and husky's .husky/_ is missing inside .husky.
  gitInit(work, [['include.path', '../.gitconfig.local']]);
  gitInit(join(work, 'app'), [['core.hooksPath', '.githooks']]);
  gitInit(join(work, 'lib'), [['core.hooksPath', '.husky/_']]);
  for (const path of [home, join(work, 'app/src'), join(work, 'lib/.husky')]) mkdirSync(path, {recursive:true});
  const binds = args => args.flatMap((arg, i) => arg === '--ro-bind' && args[i + 1] !== '/dev/null' ? [args[i + 1]] : []);
  let error;
  try { bwrapArguments(home, [], [work]); } catch (caught) { error = caught.message; }
  // One message names both targets and creates each as Git reads it.
  assert.ok(error.includes(`'${join(work, '.gitconfig.local')}', '${join(work, 'app/.githooks')}'`) || error.includes(`'${join(work, 'app/.githooks')}', '${join(work, '.gitconfig.local')}'`), error);
  assert.ok(error.includes(`mkdir -p '${join(work, 'app/.githooks')}' && touch '${join(work, '.gitconfig.local')}'`), error);
  assert.match(error, /do not exist yet.*retry with full_access/);
  assert.ok(!error.includes('.husky'), error);
  // The same scan with the nested repository as the workspace.
  assert.throws(() => bwrapArguments(home, [], [join(work, 'app')]), /app\/\.githooks/);
  writeFileSync(join(work, '.gitconfig.local'), '');
  mkdirSync(join(work, 'app/.githooks'));
  const args = bwrapArguments(home, [], [work]);
  for (const path of ['app/.githooks', 'lib/.husky', '.gitconfig.local']) assert.ok(binds(args).includes(join(work, path)), path);
  for (const path of ['', 'app', 'lib']) assert.ok(!binds(args).includes(join(work, path)), path);
  // A bare repository's own folder is Git metadata already, so a missing
  // hooks folder inside it pins nothing new.
  const bare = join(work, 'bare.git');
  for (const path of [join(bare, 'objects')]) mkdirSync(path, {recursive:true});
  writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(bare, 'config'), '[core]\n\thooksPath = hooks\n');
  assert.ok(binds(bwrapArguments(home, [], [work])).includes(bare));
  // A .git entry or hooks folder that is a link inside the workspace could be
  // replaced: bubblewrap asks, and Seatbelt locks the link and its target.
  mkdirSync(join(work, 'store/linked-git'), {recursive:true});
  mkdirSync(join(work, 'linked'));
  symlinkSync('../store/linked-git', join(work, 'linked/.git'));
  mkdirSync(join(work, 'store/hooks'));
  symlinkSync('../store/hooks', join(work, 'app/hooks-link'));
  gitConfig(join(work, 'app'), 'core.hooksPath', 'hooks-link');
  const scan = workspaceProtected([work]);
  assert.deepEqual([...scan.links].sort(), [join(work, 'app/hooks-link'), join(work, 'linked/.git')]);
  assert.throws(() => bwrapArguments(home, [], [work]), /symbolic links.*app\/hooks-link.*linked\/\.git.*retry with full_access/s);
  const locked = lockedGit(scan, [work]);
  for (const path of ['app/hooks-link', 'linked/.git', 'store/hooks', 'store/linked-git']) assert.ok(locked.includes(join(work, path)), path);
  if (process.platform === 'darwin') {
    const profile = sandboxProfile(home, [], [work]);
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', command], {cwd:work, encoding:'utf8'});
    for (const command of ['rm linked/.git', 'mv linked/.git linked/moved', 'rm app/hooks-link', 'mv app/hooks-link app/moved', 'echo x > store/hooks/pre-commit', 'echo x > app/hooks-link/pre-commit']) {
      const result = run(command);
      assert.notEqual(result.status, 0, command);
      assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/);
    }
    assert.equal(run('echo ok > app/src/notes; cat app/src/notes').stdout, 'ok\n');
  }
});

test('links inside Git metadata lock their targets, links before a .. are found, and only locked targets hold a missing one', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync, symlinkSync} = await import('node:fs');
  const {bwrapArguments, sandboxProfile, workspaceProtected} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-metadata-links-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work');
  gitInit(work);
  for (const path of [home, join(work, '.githooks'), join(work, 'src')]) mkdirSync(path, {recursive:true});
  // .git/hooks and .git/config are links to tracked files the command can write.
  for (const name of ['config', 'hooks']) rmSync(join(work, '.git', name), {recursive:true});
  writeFileSync(join(work, 'repo.gitconfig'), '[core]\n\tbare = false\n');
  symlinkSync('../repo.gitconfig', join(work, '.git/config'));
  symlinkSync('../.githooks', join(work, '.git/hooks'));
  const binds = args => args.flatMap((arg, i) => arg === '--ro-bind' && args[i + 1] !== '/dev/null' ? [args[i + 1]] : []);
  // The links sit in .git, which is locked, so nothing asks.
  const args = bwrapArguments(home, [], [work]);
  for (const path of ['.git', '.githooks', 'repo.gitconfig']) assert.ok(binds(args).includes(join(work, path)), path);
  assert.ok(!binds(args).includes(work));
  if (process.platform === 'darwin') {
    const profile = sandboxProfile(home, [], [work]);
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', command], {cwd:work, encoding:'utf8'});
    for (const command of ['echo x > .githooks/pre-commit', 'echo x > .git/hooks/pre-commit', 'printf "[core]\\n\\thooksPath = /tmp/x\\n" >> repo.gitconfig', 'rm repo.gitconfig', 'mv .githooks moved']) {
      const result = run(command);
      assert.notEqual(result.status, 0, command);
      assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/);
    }
    assert.equal(run('echo ok > src/notes; cat src/notes').stdout, 'ok\n');
  }
  // A dangling hooks link names a folder the command could create.
  rmSync(join(work, '.githooks'), {recursive:true});
  assert.throws(() => bwrapArguments(home, [], [work]), new RegExp(`does not exist yet.*mkdir -p '${join(work, '.githooks')}'`));
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(home, [], [work]), '/bin/bash', '-c', 'mkdir .githooks'], {cwd:work, encoding:'utf8'});
    assert.notEqual(result.status, 0);
  }
  mkdirSync(join(work, '.githooks'));
  // hooks-link/../hooks goes through the link's target, store/nested, to
  // store/hooks: the link is found although the path names app/hooks.
  const app = join(work, 'app');
  gitInit(app, [['core.hooksPath', 'hooks-link/../hooks']]);
  for (const path of [join(app, 'hooks'), join(work, 'store/nested'), join(work, 'store/hooks')]) mkdirSync(path, {recursive:true});
  symlinkSync('../store/nested', join(app, 'hooks-link'));
  const scan = workspaceProtected([work]);
  assert.deepEqual(scan.links, [join(app, 'hooks-link')]);
  assert.ok(scan.git.includes(join(work, 'store/hooks')));
  assert.throws(() => bwrapArguments(home, [], [work]), /symbolic link.*app\/hooks-link.*retry with full_access/);
  if (process.platform === 'darwin') {
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(home, [], [work]), '/bin/bash', '-c', command], {cwd:work, encoding:'utf8'});
    for (const command of ['echo x > store/hooks/pre-commit', 'rm app/hooks-link']) assert.notEqual(run(command).status, 0, command);
  }
  // hooksPath = / is never locked, so it cannot hold a missing .githooks that a
  // later setting chooses: the command asks instead of making the repository
  // read-only.
  const plain = join(base, 'plain');
  gitInit(plain, [['core.hooksPath', '/'], ['core.hooksPath', '.githooks']]);
  assert.throws(() => bwrapArguments(home, [], [plain]), new RegExp(`does not exist yet.*mkdir -p '${join(plain, '.githooks')}'`));
  mkdirSync(join(plain, '.githooks'));
  assert.ok(!binds(bwrapArguments(home, [], [plain])).includes(plain));
});

test('a nested repository made by git init keeps its relative hooks path in its own folder', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync} = await import('node:fs');
  const {bwrapArguments, sandboxProfile, workspaceProtected} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-nested-hooks-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), web = join(work, 'web'), api = join(work, 'api');
  mkdirSync(home);
  // husky sets core.hooksPath = .husky/_; another project uses .githooks.
  gitInit(web, [['core.hooksPath', '.husky/_']]);
  gitInit(api, [['core.hooksPath', '.githooks']]);
  mkdirSync(join(web, '.husky/_'), {recursive:true});
  const scan = workspaceProtected([work]);
  assert.deepEqual([...scan.worktrees].sort(), [api, web]);
  for (const path of [join(web, '.husky/_'), join(api, '.githooks')]) assert.ok(scan.git.includes(path), path);
  // The missing .githooks would pin the api repository, so Linux asks.
  assert.throws(() => bwrapArguments(home, [], [work]), new RegExp(`does not exist yet.*mkdir -p '${join(api, '.githooks')}'`));
  if (process.platform === 'darwin') {
    const run = (command, cwd) => spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(home, [], [work]), '/bin/bash', '-c', command], {cwd, encoding:'utf8'});
    for (const [cwd, command] of [[web, 'echo x > .husky/_/pre-commit'], [web, 'rm -r .husky/_'], [api, 'mkdir -p .githooks']]) {
      const result = run(command, cwd);
      assert.notEqual(result.status, 0, command);
      assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/);
    }
    assert.equal(run('echo ok > notes; cat notes', api).stdout, 'ok\n');
  }
  mkdirSync(join(api, '.githooks'));
  const args = bwrapArguments(home, [], [work]);
  const binds = args.flatMap((arg, i) => arg === '--ro-bind' && args[i + 1] !== '/dev/null' ? [args[i + 1]] : []);
  for (const path of [join(web, '.husky/_'), join(api, '.githooks'), join(web, '.git'), join(api, '.git')]) assert.ok(binds.includes(path), path);
  for (const path of [web, api, join(web, '.git/.husky'), join(api, '.git/.githooks')]) assert.ok(!binds.includes(path), path);
});

test('a link between Git metadata and its target in the workspace is locked or asks', async t => {
  const {spawnSync} = await import('node:child_process');
  const {realpathSync, symlinkSync} = await import('node:fs');
  const {bwrapArguments, sandboxProfile, workspaceProtected, lockedGit} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-metadata-chain-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const home = join(base, 'home'), work = join(base, 'work'), app = join(work, 'app');
  mkdirSync(home);
  // app/.git/hooks -> ../.githooks -> store/hooks: .githooks could be pointed
  // somewhere writable, so it is part of the protected path.
  gitInit(app);
  rmSync(join(app, '.git/hooks'), {recursive:true});
  mkdirSync(join(app, 'store/hooks'), {recursive:true});
  symlinkSync('../.githooks', join(app, '.git/hooks'));
  symlinkSync('store/hooks', join(app, '.githooks'));
  const scan = workspaceProtected([work]);
  assert.deepEqual(scan.links, [join(app, '.githooks')]);
  assert.throws(() => bwrapArguments(home, [], [work]), /symbolic link.*app\/\.githooks.*retry with full_access/);
  const locked = lockedGit(scan, [work]);
  for (const path of ['.git', '.githooks', 'store/hooks']) assert.ok(locked.includes(join(app, path)), path);
  if (process.platform === 'darwin') {
    const run = command => spawnSync('/usr/bin/sandbox-exec', ['-p', sandboxProfile(home, [], [work]), '/bin/bash', '-c', command], {cwd:app, encoding:'utf8'});
    for (const command of ['rm .githooks', 'ln -sfn src .githooks', 'mv .githooks moved', 'echo x > store/hooks/pre-commit']) {
      const result = run(command);
      assert.notEqual(result.status, 0, command);
      assert.doesNotMatch(result.stderr, /sandbox_(init|apply)/);
    }
    assert.equal(run('echo ok > notes; cat notes').stdout, 'ok\n');
  }
});

test('the scan reads a bounded number of entries, so a huge flat folder makes it incomplete', async t => {
  const {realpathSync} = await import('node:fs');
  const {workspaceProtected} = await import('./isolation.ts');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hexbot-entries-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const work = join(base, 'work');
  mkdirSync(join(work, 'flat'), {recursive:true});
  // Three folders allow 150 entries.
  for (let i = 0; i < 140; i++) writeFileSync(join(work, 'flat', String(i)), '');
  assert.equal(workspaceProtected([work], 3).exhausted, false);
  for (let i = 140; i < 150; i++) writeFileSync(join(work, 'flat', String(i)), '');
  assert.equal(workspaceProtected([work], 3).exhausted, true);
});
