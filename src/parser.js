const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// ─── Pricing ─────────────────────────────────────────────────────────────────
// From platform.claude.com/docs/en/about-claude/pricing (March 2026)
// Cache write 5m = 1.25x base input, 1h = 2x base input, read = 0.1x base input
const PRICING = {
  'claude-opus-4-6':            { input: 5.0,  output: 25.0, cache_write_5m: 6.25,  cache_write_1h: 10.0, cache_read: 0.50 },
  'claude-opus-4-5-20251101':   { input: 5.0,  output: 25.0, cache_write_5m: 6.25,  cache_write_1h: 10.0, cache_read: 0.50 },
  'claude-opus-4-1-20250805':   { input: 15.0, output: 75.0, cache_write_5m: 18.75, cache_write_1h: 30.0, cache_read: 1.50 },
  'claude-opus-4-20250514':     { input: 15.0, output: 75.0, cache_write_5m: 18.75, cache_write_1h: 30.0, cache_read: 1.50 },
  'claude-sonnet-4-6':          { input: 3.0,  output: 15.0, cache_write_5m: 3.75,  cache_write_1h: 6.0,  cache_read: 0.30 },
  'claude-sonnet-4-5-20250929': { input: 3.0,  output: 15.0, cache_write_5m: 3.75,  cache_write_1h: 6.0,  cache_read: 0.30 },
  'claude-sonnet-4-20250514':   { input: 3.0,  output: 15.0, cache_write_5m: 3.75,  cache_write_1h: 6.0,  cache_read: 0.30 },
  'claude-haiku-4-5-20251001':  { input: 1.0,  output: 5.0,  cache_write_5m: 1.25,  cache_write_1h: 2.0,  cache_read: 0.10 },
  'claude-haiku-4-5':           { input: 1.0,  output: 5.0,  cache_write_5m: 1.25,  cache_write_1h: 2.0,  cache_read: 0.10 },
  'claude-3-5-haiku-20241022':  { input: 0.80, output: 4.0,  cache_write_5m: 1.0,   cache_write_1h: 1.6,  cache_read: 0.08 },
};

const DEFAULT_PRICING = { input: 5.0, output: 25.0, cache_write_5m: 6.25, cache_write_1h: 10.0, cache_read: 0.50 };

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getClaudeDir() {
  return path.join(os.homedir(), '.claude');
}

// Cache decoded folder names to avoid repeated fs.statSync calls
const _folderCache = new Map();

function decodeFolderName(folder) {
  if (_folderCache.has(folder)) return _folderCache.get(folder);

  const parts = folder.split('-').filter(Boolean);
  let resolved = '/';
  let i = 0;

  while (i < parts.length) {
    let matched = false;
    for (let end = parts.length; end > i; end--) {
      const candidate = parts.slice(i, end).join('-');
      const testPath = path.join(resolved, candidate);
      try {
        if (fs.statSync(testPath).isDirectory()) {
          resolved = testPath;
          i = end;
          matched = true;
          break;
        }
      } catch (e) { /* not a valid path */ }
    }
    if (!matched) {
      resolved = path.join(resolved, parts.slice(i).join('-'));
      break;
    }
  }

  const home = os.homedir();
  let display = resolved.startsWith(home) ? resolved.slice(home.length + 1) : resolved;
  display = display.replace(/^Documents\//, '');

  _folderCache.set(folder, display);
  return display;
}

// ─── Cost Calculation ────────────────────────────────────────────────────────

function calculateCost(model, usage) {
  const pricing = PRICING[model] || DEFAULT_PRICING;
  const inputTokens = usage.input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;
  const cacheReadTokens = usage.cache_read_input_tokens || 0;

  const cacheCreation = usage.cache_creation || {};
  const cacheWrite5m = cacheCreation.ephemeral_5m_input_tokens || 0;
  const cacheWrite1h = cacheCreation.ephemeral_1h_input_tokens || 0;
  const totalCacheWrite = usage.cache_creation_input_tokens || 0;
  const fallbackCacheWrite = (cacheWrite5m + cacheWrite1h === 0) ? totalCacheWrite : 0;

  return (
    (inputTokens / 1_000_000) * pricing.input +
    (outputTokens / 1_000_000) * pricing.output +
    ((cacheWrite5m + fallbackCacheWrite) / 1_000_000) * pricing.cache_write_5m +
    (cacheWrite1h / 1_000_000) * pricing.cache_write_1h +
    (cacheReadTokens / 1_000_000) * pricing.cache_read
  );
}

// ─── JSONL Parsing ───────────────────────────────────────────────────────────

function createEmptyResults() {
  return {
    sessionId: null,
    project: null,
    model: null,
    models: {},        // { modelName: { input, output, cacheWrite, cacheRead, cost } }
    startedAt: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheWriteTokens: 0,
    totalCacheReadTokens: 0,
    totalCost: 0,
    messageCount: 0,
    costByDay: {},
    subagents: [],     // [{ agentType, description, cost, tokens }]
  };
}

function aggregateUsageMap(usageByRequest, results) {
  for (const [, entry] of usageByRequest) {
    const u = entry.usage;
    const inputTok = u.input_tokens || 0;
    const outputTok = u.output_tokens || 0;
    const cacheWriteTok = u.cache_creation_input_tokens || 0;
    const cacheReadTok = u.cache_read_input_tokens || 0;
    const cost = calculateCost(entry.model, u);

    results.totalInputTokens += inputTok;
    results.totalOutputTokens += outputTok;
    results.totalCacheWriteTokens += cacheWriteTok;
    results.totalCacheReadTokens += cacheReadTok;
    results.totalCost += cost;

    // Per-model tracking
    const m = entry.model || 'unknown';
    if (!results.models[m]) results.models[m] = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
    results.models[m].input += inputTok;
    results.models[m].output += outputTok;
    results.models[m].cacheWrite += cacheWriteTok;
    results.models[m].cacheRead += cacheReadTok;
    results.models[m].cost += cost;

    // Per-day attribution
    let day = null;
    if (entry.timestamp) {
      day = typeof entry.timestamp === 'string'
        ? entry.timestamp.slice(0, 10)
        : new Date(entry.timestamp).toISOString().slice(0, 10);
    }
    if (day) {
      if (!results.costByDay[day]) {
        results.costByDay[day] = { cost: 0, tokens: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, msgs: 0, firstTs: null, lastTs: null };
      }
      const d = results.costByDay[day];
      d.cost += cost;
      d.tokens += inputTok + outputTok;
      d.input += inputTok;
      d.output += outputTok;
      d.cacheWrite += cacheWriteTok;
      d.cacheRead += cacheReadTok;
      d.msgs++;
      const ts = entry.timestamp;
      if (!d.firstTs || ts < d.firstTs) d.firstTs = ts;
      if (!d.lastTs || ts > d.lastTs) d.lastTs = ts;
    }
  }
  results.messageCount = usageByRequest.size;
}

function parseJsonlStream(filePath) {
  return new Promise((resolve, reject) => {
    const usageByRequest = new Map();
    let sessionId = null;
    let project = null;
    let model = null;
    let startedAt = null;
    let lineCount = 0;

    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const entry = JSON.parse(line);
        if (!sessionId && entry.sessionId) sessionId = entry.sessionId;
        if (!project && entry.cwd) project = path.basename(entry.cwd);
        if (entry.timestamp && !startedAt) startedAt = new Date(entry.timestamp);

        const msg = entry.message;
        if (msg && typeof msg === 'object' && msg.usage) {
          if (msg.model) model = msg.model;
          const requestId = entry.requestId || entry.uuid || ('line-' + lineCount);
          usageByRequest.set(requestId, {
            model: msg.model || model,
            usage: msg.usage,
            timestamp: entry.timestamp,
          });
          lineCount++;
        }
      } catch (e) { /* skip malformed */ }
    });

    rl.on('close', () => resolve({ usageByRequest, sessionId, project, model, startedAt }));
    rl.on('error', reject);
  });
}

async function parseSessionFile(filePath) {
  const results = createEmptyResults();
  const parsed = await parseJsonlStream(filePath);

  results.sessionId = parsed.sessionId;
  results.project = parsed.project;
  results.model = parsed.model;
  results.startedAt = parsed.startedAt;

  aggregateUsageMap(parsed.usageByRequest, results);

  if (!results.startedAt) {
    try { results.startedAt = fs.statSync(filePath).birthtime; } catch (e) {}
  }

  return results;
}

// ─── Subagent Parsing ────────────────────────────────────────────────────────

async function parseSubagents(sessionDir) {
  const subagentsDir = path.join(sessionDir, 'subagents');
  if (!fs.existsSync(subagentsDir)) return [];

  const subagents = [];
  let files;
  try { files = fs.readdirSync(subagentsDir); } catch (e) { return []; }

  const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));

  for (const file of jsonlFiles) {
    const jsonlPath = path.join(subagentsDir, file);
    const metaPath = jsonlPath.replace('.jsonl', '.meta.json');

    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')); } catch (e) {}

    const parsed = await parseJsonlStream(jsonlPath);
    const subResult = createEmptyResults();
    aggregateUsageMap(parsed.usageByRequest, subResult);

    if (subResult.messageCount > 0) {
      subagents.push({
        agentType: meta.agentType || 'unknown',
        description: meta.description || '',
        cost: subResult.totalCost,
        input: subResult.totalInputTokens,
        output: subResult.totalOutputTokens,
        cacheWrite: subResult.totalCacheWriteTokens,
        cacheRead: subResult.totalCacheReadTokens,
        messageCount: subResult.messageCount,
        models: subResult.models,
        costByDay: subResult.costByDay,
      });
    }
  }

  return subagents;
}

// ─── Session Discovery ───────────────────────────────────────────────────────

// Cache for parsed sessions — keyed by filePath + mtime
const _sessionCache = new Map();

async function getAllSessions() {
  const claudeDir = getClaudeDir();
  const projectsDir = path.join(claudeDir, 'projects');

  if (!fs.existsSync(projectsDir)) return [];

  const sessions = [];
  let projectFolders;
  try { projectFolders = fs.readdirSync(projectsDir); } catch (e) { return []; }

  for (const folder of projectFolders) {
    const folderPath = path.join(projectsDir, folder);
    let stat;
    try { stat = fs.statSync(folderPath); } catch (e) { continue; }
    if (!stat.isDirectory()) continue;

    let files;
    try { files = fs.readdirSync(folderPath); } catch (e) { continue; }

    const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));

    for (const file of jsonlFiles) {
      const filePath = path.join(folderPath, file);

      try {
        // Use cache if file hasn't changed
        const fileStat = fs.statSync(filePath);
        const cacheKey = filePath + ':' + fileStat.mtimeMs;
        if (_sessionCache.has(cacheKey)) {
          sessions.push(_sessionCache.get(cacheKey));
          continue;
        }

        const session = await parseSessionFile(filePath);
        if (session.messageCount === 0) continue;

        const projectName = decodeFolderName(folder);
        session.project = projectName;
        session.filePath = filePath;

        // Parse subagents (they live in a directory with same name as the session UUID)
        const sessionUuid = path.basename(file, '.jsonl');
        const sessionDir = path.join(folderPath, sessionUuid);
        const subagents = await parseSubagents(sessionDir);

        if (subagents.length > 0) {
          session.subagents = subagents;
          // Merge subagent costs into session totals
          for (const sub of subagents) {
            session.totalInputTokens += sub.input;
            session.totalOutputTokens += sub.output;
            session.totalCacheWriteTokens += sub.cacheWrite;
            session.totalCacheReadTokens += sub.cacheRead;
            session.totalCost += sub.cost;

            // Merge subagent per-model stats
            for (const [m, stats] of Object.entries(sub.models)) {
              if (!session.models[m]) session.models[m] = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
              session.models[m].input += stats.input;
              session.models[m].output += stats.output;
              session.models[m].cacheWrite += stats.cacheWrite;
              session.models[m].cacheRead += stats.cacheRead;
              session.models[m].cost += stats.cost;
            }

            // Merge subagent costByDay
            for (const [day, data] of Object.entries(sub.costByDay)) {
              if (!session.costByDay[day]) {
                session.costByDay[day] = { cost: 0, tokens: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, msgs: 0, firstTs: null, lastTs: null };
              }
              const d = session.costByDay[day];
              d.cost += data.cost;
              d.tokens += data.tokens;
              d.input += data.input;
              d.output += data.output;
              d.cacheWrite += data.cacheWrite;
              d.cacheRead += data.cacheRead;
              d.msgs += data.msgs;
              if (data.firstTs && (!d.firstTs || data.firstTs < d.firstTs)) d.firstTs = data.firstTs;
              if (data.lastTs && (!d.lastTs || data.lastTs > d.lastTs)) d.lastTs = data.lastTs;
            }
          }
        }

        _sessionCache.set(cacheKey, session);
        sessions.push(session);
      } catch (e) { /* skip broken files */ }
    }
  }

  return sessions;
}

// ─── Aggregation & Filtering ─────────────────────────────────────────────────

function filterSessions(sessions, { startDate, endDate, project, model } = {}) {
  return sessions.filter(s => {
    if (project && s.project && !s.project.toLowerCase().includes(project.toLowerCase())) return false;
    if (model && s.model && !s.model.toLowerCase().includes(model.toLowerCase())) return false;
    if (startDate || endDate) {
      // Check if any costByDay falls within range
      const days = Object.keys(s.costByDay || {});
      if (days.length > 0) {
        const hasMatch = days.some(d => {
          if (startDate && d < startDate) return false;
          if (endDate && d > endDate) return false;
          return true;
        });
        if (!hasMatch) return false;
      } else {
        const d = fmtDate(s.startedAt);
        if (startDate && d < startDate) return false;
        if (endDate && d > endDate) return false;
      }
    }
    return true;
  });
}

function aggregateByDay(sessions) {
  const dayMap = {};
  for (const s of sessions) {
    if (s.costByDay && Object.keys(s.costByDay).length > 0) {
      for (const [date, data] of Object.entries(s.costByDay)) {
        if (!dayMap[date]) {
          dayMap[date] = { date, cost: 0, tokens: 0, sessions: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, _ids: new Set() };
        }
        dayMap[date].cost += data.cost;
        dayMap[date].tokens += data.tokens;
        dayMap[date].input += data.input;
        dayMap[date].output += data.output;
        dayMap[date].cacheWrite += data.cacheWrite;
        dayMap[date].cacheRead += data.cacheRead;
      }
      for (const date of Object.keys(s.costByDay)) {
        if (!dayMap[date]) dayMap[date] = { date, cost: 0, tokens: 0, sessions: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, _ids: new Set() };
        dayMap[date]._ids.add(s.sessionId || s.filePath);
      }
    } else {
      const date = fmtDate(s.startedAt);
      if (!dayMap[date]) dayMap[date] = { date, cost: 0, tokens: 0, sessions: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, _ids: new Set() };
      dayMap[date].cost += s.totalCost;
      dayMap[date].tokens += s.totalInputTokens + s.totalOutputTokens;
      dayMap[date].input += s.totalInputTokens;
      dayMap[date].output += s.totalOutputTokens;
      dayMap[date].cacheWrite += s.totalCacheWriteTokens;
      dayMap[date].cacheRead += s.totalCacheReadTokens;
      dayMap[date]._ids.add(s.sessionId || s.filePath);
    }
  }
  for (const d of Object.values(dayMap)) {
    d.sessions = d._ids.size;
    delete d._ids;
  }
  return Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date));
}

function getSessionsForDay(sessions, date) {
  const results = [];
  for (const s of sessions) {
    const dayData = s.costByDay && s.costByDay[date];
    if (dayData && dayData.cost > 0) {
      results.push({
        project: s.project || 'unknown',
        sessionId: s.sessionId,
        model: s.model,
        cost: dayData.cost,
        tokens: dayData.tokens,
        input: dayData.input,
        output: dayData.output,
        cacheWrite: dayData.cacheWrite,
        cacheRead: dayData.cacheRead,
        msgs: dayData.msgs,
        firstTs: dayData.firstTs,
        lastTs: dayData.lastTs,
      });
    }
  }
  return results.sort((a, b) => b.cost - a.cost);
}

function aggregateByProject(sessions) {
  const projMap = {};
  for (const s of sessions) {
    const proj = s.project || 'unknown';
    if (!projMap[proj]) projMap[proj] = { project: proj, cost: 0, tokens: 0, sessions: 0 };
    projMap[proj].cost += s.totalCost;
    projMap[proj].tokens += s.totalInputTokens + s.totalOutputTokens;
    projMap[proj].sessions++;
  }
  return Object.values(projMap).sort((a, b) => b.cost - a.cost);
}

function aggregateByModel(sessions) {
  const modelMap = {};
  for (const s of sessions) {
    for (const [m, stats] of Object.entries(s.models || {})) {
      if (!modelMap[m]) modelMap[m] = { model: m, cost: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, sessions: 0 };
      modelMap[m].cost += stats.cost;
      modelMap[m].input += stats.input;
      modelMap[m].output += stats.output;
      modelMap[m].cacheWrite += stats.cacheWrite;
      modelMap[m].cacheRead += stats.cacheRead;
    }
    // Count sessions per primary model
    const m = s.model || 'unknown';
    if (!modelMap[m]) modelMap[m] = { model: m, cost: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, sessions: 0 };
    modelMap[m].sessions++;
  }
  return Object.values(modelMap).sort((a, b) => b.cost - a.cost);
}

// ─── Export ──────────────────────────────────────────────────────────────────

function exportToJson(sessions) {
  return JSON.stringify(sessions.map(s => ({
    project: s.project,
    sessionId: s.sessionId,
    model: s.model,
    date: fmtDate(s.startedAt),
    cost: parseFloat(s.totalCost.toFixed(4)),
    inputTokens: s.totalInputTokens,
    outputTokens: s.totalOutputTokens,
    cacheWriteTokens: s.totalCacheWriteTokens,
    cacheReadTokens: s.totalCacheReadTokens,
    messageCount: s.messageCount,
    models: s.models,
    subagentCount: (s.subagents || []).length,
    costByDay: s.costByDay,
  })), null, 2);
}

function exportToCsv(sessions) {
  const header = 'Project,Session ID,Model,Date,Cost,Input Tokens,Output Tokens,Cache Write,Cache Read,Messages,Subagents';
  const rows = sessions.map(s => [
    '"' + (s.project || '').replace(/"/g, '""') + '"',
    s.sessionId || '',
    s.model || '',
    fmtDate(s.startedAt),
    s.totalCost.toFixed(4),
    s.totalInputTokens,
    s.totalOutputTokens,
    s.totalCacheWriteTokens,
    s.totalCacheReadTokens,
    s.messageCount,
    (s.subagents || []).length,
  ].join(','));
  return [header, ...rows].join('\n');
}

function fmtDate(d) {
  try {
    return (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);
  } catch (e) { return 'N/A'; }
}

module.exports = {
  getAllSessions,
  filterSessions,
  aggregateByDay,
  aggregateByProject,
  aggregateByModel,
  getSessionsForDay,
  calculateCost,
  exportToJson,
  exportToCsv,
  PRICING,
};
