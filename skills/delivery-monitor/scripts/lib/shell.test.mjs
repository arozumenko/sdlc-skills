// The commands an agent typed, one by one, each with the folder it ran in. Text inside quotes, here-documents and comments is not a command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleCommands } from './shell.mjs';

const at = (text, cwd = '/p') => simpleCommands(text, cwd).map((c) => [c.dir, c.argv.join(' ')]);
const cases = {
  'one command': ['git commit -m x', [['/p', 'git commit -m x']]],
  'a folder change holds for the rest': ['cd /w && git add -A; git commit -qm x\ngit push', [['/w', 'git add -A'], ['/w', 'git commit -qm x'], ['/w', 'git push']]],
  'relative and quoted folders': ['cd "my dir"/a && cd .. && ls', [['/p/my dir', 'ls']]],
  'a subshell keeps its folder to itself': ['(cd /w && git status); pwd', [['/w', 'git status'], ['/p', 'pwd']]],
  'a folder in an unknown variable is unknown, until the next absolute one': ['cd $X && git commit -m a; cd /k; ls', [[null, 'git commit -m a'], ['/k', 'ls']]],
  'a variable set in the same text is known': ['W=/w/one\ncd "$W" && cd ${W}/b && ls', [['/w/one/b', 'ls']]],
  'separators inside quotes are text': [`git commit -m "a; b && git push | c" -m 'd\n git push'`, [['/p', 'git commit -m a; b && git push | c -m d\n git push']]],
  'a here-document is text': ["git commit -q -F - <<'EOF' && git push\nfix: x\n\ngit commit -m fake\nEOF\nls", [['/p', 'git commit -q -F -'], ['/p', 'git push'], ['/p', 'ls']]],
  'a here-document inside a substitution is one argument': ['git commit -m "$(cat <<\'EOF\'\nfix: it\'s "here" (now)\n\ngit push\nEOF\n)" && git push', [['/p', 'git commit -m fix: it\'s "here" (now)\n\ngit push'], ['/p', 'git push']]],
  'an indented here-document': ['cat <<-EOF > f\n\tgit push\n\tEOF\nls', [['/p', 'cat'], ['/p', 'ls']]],
  'a comment is not a command': ['ls # git push\n# git commit -m x\npwd', [['/p', 'ls'], ['/p', 'pwd']]],
  'pipes, redirections and assignments': ['A=1 git commit -m x 2>&1 | tail -1 > /dev/null', [['/p', 'git commit -m x'], ['/p', 'tail -1']]],
  'a line continuation': ['git commit \\\n  -m x', [['/p', 'git commit -m x']]],
  'if, then and braces are not commands': ['if git diff --quiet; then { git push; }; fi', [['/p', 'git diff --quiet'], ['/p', 'git push']]],
  'a script given to a shell': [`cd /w && bash -lc 'git add -A && git commit -m "x y"'`, [['/w', 'git add -A'], ['/w', 'git commit -m x y']]],
  'a wrapped command': ['timeout -k 5 60 npm test; env CI=1 npm run build', [['/p', 'npm test'], ['/p', 'npm run build']]],
  'cd - and a bare cd are unknown': ['cd /w; cd -; ls', [[null, 'ls']]],
  'an unclosed quote ends quietly': ['git commit -m "x', [['/p', 'git commit -m x']]],
};
for (const [name, [text, want]] of Object.entries(cases)) test(name, () => assert.deepEqual(at(text), want));

test('a command in a loop is marked, since it may run many times', () => {
  const c = simpleCommands('for f in a b; do git commit -m "$f"; done; git push', '/p');
  assert.deepEqual(c.map((x) => [x.argv[1], x.loop]), [['commit', true], ['push', false]]);
});
test('the here-document a command reads is kept beside it', () => {
  const c = simpleCommands("cat <<A; git commit -F - <<'B' && git push\none\nA\ntwo\nB\n", '/p');
  assert.deepEqual(c.map((x) => x.input()), ['one', 'two', null]);
});
test('an argument with a value that is not known is marked', () => {
  const [c] = simpleCommands('git commit -m "$MSG" -q', '/p');
  assert.deepEqual(c.known, [true, true, true, false, true]);
});
test('which commands ran for certain when the whole text succeeded', () => {
  const ran = (text) => simpleCommands(text, '/p').filter((c) => c.argv[0] === 'x').map((c) => c.ran);
  for (const text of ['x', 'x | head', 'a; x', 'a\nx; b', 'cd /q && x; b', 'V=1 && x | y; b', 'a && x', '{ a; x; }', 'cd q && { a; x; }; b', 'a || { b; exit 1; }; x', 'a && b && x | head', 'x || true', 'if x; then a; fi', '(cd q && x); b', "bash -c 'x'"]) assert.deepEqual(ran(text), [true], text);
  for (const text of ['false && x || true', 'a && x; b', 'a || x', 'a || { b; x; }', 'a || { b; x; }; c', '{ a; } && x || true', 'if a; then x; fi', 'if a; then b; else x; fi', 'for i in $L; do x; done', 'while a; do x; done', 'exit 0; x', 'f() { x; }; a', "a && bash -c 'x'; b"]) assert.deepEqual(ran(text), [false], text);
});

test('what a command that may not have run set is unknown afterwards', () => {
  const last = (text) => { const c = simpleCommands(text, '/p').at(-1); return [c.dir, c.argv[1], c.known[1]]; };
  for (const text of ['n=7\nif false; then n=8; fi\nx "$n"', 'n=7; false && n=8; x "$n"', 'n=7; true || n=8; x "$n"', 'n=7; for i in 1; do n=8; done; x "$n"']) assert.equal(last(text)[2], false, text);
  assert.deepEqual(last('n=7; (n=8); x "$n"'), ['/p', '7', true]); assert.deepEqual(last('a && n=8 && x "$n"'), ['/p', '8', true]); assert.deepEqual(last('cd /w && n=8; x "$n"'), ['/w', '8', true]);
  assert.equal(last('if a; then cd /w; fi; x 1')[0], null); assert.equal(last('a && cd /w; x 1')[0], null); assert.equal(last('if a; then cd /w && x 1; fi')[0], '/w'); assert.equal(last('if a; then cd /w; else x 1; fi')[0], null);
});
test('an exit that may have ended the text with success, and a case: nothing after or in them is certain', () => {
  const ran = (text) => simpleCommands(text, '/p').find((c) => c.argv[0] === 'x').ran;
  for (const text of ['if a; then exit 0; fi; x', 'a && exit; x', 'case v in y) x;; esac', 'case v in\n  y) x ;;\nesac']) assert.equal(ran(text), false, text);
  for (const text of ['cd /q || exit 1; x', 'if a; then exit 2; fi; x']) assert.equal(ran(text), true, text);
});
test('several assignments on one line all count', () => assert.deepEqual(simpleCommands('n=7\nn=8 other=yes\nx "$n" "$other"', '/p')[0].argv, ['x', '8', 'yes']));
test('an assignment from a command, and a cd that hides its error, may have failed', () => {
  const ran = (text) => simpleCommands(text, '/p').find((c) => c.argv[0] === 'x').ran;
  for (const text of ['r=$(false) && x; true', 'cd q 2>/dev/null && x; true', 'cd q &>/dev/null && x; true']) assert.equal(ran(text), false, text); for (const text of ['r=1 && x; true', 'r=$(a); x; true', 'cd q && x; true', 'cd q 2>/dev/null; x']) assert.equal(ran(text), true, text);
});
test('a subshell may have failed', () => assert.equal(simpleCommands('(false) && x; true', '/p').find((c) => c.argv[0] === 'x').ran, false));
