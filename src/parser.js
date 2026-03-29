const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// Anthropic pricing per million tokens (from platform.claude.com/docs/en/about-claude/pricing)
// Cache write 5m = 1.25x base input, Cache write 1h = 2x base input, Cache read = 0.1x base input
const PRICING = {
  'claude-opus-4-6':            { input: 5.0,  output: 25.0, cache_write_5m: 6.25, cache_write_1h: 10.0, cache_read: 0.50 },
  'claude-opus-4-5-20251101':   { input: 5.0,  output: 25.0, cache_write_5m: 6.25, cache_write_1h: 10.0, cache_read: 0.50 },
  'claude-opus-4-1-20250805':   { input: 15.0, output: 75.0, cache_write_5m: 18.75, cache_write_1h: 30.0, cache_read: 1.50 },
  'claude-opus-4-20250514':     { input: 15.0, output: 75.0, cache_write_5m: 18.75, cache_write_1h: 30.0, cache_read: 1.50 },
  'claude-sonnet-4-6':          { input: 3.0,  output: 15.0, cache_write_5m: 3.75, cache_write_1h: 6.0, cache_read: 0.30 },
  'claude-sonnet-4-5-20250929': { input: 3.0,  output: 15.0, cache_write_5m: 3.75, cache_write_1h: 6.0, cache_read: 0.30 },
  'claude-sonnet-4-20250514':   { input: 3.0,  output: 15.0, cache_write_5m: 3.75, cache_write_1h: 6.0, cache_read: 0.30 },
  'claude-haiku-4-5-20251001':  { input: 1.0,  output: 5.0,  cache_write_5m: 1.25, cache_write_1h: 2.0, cache_read: 0.10 },
  'claude-3-5-haiku-20241022':  { input: 0.80, output: 4.0,  cache_write_5m: 1.0, cache_write_1h: 1.6, cache_read: 0.08 },
};

const DEFAULT_PRICING = { input: 5.0, output: 25.0, cache_write_5m: 6.25, cache_write_1h: 10.0, cache_read: 0.50 };

function getClaudeDir() {
  return path.join(os.homedir(), '.claude');
}

// Decode folder name like "-Users-sagarpuri-Documents-DTSL-brevo-context"
// back to the real path by greedily matching existing directories
function decodeFolderName(folder) {
  const parts = folder.split('-').filter(Boolean); // ["Users","sagarpuri","Documents","DTSL","brevo","context"]
  let resolved = '/';
  let i = 0;

  while (i < parts.length) {
    // Try longest match first (greedy: join remaining parts with -)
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
      } catch (e) {}
    }
    if (!matched) {
      // Can't resolve further, join remaining with -
      resolved = path.join(resolved, parts.slice(i).join('-'));
      break;
    }
  }

  // Strip home dir prefix and Documents/ for display
  const home = os.homedir();
  let display = resolved.startsWith(home) ? resolved.slice(home.length + 1) : resolved;
  display = display.replace(/^Documents\//, '');
  return display;
}

function calculateCost(model, usage) {
  const pricing = PRICING[model] || DEFAULT_PRICING;
  const inputTokens = usage.input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;
  const cacheReadTokens = usage.cache_read_input_tokens || 0;

  // Extract 5m vs 1h cache write tokens from the cache_creation breakdown
  const cacheCreation = usage.cache_creation || {};
  const cacheWrite5m = cacheCreation.ephemeral_5m_input_tokens || 0;
  const cacheWrite1h = cacheCreation.ephemeral_1h_input_tokens || 0;
  // Fallback: if no breakdown, use total cache_creation_input_tokens as 5m
  const totalCacheWrite = usage.cache_creation_input_tokens || 0;
  const fallbackCacheWrite = (cacheWrite5m + cacheWrite1h === 0) ? totalCacheWrite : 0;

  const cost =
    (inputTokens / 1_000_000) * pricing.input +
    (outputTokens / 1_000_000) * pricing.output +
    ((cacheWrite5m + fallbackCacheWrite) / 1_000_000) * pricing.cache_write_5m +
    (cacheWrite1h / 1_000_000) * pricing.cache_write_1h +
    (cacheReadTokens / 1_000_000) * pricing.cache_read;

  return cost;
}

async function parseSessionFile(filePath) {
  const results = {
    sessionId: null,
    project: null,
    model: null,
    startedAt: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheWriteTokens: 0,
    totalCacheReadTokens: 0,
    totalCost: 0,
    messageCount: 0,
    // Per-day cost breakdown using actual message timestamps
    costByDay: {},   // { 'YYYY-MM-DD': { cost, tokens, input, output, cacheWrite, cacheRead, msgs } }
  };

  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    // Collect the last usage entry per requestId to avoid double-counting
    // (JSONL logs multiple entries per API call with cumulative usage)
    const usageByRequest = new Map(); // requestId -> { model, usage, timestamp }

    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const entry = JSON.parse(line);

        if (!results.sessionId && entry.sessionId) {
          results.sessionId = entry.sessionId;
        }
        if (!results.project && entry.cwd) {
          results.project = path.basename(entry.cwd);
        }
        if (entry.timestamp && !results.startedAt) {
          results.startedAt = new Date(entry.timestamp);
        }

        const msg = entry.message;
        if (msg && typeof msg === 'object' && msg.usage) {
          if (msg.model) results.model = msg.model;
          const requestId = entry.requestId || entry.uuid || ('line-' + results.messageCount);
          // Always overwrite — last entry per requestId has the final cumulative usage
          usageByRequest.set(requestId, {
            model: msg.model || results.model,
            usage: msg.usage,
            timestamp: entry.timestamp,
          });
          results.messageCount++;
        }
      } catch (e) {
        // skip malformed lines
      }
    });

    rl.on('close', () => {
      // Now aggregate using only the final usage per unique request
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
          results.costByDay[day].cost += cost;
          results.costByDay[day].tokens += inputTok + outputTok;
          results.costByDay[day].input += inputTok;
          results.costByDay[day].output += outputTok;
          results.costByDay[day].cacheWrite += cacheWriteTok;
          results.costByDay[day].cacheRead += cacheReadTok;
          results.costByDay[day].msgs++;
          const ts = entry.timestamp;
          if (!results.costByDay[day].firstTs || ts < results.costByDay[day].firstTs) {
            results.costByDay[day].firstTs = ts;
          }
          if (!results.costByDay[day].lastTs || ts > results.costByDay[day].lastTs) {
            results.costByDay[day].lastTs = ts;
          }
        }
      }

      // Update messageCount to unique requests
      results.messageCount = usageByRequest.size;

      if (!results.startedAt) {
        try {
          const stat = fs.statSync(filePath);
          results.startedAt = stat.birthtime;
        } catch (e) {}
      }
      resolve(results);
    });

    rl.on('error', reject);
  });
}

async function getAllSessions() {
  const claudeDir = getClaudeDir();
  const projectsDir = path.join(claudeDir, 'projects');

  if (!fs.existsSync(projectsDir)) {
    return [];
  }

  const sessions = [];
  const projectFolders = fs.readdirSync(projectsDir);

  for (const folder of projectFolders) {
    const folderPath = path.join(projectsDir, folder);
    if (!fs.statSync(folderPath).isDirectory()) continue;

    const files = fs.readdirSync(folderPath).filter(f => f.endsWith('.jsonl'));

    for (const file of files) {
      const filePath = path.join(folderPath, file);
      try {
        const session = await parseSessionFile(filePath);
        if (session.messageCount > 0) {
          // Derive project name from folder path encoding
          // Folder format: -Users-sagarpuri-Documents-DTSL-brevo-context
          // Actual path: /Users/sagarpuri/Documents/DTSL/brevo-context
          // We decode by reading the actual cwd from session data, or parse the folder name
          const projectName = decodeFolderName(folder);
          session.project = projectName;
          session.filePath = filePath;
          sessions.push(session);
        }
      } catch (e) {
        // skip broken files
      }
    }
  }

  return sessions;
}

function aggregateByDay(sessions) {
  const dayMap = {};
  for (const s of sessions) {
    // Use per-message costByDay for accurate daily attribution
    if (s.costByDay && Object.keys(s.costByDay).length > 0) {
      for (const [date, data] of Object.entries(s.costByDay)) {
        if (!dayMap[date]) {
          dayMap[date] = { date, cost: 0, tokens: 0, sessions: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
        }
        dayMap[date].cost += data.cost;
        dayMap[date].tokens += data.tokens;
        dayMap[date].input += data.input;
        dayMap[date].output += data.output;
        dayMap[date].cacheWrite += data.cacheWrite;
        dayMap[date].cacheRead += data.cacheRead;
        // Count session only once per day (mark with set)
      }
      // Count unique session-days
      for (const date of Object.keys(s.costByDay)) {
        if (!dayMap[date]._sessionIds) dayMap[date]._sessionIds = new Set();
        dayMap[date]._sessionIds.add(s.sessionId || s.filePath);
      }
    } else {
      // Fallback: attribute all cost to session start date
      const date = s.startedAt instanceof Date
        ? s.startedAt.toISOString().slice(0, 10)
        : new Date(s.startedAt).toISOString().slice(0, 10);
      if (!dayMap[date]) {
        dayMap[date] = { date, cost: 0, tokens: 0, sessions: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
      }
      dayMap[date].cost += s.totalCost;
      dayMap[date].tokens += s.totalInputTokens + s.totalOutputTokens;
      dayMap[date].input += s.totalInputTokens;
      dayMap[date].output += s.totalOutputTokens;
      dayMap[date].cacheWrite += s.totalCacheWriteTokens;
      dayMap[date].cacheRead += s.totalCacheReadTokens;
      if (!dayMap[date]._sessionIds) dayMap[date]._sessionIds = new Set();
      dayMap[date]._sessionIds.add(s.sessionId || s.filePath);
    }
  }
  // Convert session ID sets to counts
  for (const d of Object.values(dayMap)) {
    d.sessions = d._sessionIds ? d._sessionIds.size : 0;
    delete d._sessionIds;
  }
  return Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date));
}

// Get per-session breakdown for a specific date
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
    if (!projMap[proj]) {
      projMap[proj] = { project: proj, cost: 0, tokens: 0, sessions: 0 };
    }
    projMap[proj].cost += s.totalCost;
    projMap[proj].tokens += s.totalInputTokens + s.totalOutputTokens;
    projMap[proj].sessions++;
  }
  return Object.values(projMap).sort((a, b) => b.cost - a.cost);
}

module.exports = {
  getAllSessions,
  aggregateByDay,
  aggregateByProject,
  getSessionsForDay,
  calculateCost,
  PRICING,
};
