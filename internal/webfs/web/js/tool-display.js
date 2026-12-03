// Human-readable formatting for Hermes tool calls and results.
// The raw payload is preserved for the optional debugging disclosure, but the
// default view describes what the tool did and renders useful text rather than
// dumping transport JSON at the user.

const LABELS = {
  en: {
    path: 'File', target: 'Scope', file_glob: 'File type', pattern: 'Search',
    query: 'Query', command: 'Command', url: 'URL', image_url: 'Image',
    name: 'Name', action: 'Action', direction: 'Direction', question: 'Question',
    offset: 'Start', limit: 'Limit', timeout: 'Timeout', workdir: 'Directory',
  },
  'zh-CN': {
    path: '文件', target: '范围', file_glob: '文件类型', pattern: '搜索',
    query: '查询', command: '命令', url: '网址', image_url: '图片',
    name: '名称', action: '操作', direction: '方向', question: '问题',
    offset: '起始', limit: '数量', timeout: '超时', workdir: '目录',
  },
};

const TEXT = {
  en: {
    read: 'Read ', find_files: 'Find files: ', search: 'Search: ', run: 'Run command: ',
    edit: 'Edit ', write: 'Write ', load_skill: 'Load skill: ', update_todos: 'Update task list',
    analyze_image: 'Analyze image: ', open_page: 'Open page: ', steps: (n) => ` (${n} steps)`,
    arguments: 'Arguments', error: 'Error: ', truncated: '\n\n…Result truncated; expand “Raw data” to inspect the full output.',
    exit_code: 'Exit code: ', done: 'Done', pending: '○', in_progress: '→', completed: '✓',
  },
  'zh-CN': {
    read: '读取 ', find_files: '查找文件：', search: '搜索内容：', run: '执行命令：',
    edit: '修改 ', write: '写入 ', load_skill: '加载技能：', update_todos: '更新任务清单',
    analyze_image: '分析图片：', open_page: '打开网页：', steps: (n) => `（共 ${n} 步）`,
    arguments: '参数', error: '错误：', truncated: '\n\n…结果过长，已截断；展开“原始数据”查看完整内容。',
    exit_code: '退出码：', done: '完成', pending: '○', in_progress: '→', completed: '✓',
  },
};

function strings(locale = 'en') {
  return TEXT[locale] || TEXT.en;
}

function labels(locale = 'en') {
  return LABELS[locale] || LABELS.en;
}

export function parseJSON(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function short(value, max = 120) {
  let s;
  if (typeof value === 'string') s = value;
  else if (value == null) s = '';
  else {
    try { s = JSON.stringify(value); } catch { s = String(value); }
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function conciseCommand(command, locale) {
  const lines = String(command || '').split(/\n|\s*&&\s*|\s*;\s*/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) return '';
  if (lines.length === 1) return short(lines[0], 95);
  return short(lines[0], 72) + strings(locale).steps(lines.length);
}

export function toolSummary(name, rawArgs, locale = 'en') {
  const args = parseJSON(rawArgs) || {};
  const text = strings(locale);
  const label = labels(locale);
  switch (name) {
    case 'read_file': return text.read + short(args.path || label.path);
    case 'search_files': return (args.target === 'files' ? text.find_files : text.search) + short(args.pattern || '');
    case 'terminal': return text.run + conciseCommand(args.command || '', locale);
    case 'patch': return text.edit + short(args.path || label.path);
    case 'write_file': return text.write + short(args.path || label.path);
    case 'skill_view': return text.load_skill + short(args.name || '');
    case 'todo': return text.update_todos;
    case 'vision_analyze': return text.analyze_image + short(args.question || args.image_url || '');
    case 'browser_navigate': return text.open_page + short(args.url || '');
    default: {
      const first = Object.entries(args).find(([, value]) => value != null && value !== '');
      return first ? `${name} · ${label[first[0]] || first[0]}: ${short(first[1])}` : name;
    }
  }
}

export function toolArgRows(rawArgs, locale = 'en') {
  const args = parseJSON(rawArgs);
  const text = strings(locale);
  const label = labels(locale);
  if (!args || Array.isArray(args) || typeof args !== 'object') {
    return rawArgs ? [{ label: text.arguments, value: String(rawArgs) }] : [];
  }
  return Object.entries(args)
    .filter(([, value]) => value != null && value !== '' && value !== false)
    .map(([key, value]) => ({ label: label[key] || key, value: typeof value === 'string' ? value : JSON.stringify(value) }));
}

function unwrapContentArray(value) {
  if (!Array.isArray(value)) return value;
  const texts = value.map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object') return item.text || item.content || '';
    return '';
  }).filter(Boolean);
  return texts.length ? texts.join('\n') : value;
}

export function readableToolOutput(raw, max = 12000, locale = 'en') {
  const text = strings(locale);
  const label = labels(locale);
  const parsed = parseJSON(raw);
  if (!parsed || typeof parsed !== 'object') {
    const value = raw == null ? '' : String(raw);
    return value.length > max ? value.slice(0, max) + text.truncated : value;
  }

  // Hermes tool handlers commonly wrap their useful result in one of these
  // fields. Unwrap recursively until the user-facing text is reached.
  for (const key of ['output', 'content', 'analysis', 'message']) {
    if (parsed[key] != null && parsed[key] !== '') {
      const value = unwrapContentArray(parsed[key]);
      return readableToolOutput(value, max, locale);
    }
  }
  if (parsed.error) return text.error + short(parsed.error, 1000);
  if (parsed.matches_text) return String(parsed.matches_text);
  if (Array.isArray(parsed.files)) return parsed.files.join('\n');
  if (Array.isArray(parsed.matches)) return parsed.matches.map((x) => typeof x === 'string' ? x : short(x, 500)).join('\n');
  if (parsed.todos) {
    return parsed.todos.map((x) => `${x.status === 'completed' ? text.completed : x.status === 'in_progress' ? text.in_progress : text.pending} ${x.content || x.id}`).join('\n');
  }

  const rows = Object.entries(parsed)
    .filter(([key]) => !['success', 'exit_code', 'error'].includes(key))
    .map(([key, value]) => `${label[key] || key}: ${short(value, 600)}`);
  if (parsed.exit_code != null) rows.push(text.exit_code + parsed.exit_code);
  if (parsed.success === true && rows.length === 0) rows.push(text.done);
  return rows.join('\n') || short(parsed, 1000);
}

export function extractToolOutput(item) {
  if (!item) return '';
  const value = unwrapContentArray(item.output);
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}
