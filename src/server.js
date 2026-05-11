import Fastify from 'fastify';
import { spawn } from 'child_process';

const fastify = Fastify({
  logger: {
    level: 'info',
    formatters: {
      level(label) {
        return { level: label };
      },
      bindings(bindings) {
        return {
          pid: bindings.pid,
          hostname: bindings.hostname
        };
      }
    },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: request.url,
          headers: {
            ...request.headers,
            authorization: request.headers.authorization ? '[REDACTED]' : undefined
          },
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort
        };
      },
      res(reply) {
        return {
          statusCode: reply.statusCode
        };
      }
    }
  }
});

// ─── 配置 ────────────────────────────────────────────────────────────────────

const API_KEY = process.env.CLI_WRAPPER_API_KEY || 'default-key-change-me';
const DEFAULT_TIMEOUT = parseInt(process.env.CLI_WRAPPER_TIMEOUT || '600') * 1000;
const MAX_RETRIES = 1;
const LOG_OUTPUT_LIMIT = 1024;

// CLI 可执行文件路径
const CLI_PATH = process.env.CLI_WRAPPER_PATH || 'kiro-cli';

// 参数模板：{prompt} 为占位符，会被替换为实际 prompt
const CLI_ARGS_TEMPLATE = process.env.CLI_WRAPPER_ARGS || 'chat {prompt} --no-interactive --trust-all-tools';

// 可选参数的 flag（留空表示不支持该参数）
const MODEL_FLAG = process.env.CLI_WRAPPER_MODEL_FLAG || '--model';
const AGENT_FLAG = process.env.CLI_WRAPPER_AGENT_FLAG || '--agent';
const SYSTEM_PROMPT_FLAG = process.env.CLI_WRAPPER_SYSTEM_PROMPT_FLAG || '--system-prompt';

// 默认模型
const DEFAULT_MODEL = process.env.CLI_WRAPPER_DEFAULT_MODEL || '';

// 需要从子进程环境中清除的变量（逗号分隔）
const CLEAN_ENV_VARS = (process.env.CLI_WRAPPER_CLEAN_ENV || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

// 注入到子进程的额外环境变量（JSON 格式，可选）
const INJECT_ENV = process.env.CLI_WRAPPER_INJECT_ENV
  ? JSON.parse(process.env.CLI_WRAPPER_INJECT_ENV)
  : {};

// 模型名称映射（JSON 格式，可选）
// 用于将请求中的 model 名称转换为 CLI 实际接受的模型名
const MODEL_MAP = process.env.CLI_WRAPPER_MODEL_MAP
  ? JSON.parse(process.env.CLI_WRAPPER_MODEL_MAP)
  : {};

// ─── 启动日志 ────────────────────────────────────────────────────────────────

console.log(`[CONFIG] API Key: ${API_KEY === 'default-key-change-me' ? '⚠️  USING DEFAULT (not secure!)' : `✓ (${API_KEY.substring(0, 8)}...)`}`);
console.log(`[CONFIG] CLI path: ${CLI_PATH}`);
console.log(`[CONFIG] CLI args template: ${CLI_ARGS_TEMPLATE}`);
console.log(`[CONFIG] Timeout: ${DEFAULT_TIMEOUT}ms`);
if (DEFAULT_MODEL) console.log(`[CONFIG] Default model: ${DEFAULT_MODEL}`);
if (CLEAN_ENV_VARS.length) console.log(`[CONFIG] Clean env vars: ${CLEAN_ENV_VARS.join(', ')}`);

// ─── 工具函数 ────────────────────────────────────────────────────────────────

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n');
  }
  return String(content);
}

function extractSystemFromMessages(messages) {
  const systemMsgs = messages.filter(m => m.role === 'system');
  if (systemMsgs.length === 0) return null;
  return systemMsgs.map(m => extractText(m.content)).join('\n');
}

function formatConversation(messages) {
  const nonSystem = messages.filter(m => m.role !== 'system');
  if (nonSystem.length === 1 && nonSystem[0].role === 'user') {
    return extractText(nonSystem[0].content);
  }
  return nonSystem.map(msg => {
    const content = extractText(msg.content);
    return `[${msg.role}]: ${content}`;
  }).join('\n\n');
}

function mapModelName(modelName) {
  if (!modelName) return null;
  if (MODEL_MAP[modelName]) return MODEL_MAP[modelName];
  return modelName;
}

function getOptions(body) {
  return body.options || body.ducc_options || {};
}

// ─── CLI 参数构建 ────────────────────────────────────────────────────────────

function buildCliArgs(prompt, opts = {}, requestModel = null, systemPrompt = null) {
  // 解析模板为 args 数组，将 {prompt} 替换为实际值
  const args = CLI_ARGS_TEMPLATE
    .split(/\s+/)
    .map(token => token === '{prompt}' ? prompt : token);

  // 可选：模型
  const model = opts.model || mapModelName(requestModel) || DEFAULT_MODEL;
  if (model && MODEL_FLAG) {
    args.push(MODEL_FLAG, model);
  }

  // 可选：agent
  if (opts.agent && AGENT_FLAG) {
    args.push(AGENT_FLAG, opts.agent);
  }

  // 可选：system prompt
  const sysPrompt = opts.system_prompt || systemPrompt;
  if (sysPrompt && SYSTEM_PROMPT_FLAG) {
    args.push(SYSTEM_PROMPT_FLAG, sysPrompt);
  }

  return args;
}

function buildCliEnv() {
  const env = { ...process.env };
  for (const key of CLEAN_ENV_VARS) {
    delete env[key];
  }
  Object.assign(env, INJECT_ENV);
  return env;
}

// ─── 错误类 ──────────────────────────────────────────────────────────────────

class CliError extends Error {
  constructor(message, code = 'unknown_error') {
    super(message);
    this.code = code;
  }
}

class TimeoutError extends CliError {
  constructor(message = 'CLI execution timeout') {
    super(message, 'timeout_error');
  }
}

// ─── 认证 ────────────────────────────────────────────────────────────────────

fastify.addHook('preHandler', async (request, reply) => {
  if (request.url === '/health') return;

  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return reply.code(401).send({
      error: { type: 'unauthorized', message: 'Missing or invalid Authorization header' }
    });
  }

  const token = authHeader.slice(7);
  if (token !== API_KEY) {
    fastify.log.warn(`[AUTH FAILED] Received: ${token.substring(0, 8)}..., Expected: ${API_KEY.substring(0, 8)}...`);
    return reply.code(401).send({
      error: { type: 'unauthorized', message: 'Invalid API key' }
    });
  }
});

// ─── CLI 执行 ────────────────────────────────────────────────────────────────

async function executeNonStreaming(prompt, opts = {}, requestModel = null, systemPrompt = null, attempt = 1) {
  return new Promise((resolve, reject) => {
    const args = buildCliArgs(prompt, opts, requestModel, systemPrompt);
    const timeoutMs = (opts.timeout_seconds || (DEFAULT_TIMEOUT / 1000)) * 1000;
    const env = buildCliEnv();
    let output = '';
    let errorOutput = '';
    let timedOut = false;

    fastify.log.info(`[CLI EXEC] ${CLI_PATH} ${args.map(a => a.includes(' ') ? `"${a}"` : a).join(' ')}`);
    const proc = spawn(CLI_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      fastify.log.warn(`[CLI TIMEOUT] Killing process after ${timeoutMs}ms`);
      proc.kill('SIGTERM');
    }, timeoutMs);

    proc.stdout.on('data', (data) => { output += data.toString(); });
    proc.stderr.on('data', (data) => {
      errorOutput += data.toString();
      fastify.log.error(`[CLI STDERR] ${data.toString()}`);
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (errorOutput) {
        fastify.log.error(`[CLI ERROR] Exit code ${code}, stderr: ${errorOutput}`);
      }
      if (timedOut) {
        reject(new TimeoutError(`Execution timed out after ${timeoutMs}ms (attempt ${attempt}/${MAX_RETRIES})`));
      } else if (code !== 0) {
        reject(new CliError(`CLI exited with code ${code}: ${errorOutput}`, 'execution_error'));
      } else {
        fastify.log.info(`[CLI OUTPUT] ${output}`);
        resolve(output);
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      if (err.code === 'ENOENT') {
        reject(new CliError(`CLI not found at: ${CLI_PATH}`, 'not_found'));
      } else {
        reject(new CliError(`CLI spawn error: ${err.message}`, 'spawn_error'));
      }
    });
  });
}

async function executeWithRetry(prompt, opts = {}, requestModel = null, systemPrompt = null) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const output = await executeNonStreaming(prompt, opts, requestModel, systemPrompt, attempt);
      return { output, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (!(error instanceof TimeoutError) && error.code !== 'execution_error') {
        throw error;
      }
      if (attempt < MAX_RETRIES) {
        fastify.log.warn(`Attempt ${attempt} failed: ${error.message}, retrying...`);
      }
    }
  }
  return { error: { type: lastError.code, message: lastError.message, attempts: MAX_RETRIES } };
}

// ─── Claude API 端点 ─────────────────────────────────────────────────────────

fastify.post('/v1/messages', async (request, reply) => {
  const { model, messages, stream = false } = request.body;
  const opts = getOptions(request.body);

  fastify.log.info(`[REQUEST /v1/messages] ${JSON.stringify(request.body)}`);

  if (!messages || !Array.isArray(messages)) {
    return reply.code(400).send({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'messages field is required and must be an array' }
    });
  }

  const lastUserMessage = messages.filter(m => m.role === 'user').pop();
  if (!lastUserMessage) {
    return reply.code(400).send({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'No user message found' }
    });
  }

  const prompt = formatConversation(messages);
  const systemPrompt = extractSystemFromMessages(messages);
  const messageId = `msg_${Date.now()}`;

  if (stream) {
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');

    const args = buildCliArgs(prompt, opts, model, systemPrompt);
    const timeoutMs = (opts.timeout_seconds || (DEFAULT_TIMEOUT / 1000)) * 1000;
    const env = buildCliEnv();
    let output = '';

    const proc = spawn(CLI_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    });

    reply.raw.write(`event: message_start\n`);
    reply.raw.write(`data: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: messageId, type: 'message', role: 'assistant', content: [],
        model: model || CLI_PATH, stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    })}\n\n`);

    reply.raw.write(`event: content_block_start\n`);
    reply.raw.write(`data: ${JSON.stringify({
      type: 'content_block_start', index: 0,
      content_block: { type: 'text', text: '' }
    })}\n\n`);

    const timeout = setTimeout(() => {
      proc.kill('SIGTERM');
      reply.raw.write(`event: content_block_stop\n`);
      reply.raw.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      reply.raw.write(`event: error\n`);
      reply.raw.write(`data: ${JSON.stringify({
        type: 'error', error: { type: 'cli_error', message: 'Execution timeout' }
      })}\n\n`);
      reply.raw.end();
    }, timeoutMs);

    proc.stdout.on('data', (data) => {
      output += data.toString();
      reply.raw.write(`event: content_block_delta\n`);
      reply.raw.write(`data: ${JSON.stringify({
        type: 'content_block_delta', index: 0,
        delta: { type: 'text_delta', text: data.toString() }
      })}\n\n`);
    });

    proc.stderr.on('data', (data) => {
      fastify.log.error(`[CLI STDERR] ${data.toString()}`);
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (!reply.raw.writableEnded) {
        fastify.log.info(`[RESPONSE /v1/messages STREAM] Complete, exit code: ${code}, output length: ${output.length}`);
        reply.raw.write(`event: content_block_stop\n`);
        reply.raw.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        reply.raw.write(`event: message_delta\n`);
        reply.raw.write(`data: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 0 }
        })}\n\n`);
        reply.raw.write(`event: message_stop\n`);
        reply.raw.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        reply.raw.end();
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      fastify.log.error('[CLI SPAWN ERROR]', err);
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: error\n`);
        reply.raw.write(`data: ${JSON.stringify({
          type: 'error', error: { type: 'cli_error', message: `Failed to execute: ${err.message}` }
        })}\n\n`);
        reply.raw.end();
      }
    });

  } else {
    const result = await executeWithRetry(prompt, opts, model, systemPrompt);

    if (result.error) {
      fastify.log.error(`[RESPONSE /v1/messages ERROR] ${JSON.stringify(result.error)}`);
      return reply.code(500).send({
        type: 'error',
        error: { type: result.error.type, message: result.error.message, details: { attempts: result.error.attempts } }
      });
    }

    fastify.log.info(`[RESPONSE /v1/messages] ${result.output}`);
    return reply.send({
      id: messageId, type: 'message', role: 'assistant',
      content: [{ type: 'text', text: result.output }],
      model: model || CLI_PATH,
      stop_reason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 }
    });
  }
});

// ─── OpenAI API 端点 ─────────────────────────────────────────────────────────

fastify.post('/v1/chat/completions', async (request, reply) => {
  const { model, messages, stream = false } = request.body;
  const opts = getOptions(request.body);

  fastify.log.info(`[REQUEST /v1/chat/completions] ${JSON.stringify(request.body)}`);

  if (!messages || !Array.isArray(messages)) {
    return reply.code(400).send({
      error: { message: 'messages field is required and must be an array', type: 'invalid_request_error' }
    });
  }

  const lastUserMessage = messages.filter(m => m.role === 'user').pop();
  if (!lastUserMessage) {
    return reply.code(400).send({
      error: { message: 'No user message found', type: 'invalid_request_error' }
    });
  }

  const prompt = formatConversation(messages);
  const systemPrompt = extractSystemFromMessages(messages);
  const chatId = `chatcmpl-${Date.now()}`;

  if (stream) {
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');

    const args = buildCliArgs(prompt, opts, model, systemPrompt);
    const timeoutMs = (opts.timeout_seconds || (DEFAULT_TIMEOUT / 1000)) * 1000;
    const env = buildCliEnv();
    let output = '';

    const proc = spawn(CLI_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGTERM');
      if (!reply.raw.writableEnded) {
        reply.raw.write(`data: ${JSON.stringify({
          id: chatId, object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), model: model || CLI_PATH,
          choices: [{ index: 0, delta: { content: 'ERROR: Execution timeout' }, finish_reason: 'error' }]
        })}\n\n`);
        reply.raw.end();
      }
    }, timeoutMs);

    proc.stdout.on('data', (data) => {
      const text = data.toString();
      output += text;
      reply.raw.write(`data: ${JSON.stringify({
        id: chatId, object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model: model || CLI_PATH,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }]
      })}\n\n`);
    });

    proc.stderr.on('data', (data) => {
      fastify.log.error(`[CLI STDERR] ${data.toString()}`);
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (!reply.raw.writableEnded) {
        fastify.log.info(`[RESPONSE /v1/chat/completions STREAM] Complete, exit code: ${code}, output length: ${output.length}`);
        reply.raw.write(`data: ${JSON.stringify({
          id: chatId, object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), model: model || CLI_PATH,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        })}\n\n`);
        reply.raw.write('data: [DONE]\n\n');
        reply.raw.end();
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      fastify.log.error('[CLI SPAWN ERROR]', err);
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    });

  } else {
    const result = await executeWithRetry(prompt, opts, model, systemPrompt);

    if (result.error) {
      fastify.log.error(`[RESPONSE /v1/chat/completions ERROR] ${JSON.stringify(result.error)}`);
      return reply.code(500).send({
        error: { message: result.error.message, type: result.error.type, details: { attempts: result.error.attempts } }
      });
    }

    fastify.log.info(`[RESPONSE /v1/chat/completions] ${result.output}`);
    return reply.send({
      id: chatId, object: 'chat.completion',
      created: Math.floor(Date.now() / 1000), model: model || CLI_PATH,
      choices: [{ index: 0, message: { role: 'assistant', content: result.output }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    });
  }
});

// ─── 健康检查 ────────────────────────────────────────────────────────────────

fastify.get('/health', async (request, reply) => {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    cli_path: CLI_PATH
  };
});

// ─── 启动 ────────────────────────────────────────────────────────────────────

const start = async () => {
  try {
    const port = process.env.PORT || 3000;
    const host = process.env.HOST || '0.0.0.0';
    await fastify.listen({ port, host });
    console.log(`\nCLI Wrapper running on http://${host}:${port}`);
    console.log(`\nEndpoints:`);
    console.log(`  - Claude API:  POST /v1/messages`);
    console.log(`  - OpenAI API:  POST /v1/chat/completions`);
    console.log(`  - Health:      GET  /health\n`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
