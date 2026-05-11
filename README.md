# CLI Wrapper

将本地 AI CLI 工具（如 [Kiro](https://kiro.dev)）包装为标准 HTTP API，兼容 Claude 和 OpenAI 格式。

适用场景：在一台机器上运行 CLI，从其他机器通过 HTTP 调用，无需 SSH。

```
Client (HTTP) → Fastify Server → spawn(kiro-cli) → stdout → SSE → Client
```

## 完整使用流程

### 1. 安装

```bash
git clone https://github.com/Yiaos/cli-wrapper.git
cd cli-wrapper
npm install
```

### 2. 确认 CLI 可用

确保 kiro-cli 已安装且可执行：

```bash
# 查看是否在 PATH 中
which kiro-cli

# 或确认完整路径（macOS 示例）
ls "/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli"

# 测试 CLI 能否正常工作
kiro-cli chat "hello" --no-interactive --trust-all-tools
```

### 3. 配置

```bash
cp env.kiro .env
```

编辑 `.env`，至少修改 API 密钥：

```bash
# .env
CLI_WRAPPER_API_KEY=your-secret-key-here
CLI_WRAPPER_PATH=kiro-cli
CLI_WRAPPER_ARGS=chat {prompt} --no-interactive --trust-all-tools
PORT=3000
```

如果 kiro-cli 不在 PATH 中，写完整路径：

```bash
CLI_WRAPPER_PATH=/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli
```

### 4. 启动服务

```bash
# 前台运行（开发/调试）
npm start

# 后台运行（生产）
./run.sh start
```

启动后输出：

```
[CONFIG] API Key: ✓ (your-sec...)
[CONFIG] CLI path: kiro-cli
[CONFIG] CLI args template: chat {prompt} --no-interactive --trust-all-tools
[CONFIG] Timeout: 600000ms

CLI Wrapper running on http://0.0.0.0:3000
```

### 5. 从其他环境调用

#### curl

```bash
# 流式（实时输出）
curl -N \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-secret-key-here" \
  -d '{"messages":[{"role":"user","content":"hello"}],"stream":true}' \
  http://<服务器IP>:3000/v1/messages

# 非流式
curl \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-secret-key-here" \
  -d '{"messages":[{"role":"user","content":"hello"}]}' \
  http://<服务器IP>:3000/v1/chat/completions
```

#### Python（OpenAI SDK）

```python
from openai import OpenAI

client = OpenAI(
    api_key="your-secret-key-here",
    base_url="http://<服务器IP>:3000/v1"
)

response = client.chat.completions.create(
    model="claude-sonnet-4.6",
    messages=[{"role": "user", "content": "hello"}],
    stream=True
)

for chunk in response:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
```

#### JavaScript/TypeScript

```javascript
const response = await fetch('http://<服务器IP>:3000/v1/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer your-secret-key-here'
  },
  body: JSON.stringify({
    messages: [{ role: 'user', content: 'hello' }],
    stream: false
  })
});

const data = await response.json();
console.log(data.choices[0].message.content);
```

#### 作为其他工具的后端

兼容 OpenAI API 格式，可直接用于：

- **Cursor** — 自定义 API endpoint
- **Continue.dev** — OpenAI 兼容 provider
- **任何支持 OpenAI API 格式的工具** — 修改 base_url 即可

## 服务管理

```bash
./run.sh start     # 后台启动
./run.sh stop      # 停止
./run.sh restart   # 重启
./run.sh status    # 查看状态
./run.sh logs -f   # 实时日志
```

## 请求参数

```json
{
  "messages": [{"role": "user", "content": "你的问题"}],
  "model": "claude-opus-4.6",
  "stream": true,
  "options": {
    "model": "claude-sonnet-4.6",
    "agent": "my-agent",
    "system_prompt": "You are helpful",
    "timeout_seconds": 300
  }
}
```

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `CLI_WRAPPER_API_KEY` | `default-key-change-me` | API 认证密钥 |
| `CLI_WRAPPER_PATH` | `kiro-cli` | CLI 可执行文件路径 |
| `CLI_WRAPPER_ARGS` | `chat {prompt} --no-interactive --trust-all-tools` | 参数模板 |
| `CLI_WRAPPER_MODEL_FLAG` | `--model` | 模型参数 flag |
| `CLI_WRAPPER_AGENT_FLAG` | `--agent` | Agent 参数 flag |
| `CLI_WRAPPER_SYSTEM_PROMPT_FLAG` | `--system-prompt` | System prompt flag（留空禁用） |
| `CLI_WRAPPER_DEFAULT_MODEL` | (空) | 默认模型名 |
| `CLI_WRAPPER_TIMEOUT` | `600` | 超时秒数 |
| `CLI_WRAPPER_CLEAN_ENV` | (空) | 子进程需清除的环境变量 |
| `CLI_WRAPPER_INJECT_ENV` | (空) | 注入子进程环境变量（JSON） |
| `CLI_WRAPPER_MODEL_MAP` | (空) | 模型名映射（JSON） |
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |

## 开放端口

默认 `0.0.0.0:3000`。

| 方法 | 路径 | 说明 | 认证 |
|------|------|------|------|
| POST | `/v1/messages` | Claude API 格式 | Bearer token |
| POST | `/v1/chat/completions` | OpenAI API 格式 | Bearer token |
| GET | `/health` | 健康检查 | 无 |

## 接入其他 CLI

不限于 kiro，任何支持 prompt 输入 + stdout 输出的 CLI 都可以：

```bash
CLI_WRAPPER_PATH=/usr/local/bin/other-cli
CLI_WRAPPER_ARGS="--input {prompt} --no-confirm"
CLI_WRAPPER_SYSTEM_PROMPT_FLAG=""
```

## 前置条件

- Node.js >= 20
- CLI 工具已安装

## License

MIT
