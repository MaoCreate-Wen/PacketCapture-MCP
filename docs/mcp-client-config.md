# MCP 客户端接入说明

PacketCapture-MCP 现在支持多 CLI 共用同一套系统：

1. `daemon` 常驻 MCP 服务，统一持有 Report Server、GUI、capture 状态。
2. `stdio proxy` 兼容只支持 stdio 的 CLI，把请求转发到 daemon。
3. capture 和 Report Server 状态会写入本地共享存储，避免多个进程各看各的内存。

## 推荐架构

```text
Reqable
  -> http://127.0.0.1:9419/reqable/report/packetcapture
  -> PacketCapture daemon
       MCP: http://127.0.0.1:9430/mcp
       GUI: http://127.0.0.1:9420/
       shared captures: %LOCALAPPDATA%\PacketCapture-MCP\captures
  -> Codex / Claude / Cursor / VS Code / Cline / Roo / Windsurf
```

## 启动 daemon

```powershell
npm run build
npm run daemon
```

默认端点：

```text
http://127.0.0.1:9430/mcp
```

daemon 默认会同时启动 Reqable Report Server 接收器：

```text
http://127.0.0.1:9419/reqable/report/packetcapture
```

## stdio 客户端配置

如果客户端只支持 stdio，不要再指向 `dist/index.js`，改为指向 proxy：

```json
{
  "command": "node",
  "args": [
    "C:\\Users\\Fhw20\\Desktop\\Code\\PacketCapture-MCP\\dist\\stdioProxy.js"
  ],
  "env": {
    "PACKETCAPTURE_DAEMON_URL": "http://127.0.0.1:9430/mcp"
  }
}
```

这样每个 CLI 虽然还会启动一个轻量 proxy 进程，但真正的 MCP 逻辑、抓包数据、Report Server 都在 daemon 中。

## HTTP MCP 客户端配置

如果客户端支持 Streamable HTTP MCP，直接连接：

```json
{
  "url": "http://127.0.0.1:9430/mcp"
}
```

## Reqable 接入

启动 daemon 后，在任意 MCP 客户端中调用：

```text
start_reqable_bridge({
  "installPath": "C:\\Program Files\\Reqable"
})
```

或者在 Reqable 中手动确认 Report Server URL：

```text
http://127.0.0.1:9419/reqable/report/packetcapture
```

验证收包：

```text
get_reqable_report_server_status({})
wait_for_reqable_traffic({ "afterSequence": 0, "timeoutMs": 30000 })
get_reqable_realtime_events({ "afterSequence": 0 })
list_captures({})
```

## 兼容直连模式

`dist/index.js` 仍然保留 stdio MCP server 能力，用于测试或不想启动 daemon 的单客户端场景。它也会使用共享 capture 存储，所以不同进程可以读取到已保存的 capture，但实时长轮询和 Report Server owner 仍然推荐交给 daemon。

## 关键环境变量

```text
PACKETCAPTURE_DAEMON_HOST=127.0.0.1
PACKETCAPTURE_DAEMON_PORT=9430
PACKETCAPTURE_DAEMON_MCP_PATH=/mcp
PACKETCAPTURE_DAEMON_URL=http://127.0.0.1:9430/mcp
PACKETCAPTURE_STORE_DIR=<自定义共享 capture 目录>
PACKETCAPTURE_REPORT_STATE_PATH=<自定义 report server 状态文件>
REQABLE_MCP_REPORT_PORT=9419
REQABLE_MCP_REPORT_PATH=/reqable/report/packetcapture
```

## 旧的 bridge 模式

以下工具仍可用，但只建议历史兼容场景使用：

- `prepare_reqable_automation`
- `write_reqable_bridge_script`
- `import_reqable_inbox`
- `analyze_reqable_inbox`
- `get_reqable_bridge_config`
- `get_reqable_inbox_status`
