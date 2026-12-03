import assert from 'node:assert/strict';
import { extractToolOutput, readableToolOutput, toolArgRows, toolSummary } from '../internal/webfs/web/js/tool-display.js';

const terminalRaw = JSON.stringify({ output: 'BUILD_SUCCEEDED\ncommit=abc123', exit_code: 0, error: null });
assert.equal(readableToolOutput(terminalRaw), 'BUILD_SUCCEEDED\ncommit=abc123');

const searchRaw = JSON.stringify({ total_count: 2, matches_text: '/tmp/a.go\n  8: match\n/tmp/b.go\n  3: match' });
assert.equal(readableToolOutput(searchRaw), '/tmp/a.go\n  8: match\n/tmp/b.go\n  3: match');

const visionRaw = JSON.stringify({ success: true, analysis: '箭头为黑色，不是橙色。' });
assert.equal(readableToolOutput(visionRaw), '箭头为黑色，不是橙色。');

const todoRaw = JSON.stringify({ todos: [
  { id: 'a', content: '检查页面', status: 'completed' },
  { id: 'b', content: '提交修复', status: 'in_progress' },
] });
assert.equal(readableToolOutput(todoRaw), '✓ 检查页面\n→ 提交修复');

const item = { output: [{ text: terminalRaw, type: 'input_text' }] };
assert.equal(extractToolOutput(item), terminalRaw);
assert.equal(readableToolOutput(extractToolOutput(item)), 'BUILD_SUCCEEDED\ncommit=abc123');

assert.equal(toolSummary('read_file', JSON.stringify({ path: '/tmp/a.go', offset: 1 })), 'Read /tmp/a.go');
assert.equal(toolSummary('read_file', JSON.stringify({ path: '/tmp/a.go', offset: 1 }), 'zh-CN'), '读取 /tmp/a.go');
assert.equal(toolSummary('terminal', JSON.stringify({ command: 'go test ./...' })), 'Run command: go test ./...');
assert.equal(toolSummary('terminal', JSON.stringify({ command: 'set -e\ngo test ./...\ngit diff --check' }), 'zh-CN'), '执行命令：set -e（共 3 步）');
const longOutput = JSON.stringify({ output: 'x'.repeat(13000), exit_code: 0 });
assert.match(readableToolOutput(longOutput), /Result truncated/);
assert.match(readableToolOutput(longOutput, 12000, 'zh-CN'), /已截断/);
assert.deepEqual(toolArgRows(JSON.stringify({ path: '/tmp/a.go', offset: 1 })), [
  { label: 'File', value: '/tmp/a.go' },
  { label: 'Start', value: '1' },
]);
assert.deepEqual(toolArgRows(JSON.stringify({ path: '/tmp/a.go', offset: 1 }), 'zh-CN'), [
  { label: '文件', value: '/tmp/a.go' },
  { label: '起始', value: '1' },
]);

console.log('tool display tests passed');
