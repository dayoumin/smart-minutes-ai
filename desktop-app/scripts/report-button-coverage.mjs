// Compares the controls the checks showed with the ones they pressed (see buttonCoverage.mjs), and fails when a
// control written in src/ was on screen but never pressed. Usage: node scripts/report-button-coverage.mjs <directory>...
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shown but not pressed on purpose. Give the reason; remove the line when a check presses it.
const NOT_PRESSED = new Map([
  ['설정 › ecomarine@korea.kr', 'opens the mail program'],
  ['${record.title}, ${dateLabel} 회의록 메뉴 › 폴더 이동', 'opens under the mouse or with the right arrow key; meeting-archive-flow checks both'],
  ['연결 프로그램 설치 › 작업을 마치고 작성 중인 내용을 저장했습니다.', 'the same box as in the update window, which is pressed'],
  ['연결 문제 해결', 'the same action as 문제해결, which is pressed'],
  ['설정 › 연결 프로그램 실행', 'the same action as on the first screen, which is pressed there with a stand-in for the program on this PC'],
  ['설정 › 업데이트 안내', 'the same button as 설치 안내, which is pressed'],
  ['복원 알림 닫기', 'the same button as 삭제 알림 닫기, which is pressed'],
  ['주요 용어 편집 (${termCount}개)', 'the same button as 주요 용어 편집, which is pressed'],
]);

const directories = process.argv.slice(2);
assert.ok(directories.length, 'Pass the directory given to BUTTON_COVERAGE_DIR.');
const src = fileURLToPath(new URL('../src/', import.meta.url));
const source = readdirSync(src, { recursive: true })
  .filter(name => /\.tsx?$/.test(name) && !/stories|\.test\./.test(name))
  .map(name => readFileSync(join(src, name), 'utf8')).join('\n');
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `${name} 용어 삭제` names one control whatever the name is.
const templates = [...new Set([...source.matchAll(/`([^`\n]*\$\{[^`\n]*)`/g)].map(match => match[1]))]
  .map(text => ({ text, parts: text.split(/\$\{(?:[^{}]|\{[^{}]*\})*\}/) }))
  .filter(({ parts }) => parts.join('').replace(/[^가-힣]/g, '').length >= 3)
  .map(({ text, parts }) => ({ text, pattern: new RegExp(`^${parts.map(escape).join('.+')}$`) }));
// A file or model name in front of an action is written in too many ways to match, so the action itself counts.
const action = /^.+ ((?:AI 모델 |음성 인식 모델 )?(?:받기|중지|이어받기)|제거|제거 확인|삭제 확인|변경|더 보기)$/;
const known = new Map();
const controlOf = label => {
  if (!known.has(label)) {
    const literal = new RegExp(`(^|['"\`>]|\\n)\\s*${escape(label)}\\s*(['"\`<{]|\\r?\\n|$)`).test(source);
    known.set(label, literal ? label : templates.find(({ pattern }) => pattern.test(label))?.text
      ?? (/ 추가$/.test(label) ? label : action.test(label) ? `… ${label.match(action)[1]}` : null));
  }
  return known.get(label);
};

// 취소 in one dialog says nothing about 취소 in another, so the page, the sidebar and every dialog or menu with
// its own name count separately. 앱 메뉴 is the sidebar of a narrow window.
const nameOf = (place, control) => {
  if (place === '본문') return control;
  const owner = place === '앱 메뉴' ? '왼쪽 메뉴' : controlOf(place) ?? (place === '왼쪽 메뉴' ? place : '이름 없는 창');
  return `${owner} › ${control}`;
};

const shown = new Map();
const pressed = new Set();
let files = 0;
for (const directory of directories) {
  for (const name of readdirSync(directory).filter(value => value.endsWith('.json'))) {
    files += 1;
    const { script, entries } = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    for (const { event, place, label } of entries) {
      const written = controlOf(label);
      if (!written) continue; // A meeting title or other test data.
      const control = nameOf(place, written);
      if (event === 'pressed') pressed.add(control);
      else if (!shown.has(control)) shown.set(control, `${place} (${script})`);
    }
  }
}
assert.ok(files > 0 && shown.size > 100, `Only ${shown.size} controls were recorded in ${files} file(s); the checks did not run with BUTTON_COVERAGE_DIR.`);
const missing = [...shown].filter(([control]) => !pressed.has(control) && !NOT_PRESSED.has(control));
const settled = [...NOT_PRESSED.keys()].filter(control => pressed.has(control));
console.log(`Controls shown: ${shown.size}, pressed: ${[...shown.keys()].filter(control => pressed.has(control)).length}, not pressed on purpose: ${NOT_PRESSED.size}`);
for (const [control, where] of missing) console.log(`NOT PRESSED ${control} - ${where}`);
for (const control of settled) console.log(`PRESSED NOW, remove from the list: ${control}`);
if (missing.length || settled.length) process.exitCode = 1;
