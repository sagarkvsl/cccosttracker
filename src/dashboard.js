const blessed = require('blessed');
const contrib = require('blessed-contrib');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { getAllSessions, filterSessions, aggregateByDay, aggregateByProject, aggregateByModel, getSessionsForDay, calculateCost, exportToJson, exportToCsv, PRICING } = require('./parser');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

async function launch() {
  const screen = blessed.screen({
    smartCSR: true,
    title: 'Claude Code Cost Tracker',
    fullUnicode: true,
    warnings: false,
  });

  // Loading
  const loadingBox = blessed.box({
    top: 'center', left: 'center', width: 50, height: 5,
    content: '\n    Loading sessions...',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, fg: 'cyan' },
  });
  screen.append(loadingBox);
  screen.render();

  // Parse data
  const sessions = await getAllSessions();
  const dailyData = aggregateByDay(sessions);
  const projectData = aggregateByProject(sessions);
  const sessionsSorted = [...sessions].sort((a, b) => b.totalCost - a.totalCost);

  const totals = {
    cost: sessions.reduce((s, x) => s + x.totalCost, 0),
    input: sessions.reduce((s, x) => s + x.totalInputTokens, 0),
    output: sessions.reduce((s, x) => s + x.totalOutputTokens, 0),
    cacheWrite: sessions.reduce((s, x) => s + x.totalCacheWriteTokens, 0),
    cacheRead: sessions.reduce((s, x) => s + x.totalCacheReadTokens, 0),
    sessions: sessions.length,
  };

  screen.remove(loadingBox);

  // ── MULTI-PAGE SYSTEM ──
  const pages = [];
  let currentPage = 0;

  // Page 1: Overview Dashboard
  pages.push({ name: 'Overview', build: () => buildOverviewPage(screen, totals, dailyData, projectData, sessionsSorted) });
  // Page 2: Sessions Explorer
  pages.push({ name: 'Sessions', build: () => buildSessionsPage(screen, sessionsSorted) });
  // Page 3: Project Deep Dive
  pages.push({ name: 'Projects', build: () => buildProjectsPage(screen, projectData, sessions) });
  // Page 4: Daily Analysis
  pages.push({ name: 'Daily', build: () => buildDailyPage(screen, dailyData, sessions) });
  // Page 5: Real-Time Monitor
  pages.push({ name: 'Live', build: () => buildLivePage(screen) });
  // Page 6: Export & Filter
  pages.push({ name: 'Export', build: () => buildExportPage(screen, sessions) });

  let currentWidgets = null;
  let cleanupFn = null;

  function renderPage(idx) {
    // Cleanup previous
    if (cleanupFn) { cleanupFn(); cleanupFn = null; }
    if (currentWidgets) {
      for (const w of currentWidgets) { screen.remove(w); }
    }

    currentPage = idx;
    const result = pages[idx].build();
    currentWidgets = result.widgets;
    cleanupFn = result.cleanup || null;

    // Add all widgets first
    for (const w of currentWidgets) { screen.append(w); }

    // Nav bar
    const nav = buildNavBar(pages, currentPage);
    screen.append(nav);
    currentWidgets.push(nav);

    // Footer
    const footer = blessed.box({
      bottom: 0, left: 0, width: '100%', height: 1,
      content: ' q: Quit | ←→/1-6: Pages | ↑↓/j/k: Scroll | Enter: Details | claudecost v2.0',
      style: { fg: 'gray' },
    });
    screen.append(footer);
    currentWidgets.push(footer);

    // Post-append: set chart data AFTER widgets are on screen
    if (result.postAppend) result.postAppend();

    if (result.focus) result.focus.focus();
    screen.render();
  }

  // Navigation
  screen.key(['right', 'l'], () => {
    renderPage((currentPage + 1) % pages.length);
  });
  screen.key(['left', 'h'], () => {
    renderPage((currentPage - 1 + pages.length) % pages.length);
  });
  screen.key(['1'], () => renderPage(0));
  screen.key(['2'], () => renderPage(1));
  screen.key(['3'], () => renderPage(2));
  screen.key(['4'], () => renderPage(3));
  screen.key(['5'], () => renderPage(4));
  screen.key(['6'], () => renderPage(5));
  screen.key(['q', 'C-c'], () => process.exit(0));

  renderPage(0);
}

// ── NAV BAR ──
function buildNavBar(pages, active) {
  const items = pages.map((p, i) => {
    const num = i + 1;
    if (i === active) return `{black-bg}{cyan-fg}{bold} ${num}:${p.name} {/bold}{/cyan-fg}{/black-bg}`;
    return `{gray-fg} ${num}:${p.name} {/gray-fg}`;
  });
  return blessed.box({
    top: 0, left: 0, width: '100%', height: 1,
    content: ' ' + items.join('{gray-fg} | {/gray-fg}') + '     {cyan-fg}←→ navigate{/cyan-fg}',
    tags: true,
    style: { bg: 'black' },
  });
}

// ═══════════════════════════════════════════
// PAGE 1: OVERVIEW DASHBOARD
// ═══════════════════════════════════════════
function buildOverviewPage(screen, totals, dailyData, projectData, sessionsSorted) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);

  // Summary bar
  const avgDaily = dailyData.length > 0 ? totals.cost / dailyData.length : 0;
  const maxDay = dailyData.reduce((max, d) => d.cost > max.cost ? d : max, { cost: 0, date: 'N/A' });

  const summary = blessed.box({
    top: 1, left: 0, width: '100%', height: 3,
    tags: true, border: { type: 'line' },
    label: ' Overview ',
    style: { border: { fg: 'cyan' }, label: { bold: true } },
    content: [
      `  {cyan-fg}{bold}Total Cost:{/bold}{/cyan-fg} {green-fg}$${totals.cost.toFixed(2)}{/green-fg}`,
      `  {cyan-fg}{bold}Sessions:{/bold}{/cyan-fg} ${totals.sessions}`,
      `  {cyan-fg}{bold}Avg Daily:{/bold}{/cyan-fg} $${avgDaily.toFixed(2)}`,
      `  {cyan-fg}{bold}Peak Day:{/bold}{/cyan-fg} ${maxDay.date} ($${maxDay.cost.toFixed(2)})`,
      `  {cyan-fg}{bold}Tokens:{/bold}{/cyan-fg} ${fmtNum(totals.input + totals.output + totals.cacheWrite + totals.cacheRead)}`,
    ].join('     '),
  });
  widgets.push(summary);

  // Sparkline-style cost trend using line chart
  const chartHeight = Math.max(Math.floor((h - 7) * 0.4), 6);
  const last30 = dailyData.slice(-30);
  const lineChart = contrib.line({
    top: 4, left: 0, width: Math.floor(w * 0.65), height: chartHeight,
    label: ' Cost Trend (30 Days) ',
    showLegend: false,
    xPadding: 3, xLabelPadding: 3,
    wholeNumbersOnly: false,
    border: { type: 'line' },
    style: { line: 'cyan', text: 'white', baseline: 'white', border: { fg: 'cyan' }, label: { bold: true } },
  });
  widgets.push(lineChart);

  // Top projects
  const projBox = blessed.list({
    top: 4, left: Math.floor(w * 0.65), width: w - Math.floor(w * 0.65), height: chartHeight,
    label: ' Top Projects ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true }, selected: { bg: 'black' } },
    padding: { left: 1 },
    mouse: true, keys: true, vi: true,
  });
  const projItems = projectData.slice(0, 15).map((p, i) => {
    const pct = totals.cost > 0 ? ((p.cost / totals.cost) * 100).toFixed(1) : '0.0';
    const barLen = totals.cost > 0 ? Math.max(1, Math.floor((p.cost / totals.cost) * 20)) : 0;
    const bar = '{cyan-fg}' + '█'.repeat(barLen) + '{/cyan-fg}';
    return `${pad(truncate(p.project, 22), 23)} ${pad('$' + p.cost.toFixed(2), 10)} ${bar} ${pct}%`;
  });
  projBox.setItems(projItems);
  widgets.push(projBox);

  // Bottom: Token breakdown + mini session list
  const bottomTop = 4 + chartHeight;
  const bottomHeight = Math.max(6, h - bottomTop - 2);

  // Token gauge-style display
  const tokenBox = blessed.box({
    top: bottomTop, left: 0, width: Math.floor(w * 0.35), height: bottomHeight,
    label: ' Token Usage ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true } },
    padding: { left: 1, top: 0 },
  });
  const totalTokens = totals.input + totals.output + totals.cacheWrite + totals.cacheRead;
  const tokenLines = [
    makeTokenBar('Input', totals.input, totalTokens, 'green'),
    makeTokenBar('Output', totals.output, totalTokens, 'yellow'),
    makeTokenBar('Cache Wr', totals.cacheWrite, totalTokens, 'cyan'),
    makeTokenBar('Cache Rd', totals.cacheRead, totalTokens, 'magenta'),
  ];
  tokenBox.setContent(tokenLines.join('\n'));
  widgets.push(tokenBox);

  // Mini top sessions
  const miniSessions = blessed.box({
    top: bottomTop, left: Math.floor(w * 0.35), width: w - Math.floor(w * 0.35), height: bottomHeight,
    label: ' Costliest Sessions (→ Page 2 for full list) ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true } },
    padding: { left: 1 },
    scrollable: true,
  });
  const sessionLines = sessionsSorted.slice(0, 15).map((s, i) => {
    const date = fmtDate(s.startedAt);
    const rank = String(i + 1).padStart(2);
    return `{gray-fg}${rank}.{/gray-fg} ${pad(truncate(s.project, 24), 25)} {green-fg}$${s.totalCost.toFixed(2).padStart(8)}{/green-fg}  ${fmtNum(s.totalOutputTokens).padStart(7)} out  {gray-fg}${date}{/gray-fg}`;
  });
  miniSessions.setContent(sessionLines.join('\n'));
  widgets.push(miniSessions);

  const postAppend = () => {
    lineChart.setData([{
      x: last30.map(d => d.date.slice(5)),
      y: last30.map(d => parseFloat(d.cost.toFixed(2))),
      style: { line: 'cyan' },
    }]);
  };

  return { widgets, postAppend };
}

// ═══════════════════════════════════════════
// PAGE 2: SESSIONS EXPLORER
// ═══════════════════════════════════════════
function buildSessionsPage(screen, sessionsSorted) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);

  const title = blessed.box({
    top: 1, left: 0, width: '100%', height: 1,
    content: `  {cyan-fg}{bold}All Sessions ({/bold}{/cyan-fg}{green-fg}${sessionsSorted.length}{/green-fg}{cyan-fg}{bold}){/bold}{/cyan-fg}  {gray-fg}↑↓ scroll | Enter: details | ESC: close detail{/gray-fg}`,
    tags: true,
  });
  widgets.push(title);

  const sessionList = blessed.list({
    top: 2, left: 0, width: '100%', height: h - 4,
    tags: true, keys: true, vi: true, mouse: true,
    interactive: true, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '█', track: { bg: 'black' }, style: { bg: 'cyan' } },
    border: { type: 'line' },
    style: {
      border: { fg: 'cyan' }, label: { bold: true },
      selected: { bg: 'cyan', fg: 'black', bold: true },
      item: { fg: 'white' },
    },
    padding: { left: 1 },
  });

  const COL = { rank: 5, proj: 26, cost: 12, input: 12, output: 12, cacheW: 12, cacheR: 12, model: 18, date: 12 };
  const headerLine = '{cyan-fg}{bold}' +
    pad('#', COL.rank) + pad('Project', COL.proj) + pad('Cost', COL.cost) +
    pad('Input', COL.input) + pad('Output', COL.output) +
    pad('Cache Wr', COL.cacheW) + pad('Cache Rd', COL.cacheR) +
    pad('Model', COL.model) + pad('Date', COL.date) +
    '{/bold}{/cyan-fg}';

  const listItems = [headerLine];
  for (let i = 0; i < sessionsSorted.length; i++) {
    const s = sessionsSorted[i];
    const line =
      pad(String(i + 1), COL.rank) +
      pad(truncate(s.project, COL.proj - 2), COL.proj) +
      `{green-fg}${pad('$' + s.totalCost.toFixed(2), COL.cost)}{/green-fg}` +
      pad(fmtNum(s.totalInputTokens), COL.input) +
      pad(fmtNum(s.totalOutputTokens), COL.output) +
      pad(fmtNum(s.totalCacheWriteTokens), COL.cacheW) +
      pad(fmtNum(s.totalCacheReadTokens), COL.cacheR) +
      `{gray-fg}${pad(truncate(s.model || '?', COL.model - 2), COL.model)}{/gray-fg}` +
      pad(fmtDate(s.startedAt), COL.date);
    listItems.push(line);
  }

  sessionList.setItems(listItems);
  sessionList.select(1);

  sessionList.on('select', (item, index) => {
    if (index === 0) return;
    const session = sessionsSorted[index - 1];
    if (session) showSessionDetail(screen, session);
  });

  widgets.push(sessionList);
  return { widgets, focus: sessionList };
}

// ═══════════════════════════════════════════
// PAGE 3: PROJECT DEEP DIVE
// ═══════════════════════════════════════════
function buildProjectsPage(screen, projectData, sessions) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);
  const totalCost = projectData.reduce((s, p) => s + p.cost, 0);

  const title = blessed.box({
    top: 1, left: 0, width: '100%', height: 1,
    content: `  {cyan-fg}{bold}Project Breakdown ({/bold}{/cyan-fg}{green-fg}${projectData.length} projects{/green-fg}{cyan-fg}{bold}){/bold}{/cyan-fg}`,
    tags: true,
  });
  widgets.push(title);

  // Cost distribution bar chart
  const topN = projectData.slice(0, 10);
  const barChart = contrib.bar({
    top: 2, left: 0, width: '100%', height: Math.min(12, Math.floor(h * 0.35)),
    label: ' Cost by Project ',
    barWidth: Math.max(6, Math.floor((w - 10) / topN.length) - 3),
    barSpacing: 2,
    maxHeight: Math.max(...topN.map(p => p.cost), 1),
    border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true } },
    barBgColor: 'cyan',
  });
  widgets.push(barChart);

  // Detailed project table
  const tableTop = 2 + Math.min(12, Math.floor(h * 0.35));
  const projList = blessed.list({
    top: tableTop, left: 0, width: '100%', height: h - tableTop - 2,
    tags: true, keys: true, vi: true, mouse: true,
    interactive: true, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '█', track: { bg: 'black' }, style: { bg: 'cyan' } },
    border: { type: 'line' },
    label: ' Project Details ',
    style: { border: { fg: 'cyan' }, label: { bold: true }, selected: { bg: 'cyan', fg: 'black' } },
    padding: { left: 1 },
  });

  const COL = { proj: 30, cost: 12, pct: 8, sess: 10, tokens: 14, bar: 25 };
  const header = '{cyan-fg}{bold}' +
    pad('Project', COL.proj) + pad('Cost', COL.cost) + pad('%', COL.pct) +
    pad('Sessions', COL.sess) + pad('Tokens', COL.tokens) + 'Distribution' +
    '{/bold}{/cyan-fg}';

  const items = [header];
  for (const p of projectData) {
    const pct = totalCost > 0 ? (p.cost / totalCost * 100) : 0;
    const barLen = Math.max(0, Math.floor(pct / 5));
    const bar = '{cyan-fg}' + '█'.repeat(barLen) + '░'.repeat(20 - barLen) + '{/cyan-fg}';
    items.push(
      pad(truncate(p.project, COL.proj - 2), COL.proj) +
      `{green-fg}${pad('$' + p.cost.toFixed(2), COL.cost)}{/green-fg}` +
      pad(pct.toFixed(1) + '%', COL.pct) +
      pad(String(p.sessions), COL.sess) +
      pad(fmtNum(p.tokens), COL.tokens) +
      bar
    );
  }
  projList.setItems(items);
  projList.select(1);
  widgets.push(projList);

  const postAppend = () => {
    barChart.setData({
      titles: topN.map(p => truncate(p.project.split('/').pop(), 10)),
      data: topN.map(p => parseFloat(p.cost.toFixed(0))),
    });
  };
  return { widgets, focus: projList, postAppend };
}

// ═══════════════════════════════════════════
// PAGE 4: DAILY ANALYSIS
// ═══════════════════════════════════════════
function buildDailyPage(screen, dailyData, sessions) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);

  const title = blessed.box({
    top: 1, left: 0, width: '100%', height: 1,
    content: `  {cyan-fg}{bold}Daily Cost Analysis ({/bold}{/cyan-fg}{green-fg}${dailyData.length} days{/green-fg}{cyan-fg}{bold}){/bold}{/cyan-fg}  {gray-fg}Enter: view day breakdown{/gray-fg}`,
    tags: true,
  });
  widgets.push(title);

  // Line chart for full history
  const lineChart = contrib.line({
    top: 2, left: 0, width: '100%', height: Math.min(14, Math.floor(h * 0.4)),
    label: ' Daily Cost History ',
    showLegend: false,
    xPadding: 3, xLabelPadding: 3,
    wholeNumbersOnly: false,
    border: { type: 'line' },
    style: { line: 'cyan', text: 'white', baseline: 'white', border: { fg: 'cyan' }, label: { bold: true } },
  });
  widgets.push(lineChart);

  // Daily breakdown list
  const listTop = 2 + Math.min(14, Math.floor(h * 0.4));
  const dailyList = blessed.list({
    top: listTop, left: 0, width: '100%', height: h - listTop - 2,
    tags: true, keys: true, vi: true, mouse: true,
    interactive: true, scrollable: true, alwaysScroll: true,
    scrollbar: { ch: '█', track: { bg: 'black' }, style: { bg: 'cyan' } },
    border: { type: 'line' },
    label: ' Day-by-Day (newest first) | Enter: details ',
    style: { border: { fg: 'cyan' }, label: { bold: true }, selected: { bg: 'cyan', fg: 'black' } },
    padding: { left: 1 },
  });

  const maxCost = Math.max(...dailyData.map(d => d.cost), 1);
  const COL2 = { date: 14, cost: 12, sess: 10, tokens: 14, bar: 30 };
  const header = '{cyan-fg}{bold}' +
    pad('Date', COL2.date) + pad('Cost', COL2.cost) + pad('Sessions', COL2.sess) +
    pad('Tokens', COL2.tokens) + 'Cost Bar' +
    '{/bold}{/cyan-fg}';

  const reversed = [...dailyData].reverse();
  const items = [header];
  for (const d of reversed) {
    const barLen = Math.max(1, Math.floor((d.cost / maxCost) * 30));
    const color = d.cost > maxCost * 0.8 ? 'red' : d.cost > maxCost * 0.5 ? 'yellow' : 'green';
    const bar = `{${color}-fg}` + '█'.repeat(barLen) + `{/${color}-fg}` + '░'.repeat(30 - barLen);
    items.push(
      pad(d.date, COL2.date) +
      `{green-fg}${pad('$' + d.cost.toFixed(2), COL2.cost)}{/green-fg}` +
      pad(String(d.sessions), COL2.sess) +
      pad(fmtNum(d.tokens), COL2.tokens) +
      bar
    );
  }
  dailyList.setItems(items);
  dailyList.select(1);

  // Enter: show day detail popup
  dailyList.on('select', (item, index) => {
    if (index === 0) return; // header
    const dayEntry = reversed[index - 1];
    if (!dayEntry) return;
    showDayDetail(screen, dayEntry.date, sessions);
  });

  widgets.push(dailyList);

  const postAppend = () => {
    lineChart.setData([{
      x: dailyData.map(d => d.date.slice(5)),
      y: dailyData.map(d => parseFloat(d.cost.toFixed(2))),
      style: { line: 'cyan' },
    }]);
  };
  return { widgets, focus: dailyList, postAppend };
}

// ═══════════════════════════════════════════
// PAGE 5: REAL-TIME MONITOR
// ═══════════════════════════════════════════
function buildLivePage(screen) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);
  const watchers = new Map();
  const fileSizes = new Map();
  let runningCost = 0;
  let msgCount = 0;
  let scanInterval = null;

  const title = blessed.box({
    top: 1, left: 0, width: '100%', height: 1,
    content: `  {cyan-fg}{bold}Real-Time Session Monitor{/bold}{/cyan-fg}  {gray-fg}Live cost tracking of active Claude Code sessions{/gray-fg}`,
    tags: true,
  });
  widgets.push(title);

  // Active sessions panel
  const activeBox = blessed.box({
    top: 2, left: 0, width: Math.floor(w * 0.4), height: 8,
    label: ' Active Sessions ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'green' }, label: { bold: true } },
    padding: { left: 1 },
  });
  widgets.push(activeBox);

  // Live stats
  const statsBox = blessed.box({
    top: 2, left: Math.floor(w * 0.4), width: w - Math.floor(w * 0.4), height: 8,
    label: ' Live Stats (this page) ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'yellow' }, label: { bold: true } },
    padding: { left: 1 },
  });
  widgets.push(statsBox);

  // Event log
  const eventLog = contrib.log({
    top: 10, left: 0, width: '100%', height: h - 12,
    label: ' Event Stream ',
    tags: true, fg: 'green',
    style: { border: { fg: 'green' }, label: { bold: true } },
    bufferLength: 200,
  });
  widgets.push(eventLog);

  eventLog.log('{cyan-fg}Scanning for active Claude Code sessions...{/cyan-fg}');

  function updateStats() {
    statsBox.setContent([
      '',
      `  {cyan-fg}{bold}Messages:{/bold}{/cyan-fg}   ${msgCount}`,
      `  {cyan-fg}{bold}Cost:{/bold}{/cyan-fg}       {green-fg}$${runningCost.toFixed(4)}{/green-fg}`,
      `  {cyan-fg}{bold}Watchers:{/bold}{/cyan-fg}   ${watchers.size}`,
    ].join('\n'));
    screen.render();
  }

  function findActiveSessions() {
    const sessionsDir = path.join(CLAUDE_DIR, 'sessions');
    const projectsDir = path.join(CLAUDE_DIR, 'projects');
    const results = [];

    try {
      const sessionFiles = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json'));
      for (const sf of sessionFiles) {
        const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, sf), 'utf-8'));
        try { process.kill(data.pid, 0); } catch (e) { continue; }

        // Convert cwd to folder name
        const folderName = data.cwd.replace(/\//g, '-');
        const folderPath = path.join(projectsDir, folderName);
        if (!fs.existsSync(folderPath)) continue;

        // Find most recently modified JSONL in this folder
        const jsonls = fs.readdirSync(folderPath).filter(f => f.endsWith('.jsonl'));
        if (jsonls.length === 0) continue;

        let newest = null;
        let newestMtime = 0;
        for (const jf of jsonls) {
          const fp = path.join(folderPath, jf);
          const mt = fs.statSync(fp).mtimeMs;
          if (mt > newestMtime) { newestMtime = mt; newest = fp; }
        }

        if (newest) {
          results.push({
            path: newest,
            pid: data.pid,
            cwd: data.cwd,
            project: folderName.replace(/^-Users-[^-]+-Documents-/, '').replace(/^-Users-[^-]+-/, ''),
          });
        }
      }
    } catch (e) {}
    return results;
  }

  function watchSession(info) {
    if (watchers.has(info.path)) return;

    try {
      fileSizes.set(info.path, fs.statSync(info.path).size);
    } catch (e) {
      fileSizes.set(info.path, 0);
    }

    eventLog.log(`{green-fg}● Watching:{/green-fg} {cyan-fg}${info.project}{/cyan-fg} (pid:${info.pid})`);

    const watcher = fs.watch(info.path, { persistent: false }, () => {
      try {
        const newSize = fs.statSync(info.path).size;
        const oldSize = fileSizes.get(info.path) || 0;
        if (newSize <= oldSize) return;

        const stream = fs.createReadStream(info.path, { start: oldSize, encoding: 'utf-8' });
        let buffer = '';
        stream.on('data', chunk => { buffer += chunk; });
        stream.on('end', () => {
          fileSizes.set(info.path, newSize);
          const lines = buffer.split('\n').filter(l => l.trim());
          for (const line of lines) {
            try {
              const entry = JSON.parse(line);
              const msg = entry.message;
              if (msg && typeof msg === 'object' && msg.usage) {
                const u = msg.usage;
                const cost = calculateCost(msg.model, u);
                runningCost += cost;
                msgCount++;
                const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
                const inp = u.input_tokens || 0;
                const out = u.output_tokens || 0;
                const cw = u.cache_creation_input_tokens || 0;
                const cr = u.cache_read_input_tokens || 0;

                eventLog.log(
                  `{gray-fg}${ts}{/gray-fg} ` +
                  `{cyan-fg}${truncate(info.project, 22)}{/cyan-fg} ` +
                  `{yellow-fg}${(entry.type || 'msg').padEnd(10)}{/yellow-fg} ` +
                  `in:{white-fg}${fmtNum(inp).padEnd(7)}{/white-fg} ` +
                  `out:{white-fg}${fmtNum(out).padEnd(7)}{/white-fg} ` +
                  `cw:{white-fg}${fmtNum(cw).padEnd(7)}{/white-fg} ` +
                  `cr:{white-fg}${fmtNum(cr).padEnd(7)}{/white-fg} ` +
                  `{green-fg}$${cost.toFixed(4)}{/green-fg}`
                );
                updateStats();
              } else if (entry.type === 'user') {
                const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
                const text = entry.message?.content?.[0]?.text || '';
                eventLog.log(
                  `{gray-fg}${ts}{/gray-fg} ` +
                  `{cyan-fg}${truncate(info.project, 22)}{/cyan-fg} ` +
                  `{blue-fg}user      {/blue-fg} ` +
                  `{gray-fg}${truncate(text, 60)}{/gray-fg}`
                );
                screen.render();
              }
            } catch (e) {}
          }
        });
      } catch (e) {}
    });

    watchers.set(info.path, watcher);
    updateActiveList();
  }

  function updateActiveList() {
    const lines = [];
    let i = 1;
    for (const [p] of watchers) {
      const proj = p.replace(/.*-Documents-/, '').replace(/\/[^/]+\.jsonl$/, '');
      lines.push(`  {green-fg}●{/green-fg} ${truncate(proj, 35)}`);
      i++;
    }
    if (lines.length === 0) lines.push('  {yellow-fg}No active sessions{/yellow-fg}');
    activeBox.setContent('\n' + lines.join('\n'));
    updateStats();
  }

  // Initial scan
  const active = findActiveSessions();
  for (const a of active) watchSession(a);
  if (active.length === 0) {
    eventLog.log('{yellow-fg}No active Claude Code sessions detected.{/yellow-fg}');
    eventLog.log('{gray-fg}Start a Claude Code session in another terminal to see live data.{/gray-fg}');
  }
  updateActiveList();

  // Periodic rescan
  scanInterval = setInterval(() => {
    const nowActive = findActiveSessions();
    for (const a of nowActive) watchSession(a);
    // Clean dead watchers
    for (const [p, w] of watchers) {
      if (!nowActive.some(a => a.path === p)) {
        w.close();
        watchers.delete(p);
        eventLog.log(`{red-fg}● Session ended:{/red-fg} ${path.basename(p, '.jsonl').slice(0, 8)}...`);
        updateActiveList();
      }
    }
  }, 5000);

  function cleanup() {
    if (scanInterval) clearInterval(scanInterval);
    for (const [, w] of watchers) w.close();
    watchers.clear();
  }

  return { widgets, cleanup };
}

// ═══════════════════════════════════════════
// PAGE 6: EXPORT & FILTER
// ═══════════════════════════════════════════
function buildExportPage(screen, sessions) {
  const widgets = [];
  const w = Math.max(screen.width, 100);
  const h = Math.max(screen.height, 30);

  const title = blessed.box({
    top: 1, left: 0, width: '100%', height: 1,
    content: `  {cyan-fg}{bold}Export & Filter{/bold}{/cyan-fg}  {gray-fg}Export session data or filter by date/project/model{/gray-fg}`,
    tags: true,
  });
  widgets.push(title);

  // Filter status
  let currentFilter = { startDate: null, endDate: null, project: null, model: null };
  let filteredSessions = sessions;

  const filterBox = blessed.box({
    top: 2, left: 0, width: '100%', height: 5,
    label: ' Active Filters ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'yellow' }, label: { bold: true } },
    padding: { left: 1 },
  });
  widgets.push(filterBox);

  function updateFilterDisplay() {
    const lines = [];
    lines.push(`  {bold}Date Range:{/bold}  ${currentFilter.startDate || 'any'} → ${currentFilter.endDate || 'any'}`);
    lines.push(`  {bold}Project:{/bold}     ${currentFilter.project || 'all'}     {bold}Model:{/bold} ${currentFilter.model || 'all'}     {bold}Matched:{/bold} {green-fg}${filteredSessions.length}{/green-fg} sessions`);
    filterBox.setContent(lines.join('\n'));
  }
  updateFilterDisplay();

  // Action list
  const modelData = aggregateByModel(sessions);
  const projectNames = [...new Set(sessions.map(s => s.project).filter(Boolean))].sort();
  const modelNames = modelData.map(m => m.model);

  const actionList = blessed.list({
    top: 7, left: 0, width: Math.floor(w * 0.5), height: h - 9,
    label: ' Actions ',
    tags: true, keys: true, vi: true, mouse: true, interactive: true,
    border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true }, selected: { bg: 'cyan', fg: 'black' } },
    padding: { left: 1 },
  });

  const actions = [
    '{cyan-fg}{bold}── Export ──{/bold}{/cyan-fg}',
    '  Export to JSON (~/claudecost-export.json)',
    '  Export to CSV  (~/claudecost-export.csv)',
    '',
    '{cyan-fg}{bold}── Filter by Date ──{/bold}{/cyan-fg}',
    '  Today',
    '  Last 7 days',
    '  Last 30 days',
    '  This month',
    '  Clear date filter',
    '',
    '{cyan-fg}{bold}── Filter by Project ──{/bold}{/cyan-fg}',
    ...projectNames.map(p => '  ' + p),
    '  Clear project filter',
    '',
    '{cyan-fg}{bold}── Filter by Model ──{/bold}{/cyan-fg}',
    ...modelNames.map(m => '  ' + m),
    '  Clear model filter',
  ];
  actionList.setItems(actions);
  widgets.push(actionList);

  // Preview / results panel
  const previewBox = blessed.box({
    top: 7, left: Math.floor(w * 0.5), width: w - Math.floor(w * 0.5), height: h - 9,
    label: ' Preview ',
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, label: { bold: true } },
    padding: { left: 1 },
    scrollable: true, mouse: true, keys: true,
  });
  widgets.push(previewBox);

  function updatePreview() {
    filteredSessions = filterSessions(sessions, currentFilter);
    updateFilterDisplay();

    const totalCost = filteredSessions.reduce((s, x) => s + x.totalCost, 0);
    const totalTokens = filteredSessions.reduce((s, x) => s + x.totalInputTokens + x.totalOutputTokens, 0);
    const byProj = aggregateByProject(filteredSessions);

    const lines = [
      `{bold}Filtered Results:{/bold} ${filteredSessions.length} sessions`,
      `{bold}Total Cost:{/bold} {green-fg}$${totalCost.toFixed(2)}{/green-fg}`,
      `{bold}Total Tokens:{/bold} ${fmtNum(totalTokens)}`,
      '',
      '{cyan-fg}{bold}By Project:{/bold}{/cyan-fg}',
    ];
    for (const p of byProj.slice(0, 15)) {
      lines.push(`  ${pad(truncate(p.project, 24), 25)} {green-fg}$${p.cost.toFixed(2)}{/green-fg}`);
    }
    previewBox.setContent(lines.join('\n'));
    screen.render();
  }
  updatePreview();

  actionList.on('select', (item, index) => {
    const text = actions[index].replace(/\{[^}]+\}/g, '').trim();

    // Export actions
    if (text.startsWith('Export to JSON')) {
      const outPath = path.join(os.homedir(), 'claudecost-export.json');
      fs.writeFileSync(outPath, exportToJson(filteredSessions));
      previewBox.setContent(`{green-fg}{bold}Exported!{/bold}{/green-fg}\n\nSaved ${filteredSessions.length} sessions to:\n${outPath}`);
      screen.render();
      return;
    }
    if (text.startsWith('Export to CSV')) {
      const outPath = path.join(os.homedir(), 'claudecost-export.csv');
      fs.writeFileSync(outPath, exportToCsv(filteredSessions));
      previewBox.setContent(`{green-fg}{bold}Exported!{/bold}{/green-fg}\n\nSaved ${filteredSessions.length} sessions to:\n${outPath}`);
      screen.render();
      return;
    }

    // Date filters
    const today = new Date().toISOString().slice(0, 10);
    if (text === 'Today') {
      currentFilter.startDate = today;
      currentFilter.endDate = today;
    } else if (text === 'Last 7 days') {
      const d = new Date(); d.setDate(d.getDate() - 7);
      currentFilter.startDate = d.toISOString().slice(0, 10);
      currentFilter.endDate = today;
    } else if (text === 'Last 30 days') {
      const d = new Date(); d.setDate(d.getDate() - 30);
      currentFilter.startDate = d.toISOString().slice(0, 10);
      currentFilter.endDate = today;
    } else if (text === 'This month') {
      currentFilter.startDate = today.slice(0, 7) + '-01';
      currentFilter.endDate = today;
    } else if (text === 'Clear date filter') {
      currentFilter.startDate = null;
      currentFilter.endDate = null;
    } else if (text === 'Clear project filter') {
      currentFilter.project = null;
    } else if (text === 'Clear model filter') {
      currentFilter.model = null;
    } else if (projectNames.includes(text)) {
      currentFilter.project = text;
    } else if (modelNames.includes(text)) {
      currentFilter.model = text;
    }

    updatePreview();
  });

  return { widgets, focus: actionList };
}

// ── Day detail popup ──
function showDayDetail(screen, date, sessions) {
  const daySessions = getSessionsForDay(sessions, date);
  const totalCost = daySessions.reduce((s, x) => s + x.cost, 0);

  const lines = [
    `{cyan-fg}{bold}═══ Daily Breakdown: ${date} ═══{/bold}{/cyan-fg}`,
    '',
    `  {bold}Total Cost:{/bold}    {green-fg}$${totalCost.toFixed(4)}{/green-fg}`,
    `  {bold}Sessions:{/bold}      ${daySessions.length}`,
    '',
    '{cyan-fg}{bold}── Per-Session Breakdown ──{/bold}{/cyan-fg}',
    '',
    '{cyan-fg}' + pad('Project', 28) + pad('Cost', 12) + pad('Output', 10) + pad('Cache Rd', 10) + pad('Msgs', 7) + pad('Time Range', 25) + '{/cyan-fg}',
  ];

  for (const s of daySessions) {
    let timeRange = '';
    if (s.firstTs && s.lastTs) {
      const from = fmtTime(s.firstTs);
      const to = fmtTime(s.lastTs);
      timeRange = `${from} → ${to}`;
    }
    const pct = totalCost > 0 ? ((s.cost / totalCost) * 100).toFixed(1) : '0.0';
    lines.push(
      pad(truncate(s.project, 26), 28) +
      `{green-fg}${pad('$' + s.cost.toFixed(2), 12)}{/green-fg}` +
      pad(fmtNum(s.output), 10) +
      pad(fmtNum(s.cacheRead), 10) +
      pad(String(s.msgs), 7) +
      `{gray-fg}${timeRange}{/gray-fg}`
    );

    // Show % bar
    const barLen = totalCost > 0 ? Math.max(1, Math.floor((s.cost / totalCost) * 30)) : 0;
    const bar = '  {cyan-fg}' + '█'.repeat(barLen) + '{/cyan-fg}' + '░'.repeat(30 - barLen) + ` ${pct}%`;
    lines.push(bar);
    lines.push('');
  }

  lines.push('');
  lines.push('{gray-fg}Press ESC or q to close{/gray-fg}');

  const box = blessed.box({
    top: 'center', left: 'center', width: '75%', height: '75%',
    content: lines.join('\n'),
    tags: true,
    border: { type: 'line' },
    style: { border: { fg: 'yellow' } },
    padding: { left: 2, right: 2, top: 1 },
    keys: true, vi: true, scrollable: true, alwaysScroll: true, mouse: true,
    scrollbar: { ch: '█', style: { bg: 'cyan' } },
  });

  screen.append(box);
  box.focus();
  screen.render();
  box.key(['escape', 'q'], () => { screen.remove(box); screen.render(); });
}

// ── Session detail popup ──
function showSessionDetail(screen, session) {
  const pricing = PRICING[session.model] || PRICING['claude-opus-4-6'];
  const inputCost = (session.totalInputTokens / 1e6) * pricing.input;
  const outputCost = (session.totalOutputTokens / 1e6) * pricing.output;
  const cacheWriteCost = (session.totalCacheWriteTokens / 1e6) * pricing.cache_write_5m;
  const cacheReadCost = (session.totalCacheReadTokens / 1e6) * pricing.cache_read;

  const content = [
    '{cyan-fg}{bold}═══ Session Details ═══{/bold}{/cyan-fg}',
    '',
    `  {bold}Project:{/bold}       ${session.project || 'unknown'}`,
    `  {bold}Session ID:{/bold}    ${session.sessionId || 'N/A'}`,
    `  {bold}Model:{/bold}         ${session.model || 'unknown'}`,
    `  {bold}Date:{/bold}          ${fmtDate(session.startedAt)}`,
    `  {bold}Messages:{/bold}      ${session.messageCount}`,
    '',
    '{cyan-fg}{bold}── Cost Breakdown ──{/bold}{/cyan-fg}',
    '',
    `  Input Tokens:       ${fmtNumFull(session.totalInputTokens).padStart(15)}    {green-fg}$${inputCost.toFixed(4)}{/green-fg}`,
    `  Output Tokens:      ${fmtNumFull(session.totalOutputTokens).padStart(15)}    {green-fg}$${outputCost.toFixed(4)}{/green-fg}`,
    `  Cache Write Tokens: ${fmtNumFull(session.totalCacheWriteTokens).padStart(15)}    {green-fg}$${cacheWriteCost.toFixed(4)}{/green-fg}`,
    `  Cache Read Tokens:  ${fmtNumFull(session.totalCacheReadTokens).padStart(15)}    {green-fg}$${cacheReadCost.toFixed(4)}{/green-fg}`,
    '',
    `  {bold}{yellow-fg}Total Cost:${'$' + session.totalCost.toFixed(4)}{/yellow-fg}{/bold}`,
    '',
    '{cyan-fg}{bold}── Pricing (per MTok) ──{/bold}{/cyan-fg}',
    '',
    `  Input: $${pricing.input}    Output: $${pricing.output}`,
    `  Cache Write(5m): $${pricing.cache_write_5m}    Cache Read: $${pricing.cache_read}`,
    '',
    '{gray-fg}Press ESC or q to close{/gray-fg}',
  ].join('\n');

  const box = blessed.box({
    top: 'center', left: 'center', width: '65%', height: '65%',
    content, tags: true,
    border: { type: 'line' },
    style: { border: { fg: 'yellow' } },
    padding: { left: 2, right: 2, top: 1 },
    keys: true, scrollable: true, mouse: true,
  });

  screen.append(box);
  box.focus();
  screen.render();
  box.key(['escape', 'q'], () => { screen.remove(box); screen.render(); });
}

// ── Helpers ──
function makeTokenBar(label, value, total, color) {
  const pct = total > 0 ? (value / total * 100) : 0;
  const barLen = Math.max(0, Math.floor(pct / 5));
  const bar = `{${color}-fg}` + '█'.repeat(barLen) + `{/${color}-fg}` + '░'.repeat(20 - barLen);
  return `  ${pad(label, 10)} ${bar} ${fmtNum(value).padStart(8)} (${pct.toFixed(1)}%)`;
}

function fmtNum(n) {
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(1) + 'B';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return n.toString();
}

function fmtNumFull(n) { return n.toLocaleString(); }

function fmtDate(d) {
  try {
    return (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);
  } catch (e) { return 'N/A'; }
}

function fmtTime(ts) {
  try {
    const d = new Date(ts);
    return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch (e) { return '??:??'; }
}

function truncate(str, len) {
  if (!str) return '';
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

function pad(str, width) {
  if (!str) str = '';
  if (str.length >= width) return str.slice(0, width);
  const diff = width - str.length;
  return diff > 0 ? str + ' '.repeat(diff) : str;
}

launch().catch(err => {
  console.error('Error:', err.stack || err.message || err);
  process.exit(1);
});
