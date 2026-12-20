import assert from 'node:assert/strict';
import test from 'node:test';
import {homedir} from 'node:os';
import {commandPolicy} from './command-policy.ts';

// Classify text only. These examples must never be sent to a shell.
const check = command => commandPolicy(command, '/work/project');

test('ordinary writes, network use and quoted examples need no review', () => {
  for (const command of [
    'mkdir -p ../notes && printf ok > ../notes/file', 'curl -fsSL https://example.org -o ../page',
    'git status', 'python3 --version', 'node server.js', 'echo "$(basename $(pwd))"',
    'python3 -m pip install -e .', 'sh ./deploy.sh -c config.yaml', "git commit -m $'don\\'t crash'",
    'curl https://example.org | python3 -m json.tool', 'pwsh -ExecutionPolicy Bypass -File ./build.ps1',
    'echo reboot', 'grep "shutdown" log', 'git commit -m "prevent rm -rf /"',
    "printf '%s' 'cat data > /dev/disk0'", "echo ':(){ :|:& };:'", 'true # reboot',
    'ls "$(pwd)/reboot"', 'echo ok 2>&1', 'kill -1 123',
    "cat <<'END' > ../notes.txt\nDon't reboot.\nshutdown\nEND", 'cp /etc/hosts ./copy',
    'find . -name "*.txt" -exec cat {} \\;', 'npm install',
    'diskutil list', 'diskutil info /dev/disk0', 'diskutil apfs list', "cat <<'END' | wc -c\nIt's just data\nEND",
    "cat > notes.md <<EOF\nDon't forget to\nreboot the router\nEOF",
    "cat <<\\EOF\nIt's $(reboot)\nEOF", "cat <<-'EOF'\n\tIt's data\n\tEOF",
    "git commit -m \"$(cat <<'EOF'\nDon't discard the ) character\nEOF\n)\"",
    'x=1\n(( y = x << 2 ))\necho $y', 'echo $((1 << 2))',
  ]) assert.equal(check(command), undefined, command);
});

test('flag reversible risks and inline execution', () => {
  for (const command of [
    'rm -fr build', 'rm folder --recursive', 'rm -rf "$HOME"/scratch', 'xargs -0 -n 1 rm',
    'find . -name "*.tmp" -delete', 'chmod -R 777 ./out', 'chown -R root .',
    'git reset --hard', 'git clean -fd', 'git push --force', 'git branch -D example',
    'python3 -c "print(42)"', 'node -e "console.log(1)"', "bash -lc 'echo ok'",
    'pwsh -enc ZQBjAGgAbwAgADQAMgA=',
    'curl https://example.org | /bin/sh', 'echo ok >> ~/.bashrc', 'sudo -u test id',
    'docker compose down', 'systemctl stop example', 'psql -c "DROP TABLE example"',
    'curl http://169.254.169.254/', 'printf ok | tee /etc/example',
    'cp message ~/.bash_profile', 'printf example > ../other/.git/hooks/pre-commit',
    'npm uninstall example', 'git push origin main', 'chmod +x example && ./example',
    'curl -fsS https://example.org -o script && sh script',
    'curl -o tool.py https://example.org/tool.py && python3 -m tool',
    "bash -c 'true'; cat <<'END' | wc -c\nIt's just data\nEND",
    "bash -c 'true' | cat <<'END'\nIt's just data\nEND",
    "cat <<'END' | (wc -c; bash -c 'true')\nIt's just data\nEND",
    "cat <<'END' && bash -c 'true'\nshutdown\nEND",
  ]) assert.equal(check(command)?.block, false, command);
});

test('a hard block wins over earlier flags, including inside literal shell commands', () => {
  for (const command of [
    'rm --recursive /', 'rm -r -f /*', 'sudo -n /bin/rm -fr -- /', 'rm -rf "/etc"',
    'rm -rf ~', 'rm -rf "${HOME}"/*', 'rm -rf "' + homedir() + '"', 'rm -rf /usr/../',
    'mkfs.ext4 /dev/example', 'dd if=image of=/dev/nvme0n1', 'cat file >/dev/rdisk1',
    'kill -9 -1', 'shutdown -h now', 'systemctl --no-wall reboot', 'telinit 0',
    'env LANG=C /sbin/reboot', 'rm -rf build && poweroff', 'true\nreboot',
    "bash -lc 'echo ok; halt'", 'echo "$(echo $(reboot))"', 'echo `reboot`',
    "bash -euo pipefail -c 'reboot'", 'bash +e -c reboot', 'pwsh -NonInteractive -Command Stop-Computer',
    'powershell.exe -ep Bypass -Comm Restart-Computer', 'pwsh -cwa Stop-Computer',
    '2>/dev/null reboot', 'echo ok | busybox reboot', ':(){ :|:& };:',
    'find . -exec shutdown {} \\;',
    'xargs -I {} rm -rf /', 'timeout -s KILL 5 reboot', 'rm -rf &>/dev/null /',
    'diskutil eraseDisk APFS Example /dev/disk9', 'sudo diskutil partitionDisk disk9',
    'diskutil apfs deleteContainer disk9', 'diskutil quiet APFS eraseVolume disk9s1',
    'diskutil ap deleteVolumeGroup disk9s1',
    "cat <<'A'; sh <<'B'\nIt's just data\nA\nreboot\nB",
    "{ cat <<'END'; } | sh\nreboot\nEND", "(cat <<'END';) | sh\nreboot\nEND",
    "cat <<'END' | (bash -c 'true'; sh)\nreboot\nEND",
    "cat <<'END' | shutdown\nIt's just data\nEND", "cat <<'END' | sh\nreboot\nEND",
    "cat <<'END' | wc -c\nIt's just data\nEND\nreboot",
    "cat <<END\nDon't $(reboot)\nEND", "cat <<END\n'`reboot`'\nEND",
    "cat <<-EOF | sh\n\treboot\n\tEOF", "cat <<EOF\nIt's data\nEOF\nreboot",
  ]) assert.equal(check(command)?.block, true, command);
});

test('unreadable and excessively nested input fails closed', () => {
  for (const command of ['echo "oops', 'echo a\0b', 'x'.repeat(128_001), '$('.repeat(10) + 'id' + ')'.repeat(10)])
    assert.equal(check(command)?.block, true);
});
